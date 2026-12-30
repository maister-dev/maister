import { defineConfig, devices } from "@playwright/test";

import { serverShutdown } from "./e2e/shutdown";
import { browserStatePath } from "./e2e/_seed/state";
import { resolvePostgresDbUrl } from "./lib/db/postgres-url";
import {
  EXECUTION_AB_SUPERVISOR_URL,
  EXECUTION_AB_WEB_PORT,
} from "./e2e/_seed/execution-ab-lane";
import { resolveTestWorktreesRoot } from "./test-support/worktree-test-root";

// The Stage A/B browser lane: `execution-ab-*.spec.ts` run as the seeded admin
// against a web server whose execution host is a REAL supervisor started by
// `e2e/execution-ab-global-setup.ts` (production boot + mock ACP adapter), not
// the e2e test supervisor of the default lane. Serial, no retries: every case
// is a release-gate observation and a flaky pass is not evidence.
const PORT = EXECUTION_AB_WEB_PORT;
const BASE_URL = `http://localhost:${PORT}`;
const AUTH_SECRET =
  process.env.AUTH_SECRET ?? "e2e-insecure-test-secret-change-me";
const databaseUrl = resolvePostgresDbUrl();
const worktreesRoot = resolveTestWorktreesRoot("e2e", process.env);

process.env.MAISTER_WORKTREES_ROOT = worktreesRoot;
process.env.MAISTER_MAX_CONCURRENT_RUNS = "64";
process.env.MAISTER_MAX_CONCURRENT_AGENTS = "64";

export default defineConfig({
  testDir: "./e2e",
  testIgnore: ["**/__tests__/**"],
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: "list",
  globalSetup: "./e2e/execution-ab-global-setup.ts",
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "setup", testMatch: /.*\.setup\.ts$/ },
    {
      name: "execution-ab",
      dependencies: ["setup"],
      testMatch: /execution-ab-.*\.spec\.ts$/,
      use: {
        ...devices["Desktop Chrome"],
        storageState: browserStatePath("auth/admin.json"),
      },
    },
  ],
  webServer: {
    // Playwright waits for this process; exec keeps it alive through owned cleanup.
    command: "exec node --import tsx e2e/web-server.ts",
    url: BASE_URL,
    timeout: 180_000,
    reuseExistingServer: false,
    gracefulShutdown: serverShutdown,
    env: {
      PORT: String(PORT),
      DB_URL: databaseUrl,
      AUTH_SECRET,
      // Disjoint from the supervisor's runtime root (a fresh temp dir owned by
      // the real-supervisor harness): the web never reads host runtime data.
      MAISTER_RUNTIME_ROOT: browserStatePath("runtime-execution-ab-web"),
      MAISTER_WORKTREES_ROOT: worktreesRoot,
      MAISTER_SUPERVISOR_URL: EXECUTION_AB_SUPERVISOR_URL,
      MAISTER_API_BASE_URL: BASE_URL,
      // The workspace integrity journey checks reset to this environment limit.
      MAISTER_WORKSPACE_INTEGRITY_MAX_SIZE_MIB: "3",
      // The seeded fixtures hold more than the default cap of live runs; the
      // lane's launches must be admitted.
      MAISTER_MAX_CONCURRENT_RUNS: process.env.MAISTER_MAX_CONCURRENT_RUNS,
      MAISTER_MAX_CONCURRENT_AGENTS: process.env.MAISTER_MAX_CONCURRENT_AGENTS,
    },
  },
});
