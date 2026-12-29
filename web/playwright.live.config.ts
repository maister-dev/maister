import path from "node:path";

import { defineConfig, devices } from "@playwright/test";

import { testMaxWorkers } from "../scripts/validation-resources.mjs";

import { serverShutdown } from "./e2e/shutdown";
import { browserPort } from "./e2e/_seed/browser-address";
import { browserStatePath } from "./e2e/_seed/state";
import { resolvePostgresDbUrl } from "./lib/db/postgres-url";
import { resolveTestWorktreesRoot } from "./test-support/worktree-test-root";

// The opt-in LIVE lane (ADR-166 T6.2): a REAL supervisor with the operator's
// configured adapter behind a production Web build. Global setup requires
// E2E_LIVE_SUPERVISOR=1 before the tests run.
const WEB_PORT = browserPort(
  "E2E_LIVE_WEB_PORT",
  process.env.E2E_LIVE_WEB_PORT ?? "3101",
);
const SUPERVISOR_PORT = browserPort(
  "MAISTER_SUPERVISOR_PORT",
  process.env.MAISTER_SUPERVISOR_PORT ?? "7777",
);

if (WEB_PORT === SUPERVISOR_PORT)
  throw new RangeError(
    "E2E_LIVE_WEB_PORT and MAISTER_SUPERVISOR_PORT must differ",
  );

const BASE_URL =
  process.env.E2E_LIVE_BASE_URL ?? `http://localhost:${WEB_PORT}`;
const SUPERVISOR_URL = `http://127.0.0.1:${SUPERVISOR_PORT}`;
const AUTH_SECRET =
  process.env.AUTH_SECRET ?? "e2e-insecure-test-secret-change-me";
const databaseUrl = resolvePostgresDbUrl();
const qualifyR3Media = process.env.E2E_R3_MEDIA_QUALIFICATION === "1";
const qualifyVisual =
  qualifyR3Media && process.env.E2E_R3_VISUAL_QUALIFICATION === "1";
const worktreesRoot = resolveTestWorktreesRoot("e2e-live", process.env);
const webRuntimeRoot = path.join(worktreesRoot, "runtime", "web");

process.env.MAISTER_WORKTREES_ROOT = worktreesRoot;

export default defineConfig({
  testDir: "./e2e",
  testIgnore: [
    "**/__tests__/**",
    ...(qualifyR3Media ? [] : [/live-r3-media\.spec\.ts$/]),
  ],
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: testMaxWorkers(process.env),
  reporter: "list",
  globalSetup: "./e2e/live-global-setup.ts",
  use: {
    baseURL: BASE_URL,
    trace: qualifyR3Media ? "off" : "retain-on-failure",
  },
  projects: [
    { name: "setup", testMatch: /.*\.setup\.ts$/ },
    {
      name: "live-supervisor",
      dependencies: ["setup"],
      testMatch: /live-.*\.spec\.ts$/,
      use: {
        ...devices["Desktop Chrome"],
        storageState: browserStatePath("auth/admin.json"),
      },
    },
  ],
  webServer: [
    {
      command: [
        "exec node --import tsx",
        ...(qualifyVisual
          ? ["--import ./e2e/_fixtures/live-acp-proof.mjs"]
          : []),
        "--env-file-if-exists=../supervisor/.env ../supervisor/src/main.ts",
      ].join(" "),
      url: `${SUPERVISOR_URL}/health`,
      timeout: 180_000,
      reuseExistingServer: false,
      gracefulShutdown: serverShutdown,
      env: {
        MAISTER_SUPERVISOR_BIND_ADDRESS: "127.0.0.1",
        MAISTER_SUPERVISOR_PORT: String(SUPERVISOR_PORT),
        ...(qualifyVisual ? { LOG_LEVEL: "info" } : {}),
        NODE_ENV: "production",
        MAISTER_RUNTIME_ROOT: path.join(worktreesRoot, "runtime", "supervisor"),
        // ADR-166: the lane owns its execution-host state dir and pins the
        // host identity (never a developer's supervisor state), and its
        // adoption roots mirror the lane's worktrees root — a scratch launch
        // adopts the worktree it just created.
        MAISTER_EXECUTION_HOST_STATE_DIR: path.join(
          worktreesRoot,
          "runtime",
          "supervisor",
          ".maister",
          "execution-host",
        ),
        MAISTER_EXECUTION_HOST_KEY: "eh_e2e_live_supervisor",
        ...(qualifyR3Media
          ? { MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-6" }
          : {}),
        MAISTER_WORKSPACE_ROOTS: [worktreesRoot, webRuntimeRoot].join(
          path.delimiter,
        ),
      },
    },
    {
      command: "exec node --import tsx e2e/web-server.ts",
      url: BASE_URL,
      timeout: 180_000,
      reuseExistingServer: false,
      gracefulShutdown: serverShutdown,
      env: {
        PORT: String(WEB_PORT),
        DB_URL: databaseUrl,
        AUTH_SECRET,
        MAISTER_RUNTIME_ROOT: webRuntimeRoot,
        MAISTER_WORKTREES_ROOT: worktreesRoot,
        MAISTER_SUPERVISOR_URL: SUPERVISOR_URL,
        MAISTER_API_BASE_URL: BASE_URL,
        MAISTER_SCHEDULER_TIMER_ENABLED: "true",
        MAISTER_SCHEDULER_TICK_INTERVAL_SECONDS: "5",
        // The seeded e2e fixtures hold more than the default cap of live runs;
        // the live scratch launch must be admitted.
        MAISTER_MAX_CONCURRENT_RUNS:
          process.env.E2E_LIVE_MAX_CONCURRENT_RUNS ?? "64",
      },
    },
  ],
});
