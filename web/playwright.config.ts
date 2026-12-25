import path from "node:path";

import { defineConfig, devices } from "@playwright/test";

import { testMaxWorkers } from "../scripts/validation-resources.mjs";

import { serverShutdown } from "./e2e/shutdown";
import { browserStatePath } from "./e2e/_seed/state";
import { resolvePostgresDbUrl } from "./lib/db/postgres-url";
import { FAKE_GH_BIN_DIR, FAKE_GH_STATE } from "./e2e/_seed/fake-gh";
import { browserPort } from "./e2e/_seed/browser-address";
import {
  STUB_SUPERVISOR_PORT,
  STUB_SUPERVISOR_URL,
} from "./e2e/_seed/stub-supervisor";
import { resolveTestWorktreesRoot } from "./test-support/worktree-test-root";

const PORT = browserPort("E2E_PORT", process.env.E2E_PORT ?? "3100");

if (PORT === STUB_SUPERVISOR_PORT)
  throw new RangeError("E2E_PORT and E2E_SUPERVISOR_PORT must be distinct");

const BASE_URL = process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`;
const AUTH_SECRET =
  process.env.AUTH_SECRET ?? "e2e-insecure-test-secret-change-me";
// M19: the GET|POST /api/cron/gc route authenticates against MAISTER_CRON_TOKEN.
// Pinned here (and re-read by e2e/m19-reconcile-gc.spec.ts via process.env) so
// the cron auth-gate scenario can assert no-token→503, wrong-token→401,
// valid-token→200/207 deterministically.
const MAISTER_CRON_TOKEN =
  process.env.MAISTER_CRON_TOKEN ?? "e2e-cron-token-change-me";
// outbound-webhooks.spec.ts: the value behind a subscription's
// `signing_secret_ref = env:WH_E2E_SECRET`. The webhook drain resolves this env
// var SERVER-SIDE at send time, so it must live in the webServer process env
// below; the spec's in-process stub re-derives the HMAC from the SAME value to
// verify each captured signature. Re-read by the spec via process.env.
const WH_E2E_SECRET = process.env.WH_E2E_SECRET ?? "whsec_e2e_0123456789abcdef";
// push-notifications.spec.ts: PLACEHOLDERS, not a key pair. Web push is optional
// (`NTF-10`) and unset is the default self-hosted shape, which `UT-NTF-10` and
// the route's CONFIG branch own; the e2e needs the three variables merely
// PRESENT, because `isPushConfigured()` tests presence and never key validity
// (`lib/notifications/vapid.ts`) — that is the whole reason the subscribe route
// stops answering CONFIG. Nothing in the suite signs anything: the spec POSTs
// synthetic `push.e2e.invalid` endpoints and `pushManager.subscribe()` is never
// reached (headless Chromium has no push service). So these are shape-valid
// base64url strings and deliberately NOT real key material — a committed
// private key is a secret-scanner hit and a precedent for committing a real one.
// Override via the environment to point a run at a genuine pair.
const MAISTER_VAPID_PUBLIC_KEY =
  process.env.MAISTER_VAPID_PUBLIC_KEY ??
  "BnotARealVapidKey-e2ePlaceholderOnly-e2ePlaceholderOnly-e2ePlaceholderOnly0000000000000";
const MAISTER_VAPID_PRIVATE_KEY =
  process.env.MAISTER_VAPID_PRIVATE_KEY ??
  "notARealVapidPrivateKey-e2ePlaceholder00000";
const AUTH_FILE = browserStatePath("auth/admin.json");
const databaseUrl = resolvePostgresDbUrl();
const worktreesRoot = resolveTestWorktreesRoot("e2e", process.env);

process.env.MAISTER_WORKTREES_ROOT = worktreesRoot;
const AUTHED_SPEC =
  /.*(clipboard-image-paste|memory-knowledge-foundation|company-brain|specialist-assignments|run-transcript-history|r1-structured-ask|child-run-peek|auto-promotion|active-workspaces|m11[abc]-.*|output-repair-rework|m12-evidence-graph|m13-assignments|m15-.*|m16-.*|m17-.*|m18-.*|m19-.*|m22-.*|m23-.*|m27-.*|m43-cutover-history|multi-run-cost-policy|run-task-context|task-detail-states|portfolio-board|product-workspace|spaces-delivery|product-artifact-review|task-launch-gating|task-clarification|task-edit-fields-scroll|project-registration|project-onboarding|project-automations|admin-users|admin-scheduler|admin-execution-host|project-members|review-comments|review-diff-scopes|gate-chat|social-board|agent-mentions|scratch-launch|scratch-detail|scratch-composer|platform-acp-runners|model-suggestions|flows-authoring|flow-editor|run-schedules|flow-package-viewer|flow-studio-artifacts|flow-waits|outbound-webhooks|package-management|platform-agents-.*|evaluation-lab|orchestrator-loop|flow-target-delegation|m38-decide-routing|m40-guardrail-hooks|capability-enforcement|inbox|consensus-resolution|budget-breach-fork|mcp-hub|mcps|observatory-cost-breakdown|studio-local-edit|studio-package-viewer|studio-import|studio-diff|studio-ai-assistant|studio|forked-package-loop|plan-review-decisions|run-sync|pr-reopen|workbench-git|adr160-rework-claim|adr161-node-interrupt|recursive-harness|execution-host-contract|work-table|activity-feed|desk|push-notifications|librarian-panel|librarian-acceptance|i18n-client-messages)\.spec\.ts$/;

export default defineConfig({
  testDir: "./e2e",
  testIgnore: ["**/__tests__/**"],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  // Bound local browser concurrency; CI keeps Playwright's default unless configured.
  workers: testMaxWorkers(process.env) ?? (process.env.CI ? undefined : 4),
  reporter: "list",
  globalSetup: "./e2e/global-setup.ts",
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
  },
  projects: [
    // Signs the seeded admin in and saves storageState for the authed project.
    { name: "setup", testMatch: /.*\.setup\.ts$/ },
    // Unauthenticated specs (login/redirect/i18n) — no storageState.
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
      testIgnore: [
        /.*\/__tests__\/.*/,
        /host-browser-authorization\.spec\.ts$/,
        /.*\.setup\.ts$/,
        AUTHED_SPEC,
        /live-.*\.spec\.ts$/,
        // Same reason as `live-`: this spec owns a lane of its own
        // (`playwright.execution-ab.config.ts`, `pnpm test:e2e:execution-ab`)
        // whose webServer points at a dedicated supervisor, its own runtime and
        // worktree roots, and a raised concurrency cap. Nothing here supplies
        // any of that, and the spec is not in `AUTHED_SPEC`, so without this
        // line it ran UNAUTHENTICATED in the default lane and contributed four
        // guaranteed failures to every full-suite run.
        /execution-ab-.*\.spec\.ts$/,
        /(?:studio-catalog-delivery|flow-node-question)\.spec\.ts$/,
        /librarian-(acceptance|live)\.spec\.ts$/,
        /spaces-live\.spec\.ts$/,
        /protected-run-inspector\.spec\.ts$/,
      ],
    },
    // M11a/M11b/M11c + portfolio/launch/registration/admin/scratch/platform specs run as
    // the seeded admin against the dedicated e2e DB, each against its OWN
    // per-spec seeded project/run/worktree fixture.
    {
      name: "authed",
      use: { ...devices["Desktop Chrome"], storageState: AUTH_FILE },
      dependencies: ["setup"],
      testMatch: AUTHED_SPEC,
      testIgnore: /librarian-(acceptance|live)\.spec\.ts$/,
    },
    // Serialized after `authed` so shared host capability evidence mutated for
    // protected retry-verification cannot race parallel launch fixtures (R4-18).
    {
      name: "authed-isolation-inspector",
      use: { ...devices["Desktop Chrome"], storageState: AUTH_FILE },
      dependencies: ["authed"],
      fullyParallel: false,
      testMatch: /protected-run-inspector\.spec\.ts$/,
    },
  ],
  webServer: {
    // Playwright waits for this process; exec keeps it alive through owned cleanup.
    command: "exec node --import tsx e2e/web-server.ts",
    url: BASE_URL,
    // The E2E wrapper builds Web before this readiness deadline starts.
    timeout: Number(process.env.E2E_WEB_SERVER_TIMEOUT_MS ?? 180_000),
    reuseExistingServer: false,
    gracefulShutdown: serverShutdown,
    env: {
      PORT: String(PORT),
      DB_URL: databaseUrl,
      AUTH_SECRET,
      MAISTER_RUNTIME_ROOT: browserStatePath("runtime"),
      MAISTER_WORKTREES_ROOT: worktreesRoot,
      // Points at the e2e stub supervisor (global-setup), which answers ONLY
      // `GET /health` ready and implements NOTHING else. It is NOT a real
      // supervisor: no `/sessions`, no agent spawn. The m11a rework decision and
      // the m11b takeover resume schedule a background runFlow that must not
      // reach a real supervisor — neither resume path hits an ai_coding/judge
      // node, so none calls `/sessions` and the stub stays a no-op for them. The
      // M11c launch-refusal scenario needs `/health` ready so the board Launch
      // button is enabled and POST /api/runs gets PAST the health check to the
      // settings-enforcement gate (which is what refuses with CONFIG 400).
      MAISTER_SUPERVISOR_URL: STUB_SUPERVISOR_URL,
      // M37 (ADR-098): the maister MCP facade hands the agent this base url as
      // `MAISTER_API_BASE_URL` (lib/agents/launch.ts `agentFacadeMcpServer`),
      // and the orchestrator's delegation POSTs the ext route at it. Its
      // default is :3000 — the DEV server — so without this the e2e
      // coordinator's delegate call leaves the harness entirely and fails.
      MAISTER_API_BASE_URL: BASE_URL,
      MAISTER_E2E_CATALOG_FIXTURE: "1",
      // M19 cron-gc auth gate (see e2e/m19-reconcile-gc.spec.ts). Also gates the
      // outbound-webhooks drain trigger (POST /api/cron/tick).
      MAISTER_CRON_TOKEN,
      // Tests own explicit tick calls; never let the new default-on fallback
      // race deterministic fixtures in the shared dev server.
      MAISTER_SCHEDULER_TIMER_ENABLED: "false",
      // outbound-webhooks.spec.ts: server-side signing secret behind
      // `env:WH_E2E_SECRET` (resolved at webhook send time).
      WH_E2E_SECRET,
      // outbound-webhooks.spec.ts: the spec's consumer stub binds 127.0.0.1,
      // which the SSRF egress policy blocks — exempt it the way an operator
      // exempts a local consumer.
      MAISTER_WEBHOOK_ALLOW_HOSTS: "127.0.0.1",
      // m38-decide-routing.spec.ts launches an ALL-cli flow from the board and
      // drives the REAL background runFlow to a terminal state. The default cap
      // (6) is permanently saturated by the seeded fixtures' >6 live flow runs,
      // so a launched run would queue Pending forever and never execute. Raise
      // the flow concurrency cap so admitted launches actually run. This is
      // safe for the rest of the suite: it does not change any seeded run's
      // state (the cap only gates Pending→Running promotion of NEW launches),
      // and platform-agents-binding.spec.ts already tolerates `Running` as well
      // as `Pending` for its launched run.
      MAISTER_MAX_CONCURRENT_RUNS: "64",
      // Agent activity scenarios retain active Runs for inspection while
      // other workers dispatch real children through the same scheduler.
      MAISTER_MAX_CONCURRENT_AGENTS: "64",
      // push-notifications.spec.ts (ADR-173). Throwaway keys; see above.
      MAISTER_VAPID_PUBLIC_KEY,
      MAISTER_VAPID_PRIVATE_KEY,
      MAISTER_VAPID_SUBJECT: "mailto:e2e@maister.local",
      // workbench-git.spec.ts (ADR-181 T4.1): the PR provider boundary is a
      // fake `gh` FIRST on the dev server's PATH, recording every create in a
      // state file the spec reads back. No other spec reaches a provider CLI
      // (m18's PR scenario only renders a pre-seeded link), and the token is a
      // placeholder the fake never checks.
      PATH: `${FAKE_GH_BIN_DIR}${path.delimiter}${process.env.PATH ?? ""}`,
      GH_TOKEN: "e2e-fake-gh-token",
      MAISTER_E2E_FAKE_GH_STATE: FAKE_GH_STATE,
    },
  },
});
