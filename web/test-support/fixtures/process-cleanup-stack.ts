import { mkdir } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";

import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "../pg-container";
import { invocationFromEnvironment } from "../process-invocation";
import { startRealSupervisor, type RealSupervisor } from "../real-supervisor";
import {
  startRealWeb,
  type ProductionWebBuild,
  type RealWeb,
} from "../real-web";
import { mkdtempReal } from "../worktree-test-root";

export async function startReadyRealFixtureStack(): Promise<{
  database: StartedPostgresTestDb;
  supervisor: RealSupervisor;
  web: RealWeb;
}> {
  const build = JSON.parse(
    process.env.MAISTER_TEST_BUILT_WEB ?? "null",
  ) as ProductionWebBuild | null;

  if (!build)
    throw new Error("cleanup control requires the outer verified build");
  const base = await mkdtempReal("s52-cleanup-stack-");
  const webRoot = path.join(base, "web");
  const worktreesRoot = path.join(base, "worktrees");

  await Promise.all([mkdir(webRoot), mkdir(worktreesRoot)]);
  // Both acquisitions belong to the nested runner. Join both before it can
  // sweep their ledger, even when one of the services fails to start.
  const [databaseStarted, supervisorStarted] = await Promise.allSettled([
    startMainAndBrainPostgresTestDb({ databaseName: "s52_cleanup" }),
    startRealSupervisor(),
  ]);

  if (
    databaseStarted.status === "rejected" &&
    supervisorStarted.status === "rejected"
  )
    throw new AggregateError(
      [databaseStarted.reason, supervisorStarted.reason],
      "cleanup control dependencies failed to start",
    );
  if (databaseStarted.status === "rejected") throw databaseStarted.reason;
  if (supervisorStarted.status === "rejected") throw supervisorStarted.reason;
  const database = databaseStarted.value;
  const supervisor = supervisorStarted.value;
  const web = await startRealWeb({
    build,
    databaseUrl: database.databaseUrl,
    supervisorUrl: supervisor.url,
    runtimeRoot: webRoot,
    worktreesRoot,
    // Cleanup controls own their processes and data; external catalogue clones
    // must not race shutdown or turn a GitHub outage into a fixture leak.
    env: { MAISTER_DEFAULT_PACKAGE_SOURCES: "" },
  });
  const socket = connect(
    Number(process.env.MAISTER_TEST_CLEANUP_CONTROL_PORT),
    "127.0.0.1",
  );

  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.once("connect", () =>
      socket.end(
        JSON.stringify({
          workerPid: process.pid,
          supervisorPid: supervisor.pid,
          webPid: web.pid,
          invocation: invocationFromEnvironment(),
          containerId: database.container.getId(),
        }),
        resolve,
      ),
    );
  });

  return { database, supervisor, web };
}

export async function holdRealFixtureStack(): Promise<never> {
  await startReadyRealFixtureStack();

  // The outer owner kills a named PID after real HTTP readiness.
  return new Promise<never>(() => {});
}
