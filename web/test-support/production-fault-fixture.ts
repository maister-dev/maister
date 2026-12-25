import type { TestContext } from "vitest";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { DatabaseFaultBarrier } from "./fault-barriers";
import type { RealSupervisor, RealSupervisorOptions } from "./real-supervisor";
import type { RealWeb } from "./real-web";
import type { StartedPostgresTestDb } from "./pg-container";
import type { SupervisorFaultProxy } from "./supervisor-fault-proxy";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import pino from "pino";
import { getContainerRuntimeClient } from "testcontainers";

import {
  seedAdmin,
  seedPlatformRunner,
  seedProjectRepo,
  WORKER_ADMIN,
} from "./durable-workers-seed";
import { seedFlowTask } from "./durable-flow-task";
import { startMainAndBrainPostgresTestDbTemplate } from "./pg-container";
import { startRealSupervisor } from "./real-supervisor";
import { signInWithCredentials, startRealWeb } from "./real-web";
import { startSupervisorFaultProxy } from "./supervisor-fault-proxy";
import { mkdtempReal } from "./worktree-test-root";
import { holdDatabaseWrite } from "./fault-barriers";
import { launchFlowThroughHttp } from "./launch-flow-through-http";

import { readLaunchResult } from "@/e2e/_seed/launch-stream";

const log = pino({ name: "production-fault-fixture" });
const POSTGRES_LOG_LIMIT_BYTES = 64 * 1024;
const execFileAsync = promisify(execFile);

type PostgresFaultDiagnostics = {
  containerId: string;
  databaseName: string;
  capturedAt: string;
  state: {
    status: string;
    running: boolean;
    restarting: boolean;
    oomKilled: boolean;
    dead: boolean;
    exitCode: number;
    error: string;
    startedAt: string;
    finishedAt: string;
  };
  restartCount: number;
  logBytes: number;
  logTruncated: boolean;
  logTail: string;
};

function postgresLogTail(bytes: Buffer): {
  logBytes: number;
  logTruncated: boolean;
  logTail: string;
} {
  let offset = 0;
  let logBytes = 0;
  let retained = Buffer.alloc(0);

  while (offset < bytes.length) {
    if (
      bytes.length - offset < 8 ||
      (bytes[offset] !== 1 && bytes[offset] !== 2) ||
      bytes[offset + 1] !== 0 ||
      bytes[offset + 2] !== 0 ||
      bytes[offset + 3] !== 0
    )
      throw new Error("PostgreSQL Docker log snapshot has an invalid frame");
    const length = bytes.readUInt32BE(offset + 4);
    const end = offset + 8 + length;

    if (end > bytes.length)
      throw new Error("PostgreSQL Docker log snapshot has an incomplete frame");
    logBytes += length;
    const payload = bytes.subarray(
      Math.max(offset + 8, end - POSTGRES_LOG_LIMIT_BYTES),
      end,
    );
    const combined = Buffer.concat([
      new Uint8Array(retained),
      new Uint8Array(payload),
    ]);

    retained = combined.subarray(
      Math.max(0, combined.length - POSTGRES_LOG_LIMIT_BYTES),
    );
    offset = end;
  }

  return {
    logBytes,
    logTruncated: logBytes > retained.length,
    logTail: retained.toString("utf8"),
  };
}

export function postgresCrashPid(logTail: string): string | undefined {
  return [
    ...logTail.matchAll(
      /server process \(PID (\d+)\) was terminated by signal (?:4|6|7|11)\b/gu,
    ),
  ].at(-1)?.[1];
}

async function preservePostgresCrashCore(
  containerId: string,
  imageId: string,
  logTail: string,
): Promise<void> {
  const directory = process.env.MAISTER_TEST_POSTGRES_CORES_DIR;
  const pid = postgresCrashPid(logTail);

  if (!directory || !pid) return;
  const destination = path.join(directory, `${containerId}-${pid}`);

  try {
    // The postmaster logs the signal after reaping the backend and its core.
    // Compress inside the guest before transferring the dump across the VM.
    const { stdout } = await execFileAsync("docker", [
      "exec",
      containerId,
      "gzip",
      "-1c",
      `/var/lib/postgresql/data/postgres.core.${pid}`,
    ], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 20_000 });
    await writeFile(`${destination}.part`, stdout, { mode: 0o600 });
    await writeFile(`${destination}.image`, `${imageId}\n`, { mode: 0o600 });
    await rename(`${destination}.part`, `${destination}.core.gz`);
    log.info({ containerId, imageId, pid, compressedBytes: stdout.length }, "preserved PostgreSQL crash core for local symbolization");
  } catch (error) {
    const failure = error instanceof Error ? error : undefined;

    // Child-process errors can contain the captured binary in stdout.
    log.warn({
      containerId,
      imageId,
      pid,
      errorType: failure?.name,
      code: failure && "code" in failure ? failure.code : undefined,
      killed: failure && "killed" in failure ? failure.killed : undefined,
      signal: failure && "signal" in failure ? failure.signal : undefined,
    }, "PostgreSQL crash core capture failed");
  }
}

export async function postgresDiagnostics(
  database: StartedPostgresTestDb,
): Promise<ReturnType<typeof boundedPostgresDiagnostics>> {
  const containerId = database.container.getId();
  const runtime = await getContainerRuntimeClient();
  const container = runtime.container.getById(containerId);
  const abortSignal = AbortSignal.timeout(3_000);
  const [inspection, bytes] = await Promise.all([
    container.inspect({ abortSignal }),
    container.logs({
      follow: false,
      stdout: true,
      stderr: true,
      tail: 200,
      timestamps: true,
      abortSignal,
    }),
  ]);

  if (inspection.Id !== containerId)
    throw new Error("PostgreSQL diagnostic container identity differs");

  const snapshot = postgresLogTail(bytes);

  await preservePostgresCrashCore(containerId, inspection.Image, snapshot.logTail);

  return boundedPostgresDiagnostics({
    containerId,
    databaseName: decodeURIComponent(
      new URL(database.databaseUrl).pathname.slice(1),
    ),
    capturedAt: new Date().toISOString(),
    state: {
      status: inspection.State.Status,
      running: inspection.State.Running,
      restarting: inspection.State.Restarting,
      oomKilled: inspection.State.OOMKilled,
      dead: inspection.State.Dead,
      exitCode: inspection.State.ExitCode,
      error: inspection.State.Error,
      startedAt: inspection.State.StartedAt,
      finishedAt: inspection.State.FinishedAt,
    },
    restartCount: inspection.RestartCount,
    ...snapshot,
  });
}

/** Capture the live container before another worker case or suite teardown. */
export function retainWorkerPostgresDiagnostics(
  { onTestFailed, task }: TestContext,
  database: StartedPostgresTestDb,
  logs: string,
): void {
  onTestFailed(async () => {
    const diagnostics = await postgresDiagnostics(database);

    await writeFile(
      path.join(logs, `durable-workers-postgres-${task.id}.json`),
      JSON.stringify({ test: task.name, ...diagnostics }, null, 2),
      { mode: 0o600 },
    );
  }, 30_000);
}

const FIXTURE_LOG_BYTES = 16 * 1024;

type FaultLog = Readonly<{ tail: string; truncated: boolean }>;

function boundedLog(value: string, limit: number): FaultLog {
  // Limit serialized bytes including escapes and avoid splitting surrogate pairs.
  if (
    value.length <= limit &&
    Buffer.byteLength(JSON.stringify(value)) <= limit
  )
    return { tail: value, truncated: false };

  const points = Array.from(value.slice(-limit));
  let start = points.length;
  let remaining = limit - 2;

  while (start > 0) {
    const bytes = Buffer.byteLength(JSON.stringify(points[start - 1])) - 2;

    if (bytes > remaining) break;
    remaining -= bytes;
    start -= 1;
  }

  return { tail: points.slice(start).join(""), truncated: true };
}

export function boundedPostgresDiagnostics(
  input: PostgresFaultDiagnostics,
): PostgresFaultDiagnostics & { metadataTruncated: boolean } {
  const containerId = boundedLog(input.containerId, 256);
  const databaseName = boundedLog(input.databaseName, 256);
  const status = boundedLog(input.state.status, 256);
  const startedAt = boundedLog(input.state.startedAt, 256);
  const finishedAt = boundedLog(input.state.finishedAt, 256);
  const error = boundedLog(input.state.error, 1536);
  const log = boundedLog(input.logTail, POSTGRES_LOG_LIMIT_BYTES);

  return {
    ...input,
    containerId: containerId.tail,
    databaseName: databaseName.tail,
    state: {
      ...input.state,
      status: status.tail,
      startedAt: startedAt.tail,
      finishedAt: finishedAt.tail,
      error: error.tail,
    },
    metadataTruncated: [
      containerId,
      databaseName,
      status,
      startedAt,
      finishedAt,
      error,
    ].some((field) => field.truncated),
    logTail: log.tail,
    logTruncated: input.logTruncated || log.truncated,
  };
}

export function boundedFaultLogs(
  web: string,
  supervisor: string,
  postgres: string,
): Readonly<{ web: FaultLog; supervisor: FaultLog; postgres: FaultLog }> {
  return {
    web: boundedLog(web, FIXTURE_LOG_BYTES),
    supervisor: boundedLog(supervisor, FIXTURE_LOG_BYTES),
    postgres: boundedLog(postgres, POSTGRES_LOG_LIMIT_BYTES),
  };
}

type FaultDiagnostics = Readonly<{
  web: string;
  webTruncated: boolean;
  supervisor: string;
  supervisorTruncated: boolean;
  postgres: ReturnType<typeof boundedPostgresDiagnostics>;
}>;

export type ProductionFaultFixture = {
  database: StartedPostgresTestDb;
  proxy: SupervisorFaultProxy;
  root: string;
  projectId: string;
  adapterLog: string;
  cookie: string;
  readonly supervisor: RealSupervisor;
  readonly web: RealWeb;
  api(route: string, init?: RequestInit): Promise<Response>;
  requestSweep(): Promise<Response>;
  dispatchDomainEvents(): Promise<Response>;
  restartWeb(): Promise<RealWeb>;
  restartSupervisor(
    overrides?: Partial<RealSupervisorOptions>,
  ): Promise<RealSupervisor>;
  holdWrite(
    input: Omit<Parameters<typeof holdDatabaseWrite>[0], "pool">,
  ): Promise<DatabaseFaultBarrier>;
  launchScratch(prompt?: string): Promise<string>;
  launchFlow(manifest?: FlowYamlV1): Promise<string>;
  tails(): Promise<FaultDiagnostics>;
  close(): Promise<void>;
};

type ProductionFaultOptions = {
  fixture?: string;
  fixtureArgs?: string[];
  fixtureEnv?: Record<string, string>;
  webEnvironment?: Record<string, string>;
};

export type ProductionFaultSuite = {
  startFixture(
    options?: ProductionFaultOptions,
  ): Promise<ProductionFaultFixture>;
  stop(): Promise<void>;
};

/** Migrate once per suite; every stack receives its own unseeded database. */
export async function startProductionFaultSuite(): Promise<ProductionFaultSuite> {
  const storage = process.env.MAISTER_TEST_PRODUCTION_DB_STORAGE;
  if (storage !== undefined && storage !== "tmpfs" && storage !== "volume")
    throw new Error("MAISTER_TEST_PRODUCTION_DB_STORAGE must be tmpfs or volume");
  const template = await startMainAndBrainPostgresTestDbTemplate({
    databaseName: "s52_faults",
    // Successive full-schema clones and their WAL share the suite container.
    storage: storage === "tmpfs" ? undefined : "volume",
  });

  return {
    startFixture: async (options = {}) =>
      startProductionFaultFixture(await template.createDatabase(), options),
    stop: () => template.stop(),
  };
}

/** One disposable production stack. Only HTTP drives domain transitions. */
async function startProductionFaultFixture(
  database: StartedPostgresTestDb,
  options: ProductionFaultOptions,
): Promise<ProductionFaultFixture> {
  let supervisor: RealSupervisor | undefined;
  let proxy: SupervisorFaultProxy | undefined;
  let web: RealWeb | undefined;
  const barriers: DatabaseFaultBarrier[] = [];

  const restarting = new Map<
    "Web" | "Supervisor",
    Promise<RealWeb | RealSupervisor>
  >();
  let closing: Promise<void> | undefined;

  async function restart<T extends RealWeb | RealSupervisor>(
    role: "Web" | "Supervisor",
    replace: () => Promise<T>,
  ): Promise<T> {
    if (closing) throw new Error(role + " restart after fixture cleanup began");
    if (restarting.has(role))
      throw new Error(role + " restart already in progress");
    const pending = replace();

    restarting.set(role, pending);
    try {
      const handle = await pending;

      if (closing)
        throw new Error(role + " restart interrupted by fixture cleanup");

      return handle;
    } finally {
      restarting.delete(role);
    }
  }

  function close(): Promise<void> {
    closing ??= release();

    return closing;
  }

  async function release(): Promise<void> {
    const errors: unknown[] = [];

    // Vitest can start teardown while a replacement is still proving readiness.
    // Join its publication before stopping clients and dropping the clone.
    for (const result of await Promise.allSettled(restarting.values())) {
      if (result.status === "rejected") errors.push(result.reason);
    }

    const actions: { stage: string; close: () => Promise<void> | undefined }[] =
      [
        { stage: "web", close: () => web?.stop() },
        ...barriers.map((barrier, index) => ({
          stage: `database-barrier-${index}`,
          close: () => barrier.close(),
        })),
        { stage: "proxy", close: () => proxy?.close() },
        { stage: "supervisor", close: () => supervisor?.stop() },
        { stage: "database", close: () => database.stop() },
      ];

    for (const action of actions) {
      try {
        await action.close();
      } catch (error) {
        log.error(
          {
            err: error,
            stage: action.stage,
            caseName: process.env.MAISTER_TEST_CASE_NAME,
          },
          "production fault fixture cleanup failed",
        );
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(
        errors,
        "production fault fixture cleanup failed",
      );
  }
  try {
    const root = await mkdtempReal("s52-fault-");
    const adapterLog = path.join(root, "adapter-invocations.ndjson");
    const cronToken = randomUUID();
    const worktreesRoot = path.join(root, "worktrees");

    await mkdir(worktreesRoot);
    supervisor = await startRealSupervisor({
      runtimeRoot: path.join(root, "host"),
      workspaceRoots: [root, worktreesRoot],
      fixture: options.fixture,
      fixtureArgs: options.fixture
        ? options.fixtureArgs
        : [
            "--hang",
            "--supports-resume",
            "--invocation-log",
            adapterLog,
            ...(options.fixtureArgs ?? []),
          ],
      env: options.fixtureEnv,
    });
    proxy = await startSupervisorFaultProxy(supervisor.url);
    await seedAdmin(database.db);
    await seedPlatformRunner(database.db);
    const { projectId } = await seedProjectRepo(database.db, root);

    await database.pool
      .query(`CREATE TABLE s52_application_audit(command_id text, owner text, old_applied timestamptz);
      CREATE FUNCTION s52_audit_apply() RETURNS trigger LANGUAGE plpgsql AS $audit$
      BEGIN IF NEW.completion_applied_at IS NOT NULL AND NEW.completion_applied_at IS DISTINCT FROM OLD.completion_applied_at THEN
        INSERT INTO s52_application_audit VALUES(NEW.id, OLD.application_claim_owner, OLD.completion_applied_at);
      END IF; RETURN NEW; END $audit$;
      CREATE TRIGGER s52_audit_apply AFTER UPDATE ON execution_commands FOR EACH ROW EXECUTE FUNCTION s52_audit_apply()`);
    web = await startRealWeb({
      databaseUrl: database.databaseUrl,
      supervisorUrl: proxy.url,
      runtimeRoot: path.join(root, "web"),
      worktreesRoot,
      env: {
        // Partition and restart scenarios do not depend on a public Git remote.
        MAISTER_DEFAULT_PACKAGE_SOURCES: "",
        ...options.webEnvironment,
        MAISTER_CRON_TOKEN: cronToken,
      },
    });
    const cookie = await signInWithCredentials(web.url, WORKER_ADMIN);
    const api = (route: string, init: RequestInit = {}): Promise<Response> => {
      const headers = new Headers(init.headers);

      if (!headers.has("origin")) headers.set("origin", new URL(web!.url).origin);
      headers.set("cookie", cookie);

      return fetch(`${web!.url}${route}`, { ...init, headers });
    };

    return {
      database,
      proxy,
      root,
      projectId,
      adapterLog,
      cookie,
      get supervisor(): RealSupervisor {
        return supervisor!;
      },
      get web(): RealWeb {
        return web!;
      },
      api,
      requestSweep(): Promise<Response> {
        return api("/api/cron/gc", {
          method: "POST",
          headers: { "X-Maister-Cron-Token": cronToken },
        });
      },
      dispatchDomainEvents(): Promise<Response> {
        return api("/api/cron/tick?jobKind=domain_event_dispatch", {
          method: "POST",
          headers: { "X-Maister-Cron-Token": cronToken },
        });
      },
      restartWeb: () =>
        restart("Web", async () => {
          web = await web!.restart();

          return web;
        }),
      restartSupervisor: (overrides) =>
        restart("Supervisor", async () => {
          supervisor = await supervisor!.restart(overrides);

          return supervisor;
        }),
      async holdWrite(
        input: Omit<Parameters<typeof holdDatabaseWrite>[0], "pool">,
      ): Promise<DatabaseFaultBarrier> {
        const barrier = await holdDatabaseWrite({
          ...input,
          pool: database!.pool,
        });

        barriers.push(barrier);

        return barrier;
      },
      async launchScratch(
        prompt = 'fixture-output:{"bytes":0,"text":"partition result"}',
      ): Promise<string> {
        const response = await api("/api/scratch-runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            projectId,
            baseBranch: "main",
            name: `fault-${randomUUID()}`,
            prompt,
            reasoningEffort: "high",
            attachments: [],
          }),
        });

        if (response.status !== 200)
          throw new Error(
            `scratch launch ${response.status}: ${await response.text()}`,
          );

        return (await readLaunchResult(response)).runId;
      },
      async launchFlow(manifest?: FlowYamlV1): Promise<string> {
        const seeded = await seedFlowTask(database!.db, {
          projectId,
          installedPath: root,
          terminalDelayMs: 0,
          manifest,
        });

        return launchFlowThroughHttp({
          api,
          origin: web!.url,
          taskId: seeded.taskId,
        });
      },
      async tails(): Promise<FaultDiagnostics> {
        const [webLog, supervisorLog, postgres] = await Promise.all([
          web!.logTail(FIXTURE_LOG_BYTES + 1),
          supervisor!.logTail(FIXTURE_LOG_BYTES + 1),
          postgresDiagnostics(database),
        ]);
        const logs = boundedFaultLogs(webLog, supervisorLog, postgres.logTail);

        return {
          web: logs.web.tail,
          webTruncated: logs.web.truncated,
          supervisor: logs.supervisor.tail,
          supervisorTruncated: logs.supervisor.truncated,
          postgres: {
            ...postgres,
            logTail: logs.postgres.tail,
            logTruncated: postgres.logTruncated || logs.postgres.truncated,
          },
        };
      },
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "fault fixture startup failed",
      );
    }
    throw error;
  }
}
