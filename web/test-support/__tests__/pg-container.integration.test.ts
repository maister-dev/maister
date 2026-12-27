import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { getContainerRuntimeClient } from "testcontainers";
import { eq, sql } from "drizzle-orm";
import { readMigrationFiles, type MigrationConfig } from "drizzle-orm/migrator";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pino from "pino";
import { Client, Pool } from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";

import {
  TestDatabaseDockerUnavailableError,
  startBarePostgresTestDb,
  startMainAndBrainPostgresTestDb,
  startMainPostgresTestDb,
  startMainPostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "../pg-container";
import { holdDatabaseWrite } from "../fault-barriers";
import {
  migrateTestDatabase,
  migrateTestDatabaseByFile,
} from "../migrate-test-database";
import {
  INVOCATION_CONTAINER_LABEL,
  invocationFromEnvironment,
  assertInvocationGroupEmpty,
  createInvocation,
  fixtureProcessEnvironment,
  FIXTURE_WATCHDOG,
  logInvocation,
  registerSpawnedProcess,
  releaseInvocation,
  signalInvocationProcess,
  type ProcessIdentity,
} from "../process-invocation";

const databases: StartedPostgresTestDb[] = [];
const migrationLogger = pino({ name: "test-migration-qualification" });

type AdminSeed = {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: "admin" | "member" | "viewer";
  must_change_password: boolean;
};

async function migrationCatalog(
  pool: Pool,
): Promise<readonly { definition: string }[]> {
  const result = await pool.query<{ definition: string }>(`
    WITH namespaces AS (
      SELECT oid FROM pg_namespace
      WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
    ), objects AS (
      SELECT jsonb_build_object('kind', 'relation', 'schema', n.nspname,
        'name', c.relname, 'type', c.relkind, 'persistence', c.relpersistence,
        'rls', c.relrowsecurity, 'force_rls', c.relforcerowsecurity,
        'options', c.reloptions) AS definition
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.oid IN (SELECT oid FROM namespaces) AND c.relkind IN ('r','p','v','m','S')
      UNION ALL
      SELECT jsonb_build_object('kind', 'column', 'schema', n.nspname,
        'relation', c.relname, 'name', a.attname, 'position', a.attnum,
        'type', format_type(a.atttypid, a.atttypmod), 'not_null', a.attnotnull,
        'identity', a.attidentity, 'generated', a.attgenerated,
        'default', pg_get_expr(d.adbin, d.adrelid))
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      WHERE n.oid IN (SELECT oid FROM namespaces) AND a.attnum > 0 AND NOT a.attisdropped
      UNION ALL
      SELECT jsonb_build_object('kind', 'constraint', 'schema', n.nspname,
        'relation', c.relname, 'name', k.conname, 'definition', pg_get_constraintdef(k.oid))
      FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
      LEFT JOIN pg_class c ON c.oid = k.conrelid
      WHERE n.oid IN (SELECT oid FROM namespaces)
      UNION ALL
      SELECT jsonb_build_object('kind', 'index', 'schema', n.nspname,
        'name', c.relname, 'definition', pg_get_indexdef(c.oid))
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.oid IN (SELECT oid FROM namespaces) AND c.relkind IN ('i','I')
      UNION ALL
      SELECT jsonb_build_object('kind', 'enum', 'schema', n.nspname,
        'name', t.typname, 'position', e.enumsortorder, 'label', e.enumlabel)
      FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.oid IN (SELECT oid FROM namespaces)
      UNION ALL
      SELECT jsonb_build_object('kind', 'function', 'schema', n.nspname,
        'name', p.proname, 'definition', pg_get_functiondef(p.oid))
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.oid IN (SELECT oid FROM namespaces) AND p.prokind IN ('f','p')
      UNION ALL
      SELECT jsonb_build_object('kind', 'trigger', 'schema', n.nspname,
        'relation', c.relname, 'name', t.tgname, 'definition', pg_get_triggerdef(t.oid))
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.oid IN (SELECT oid FROM namespaces) AND NOT t.tgisinternal
      UNION ALL
      SELECT jsonb_build_object('kind', 'sequence', 'schema', n.nspname,
        'name', c.relname, 'start', s.seqstart, 'increment', s.seqincrement,
        'max', s.seqmax, 'min', s.seqmin, 'cache', s.seqcache, 'cycle', s.seqcycle)
      FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.oid IN (SELECT oid FROM namespaces)
      UNION ALL
      SELECT jsonb_build_object('kind', 'view', 'schema', n.nspname,
        'name', c.relname, 'definition', pg_get_viewdef(c.oid))
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.oid IN (SELECT oid FROM namespaces) AND c.relkind IN ('v','m')
    )
    SELECT definition::text AS definition FROM objects ORDER BY definition::text
  `);

  return result.rows;
}

async function migrationLedger(
  pool: Pool,
  table: "__drizzle_migrations" | "__drizzle_brain_migrations",
): Promise<readonly { hash: string; created_at: string }[]> {
  const ledger =
    table === "__drizzle_brain_migrations"
      ? "drizzle.__drizzle_brain_migrations"
      : "drizzle.__drizzle_migrations";
  const result = await pool.query<{ hash: string; created_at: string }>(
    `SELECT hash, created_at FROM ${ledger} ORDER BY id`,
  );

  return result.rows;
}

afterAll(async () => {
  for (const database of databases.reverse()) {
    await database.stop();
  }
});

async function runRealDockerDiscovery(
  delayMs: number,
): Promise<Readonly<{ outcome: unknown; records: readonly unknown[] }>> {
  const directory = await mkdtemp(join(tmpdir(), "maister-docker-discovery-"));
  const invocation = await createInvocation(directory);
  const evidence = join(directory, "discovery.jsonl");
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      "./scripts/_register-shim.mjs",
      "--import",
      FIXTURE_WATCHDOG,
      "--import",
      fileURLToPath(
        new URL("./fixtures/docker-discovery-delay.mjs", import.meta.url),
      ),
      fileURLToPath(
        new URL("./fixtures/docker-probe-child.ts", import.meta.url),
      ),
    ],
    {
      cwd: process.cwd(),
      detached: true,
      env: {
        ...process.env,
        ...(await fixtureProcessEnvironment(invocation)),
        MAISTER_TEST_DOCKER_PROBE_TIMEOUT_MS: "3000",
        MAISTER_DOCKER_CONTROL_EVIDENCE: evidence,
        MAISTER_DOCKER_CONTROL_DELAY_MS: String(delayMs),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  const capture = (chunk: Buffer): void => {
    output = `${output}${chunk.toString()}`.slice(-64 * 1024);
  };

  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  const exited = new Promise<
    Readonly<{ code: number | null; signal: NodeJS.Signals | null }>
  >((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  void exited.catch(() => {});
  let identity: ProcessIdentity | undefined;
  let timeout: NodeJS.Timeout | undefined;
  let failure: unknown;
  let outcome: unknown;
  let records: unknown[] = [];

  try {
    identity = (
      await registerSpawnedProcess(
        invocation,
        {
          role: "fixture",
          caseName: "docker-sdk-discovery",
          rootRole: "database",
          root: null,
          bootId: invocation.id,
          logFile: join(directory, "probe.log"),
        },
        child,
      )
    ).identity;
    expect(
      await Promise.race([
        exited,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () =>
              reject(
                new Error(
                  "real SDK/Postgres discovery control exceeded its deadline",
                ),
              ),
            40_000,
          );
        }),
      ]),
      output,
    ).toEqual({ code: 0, signal: null });
    records = output
      .trim()
      .split("\n")
      .flatMap((line): unknown[] => {
        try {
          return [JSON.parse(line) as unknown];
        } catch {
          return [];
        }
      });
    outcome = records.find(
      (record) =>
        typeof record === "object" &&
        record !== null &&
        "name" in record &&
        !("level" in record),
    );

    const discovery: unknown = JSON.parse(
      (await readFile(evidence, "utf8")).trim(),
    );

    expect(discovery).toMatchObject({ event: "real-host-discovery" });
    expect((discovery as { delayMs: number }).delayMs).toBeGreaterThanOrEqual(
      delayMs,
    );
    logInvocation(invocation, "docker-discovery-control", {
      role: "fixture",
      caseName: "docker-sdk-discovery",
      pid: process.pid,
      rootRole: "database",
      outcome: "observed",
      daemonDeadlineMs: 3_000,
      discoveryDelayMs: (discovery as { delayMs: number }).delayMs,
    });
  } catch (error) {
    failure = error;
  } finally {
    if (timeout) clearTimeout(timeout);
    const cleanupErrors: unknown[] = [];

    try {
      if (child.exitCode === null && child.signalCode === null) {
        if (identity)
          await signalInvocationProcess(invocation, identity, "SIGKILL");
        else child.kill("SIGKILL");
        await exited;
      }
      if (identity) await assertInvocationGroupEmpty(invocation, identity.pgid);
    } catch (error) {
      cleanupErrors.push(error);
    }
    cleanupErrors.push(
      ...(await releaseInvocation(invocation, "Docker discovery control")),
    );
    try {
      await writeFile(join(directory, "probe.log"), output);
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length)
      failure = new AggregateError(
        failure ? [failure, ...cleanupErrors] : cleanupErrors,
        "real Docker discovery control cleanup failed",
      );
  }
  if (failure) throw failure;
  logInvocation(invocation, "docker-discovery-cleanup", {
    role: "fixture",
    caseName: "docker-sdk-discovery",
    pid: process.pid,
    rootRole: "database",
    outcome: "clean",
    leaks: 0,
  });

  return { outcome, records };
}

describe("shared Testcontainers Postgres helper", () => {
  it("separates fast daemon contact from slow real SDK discovery", async () => {
    const result = await runRealDockerDiscovery(4_000);

    expect(result.outcome).toMatchObject({ name: "ready", value: 1 });
  });

  it("bounds full real SDK discovery after successful daemon contact", async () => {
    const result = await runRealDockerDiscovery(31_000);

    expect(result.outcome).toMatchObject({
      name: "TestDatabaseDockerUnavailableError",
      message: expect.stringContaining("client construction timed out"),
      durationMs: expect.any(Number),
    });
    const durationMs = (result.outcome as { durationMs: number }).durationMs;

    expect(durationMs).toBeGreaterThanOrEqual(30_000);
    expect(durationMs).toBeLessThan(31_000);
    expect(result.records).toContainEqual(
      expect.objectContaining({
        phase: "docker-daemon-contact",
        outcome: "passed",
      }),
    );
    expect(result.records).not.toContainEqual(
      expect.objectContaining({
        phase: "docker-client-construction",
        outcome: "passed",
      }),
    );
  });

  it("keeps the bare lineage free of migration ledgers", async () => {
    const database = await startBarePostgresTestDb({
      databaseName: "test_support_bare",
    });

    databases.push(database);

    const ledgers = await database.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'drizzle'`,
    );

    expect(ledgers.rows).toEqual([]);
    const directory = await database.pool.query<{ data_directory: string }>(
      "SHOW data_directory",
    );
    const filesystem = await database.container.exec([
      "stat",
      "-f",
      "-c",
      "%T %S %b",
      directory.rows[0].data_directory,
    ]);
    const [kind, blockSize, blocks] = filesystem.output.trim().split(/\s+/u);

    expect(filesystem.exitCode).toBe(0);
    expect(kind).toBe("tmpfs");
    expect(Number(blockSize) * Number(blocks)).toBe(512 * 1024 * 1024);
    const durability = await database.pool.query<{
      name: string;
      setting: string;
    }>(
      "SELECT name, setting FROM pg_settings WHERE name IN ('autovacuum_naptime', 'fsync', 'full_page_writes', 'max_wal_size', 'min_wal_size', 'synchronous_commit') ORDER BY name",
    );

    expect(durability.rows).toEqual([
      { name: "autovacuum_naptime", setting: "1" },
      { name: "fsync", setting: "on" },
      { name: "full_page_writes", setting: "on" },
      { name: "max_wal_size", setting: "64" },
      { name: "min_wal_size", setting: "32" },
      { name: "synchronous_commit", setting: "on" },
    ]);
  });

  it("retires the disk volume used by a long-lived test database", async () => {
    const docker = (await getContainerRuntimeClient()).container.dockerode;
    const database = await startBarePostgresTestDb({
      databaseName: "test_support_disk",
      lane: "e2e",
      storage: "volume",
    });
    let volumeName: string;

    try {
      const container = await docker
        .getContainer(database.container.getId())
        .inspect();
      const dataPath = "/var/lib/postgresql/data";
      const mount = container.Mounts.find(
        (entry) => entry.Destination === dataPath,
      );

      expect(container.HostConfig.Tmpfs ?? {}).not.toHaveProperty(dataPath);
      expect(mount?.Type).toBe("volume");
      if (!mount?.Name)
        throw new Error("The PostgreSQL data volume has no identity");
      volumeName = mount.Name;
    } finally {
      await database.stop();
    }

    await expect(docker.getVolume(volumeName).inspect()).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it("migrates the main lineage and preserves the requested pool limit", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "test_support_main",
      poolMax: 3,
    });

    databases.push(database);

    const mainLedger = await database.db.execute(
      sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`,
    );

    expect(Number(mainLedger.rows[0]?.count)).toBeGreaterThan(0);
    expect(database.pool.options.max).toBe(3);

    const seededAdmin = await database.db.query.users.findFirst({
      where: (users) => eq(users.email, "admin@maister.local"),
    });

    expect(seededAdmin?.email).toBe("admin@maister.local");
  });

  it("migrates Brain after the main lineage", async () => {
    const database = await startMainAndBrainPostgresTestDb({
      databaseName: "test_support_brain",
    });

    databases.push(database);

    const brainLedger = await database.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM drizzle.__drizzle_brain_migrations`,
    );

    expect(Number(brainLedger.rows[0]?.count)).toBeGreaterThan(0);
  });

  it("batches complete migration files without changing schema, ledgers, seeds or rollback", async () => {
    const batched = await startBarePostgresTestDb({
      databaseName: "test_support_batched",
    });

    databases.push(batched);
    const standard = await startBarePostgresTestDb({
      databaseName: "test_support_standard",
    });

    databases.push(standard);
    const bounded = await startBarePostgresTestDb({
      databaseName: "test_support_by_file",
    });

    databases.push(bounded);
    const configs: readonly (MigrationConfig & {
      migrationsTable: "__drizzle_migrations" | "__drizzle_brain_migrations";
    })[] = [
      {
        migrationsFolder: "./lib/db/migrations",
        migrationsTable: "__drizzle_migrations",
      },
      {
        migrationsFolder: "./lib/db/brain-migrations",
        migrationsTable: "__drizzle_brain_migrations",
      },
    ];

    for (const config of configs) {
      let standardSubmissions = 0;
      const reference = drizzle(standard.pool, {
        logger: {
          logQuery(): void {
            standardSubmissions += 1;
          },
        },
      });

      const standardStartedAt = Date.now();

      await migrate(reference, config);
      const standardDurationMs = Date.now() - standardStartedAt;
      const receipt = await migrateTestDatabase(batched.pool, config);
      const source = readMigrationFiles(config);

      migrationLogger.info(
        {
          migrationsTable: config.migrationsTable,
          standardSubmissions,
          standardDurationMs,
          batchedSubmissions: receipt.querySubmissions,
          batchedDurationMs: receipt.durationMs,
        },
        "compared real PostgreSQL migration execution",
      );

      expect(receipt.querySubmissions).toBe(6);
      expect(receipt.querySubmissions).toBeLessThan(standardSubmissions);
      const ledger = config.migrationsTable ?? "__drizzle_migrations";
      const expected = source.map((entry) => ({
        hash: entry.hash,
        created_at: String(entry.folderMillis),
      }));

      expect(await migrationLedger(batched.pool, ledger)).toEqual(expected);
      expect(await migrationLedger(batched.pool, ledger)).toEqual(
        await migrationLedger(standard.pool, ledger),
      );
      expect(await migrationCatalog(batched.pool)).toEqual(
        await migrationCatalog(standard.pool),
      );
      if (ledger === "__drizzle_migrations") {
        const files = await migrateTestDatabaseByFile(bounded.pool, config);

        expect(files.querySubmissions).toBe(source.length + 5);
        expect(files.querySubmissions).toBeLessThan(standardSubmissions);
        expect(await migrationLedger(bounded.pool, ledger)).toEqual(expected);
        expect(await migrationCatalog(bounded.pool)).toEqual(
          await migrationCatalog(standard.pool),
        );
        const repeated = await migrateTestDatabaseByFile(bounded.pool, config);

        expect(repeated.querySubmissions).toBe(5);
        expect(await migrationLedger(bounded.pool, ledger)).toEqual(expected);
      }
      const reapplied = await migrateTestDatabase(batched.pool, config);

      expect(reapplied.querySubmissions).toBe(5);
      expect(await migrationLedger(batched.pool, ledger)).toEqual(expected);
    }
    const adminSql =
      "SELECT id, name, email, password_hash, role, must_change_password FROM users ORDER BY id";

    expect((await batched.pool.query<AdminSeed>(adminSql)).rows).toEqual(
      (await standard.pool.query<AdminSeed>(adminSql)).rows,
    );
    expect((await bounded.pool.query<AdminSeed>(adminSql)).rows).toEqual(
      (await standard.pool.query<AdminSeed>(adminSql)).rows,
    );
    const invalid = await mkdtemp(join(tmpdir(), "test-migration-rollback-"));

    try {
      await mkdir(join(invalid, "meta"));
      await writeFile(
        join(invalid, "meta/_journal.json"),
        JSON.stringify({
          version: "7",
          dialect: "postgresql",
          entries: [
            {
              idx: 0,
              version: "7",
              when: 1,
              tag: "0000_before_failure",
              breakpoints: true,
            },
            {
              idx: 1,
              version: "7",
              when: 2,
              tag: "0001_failure",
              breakpoints: true,
            },
          ],
        }),
      );
      await writeFile(
        join(invalid, "0000_before_failure.sql"),
        "CREATE TABLE migration_rollback_probe (id integer PRIMARY KEY);\nINSERT INTO migration_rollback_probe VALUES (1)\n",
      );
      await writeFile(
        join(invalid, "0001_failure.sql"),
        "ALTER TABLE migration_rollback_probe ADD COLUMN added text;\n--> statement-breakpoint\nSELECT 1 / 0;\n",
      );
      for (const [pool, apply] of [
        [batched.pool, migrateTestDatabase],
        [bounded.pool, migrateTestDatabaseByFile],
      ] as const) {
        await expect(
          apply(pool, {
            migrationsFolder: invalid,
            migrationsSchema: "rollback_checks",
          }),
        ).rejects.toMatchObject({ cause: { code: "22012" } });
        expect(
          (
            await pool.query<{ relation: string | null }>(
              "SELECT to_regclass('migration_rollback_probe') AS relation",
            )
          ).rows,
        ).toEqual([{ relation: null }]);
        expect(
          (
            await pool.query<{ hash: string }>(
              "SELECT hash FROM rollback_checks.__drizzle_migrations",
            )
          ).rows,
        ).toEqual([]);
        expect(await migrationLedger(pool, "__drizzle_migrations")).toEqual(
          await migrationLedger(standard.pool, "__drizzle_migrations"),
        );
      }
      const fullJournal = JSON.parse(
        await readFile(join(invalid, "meta/_journal.json"), "utf8"),
      ) as { entries: { idx: number; when: number; tag: string }[] };
      const incrementalConfig: MigrationConfig = {
        migrationsFolder: invalid,
        migrationsSchema: "rollback_checks",
      };

      await writeFile(
        join(invalid, "meta/_journal.json"),
        JSON.stringify({
          ...fullJournal,
          entries: fullJournal.entries.slice(0, 1),
        }),
      );
      expect(
        (await migrateTestDatabase(batched.pool, incrementalConfig))
          .querySubmissions,
      ).toBe(6);
      const firstLedger = await batched.pool.query<{
        hash: string;
        created_at: string;
      }>(
        "SELECT hash, created_at FROM rollback_checks.__drizzle_migrations ORDER BY id",
      );

      expect(firstLedger.rows).toEqual(
        readMigrationFiles(incrementalConfig).map((entry) => ({
          hash: entry.hash,
          created_at: String(entry.folderMillis),
        })),
      );
      await writeFile(
        join(invalid, "0001_failure.sql"),
        "ALTER TABLE migration_rollback_probe ADD COLUMN added text;\n--> statement-breakpoint\nUPDATE migration_rollback_probe SET added = 'literal '' quote; -- retained'; -- trailing comment",
      );
      await writeFile(
        join(invalid, "meta/_journal.json"),
        JSON.stringify(fullJournal),
      );
      expect(
        (await migrateTestDatabase(batched.pool, incrementalConfig))
          .querySubmissions,
      ).toBe(6);
      expect(
        (await migrateTestDatabase(batched.pool, incrementalConfig))
          .querySubmissions,
      ).toBe(5);
      expect(
        (
          await batched.pool.query<{ id: number; added: string }>(
            "SELECT id, added FROM migration_rollback_probe",
          )
        ).rows,
      ).toEqual([{ id: 1, added: "literal ' quote; -- retained" }]);
      expect(
        (
          await batched.pool.query<{ hash: string; created_at: string }>(
            "SELECT hash, created_at FROM rollback_checks.__drizzle_migrations ORDER BY id",
          )
        ).rows,
      ).toEqual(
        readMigrationFiles(incrementalConfig).map((entry) => ({
          hash: entry.hash,
          created_at: String(entry.folderMillis),
        })),
      );
    } finally {
      await rm(invalid, { recursive: true, force: true });
    }
  }, 180_000);

  it("IT-UX-05 retries a reclaimed transient startup allocation without removing a live sibling", async () => {
    const sibling = await startBarePostgresTestDb({
      databaseName: "transient_start_sibling",
    });
    const original = PostgreSqlContainer.prototype.start;
    let discardedId: string | undefined;
    let retried: StartedPostgresTestDb | undefined;
    const start = vi
      .spyOn(PostgreSqlContainer.prototype, "start")
      .mockImplementationOnce(async function (this: PostgreSqlContainer) {
        const allocated = await original.call(this);

        discardedId = allocated.getId();
        throw new Error(
          "Timed out after 30000ms while waiting for container ports to be bound to the host",
        );
      });

    try {
      retried = await startBarePostgresTestDb({
        databaseName: "transient_start_retry",
      });
      expect(discardedId).toBeDefined();
      expect(retried.container.getId()).not.toBe(discardedId);
      const docker = (await getContainerRuntimeClient()).container.dockerode;
      const containers = await docker.listContainers({ all: true });

      expect(containers.some((container) => container.Id === discardedId)).toBe(
        false,
      );
      expect((await sibling.pool.query("SELECT 1 AS value")).rows).toEqual([
        { value: 1 },
      ]);
      expect((await retried.pool.query("SELECT 1 AS value")).rows).toEqual([
        { value: 1 },
      ]);
    } finally {
      start.mockRestore();
      await retried?.stop();
      await sibling.stop();
    }
  });

  it("reclaims a failed-start allocation while preserving a live sibling database", async () => {
    const sibling = await startBarePostgresTestDb({
      databaseName: "test_support_start_failure_sibling",
    });
    const controlId = randomUUID();
    const controlLabel = "maister.test.start-failure-control";
    const list = async (): Promise<string[]> => {
      const docker = (await getContainerRuntimeClient()).container.dockerode;
      const containers = await docker.listContainers({
        all: true,
        filters: { label: [`${controlLabel}=${controlId}`] },
        abortSignal: AbortSignal.timeout(30_000),
      });

      return containers.map((container) => container.Id);
    };

    const errors: unknown[] = [];
    const restoreSpies: (() => void)[] = [];
    let unexpected: StartedPostgresTestDb | undefined;
    const created: string[] = [];
    const createdInvocations: (string | undefined)[] = [];

    try {
      const siblingInvocation =
        sibling.container.getLabels()[INVOCATION_CONTAINER_LABEL];

      expect(siblingInvocation).toBe(invocationFromEnvironment()?.id);
      const client = await getContainerRuntimeClient();
      const originalStart = PostgreSqlContainer.prototype.start;
      const originalCreate = client.container.create.bind(client.container);
      let engineError: unknown;
      const originalEngineStart = client.container.start.bind(client.container);
      const engineStart = vi
        .spyOn(client.container, "start")
        .mockImplementation(async (container) => {
          try {
            await originalEngineStart(container);
          } catch (error) {
            if (created.includes(container.id)) engineError = error;
            throw error;
          }
        });

      restoreSpies.push(() => engineStart.mockRestore());
      const create = vi
        .spyOn(client.container, "create")
        .mockImplementation(async (options) => {
          const container = await originalCreate(options);

          if (options.Labels?.[controlLabel] === controlId) {
            created.push(container.id);
            createdInvocations.push(options.Labels[INVOCATION_CONTAINER_LABEL]);
          }

          return container;
        });

      restoreSpies.push(() => create.mockRestore());
      const start = vi
        .spyOn(PostgreSqlContainer.prototype, "start")
        .mockImplementationOnce(function (this: PostgreSqlContainer) {
          return originalStart.call(
            this.withLabels({ [controlLabel]: controlId }).withExposedPorts({
              container: 5432,
              host: sibling.container.getMappedPort(5432),
            }),
          );
        });

      restoreSpies.push(() => start.mockRestore());

      const error: unknown = await startBarePostgresTestDb({
        databaseName: "test_support_start_failure",
      })
        .then((database) => {
          unexpected = database;

          return database;
        })
        .catch((cause: unknown) => cause);

      expect(
        created,
        "the real Docker create must complete before the refusal",
      ).toHaveLength(1);
      expect(createdInvocations).toEqual([siblingInvocation]);
      expect(error).toBeInstanceOf(TestDatabaseDockerUnavailableError);
      expect(engineError).toBeDefined();
      expect(error).toMatchObject({ cause: { statusCode: 500 } });
      expect((error as TestDatabaseDockerUnavailableError).cause).toBe(
        engineError,
      );
      expect((error as TestDatabaseDockerUnavailableError).safeCause).toMatch(
        /port is already allocated|address already in use/u,
      );
      expect(
        (await sibling.pool.query<{ value: number }>("SELECT 1 AS value")).rows,
      ).toEqual([{ value: 1 }]);
      expect(
        await list(),
        "failed-start allocation must be absent before containment",
      ).toEqual([]);
      migrationLogger.info(
        {
          phase: "failed-start-control",
          invocationId: siblingInvocation,
          outcome: "reclaimed",
          siblingSql: "passed",
          originalCause: "preserved",
        },
        "qualified failed PostgreSQL allocation cleanup",
      );
    } catch (error) {
      errors.push(error);
    } finally {
      for (const restore of restoreSpies.reverse()) restore();
      if (unexpected) {
        try {
          await unexpected.stop();
        } catch (error) {
          errors.push(error);
        }
      }
      try {
        for (const id of await list()) {
          try {
            expect(id).toMatch(/^[a-f0-9]{64}$/u);
            expect(created).toContain(id);
            const docker = (await getContainerRuntimeClient()).container
              .dockerode;
            const container = docker.getContainer(id);
            const inspected = await container.inspect({
              abortSignal: AbortSignal.timeout(10_000),
            });

            expect(inspected.Config.Labels).toMatchObject({
              [controlLabel]: controlId,
            });
            const removal = {
              force: true,
              v: true,
              abortSignal: AbortSignal.timeout(30_000),
            };

            await container.remove(removal);
          } catch (error) {
            errors.push(error);
          }
        }
      } catch (error) {
        errors.push(error);
      }
      try {
        await sibling.stop();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length)
      throw new AggregateError(
        errors,
        "failed-start control and cleanup failed",
      );
  });

  it("retires every PostgreSQL connection before stopping its owned container", async () => {
    const database = await startBarePostgresTestDb({
      databaseName: "test_support_socket_retirement",
      poolMax: 4,
    });
    let connected = 0;
    let ended = 0;
    let endedAtStop = -1;
    let stopped = false;
    const errors: Error[] = [];
    const stopContainer = database.container.stop.bind(database.container);

    database.pool.on("connect", (client) => {
      connected += 1;
      client.once("end", () => {
        ended += 1;
      });
    });
    database.pool.on("error", (error) => errors.push(error));
    const observation = vi
      .spyOn(database.container, "stop")
      .mockImplementation(async () => {
        endedAtStop = ended;
        const result = await stopContainer();

        stopped = true;

        return result;
      });

    try {
      await Promise.all(
        Array.from({ length: 4 }, () =>
          database.pool.query("SELECT pg_sleep(0.01)"),
        ),
      );
      await database.stop();
      expect(connected).toBe(4);
      expect(endedAtStop).toBe(connected);
      expect(errors).toEqual([]);
    } finally {
      observation.mockRestore();
      if (!stopped) await database.stop();
    }
  });

  it.each(["termination", "crash"] as const)("drops the database clone after a barrier backend %s", async (fault) => {
    const template = await startMainPostgresTestDbTemplate({
      databaseName: "test_support_disconnect_teardown",
    });

    try {
      const database = await template.createDatabase();
      await database.pool.query("CREATE TABLE disconnect_probe (state text)");
      const barrier = await holdDatabaseWrite({
        pool: database.pool,
        caseId: "disconnect-teardown",
        table: "disconnect_probe",
        matches: { state: "blocked" },
      });
      const idleClient = await database.pool.connect();
      const idle = await idleClient.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      idleClient.release();
      const { rows: owners } = await database.pool.query<{ pid: number }>(
        `SELECT pid FROM pg_locks
         WHERE locktype = 'advisory' AND granted AND classid = 5252`,
      );

      expect(owners).toHaveLength(1);
      const ownerPid = String(owners[0].pid);

      if (fault === "crash") {
        const result = await database.container.exec([
          "sh", "-c", 'kill -s KILL "$1"', "sh", ownerPid,
        ]);

        expect(result.exitCode, result.output).toBe(0);
      } else {
        const control = new Client({ connectionString: database.databaseUrl });

        await control.connect();
        try {
          for (const pid of [ownerPid, idle.rows[0].pid]) {
            const terminated = await control.query(
              "SELECT pg_terminate_backend($1, 5000) AS stopped",
              [pid],
            );

            expect(terminated.rows).toEqual([{ stopped: true }]);
          }
        } finally {
          await control.end();
        }
      }

      const failure: unknown = await barrier.close().then(
        () => undefined,
        (error: unknown) => error,
      );
      await database.stop();
      expect(database.pool.totalCount).toBe(0);
      expect(failure instanceof AggregateError ? failure.cause : failure)
        .toMatchObject({ message: expect.stringMatching(/terminating connection|Connection terminated/) });

      const next = await template.createDatabase();

      try {
        expect((await next.pool.query("SELECT 1 AS ready")).rows).toEqual([{ ready: 1 }]);
      } finally {
        await next.stop();
      }
    } finally {
      await template.stop();
    }
  }, 30_000);

  it("closes a released barrier cleanly even if PostgreSQL restarts before teardown", async () => {
    const template = await startMainPostgresTestDbTemplate({
      databaseName: "test_support_released_barrier_crash",
    });

    try {
      const database = await template.createDatabase();

      await database.pool.query("CREATE TABLE released_probe (state text)");
      const barrier = await holdDatabaseWrite({
        pool: database.pool,
        caseId: "released-barrier-crash",
        table: "released_probe",
        matches: { state: "blocked" },
      });
      const write = database.pool.query(
        "INSERT INTO released_probe (state) VALUES ('blocked')",
      );

      await barrier.awaitReached();
      await barrier.release();
      await write;

      const { rows: [victim] } = await database.pool.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );
      const crashed = await database.container.exec([
        "sh", "-c", 'kill -s KILL "$1"', "sh", String(victim.pid),
      ]);

      expect(crashed.exitCode, crashed.output).toBe(0);
      await expect(barrier.close()).resolves.toBeUndefined();
      await database.stop();
      expect(database.pool.totalCount).toBe(0);
    } finally {
      await template.stop();
    }
  }, 60_000);

  it("stops the container when its already-closed pool rejects teardown", async () => {
    const database = await startBarePostgresTestDb({
      databaseName: "test_support_cleanup_failure",
    });

    await database.pool.end();

    try {
      await expect(database.stop()).rejects.toThrow(
        "Called end on pool more than once",
      );

      const freshPool = new Pool({ connectionString: database.databaseUrl });

      try {
        await expect(freshPool.query("SELECT 1")).rejects.toThrow();
      } finally {
        await freshPool.end();
      }
    } finally {
      await database.container.stop();
    }
  });
});
