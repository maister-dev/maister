import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pino from "pino";
import { type ClientBase, type Pool, type PoolConfig } from "pg";
import { getContainerRuntimeClient } from "testcontainers";

import { probeContainerRuntimeDaemon } from "./docker-runtime-probe";
import { PGVECTOR_IMAGE } from "./pg-image";
import {
  INVOCATION_CONTAINER_LABEL,
  InvocationOwnershipError,
  invocationFromEnvironment,
  registerContainerAllocation,
  registerContainer,
} from "./process-invocation";
import {
  migrateTestDatabase,
  migrateTestDatabaseByFile,
} from "./migrate-test-database";

import {
  declareWriterCapability,
  DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY,
  DIRECT_TASK_ASSIGNMENT_WRITER_SETTING,
  PROJECT_AGENT_WORK_HISTORY_WRITER_SETTING,
  PROJECT_AGENT_WORK_HISTORY_WRITER_CAPABILITY,
  PROJECT_AGENT_CONVERSATION_WRITER_SETTING,
  PROJECT_AGENT_CONVERSATION_WRITER_CAPABILITY,
  REMOTE_OPERATIONAL_WRITER_CAPABILITY,
  REMOTE_OPERATIONAL_WRITER_SETTING,
  REMOTE_PROJECT_WRITER_SQL,
  SCRATCH_INPUT_DELIVERY_WRITER_CAPABILITY,
  SCRATCH_INPUT_DELIVERY_WRITER_SETTING,
  AGENT_PREPARATION_WRITER_CAPABILITY,
  TASK_QUALIFICATION_WRITER_SETTING,
  TASK_QUALIFICATION_WRITER_CAPABILITY,
} from "@/lib/db/writer-capability";
import { pgErrorOf } from "@/lib/db/pg-error";
import * as mainSchema from "@/lib/db/schema";
import { closePostgresPool, createPostgresPool } from "@/lib/db/pool-lifecycle";

type PoolObservation = {
  poolId: string;
  connects: number;
  peakClients: number;
  peakCheckedOut: number;
  peakWaiting: number;
};

const observations = new WeakMap<Pool, PoolObservation>();

export async function closeTestPool(pool: Pool): Promise<void> {
  const observation = observations.get(pool);
  let retired = false;

  try {
    await closePostgresPool(pool);
    retired = true;
  } finally {
    if (observation) {
      logger.info(
        {
          phase: "pool-retirement",
          outcome: retired ? "closed" : "failed",
          observationId: process.env.MAISTER_TEST_OBSERVATION_ID,
          invocationId: process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID,
          ...observation,
          remaining: pool.totalCount,
          idle: pool.idleCount,
          waiting: pool.waitingCount,
          heapUsed: process.memoryUsage().heapUsed,
        },
        "PostgreSQL fixture pool retirement observed",
      );
      observations.delete(pool);
    }
  }
}

const MAIN_MIGRATIONS_FOLDER = "./lib/db/migrations";
// Drizzle delimits statements within a migration file with this exact marker
// (it appears both inline after a `;` and on its own line); splitting on it
// mirrors drizzle's own `readMigrationFiles`.
const STATEMENT_BREAKPOINT = "--> statement-breakpoint";

type MigrationJournalEntry = { idx: number; tag: string };

export { PGVECTOR_IMAGE };
export const TEST_DATABASE_DOCKER_MESSAGE =
  "integration/e2e require Docker; build/unit do not";
const postgresStorage = {
  storageKind: "tmpfs",
  storagePath: "/var/lib/postgresql/data",
  storageLimitBytes: 512 * 1024 * 1024,
  maxWalSizeMb: 64,
  minWalSizeMb: 32,
  autovacuumNaptimeSeconds: 1,
} as const;

// Daemon reachability has a short absent-Docker guard. SDK construction also
// resolves the runtime host (DNS), which must not consume that guard after a genuine
// Engine response. Its separate ceiling matches the existing known-Docker lanes.
const dockerProbeTimeoutMs =
  Number(process.env.MAISTER_TEST_DOCKER_PROBE_TIMEOUT_MS) || 3_000;
const dockerClientTimeoutMs = 30_000;
const logger = pino({ name: "test-database" });
const DATABASE_ALLOCATION_LABEL = "maister.test.database-allocation";

function isUnexpectedDisconnect(error: unknown): boolean {
  let current: unknown = error;

  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (
      current instanceof Error &&
      current.message === "Connection terminated unexpectedly"
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }

  return false;
}

// Volume-backed WAL crash recovery on nested Intel VZ can take ~35-45 s.
const POSTGRES_RECOVERY_TIMEOUT_MS = 60_000;

/** Retry only fixture operations that are safe to replay after an ambiguous disconnect. */
export async function retryIdempotentPostgresOperation<T>(
  run: () => Promise<T>,
  context: Readonly<Record<string, string>>,
): Promise<T> {
  const deadline = Date.now() + POSTGRES_RECOVERY_TIMEOUT_MS;

  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const sqlState = pgErrorOf(error)?.code;
      const disconnected = isUnexpectedDisconnect(error);
      const restarting = sqlState === "57P01" || sqlState === "57P03";

      if ((!disconnected && !restarting) || Date.now() >= deadline) throw error;
      logger.warn(
        { ...context, attempt, sqlState: sqlState ?? null, disconnected },
        "retrying idempotent test database operation after disconnect",
      );
      await delay(1_000);
    }
  }
}

export type TestDatabaseLane = "integration" | "e2e";

export type TestDatabaseOptions = {
  databaseName: string;
  lane?: TestDatabaseLane;
  poolMax?: number;
  storage?: "volume";
};

type TestDatabaseClient = NodePgDatabase<Record<string, never>> &
  ReturnType<typeof drizzle<typeof mainSchema>>;

type TestDatabaseResources = {
  container?: StartedPostgreSqlContainer;
  pool?: Pool;
};

export type StartedPostgresTestDb = {
  container: StartedPostgreSqlContainer;
  databaseUrl: string;
  pool: Pool;
  db: TestDatabaseClient;
  stop: () => Promise<void>;
};

export class TestDatabaseDockerUnavailableError extends Error {
  readonly name = "TestDatabaseDockerUnavailableError";

  constructor(
    readonly lane: TestDatabaseLane,
    readonly safeCause: string,
    cause: unknown,
  ) {
    super(`${TEST_DATABASE_DOCKER_MESSAGE}: ${safeCause}`, { cause });
  }
}

function asSafeCause(cause: unknown): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message.replaceAll(
      /postgres(?:ql)?:\/\/[^\s]+/giu,
      "<database-url>",
    );
  }

  return "container runtime is unavailable";
}

export function createTestPool(
  options: PoolConfig,
): ReturnType<typeof createPostgresPool> {
  const pool = createPostgresPool(options);

  if (process.env.MAISTER_TEST_RESOURCE_METRICS === "1") {
    const observation: PoolObservation = {
      poolId: randomUUID(),
      connects: 0,
      peakClients: 0,
      peakCheckedOut: 0,
      peakWaiting: 0,
    };

    observations.set(pool, observation);
    logger.info(
      {
        phase: "pool-created",
        poolId: observation.poolId,
        requestedMax: options.max ?? "default",
        effectiveMax: pool.options.max,
        observationId: process.env.MAISTER_TEST_OBSERVATION_ID,
        invocationId: process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID,
      },
      "PostgreSQL fixture pool created",
    );
    pool.on("connect", () => {
      observation.connects++;
    });
    pool.on("acquire", () => {
      observation.peakClients = Math.max(
        observation.peakClients,
        pool.totalCount,
      );
      observation.peakCheckedOut = Math.max(
        observation.peakCheckedOut,
        pool.totalCount - pool.idleCount,
      );
      observation.peakWaiting = Math.max(
        observation.peakWaiting,
        pool.waitingCount,
      );
    });
  }
  // pg-pool has already removed the idle client when it reports this event.
  pool.on("error", (error: Error) => {
    logger.warn(
      { code: pgErrorOf(error)?.code, safeCause: asSafeCause(error) },
      "idle test database connection lost",
    );
  });

  return pool;
}

function maskedEndpoint(databaseUrl: string): string {
  const endpoint = new URL(databaseUrl);

  return `${endpoint.protocol}//${endpoint.host}${endpoint.pathname}`;
}

function createDockerUnavailableError(
  lane: TestDatabaseLane,
  phase: "docker-probe" | "docker-client-construction" | "container-start",
  startedAt: number,
  cause: unknown,
): TestDatabaseDockerUnavailableError {
  const safeCause = asSafeCause(cause);

  logger.error(
    {
      lane,
      phase,
      durationMs: Date.now() - startedAt,
      safeCause,
    },
    "test database Docker runtime unavailable",
  );

  return new TestDatabaseDockerUnavailableError(lane, safeCause, cause);
}

async function stopTestDatabaseResources(
  resources: TestDatabaseResources,
): Promise<void> {
  const cleanupErrors: unknown[] = [];

  if (resources.pool !== undefined) {
    try {
      await closeTestPool(resources.pool);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }

  if (resources.container !== undefined) {
    try {
      await resources.container.stop();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }

  if (cleanupErrors.length === 1) {
    throw cleanupErrors[0];
  }

  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, "test database cleanup failed");
  }
}

async function throwAfterCleanup(
  lane: TestDatabaseLane,
  operationError: unknown,
  resources: TestDatabaseResources,
): Promise<never> {
  try {
    await stopTestDatabaseResources(resources);
  } catch (cleanupError) {
    logger.error(
      {
        lane,
        phase: "startup-cleanup",
        safeCause: asSafeCause(cleanupError),
      },
      "test database cleanup failed",
    );
    throw new AggregateError(
      [operationError, cleanupError],
      "test database operation and cleanup failed",
    );
  }

  throw operationError;
}

async function removeFailedPostgresAllocation(
  allocationId: string,
): Promise<void> {
  const docker = (await getContainerRuntimeClient()).container.dockerode;
  const list = async (): Promise<string[]> => {
    const containers = await docker.listContainers({
      all: true,
      filters: { label: [`${DATABASE_ALLOCATION_LABEL}=${allocationId}`] },
      abortSignal: AbortSignal.timeout(30_000),
    });

    return containers.map((container) => container.Id);
  };

  for (const id of await list()) {
    if (!/^[a-f0-9]{64}$/u.test(id))
      throw new InvocationOwnershipError(
        "Docker returned an invalid allocation identity",
      );
    try {
      const container = docker.getContainer(id);
      const inspected = await container.inspect({
        abortSignal: AbortSignal.timeout(10_000),
      });

      if (inspected.Config.Labels[DATABASE_ALLOCATION_LABEL] !== allocationId)
        throw new InvocationOwnershipError("database allocation label changed");
      const port = "5432/tcp";

      logger.warn(
        {
          phase: "container-start-inspection",
          allocationId,
          containerId: id,
          state: inspected.State?.Status,
          health: inspected.State?.Health?.Status,
          oomKilled: inspected.State?.OOMKilled,
          requestedBindings: inspected.HostConfig?.PortBindings?.[port]?.length,
          publishedBindings: inspected.NetworkSettings?.Ports?.[port]?.length,
        },
        "inspected failed PostgreSQL allocation before owned removal",
      );
      const removal = {
        force: true,
        v: true,
        abortSignal: AbortSignal.timeout(30_000),
      };

      await container.remove(removal);
      logger.info(
        {
          phase: "container-start-cleanup",
          allocationId,
          containerId: id,
          outcome: "removed",
        },
        "removed failed PostgreSQL allocation",
      );
    } catch (error) {
      if (error instanceof InvocationOwnershipError) throw error;
      if ((await list()).includes(id)) throw error;
      // SDK readiness cleanup or Ryuk may already have removed this exact object.
    }
  }
  if ((await list()).length)
    throw new InvocationOwnershipError(
      "PostgreSQL allocation survived startup cleanup",
    );
}

async function allocatePostgresContainer(
  options: TestDatabaseOptions,
  lane: TestDatabaseLane,
  startedAt: number,
): Promise<StartedPostgreSqlContainer> {
  const invocation = invocationFromEnvironment();
  const allocationId = randomUUID();
  const storage =
    options.storage === "volume"
      ? { ...postgresStorage, storageKind: "volume", storageLimitBytes: null }
      : postgresStorage;

  if (invocation) await registerContainerAllocation(invocation);
  logger.info(
    {
      lane,
      phase: "container-create-start",
      preparationDurationMs: Date.now() - startedAt,
      ...storage,
    },
    "starting owned PostgreSQL container",
  );
  const containerStartedAt = Date.now();

  try {
    const postgres = new PostgreSqlContainer(PGVECTOR_IMAGE);

    if (process.env.MAISTER_TEST_POSTGRES_CORES_DIR) {
      const coreLimit = 512 * 1024 * 1024;

      postgres.withUlimits({ core: { soft: coreLimit, hard: coreLimit } });
    }
    const storageConfigured =
      storage.storageKind === "tmpfs"
        ? postgres.withTmpFs({ [postgresStorage.storagePath]: "rw,size=512m" })
        : postgres;
    const container = await storageConfigured
      .withDatabase(options.databaseName)
      .withUsername("test")
      .withPassword("test")
      // Templates refuse new connections after migration. Probe the server's
      // maintenance database instead, without spawning four probes per second.
      .withHealthCheck({
        test: [
          "CMD",
          "pg_isready",
          "--host",
          "localhost",
          "--username",
          "test",
          "--dbname",
          "postgres",
        ],
        interval: 1_000,
        timeout: 1_000,
        retries: 250,
      })
      .withCommand([
        "postgres",
        "-c",
        `max_wal_size=${postgresStorage.maxWalSizeMb}MB`,
        "-c",
        `min_wal_size=${postgresStorage.minWalSizeMb}MB`,
        "-c",
        `autovacuum_naptime=${postgresStorage.autovacuumNaptimeSeconds}s`,
        // Four browser workers can migrate independent databases in parallel.
        // PostgreSQL shares its relation lock table across the entire cluster.
        ...(lane === "e2e" ? ["-c", "max_locks_per_transaction=256"] : []),
      ])
      .withLabels({
        [DATABASE_ALLOCATION_LABEL]: allocationId,
        ...(process.env.MAISTER_TEST_OBSERVATION_ID
          ? {
              "maister.test.observation":
                process.env.MAISTER_TEST_OBSERVATION_ID,
            }
          : {}),
        ...(invocation ? { [INVOCATION_CONTAINER_LABEL]: invocation.id } : {}),
      })
      .start();
    const containerStartDurationMs = Date.now() - containerStartedAt;

    try {
      if (invocation) await registerContainer(invocation, container.getId());
    } catch (error) {
      await throwAfterCleanup(lane, error, { container });
    }
    logger.info(
      {
        lane,
        phase: "container-start",
        outcome: "passed",
        durationMs: containerStartDurationMs,
        containerId: container.getId(),
        ...storage,
      },
      "started owned PostgreSQL container",
    );

    return container;
  } catch (cause) {
    const operationError = createDockerUnavailableError(
      lane,
      "container-start",
      startedAt,
      cause,
    );

    try {
      await removeFailedPostgresAllocation(allocationId);
    } catch (cleanupError) {
      logger.error(
        {
          lane,
          phase: "container-start-cleanup",
          allocationId,
          safeCause: asSafeCause(cleanupError),
        },
        "failed PostgreSQL allocation cleanup failed",
      );
      throw new AggregateError(
        [operationError, cleanupError],
        "PostgreSQL startup and allocation cleanup failed",
      );
    }
    throw operationError;
  }
}

type RetryableStartFailure = Readonly<{
  reason: "reclaimed_port_binding_timeout" | "missing_image_after_pull";
  maxAttempts: number;
  delayMs: number;
}>;

function retryablePostgresStartFailure(
  error: unknown,
  attempt: number,
): RetryableStartFailure | null {
  if (
    !(error instanceof TestDatabaseDockerUnavailableError) ||
    !(error.cause instanceof Error)
  )
    return null;
  if (
    /^Timed out after \d+ms while waiting for container ports to be bound to the host$/u.test(
      error.cause.message,
    )
  )
    return {
      reason: "reclaimed_port_binding_timeout",
      maxAttempts: 2,
      delayMs: 0,
    };
  // Testcontainers resolves pullImage() on stream "end" without inspecting
  // JSON error frames from Docker Engine, so a transient cold pull failure
  // surfaces at createContainer() as HTTP 404 No such image.
  if (
    /\(HTTP code 404\)/u.test(error.cause.message) &&
    error.cause.message.includes(`No such image: ${PGVECTOR_IMAGE}`)
  )
    return {
      reason: "missing_image_after_pull",
      maxAttempts: 3,
      delayMs: 500 * attempt,
    };

  return null;
}

/** Retry only a proven reclaimed pre-SQL allocation; all other startup failures remain fatal. */
async function startPostgresContainer(
  options: TestDatabaseOptions,
  lane: TestDatabaseLane,
  startedAt: number,
): Promise<StartedPostgreSqlContainer> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await allocatePostgresContainer(options, lane, startedAt);
    } catch (error) {
      const retry = retryablePostgresStartFailure(error, attempt);

      if (!retry || attempt >= retry.maxAttempts) throw error;
      logger.warn(
        {
          lane,
          phase: "container-start-retry",
          attempt,
          maxAttempts: retry.maxAttempts,
          reason: retry.reason,
        },
        "retrying reclaimed PostgreSQL allocation before SQL",
      );
      if (retry.delayMs > 0) await delay(retry.delayMs);
    }
  }
}

export async function assertTestDatabaseDockerRuntime(
  lane: TestDatabaseLane,
): Promise<void> {
  const startedAt = Date.now();
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    timeout = setTimeout(
      () =>
        controller.abort(new Error("container runtime daemon probe timed out")),
      dockerProbeTimeoutMs,
    );
    const evidence = await probeContainerRuntimeDaemon(controller.signal);

    logger.info(
      {
        lane,
        phase: "docker-daemon-contact",
        outcome: "passed",
        durationMs: Date.now() - startedAt,
        ...evidence,
      },
      "test container daemon contacted",
    );
  } catch (cause) {
    throw createDockerUnavailableError(lane, "docker-probe", startedAt, cause);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }

  const constructionStartedAt = Date.now();

  try {
    logger.info(
      { lane, phase: "docker-client-construction", outcome: "started" },
      "constructing test container runtime client",
    );
    const client = await Promise.race([
      getContainerRuntimeClient(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new Error("container runtime client construction timed out"),
            ),
          dockerClientTimeoutMs,
        );
      }),
    ]);

    logger.info(
      {
        lane,
        phase: "docker-client-construction",
        outcome: "passed",
        durationMs: Date.now() - constructionStartedAt,
        serverVersion: client.info.containerRuntime.serverVersion,
      },
      "test container runtime client ready",
    );
  } catch (cause) {
    throw createDockerUnavailableError(
      lane,
      "docker-client-construction",
      constructionStartedAt,
      cause,
    );
  } finally {
    if (timeout !== undefined) {
      clearTimeout(timeout);
    }
  }
}

export async function startBarePostgresTestDb(
  options: TestDatabaseOptions,
): Promise<StartedPostgresTestDb> {
  const lane = options.lane ?? "integration";
  const startedAt = Date.now();

  await assertTestDatabaseDockerRuntime(lane);

  let container: StartedPostgreSqlContainer | undefined;
  let pool: Pool | undefined;

  try {
    const startedContainer = await startPostgresContainer(
      options,
      lane,
      startedAt,
    );

    container = startedContainer;
    const databaseUrl = startedContainer.getConnectionUri();
    const startedPool = createTestPool({
      connectionString: databaseUrl,
      max: options.poolMax,
    });

    pool = startedPool;
    const db = Object.assign(
      drizzle(startedPool),
      drizzle(startedPool, { schema: mainSchema }),
    );

    logger.info(
      {
        lane,
        lineage: "bare",
        phase: "ready",
        poolId: observations.get(startedPool)?.poolId,
        durationMs: Date.now() - startedAt,
        containerId: startedContainer.getId(),
        endpoint: maskedEndpoint(databaseUrl),
      },
      "started bare test database",
    );

    return {
      container: startedContainer,
      databaseUrl,
      pool: startedPool,
      db,
      stop: async () => {
        const stopStartedAt = Date.now();

        try {
          await stopTestDatabaseResources({
            container: startedContainer,
            pool: startedPool,
          });
        } catch (error) {
          logger.error(
            {
              lane,
              phase: "stop",
              durationMs: Date.now() - stopStartedAt,
              containerId: startedContainer.getId(),
              endpoint: maskedEndpoint(databaseUrl),
              safeCause: asSafeCause(error),
            },
            "test database cleanup failed",
          );
          throw error;
        }
        logger.info(
          {
            lane,
            phase: "stop",
            durationMs: Date.now() - stopStartedAt,
            containerId: startedContainer.getId(),
            endpoint: maskedEndpoint(databaseUrl),
          },
          "stopped test database",
        );
      },
    };
  } catch (error) {
    return throwAfterCleanup(lane, error, { container, pool });
  }
}

export async function startMainPostgresTestDb(
  options: TestDatabaseOptions,
): Promise<StartedPostgresTestDb> {
  const database = await startBarePostgresTestDb(options);

  database.pool.options.onConnect = declareFixtureWriter;
  const startedAt = performance.now();

  try {
    const main = await migrateTestDatabaseByFile(database.pool, {
      migrationsFolder: MAIN_MIGRATIONS_FOLDER,
    });

    logger.info(
      {
        lane: options.lane ?? "integration",
        lineage: "main",
        phase: "migrate",
        main,
        durationMs: performance.now() - startedAt,
        endpoint: maskedEndpoint(database.databaseUrl),
      },
      "applied main test database migrations",
    );

    return database;
  } catch (error) {
    return throwAfterCleanup(options.lane ?? "integration", error, database);
  }
}

async function declareFixtureWriter(client: ClientBase): Promise<void> {
  await client.query(
    `SET ${TASK_QUALIFICATION_WRITER_SETTING}='${TASK_QUALIFICATION_WRITER_CAPABILITY}'; SET maister.agent_preparation_writer='${AGENT_PREPARATION_WRITER_CAPABILITY}'; SET maister.task_launch_writer='v3'; SET ${SCRATCH_INPUT_DELIVERY_WRITER_SETTING}='${SCRATCH_INPUT_DELIVERY_WRITER_CAPABILITY}'; ${REMOTE_PROJECT_WRITER_SQL}; SET ${REMOTE_OPERATIONAL_WRITER_SETTING}='${REMOTE_OPERATIONAL_WRITER_CAPABILITY}'; SET ${DIRECT_TASK_ASSIGNMENT_WRITER_SETTING}='${DIRECT_TASK_ASSIGNMENT_WRITER_CAPABILITY}'; SET ${PROJECT_AGENT_WORK_HISTORY_WRITER_SETTING}='${PROJECT_AGENT_WORK_HISTORY_WRITER_CAPABILITY}'; SET ${PROJECT_AGENT_CONVERSATION_WRITER_SETTING}='${PROJECT_AGENT_CONVERSATION_WRITER_CAPABILITY}'`,
  );
}

async function readMainMigrationStatements(tag: string): Promise<string[]> {
  const contents = await readFile(
    join(MAIN_MIGRATIONS_FOLDER, `${tag}.sql`),
    "utf8",
  );

  return contents
    .split(STATEMENT_BREAKPOINT)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** Declare the single existing fixture connection and future pool connections. */
export async function declareCurrentTestDatabaseWriter(
  database: Pick<StartedPostgresTestDb, "pool">,
): Promise<void> {
  if (
    database.pool.waitingCount !== 0 ||
    database.pool.totalCount > 1 ||
    database.pool.idleCount !== database.pool.totalCount
  )
    throw new Error(
      "Initialize fixture writer capabilities before concurrent pool use",
    );

  const {
    rows: [capabilities],
  } = await database.pool.query<{ continuationEpisodes: boolean }>(
    "SELECT to_regclass('public.agent_continuation_episodes') IS NOT NULL AS \"continuationEpisodes\"",
  );
  const declare = async (client: Pick<ClientBase, "query">): Promise<void> => {
    await declareWriterCapability(client);
    if (!capabilities.continuationEpisodes)
      await client.query("SET maister.agent_preparation_writer='v1'");
  };

  database.pool.options.onConnect = declare;
  await declare(database.pool);
}

// Preserve transaction-scoped locks and temporary tables across breakpoints.
// A caller inside another transaction gets a savepoint.
export async function applyMainMigration(
  db: NodePgDatabase,
  tag: string,
): Promise<void> {
  const statements = await readMainMigrationStatements(tag);

  await db.transaction(async (tx) => {
    for (const statement of statements) await tx.execute(sql.raw(statement));
  });
}

// Like `startMainPostgresTestDb`, but stops after `targetTag` instead of running
// the whole lineage. Migrations are read from the journal and applied in order
// up to and including the target — letting a test exercise schema objects that a
// later migration drops (e.g. the legacy `experiments` tables removed at 0119).
export async function startMainPostgresTestDbUpTo(
  options: TestDatabaseOptions,
  targetTag: string,
): Promise<StartedPostgresTestDb> {
  const database = await startBarePostgresTestDb(options);
  const startedAt = performance.now();

  try {
    const journal = JSON.parse(
      await readFile(
        join(MAIN_MIGRATIONS_FOLDER, "meta", "_journal.json"),
        "utf8",
      ),
    ) as { entries: MigrationJournalEntry[] };
    const targetIndex = journal.entries.findIndex(
      (entry) => entry.tag === targetTag,
    );

    if (targetIndex === -1) {
      throw new Error(
        `startMainPostgresTestDbUpTo: unknown target migration tag "${targetTag}"`,
      );
    }

    const tags = journal.entries
      .slice(0, targetIndex + 1)
      .map((entry) => entry.tag);
    // Apply the whole selected lineage on ONE connection inside ONE
    // transaction, exactly as drizzle's migrator does. Some migrations create
    // `ON COMMIT DROP` temp tables referenced across statement breakpoints
    // (e.g. 0094), which a per-statement pool round-robin would not preserve.
    const client = await database.pool.connect();

    try {
      await client.query("BEGIN");
      for (const tag of tags) {
        for (const statement of await readMainMigrationStatements(tag)) {
          await client.query(statement);
        }
      }
      await client.query("COMMIT");
    } catch (migrationError) {
      await client.query("ROLLBACK");
      throw migrationError;
    } finally {
      client.release();
    }

    logger.info(
      {
        lane: options.lane ?? "integration",
        lineage: "main-partial",
        phase: "migrate",
        durationMs: performance.now() - startedAt,
        targetTag,
        applied: targetIndex + 1,
        endpoint: maskedEndpoint(database.databaseUrl),
      },
      "applied partial main test database migrations",
    );

    return database;
  } catch (error) {
    return throwAfterCleanup(options.lane ?? "integration", error, database);
  }
}

export async function startMainAndBrainPostgresTestDb(
  options: TestDatabaseOptions,
  schemaDirectory = "./lib/db",
): Promise<StartedPostgresTestDb> {
  const database = await startBarePostgresTestDb(options);
  const startedAt = performance.now();

  try {
    await declareCurrentTestDatabaseWriter(database);
    const main = await migrateTestDatabase(database.pool, {
      migrationsFolder: join(schemaDirectory, "migrations"),
    });
    const brain = await migrateTestDatabase(database.pool, {
      migrationsFolder: join(schemaDirectory, "brain-migrations"),
      migrationsTable: "__drizzle_brain_migrations",
    });

    await declareCurrentTestDatabaseWriter(database);
    logger.info(
      {
        lane: options.lane ?? "integration",
        lineage: "main+brain",
        phase: "migrate",
        durationMs: performance.now() - startedAt,
        main,
        brain,
        endpoint: maskedEndpoint(database.databaseUrl),
      },
      "applied Brain test database migrations",
    );

    return database;
  } catch (error) {
    return throwAfterCleanup(options.lane ?? "integration", error, database);
  }
}

export type SharedPostgresTestDbTemplateDescriptor = Readonly<{
  containerId: string;
  databaseUrl: string;
  templateName: string;
}>;

export type PostgresTestDbTemplate = {
  readonly descriptor: SharedPostgresTestDbTemplateDescriptor;
  createDatabase(): Promise<StartedPostgresTestDb>;
  stop(): Promise<void>;
};

/** One immutable migrated database; each case owns a fresh writable clone. */
export async function startMainAndBrainPostgresTestDbTemplate(
  options: TestDatabaseOptions,
): Promise<PostgresTestDbTemplate> {
  return startPostgresTestDbTemplate(options, startMainAndBrainPostgresTestDb);
}

/** Freeze a fully installed catalog before any case can mutate its grants or runs. */
export async function startSeededMainAndBrainTemplate(
  options: TestDatabaseOptions,
  seed: (database: StartedPostgresTestDb) => Promise<void>,
): Promise<PostgresTestDbTemplate> {
  return startPostgresTestDbTemplate(options, async (settings) => {
    const database = await startMainAndBrainPostgresTestDb(settings);

    try {
      await seed(database);

      return database;
    } catch (error) {
      return throwAfterCleanup(settings.lane ?? "integration", error, database);
    }
  });
}

export async function startMainPostgresTestDbTemplate(
  options: TestDatabaseOptions,
): Promise<PostgresTestDbTemplate> {
  return startPostgresTestDbTemplate(options, startMainPostgresTestDb);
}

async function runTemplateDdl(pool: Pool, statement: string): Promise<void> {
  const deadline = Date.now() + POSTGRES_RECOVERY_TIMEOUT_MS;

  for (let attempt = 1; ; attempt += 1) {
    try {
      await pool.query(statement);

      return;
    } catch (error) {
      // 57P03 is a PostgreSQL startup refusal. The DDL was never accepted.
      if (pgErrorOf(error)?.code !== "57P03" || Date.now() >= deadline)
        throw error;
      logger.warn(
        { sqlState: "57P03", attempt, statement },
        "PostgreSQL is recovering; retrying test database lifecycle operation",
      );
      await delay(1_000);
    }
  }
}

/** Connect to a frozen template container owned by an enclosing Vitest globalSetup. */
export async function connectSharedPostgresTestDbTemplate(
  descriptor: SharedPostgresTestDbTemplateDescriptor,
  options: Readonly<{ lane?: TestDatabaseLane; poolMax?: number }> = {},
): Promise<PostgresTestDbTemplate> {
  const lane = options.lane ?? "integration";
  const adminUrl = new URL(descriptor.databaseUrl);

  adminUrl.pathname = "/postgres";
  const controlPool = createTestPool({
    connectionString: adminUrl.href,
    max: 1,
  });

  try {
    const {
      rows: [row],
    } = await controlPool.query<{ allowConnections: boolean }>(
      'SELECT datallowconn AS "allowConnections" FROM pg_database WHERE datname = $1',
      [descriptor.templateName],
    );

    if (!row || row.allowConnections) {
      throw new Error(
        `shared test database template "${descriptor.templateName}" is not frozen`,
      );
    }
  } catch (error) {
    await closeTestPool(controlPool);
    throw error;
  }

  const container = {
    getId: () => descriptor.containerId,
  } as StartedPostgreSqlContainer;

  return createTemplateAllocator({
    descriptor,
    container,
    controlPool,
    lane,
    poolMax: options.poolMax,
    stopContainer: false,
  });
}

async function startPostgresTestDbTemplate(
  options: TestDatabaseOptions,
  start: (options: TestDatabaseOptions) => Promise<StartedPostgresTestDb>,
): Promise<PostgresTestDbTemplate> {
  const template = await start(options);
  const lane = options.lane ?? "integration";
  const rawTemplateName = template.container.getDatabase();
  const templateName = quoteDatabaseIdentifier(rawTemplateName);
  const adminUrl = new URL(template.databaseUrl);

  adminUrl.pathname = "/postgres";
  let admin: Pool | undefined;

  try {
    await closeTestPool(template.pool);
    admin = createTestPool({ connectionString: adminUrl.href, max: 1 });
    await admin.query(`ALTER DATABASE ${templateName} ALLOW_CONNECTIONS false`);
  } catch (error) {
    return throwAfterCleanup(lane, error, {
      container: template.container,
      pool: admin,
    });
  }

  return createTemplateAllocator({
    descriptor: {
      containerId: template.container.getId(),
      databaseUrl: template.databaseUrl,
      templateName: rawTemplateName,
    },
    container: template.container,
    controlPool: admin,
    lane,
    poolMax: options.poolMax,
    stopContainer: true,
  });
}

function createTemplateAllocator(params: {
  descriptor: SharedPostgresTestDbTemplateDescriptor;
  container: StartedPostgreSqlContainer;
  controlPool: Pool;
  lane: TestDatabaseLane;
  poolMax?: number;
  stopContainer: boolean;
}): PostgresTestDbTemplate {
  const { descriptor, container, controlPool, lane, poolMax, stopContainer } =
    params;
  const templateName = quoteDatabaseIdentifier(descriptor.templateName);
  const activeCases = new Map<string, () => Promise<void>>();
  const allocations = new Set<Promise<StartedPostgresTestDb>>();
  let stopping: Promise<void> | undefined;

  async function allocateDatabase(): Promise<StartedPostgresTestDb> {
    const startedAt = Date.now();
    const databaseName = `case_${randomUUID().replaceAll("-", "")}`;
    const identifier = quoteDatabaseIdentifier(databaseName);
    const databaseUrl = new URL(descriptor.databaseUrl);

    databaseUrl.pathname = `/${databaseName}`;
    await runTemplateDdl(
      controlPool,
      `CREATE DATABASE ${identifier} TEMPLATE ${templateName}`,
    );
    if (stopping) {
      await runTemplateDdl(controlPool, `DROP DATABASE ${identifier}`);
      throw new Error(
        "test database allocation interrupted by template shutdown",
      );
    }
    const pool = createTestPool({
      connectionString: databaseUrl.href,
      max: poolMax,
      onConnect: declareFixtureWriter,
    });
    const db = Object.assign(
      drizzle(pool),
      drizzle(pool, { schema: mainSchema }),
    );
    let closing: Promise<void> | undefined;
    const stop = (): Promise<void> => {
      closing ??= (async () => {
        const errors: unknown[] = [];
        const stopStartedAt = performance.now();

        try {
          await closeTestPool(pool);
        } catch (error) {
          errors.push(error);
        }
        try {
          // Refuse live application connections: teardown must stop clients first.
          await runTemplateDdl(controlPool, `DROP DATABASE ${identifier}`);
          activeCases.delete(databaseName);
        } catch (error) {
          errors.push(error);
        }
        const receipt = {
          lane,
          phase: "clone-stop",
          databaseName,
          containerId: descriptor.containerId,
          durationMs: performance.now() - stopStartedAt,
          errorCount: errors.length,
          dropped: !activeCases.has(databaseName),
        };

        if (errors.length) {
          const message = "test database clone cleanup failed";

          logger.error({ ...receipt, outcome: "failed" }, message);
          throw new AggregateError(errors, message);
        }
        logger.info(
          { ...receipt, outcome: "passed" },
          "dropped test database clone",
        );
      })();

      return closing;
    };

    activeCases.set(databaseName, stop);
    logger.info(
      {
        lane,
        phase: "clone-ready",
        poolId: observations.get(pool)?.poolId,
        controlPoolId: observations.get(controlPool)?.poolId,
        databaseName,
        containerId: descriptor.containerId,
        durationMs: Date.now() - startedAt,
      },
      "cloned migrated test database",
    );

    return {
      container,
      databaseUrl: databaseUrl.href,
      pool,
      db,
      stop,
    };
  }

  return {
    descriptor,
    createDatabase(): Promise<StartedPostgresTestDb> {
      if (stopping)
        return Promise.reject(new Error("test database template is stopping"));
      const allocation = allocateDatabase();

      allocations.add(allocation);
      // Observe settlement without hiding the error from the caller.
      void allocation.then(
        () => allocations.delete(allocation),
        () => allocations.delete(allocation),
      );

      return allocation;
    },
    stop(): Promise<void> {
      stopping ??= (async () => {
        const errors: unknown[] = [];
        const stopStartedAt = performance.now();
        const pending = await Promise.allSettled([...allocations]);

        for (const result of pending) {
          if (result.status === "rejected") errors.push(result.reason);
        }
        if (activeCases.size) {
          errors.push(
            new Error(
              `test database template has unclosed cases: ${[...activeCases.keys()].join(", ")}`,
            ),
          );
        }
        for (const close of activeCases.values()) {
          try {
            await close();
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          if (stopContainer) {
            await stopTestDatabaseResources({
              pool: controlPool,
              container,
            });
          } else {
            await closeTestPool(controlPool);
          }
        } catch (error) {
          errors.push(error);
        }
        const receipt = {
          lane,
          phase: "template-stop",
          durationMs: performance.now() - stopStartedAt,
          containerId: descriptor.containerId,
          errorCount: errors.length,
        };

        if (errors.length) {
          const message = "test database template cleanup failed";

          logger.error({ ...receipt, outcome: "failed" }, message);
          throw new AggregateError(errors, message);
        }
        logger.info(
          { ...receipt, outcome: "passed" },
          "stopped test database template",
        );
      })();

      return stopping;
    },
  };
}

function quoteDatabaseIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
