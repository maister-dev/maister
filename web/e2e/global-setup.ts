// Playwright global setup for the authenticated/seeded e2e suite. Database
// preflight runs from the webServer command because Playwright starts the server
// before this hook. Auth (storageState) is handled by e2e/auth.setup.ts.

import { createE2EDbPool } from "./_seed/db";
import {
  STUB_SESSIONS_DIR,
  STUB_SUPERVISOR_PORT,
} from "./_seed/stub-supervisor";
import { startTestSupervisor } from "./_seed/test-supervisor";

import { resolvePostgresDbUrl } from "@/lib/db/postgres-url";

// The delegate-target worker agent the orchestrator-loop spec's coordinator
// delegates each child to (must match seed-e2e.ts E2E_WORKER_AGENT).
const E2E_WORKER_AGENT = "e2e-orc-pkg:e2e-worker";

export default async function globalSetup(): Promise<() => Promise<void>> {
  // Playwright starts webServer before global setup. The webServer command runs
  // e2e/run.ts prepares the isolated database before Playwright starts this hook.

  // The test supervisor must be up before auth and the test projects start: it
  // answers /health ready (the M11c launch-refusal + board Launch
  // gate), serves the stub-compat /sessions hold-until-`.release` path for the
  // platform-agents `agent` specs, AND drives the M37 orchestrator
  // delegate→park→resume loop for the orchestrator-loop spec (its coordinator
  // session spawns children through the REAL ext delegate HTTP route). It binds
  // STUB_SUPERVISOR_PORT so playwright.config.ts's MAISTER_SUPERVISOR_URL
  // (=STUB_SUPERVISOR_URL) reaches it unchanged. Returned as the global teardown.
  process.env.MAISTER_TEST_CHILD_AGENT_ID = E2E_WORKER_AGENT;
  const supervisorPool = createE2EDbPool(resolvePostgresDbUrl());
  const releasePool = async (failures: unknown[]): Promise<void> => {
    try {
      await supervisorPool.end();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "E2E Supervisor and pool cleanup failed",
      );
    if (failures.length) throw failures[0];
  };
  let supervisor: Awaited<ReturnType<typeof startTestSupervisor>>;

  try {
    supervisor = await startTestSupervisor({
      pool: supervisorPool,
      portHint: STUB_SUPERVISOR_PORT,
      childCount: 2,
      stubCompat: { sessionsDir: STUB_SESSIONS_DIR },
    });
  } catch (error) {
    await releasePool([error]);
    throw error;
  }

  return async () => {
    const failures: unknown[] = [];

    try {
      await supervisor.stop();
    } catch (error) {
      failures.push(error);
    }
    await releasePool(failures);
  };
}
