import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createInvocation, fixtureProcessEnvironment, FIXTURE_WATCHDOG, logInvocation, invocationFromEnvironment, invocationRecords, fixtureLogTail, registerProcess, registerSpawnedProcess, releaseInvocation, signalInvocationGroup } from "../web/test-support/process-invocation.ts";
import { retainLaneReaper } from "../web/test-support/lane-reaper.ts";

import { assertSupportedNode } from "../runtime/node-version.ts";
import { assertExternalCollection, externalIntegrationFiles } from "./validate-external-collection.mjs";
import { assertCaseInventory, caseInventory } from "./vitest-case-inventory.mjs";
import { testMaxWorkers } from "./validation-resources.mjs";

// Explicit owning seams make a renamed or undiscovered suite fail the lane.
// Remote operational agent controls (ADR-251) — balanced 2 per shard across 3 shards.
export const remoteOperationalControls = [
  "lib/agents/__tests__/remote-operational.integration.test.ts",
  "lib/agents/__tests__/remote-triager.integration.test.ts",
  "lib/agents/__tests__/remote-intake.integration.test.ts",
  "lib/specialist-assignments/__tests__/remote-company.integration.test.ts",
  "lib/execution-host/__tests__/operational-profiles.integration.test.ts",
  "lib/db/__tests__/remote-operational-upgrade.integration.test.ts",
];

export const laneSuites = {
  supervisor: [
    "host-identity", "runtime-event-outbox", "runtime-event-ack",
    "runtime-storage", "runtime-file-budget", "runtime-event-pressure",
    "runtime-objects", "command-receipts", "lifecycle", "output-memory",
    "wss-workload-control", "workspace-preparation",
    "https-poll-multi-window", "data-plane-capabilities", "workload-project-probes",
    "workspace-file-ref", "non-run-receipts", "local-slot-admission", "host-state-stage-d",
    "operational-integrity", "operational-integrity-upgrade", "isolation-upgrade",
    "isolation-upgrade-retained", "command-isolation-retirement",
    "phase2-http-and-recovery",
    "protected-create-admission", "protected-session-created",
    "session-isolation-authority", "session-process-isolation",
  ].map((name) => `src/__tests__/${name}.integration.test.ts`),
  web: [
    // Admission, storage and ACK proofs run on the ordinary A/B workers.
    // Native Darwin qualifications stay outside the portable inventory.
    "lib/db/__tests__/isolation-upgrade.integration.test.ts",
    "lib/acp-runners/__tests__/isolation-settings.integration.test.ts",
    "app/api/admin/execution-isolation/__tests__/settings.integration.test.ts",
    "app/api/__tests__/task-launch-admission.integration.test.ts",
    "lib/execution-host/__tests__/isolation-create-ack.integration.test.ts",
    "lib/execution-host/__tests__/isolation-create-race.integration.test.ts",
    "lib/execution-host/__tests__/isolation-follow-up.integration.test.ts",
    "lib/execution-host/__tests__/isolation-interruption-matrix.integration.test.ts",
    "lib/execution-host/__tests__/isolation-mcp-postgres.integration.test.ts",
    "lib/execution-host/transports/__tests__/isolation-delivery-matrix.integration.test.ts",
    "lib/execution-host/transports/__tests__/local-direct-isolation.integration.test.ts",
    "lib/execution-isolation/__tests__/activation-and-compaction.integration.test.ts",
    "lib/execution-isolation/__tests__/agent-authority.integration.test.ts",
    "lib/execution-isolation/__tests__/flow-authority.integration.test.ts",
    "lib/execution-isolation/__tests__/preflight.integration.test.ts",
    "lib/execution-isolation/__tests__/run-projection.integration.test.ts",
    "lib/execution-isolation/__tests__/retry-verification.integration.test.ts",
    "lib/execution-isolation/__tests__/settings.integration.test.ts",
    "lib/__tests__/supervisor-client-binary.integration.test.ts",
    // R9: crash settlement, CLI liveness and the durable dispatch schema are
    // mandatory owning controls alongside the existing prompt-owner seams.
    "lib/__tests__/permission-crash-boundary.integration.test.ts",
    "lib/__tests__/reconcile-sweep.integration.test.ts",
    // Separate the two long prompt-owner suites under the three-way modulo split.
    "lib/flows/graph/__tests__/prompt-owners.integration.test.ts",
    "lib/agents/__tests__/prompt-owners.integration.test.ts",
    "lib/agents/__tests__/finalization-transaction.integration.test.ts",
    "lib/agents/__tests__/turn-admission.integration.test.ts",
    "lib/db/__tests__/migration-0192-scratch-prompt-intent.integration.test.ts",
    "lib/flows/graph/__tests__/consensus-prompt-owners.integration.test.ts",
    "lib/flows/graph/__tests__/permission-resume.integration.test.ts",
    "lib/flows/graph/__tests__/gate-permission-resume.integration.test.ts",
    "lib/flows/graph/__tests__/gate-permission-result.integration.test.ts",
    "lib/flows/graph/__tests__/permission-result-failure.integration.test.ts",
    "lib/flows/graph/__tests__/driver-claim.integration.test.ts",
    "lib/flows/graph/__tests__/cli-driver-reconcile.integration.test.ts",
    // ADR-176: the flow worker's crash-recover arm — the routed dispatch, the
    // budget and the two new racers.
    "lib/flows/graph/__tests__/crash-recover-continuation.integration.test.ts",
    "lib/scratch-runs/__tests__/prompt-owners.integration.test.ts",
    "lib/scratch-runs/__tests__/incarnation-terminal.integration.test.ts",
    "lib/scratch-runs/__tests__/permission-terminal.integration.test.ts",
    "lib/scheduler/__tests__/system-sweep-admission.integration.test.ts",
    "lib/scratch-runs/__tests__/transcript.integration.test.ts",
    "lib/scratch-runs/__tests__/local-package-assistant.integration.test.ts",
    "lib/services/__tests__/gate-chat.integration.test.ts",
    "lib/runs/__tests__/sync-resolver.integration.test.ts",
    "lib/runs/__tests__/sync-recovery.integration.test.ts",
    "lib/runs/__tests__/resume-recovery.integration.test.ts",
    ...["commands", "immutable-commands", "command-recovery", "deliverer", "lifecycle-regression", "bounded-output", "runtime-object-retention", "runtime-object-lifecycle", "runtime-object-declarations-migration", "command-retirement", "prompt-owner-activation"]
      .map((name) => `lib/execution-host/__tests__/${name}.integration.test.ts`),
    // ADR-167 amendment 2026-09-25: the batched-ingest controls run on every
    // push. The opt-in R20 load harness is never listed — its skip would fail
    // the lane.
    ...["ingest", "ingest-batch", "ingest-batch-walk", "ingest-batch-locks", "consumer-batching", "event-claim-lock", "projection-worker"]
      .map((name) => `lib/execution-host/events/__tests__/${name}.integration.test.ts`),
    // Append harness controls so existing two-shard assignments stay stable.
    "test-support/__tests__/supervisor-fault-proxy.integration.test.ts",
    "test-support/__tests__/execution-ab-reaper.integration.test.ts",
    // Stage C owning seams belong to the mandatory lane, independent of PR labels.
    "lib/db/__tests__/stage-c-workspace-ownership.integration.test.ts",
    ...["registrar", "launch-paths", "workspace-prepare-recovery", "inherited-workspace", "selected-host-pair"]
      .map((name) => `lib/execution-host/__tests__/${name}.integration.test.ts`),
    "lib/agents/__tests__/launch-worktree-modes.integration.test.ts",
    "lib/scratch-runs/__tests__/scratch-placement.integration.test.ts",
    "lib/scratch-runs/__tests__/scratch-input-delivery.integration.test.ts",
    "lib/scratch-runs/__tests__/scratch-phase3-lifecycle.integration.test.ts",
    "lib/scratch-runs/__tests__/scratch-phase4-resources.integration.test.ts",
    "lib/scratch-runs/__tests__/scratch-phase5-lifecycle.integration.test.ts",
    "lib/scratch-runs/__tests__/scratch-phase6-security.integration.test.ts",
    "lib/scratch-runs/__tests__/scratch-phase6-shared-consumers.integration.test.ts",
    "lib/db/__tests__/stage-d-multi-window-relay-upgrade.integration.test.ts",
    "lib/db/__tests__/scratch-input-delivery-upgrade.integration.test.ts",
    "lib/db/__tests__/remote-project-execution-upgrade.integration.test.ts",
    "lib/execution-host/transports/__tests__/wss-read-relay.integration.test.ts",
    "lib/tasks/__tests__/launch-intent.integration.test.ts",
    "app/api/projects/[slug]/settings/execution-host/__tests__/route.integration.test.ts",
    // Remote project controls must run without the optional integration label.
    "lib/flows/graph/__tests__/workspace-policy.integration.test.ts",
    "lib/flows/graph/__tests__/retry-policy.integration.test.ts",
    "lib/flows/graph/__tests__/gates-exec.integration.test.ts",
    "lib/brain/__tests__/indexer.integration.test.ts",
    "app/api/__tests__/projects-register.integration.test.ts",
    "app/api/__tests__/projects-remotes.integration.test.ts",
    "lib/execution-host/__tests__/remote-project-source.integration.test.ts",
    "lib/agents/__tests__/launch-config-snapshot.integration.test.ts",
    "lib/execution-host/__tests__/project-operations.integration.test.ts",
    "lib/execution-host/__tests__/registration-intent.integration.test.ts",
    "lib/execution-host/__tests__/remote-registration.integration.test.ts",
    "lib/execution-host/__tests__/repository-read.integration.test.ts",
    ...remoteOperationalControls,
  ],
  // AT-16: one real production web (fresh `next build`, `server.ts`) under a
  // kernel isolation driver against a real supervisor — runs alone because
  // the build and both process trees own the host.
  isolation: [
    "test-support/__tests__/execution-ab-process-cleanup.integration.test.ts",
    "test-support/__tests__/execution-ab-partitions.integration.test.ts",
    "test-support/__tests__/execution-ab-isolation.integration.test.ts",
    "test-support/__tests__/execution-ab-checkpoint-fencing.integration.test.ts",
    "test-support/__tests__/execution-ab-process-death.integration.test.ts",
    "test-support/__tests__/execution-ab-condition-wait.integration.test.ts",
    // P0-2: the four durable workers in the production boot. Same shape as
    // AT-16 — `next build` plus two process trees — so the same serial slice.
    "test-support/__tests__/durable-workers-boot.integration.test.ts",
    "test-support/__tests__/durable-workers-concurrency.integration.test.ts",
    "test-support/__tests__/capability-finalize.integration.test.ts",
    // R9 S1 owns production restarts and therefore runs in the serial slice.
    "lib/scratch-runs/__tests__/dispatch-window.integration.test.ts",
  ],
};
// The package directory each slice runs in.
export const lanePackages = { supervisor: "supervisor", web: "web", isolation: "web" };
// Slices whose suites own the whole host run one at a time regardless of parallelism.
const SERIAL_SLICES = new Set(["isolation"]);

export function webShardFiles(files, shardIndex, shardCount) {
  assert(Number.isSafeInteger(shardIndex) && Number.isSafeInteger(shardCount) &&
    shardIndex > 0 && shardIndex <= shardCount && shardCount <= files.length,
  "invalid web shard index/count");
  assert.equal(new Set(files).size, files.length, "web manifest contains duplicate suites");

  return files.filter((_, index) => index % shardCount === shardIndex - 1);
}

// Cleanup controls, process death and scratch dispatch each need their own
// cold-build budget. Keep P4 with AT-16 on part 6 so the receipt and replay
// partitions in part 5 have time to run. Condition waits share part 3's
// production build with durable workers. Scratch diagnostics stay on part 4.
const isolationPartRanges = [[0, 1], [4, 5], [5, 9], [9, 10], [1, 2], [2, 4]];
export const isolationPartCount = isolationPartRanges.length;

export function isolationPartFiles(part) {
  assert(Number.isSafeInteger(part) && part > 0 && part <= isolationPartCount,
    "invalid isolation part index");

  const [start, end] = isolationPartRanges[part - 1];

  return laneSuites.isolation.slice(start, end);
}

export function isolationFiles(platform = process.platform) {
  assert(platform === "darwin" || platform === "linux", `unsupported isolation platform: ${platform}`);

  return platform === "darwin" ? laneSuites.isolation :
    [...laneSuites.isolation, "test-support/__tests__/linux-isolation-driver.integration.test.ts"];
}

/** Select routine integration suites without a dedicated CI owner. */
export function webRemainderFiles(files) {
  const separatelyOwned = new Set([
    ...externalIntegrationFiles(),
    ...laneSuites.web,
    ...isolationFiles("linux"),
    "test-support/__tests__/execution-ab-preflight.integration.test.ts",
  ]);

  assert.equal(new Set(files).size, files.length, "integration inventory contains duplicate suites");

  return files.filter((file) => !separatelyOwned.has(file)).sort();
}

export function parseLaneInvocation(args, platform = process.platform) {
  const [slice, flag, shard, ...extra] = args;

  assert(Object.hasOwn(laneSuites, slice ?? ""), "usage: run-stage-ab-tests.mjs web|supervisor|isolation [--shard i/n]");
  assert.equal(extra.length, 0, "usage: unexpected A/B lane arguments");
  const files = slice === "isolation" ? isolationFiles(platform) : laneSuites[slice];

  if (flag === undefined && shard === undefined) return { slice, files };
  if (flag === "--part") {
    assert.equal(slice, "isolation", "only isolation accepts --part");
    assert.equal(platform, "darwin", "only Darwin isolation accepts --part");
    const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(shard ?? "");

    assert(match && Number(match[2]) === isolationPartCount,
      `usage: isolation --part i/${isolationPartCount}`);

    return { slice, files: isolationPartFiles(Number(match[1])) };
  }
  assert.equal(slice, "web", "only the web A/B slice accepts --shard");
  assert.equal(flag, "--shard", "usage: --shard i/n");
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(shard ?? "");

  assert(match, "usage: --shard i/n with positive integers");

  return { slice, files: webShardFiles(laneSuites.web, Number(match[1]), Number(match[2])) };
}

// A lane suite owns a stack of host processes — its vitest worker, a PostgreSQL
// container, a real supervisor and at least one forked driver child — so the
// pool is sized from that budget. Vitest's default worker count admits one
// stack per core, and the resulting contention expires bounded waits inside
// healthy suites, which makes a zero-failure gate run unreproducible.
const SUITE_HOST_PROCESSES = 4;
const LANE_MAX_CONCURRENCY = 4;

export function laneConcurrency(parallelism, slice = "web") {
  if (SERIAL_SLICES.has(slice) || !(parallelism > 0)) return 1;

  return Math.max(1, Math.min(LANE_MAX_CONCURRENCY, Math.floor(parallelism / SUITE_HOST_PROCESSES)));
}

// The json reporter drops `error.cause`, and a lane failure wrapped for context
// (`new Error(msg, { cause })`) then reaches CI as the wrapper alone. Pair it
// with the default reporter so the console keeps the `Caused by:` chain; only
// json writes a file, so `--outputFile` stays unambiguous.
export function vitestArgs({ files, reportPath, concurrency }) {
  return [
    "node_modules/vitest/vitest.mjs", "run", ...files, "--project=integration",
    "--reporter=json", `--outputFile=${reportPath}`, "--reporter=default",
    `--maxWorkers=${concurrency}`,
  ];
}

const processCleanupSuite = "test-support/__tests__/execution-ab-process-cleanup.integration.test.ts";

// Frozen acceptance case names make partial collection fail, even when the suite survives.
export const requiredIsolationCases = {
  "test-support/__tests__/supervisor-fault-proxy.integration.test.ts": [
    "HTTP cancellation: an aborted upload drains and the proxy continues forwarding",
    "SSE cancellation: closing a real client during frame delivery drains and permits reconnect",
    "proxy refusal: malformed SSE and an unreleased barrier remain observable failures"
  ],
  "test-support/__tests__/execution-ab-reaper.integration.test.ts": [
    "O-reaper: the owning runner retains real Ryuk across worker death and the next database start"
  ],
  "lib/scratch-runs/__tests__/dispatch-window.integration.test.ts": [
    "S1 launch: a web death after Running commits and before prompt admission re-drives the original turn once",
    "S1 direct message: a later turn on the same incarnation is recovered after an earlier completed prompt",
    "S1 queue: death after FIFO queued-to-prompted commit re-drives that message",
    "S1 Recover: death after the recovery generation's Running commit preserves its recovery key",
    "S1 D-A8: death after a parked permission respawns preserves the generation turn and stored answer",
    "S1 legacy: a Running dialog without frozen intent exposes unknown delivery and sends nothing",
    "S1 race: a live dispatcher paused at admission and the worker share one immutable command",
    "S1 package launch: restart retains request context, edit-lock generation and exactly one postprocess action",
    "S1 package message: restart retains request-only follow-up context and its original action ID",
    "S3 transport: a held parked exit is fenced before the canonical scratch consumer",
  ],
  "test-support/__tests__/durable-workers-boot.integration.test.ts": [
    "applies the flow_node_attempt owner after the production web restarts",
    "applies the agent_turn owner after the production web restarts",
    "applies the scratch_message owner after the production web restarts",
    "R18: a deferred accepted launch survives web death and binds once through the restarted production worker without another request",
    "AC03: the restarted production worker reclaims a pre-effect dependency lease and realizes its pending sibling without another request",
    "R1: a registry missing a schema kind refuses to compose with CONFIG and starts nothing",
    "R2: composing the agent registry beside the consensus-draft one is a CONFIG failure by design",
    "R4: stopping with nothing started resolves",
    "R5: a double start returns the same worker handles",
    "R3: start refuses while the application is stopping"
  ],
  "test-support/__tests__/capability-finalize.integration.test.ts": [
    "persists both capability digests through production registration"
  ],
  "test-support/__tests__/durable-workers-concurrency.integration.test.ts": [
    "D1: a live waiter and the durable worker on one command apply it exactly once",
    "D2: two production web instances on one database apply a dead instance's command exactly once",
    "E: SIGTERM while a claim is held either releases it in the drain or fails shutdown loudly"
  ],
  "test-support/__tests__/execution-ab-isolation.integration.test.ts": [
    "I1: the web identity is denied the host's private root while the harness and the host keep it",
    "I2: a launch with an upload completes through HTTP and Postgres, and the object and history read back",
    "I3: a SIGKILLed web restarts through production initialization under the same isolation and continues the run",
    "I4: the supervisor and its private root are untouched by the web's death and restart"
  ],
  [processCleanupSuite]: [
    "O-drain: graceful fixture stop lets an in-flight ownership inspection finish",
    "O-build-lock: a proved dead owner is reclaimed and the verified artifact is reused",
    "O-exit: 'success' retains the exact outcome and finishes cleanup",
    "O-exit: 'assertion failure' retains the exact outcome and finishes cleanup",
    "O-exit: 'missing reporter' retains the exact outcome and finishes cleanup",
    "O-exit: 'invalid reporter' retains the exact outcome and finishes cleanup",
    "O-roots: live users, foreign markers and replaced roots refuse deletion; terminal cleanup preserves the sibling",
    "O2-runner: runner SIGKILL makes the live Vitest worker and real fixture groups terminate themselves",
    "O-signal: runner SIGINT preserves failure and completes real-stack cleanup",
    "O-signal: runner SIGTERM preserves failure and completes real-stack cleanup",
    "O1: worker SIGKILL makes the real lane reap un-watched supervisor/web groups, remove roots and fail",
    "O1-default: worker SIGKILL remains a failed lane with both cleanup guards enabled",
    "O2: parent death kills the real supervisor and its TERM-resistant adapter without an exit sweep",
    "O-identity: exact environment tags exclude argv decoys and sibling invocations, and PID reuse refuses ownership"
  ],
  "test-support/__tests__/execution-ab-partitions.integration.test.ts": [
    "B4: sealed host object remains pending until the scoped catalogue barrier releases",
    "P1: ACK dropped after host commit → web SIGKILL + restart → exactly one result, no duplicate session.prompt",
    "P2: receipt partition exhausts real budgets as recoverable unknown; evidence release applies once",
    "P3-live: cut a partial live frame; reconnect from the exclusive cursor without a gap or duplicated effect",
    "P3-replay: cut replay of a durably completed command; replay resumes without a gap or duplicated effect"
  ],
  "test-support/__tests__/execution-ab-checkpoint-fencing.integration.test.ts": [
    "P4: delayed checkpoint ACK reaches its original handler after successor epoch without a current-owner write"
  ],
  "test-support/__tests__/execution-ab-condition-wait.integration.test.ts": [
    "W06/W08 keeps a parked Flow across web and supervisor death and replays its external signal once",
    "W06/W08 stops a queued condition wait continuation before its next node runs",
  ],
  "test-support/__tests__/execution-ab-process-death.integration.test.ts": [
    "D2a: supervisor restart before create effect reissues the original durable intent once",
    "D2b: supervisor restart after create commit folds its receipt without another create",
    "D4: web dies after durable create ACK and before first host prompt; restart sends one prompt",
    "L1: active scratch cancellation settles once and the same session accepts a later turn",
    "D3: connection loss after projection claim rolls back effect and cursor; a successor projects once without a new event",
    "D1: supervisor death during NeedsInput preserves the 503 response intent and resumes through checkpoint idle"
  ],
  "test-support/__tests__/execution-ab-preflight.integration.test.ts": [
    "I-CI: the real driver denies the host root and the real PostgreSQL container is reachable"
  ],
  "test-support/__tests__/linux-isolation-driver.integration.test.ts": [
    "LI-boundary: exact mounts deny private reads and escape paths while descendants retain authorized access",
    "LI-refusal: unavailable capabilities and invalid policies refuse launch and probes release on every failure",
    "LI-term: verified graceful forwarding preserves production drain and exact application code or signal",
    "LI-kill: namespace and outer death terminate detached resistant descendants without touching siblings",
    "LI-parent: startup ready and active-probe parent death close the namespace before exit-sweep containment"
  ]
};

export function isolationCaseTitles(file, platform = process.platform) {
  const titles = requiredIsolationCases[file] ?? [];

  return platform === "darwin" && file === processCleanupSuite
    ? [...titles, "O-signal: rereads a retiring native helper without signalling an unverified member"]
    : titles;
}

export function assertCurrentReport(report, startedAt) {
  assert(Number.isSafeInteger(report.startTime) && report.startTime >= startedAt, "Missing or stale Vitest receipt");
  const count = report.testResults.reduce((total, suite) => total + suite.assertionResults.length, 0);

  assert(count > 0 && count === report.numTotalTests && count === report.numPassedTests,
    "Empty or partial Vitest receipt");
}

export function laneFailure(failure, cleanupErrors, signal) {
  const primary = failure ?? (signal ? new Error(`A/B runner interrupted by ${signal}`) : undefined);
  const errors = primary ? [primary, ...cleanupErrors] : cleanupErrors;

  if (errors.length <= 1) return errors[0];
  return new AggregateError(errors, "A/B execution and terminal cleanup failed");
}

export function validateLaneReport(report, files, platform = process.platform) {
  assert.equal(new Set(files).size, files.length, "A/B selected owning suite is duplicated");
  assert.equal(report.testResults.length, files.length, "A/B report suite count differs from selected owning suites");
  const resultsByFile = new Map(files.map((file) => [file, []]));

  for (const result of report.testResults) {
    const matched = files.filter((file) => result.name.replaceAll("\\", "/").endsWith(`/${file}`));

    assert.equal(matched.length, 1, `A/B unexpected or ambiguous owning suite: ${result.name}`);
    resultsByFile.get(matched[0]).push(result);
  }
  for (const file of files) {
    const matching = resultsByFile.get(file);

    assert.equal(matching.length, 1, `A/B missing or duplicated owning suite: ${file}`);
    const [result] = matching;

    assert(result.assertionResults.length > 0, `A/B discovery is empty: ${file}`);
    assert(result.assertionResults.every((item) => item.status === "passed"), `A/B case failed or was skipped: ${file}`);
    const requiredTitles = isolationCaseTitles(file, platform);

    for (const title of requiredTitles) {
      assert.equal(result.assertionResults.filter((item) => item.title === title).length, 1,
        `A/B required case missing or duplicated: ${file}: ${title}`);
    }
    if (laneSuites.isolation.includes(file) ||
      file === "test-support/__tests__/linux-isolation-driver.integration.test.ts" ||
      file === "test-support/__tests__/execution-ab-preflight.integration.test.ts")
      assert.equal(result.assertionResults.length, requiredTitles.length,
        `A/B unexpected isolation case: ${file}`);
  }
  assert.equal(report.numFailedTests, 0);
  assert.equal(report.numPendingTests, 0);
  assert.equal(report.numTodoTests ?? 0, 0);
  assert.equal(report.numRuntimeErrorTestSuites ?? 0, 0, "A/B unhandled runtime error");
  assert.equal(report.success, true, "A/B reporter recorded errors");
}

export async function runStageAbLane({ slice, files = slice === "isolation" ? isolationFiles() : laneSuites[slice], workspace, evidenceDirectory = process.env.MAISTER_TEST_EVIDENCE_DIR, owningInvocation }) {
  return runOwnedVitest({
    slice, files, evidenceDirectory, owningInvocation,
    buildWeb: slice === "isolation" && files.some(file => laneSuites.isolation.includes(file)),
    command(reportPath, concurrency) {
      const args = vitestArgs({ files, reportPath, concurrency });
      if (workspace) args.push("--config", workspace);
      return args;
    },
    validate: validateLaneReport,
  });
}

export async function runExternalIntegration() {
  const files = externalIntegrationFiles();
  const reviewed = JSON.parse(await readFile(new URL("./external-integration-titles.json", import.meta.url), "utf8"));
  assert.deepEqual(files, Object.keys(reviewed).sort(), "External owner inventory drift");
  return runOwnedVitest({
    slice: "web", files, buildWeb: true,
    evidenceDirectory: process.env.MAISTER_TEST_EVIDENCE_DIR,
    command: (reportPath, concurrency) => vitestArgs({ files, reportPath, concurrency }),
    validate(report) {
      validateLaneReport(report, files);
      assertCaseInventory(reviewed, report, fileURLToPath(new URL("../web/", import.meta.url)), "integration");
      const ids = assertExternalCollection("integration", report);
      console.log(JSON.stringify({ event: "external-collection", ids, suites: files.length, passed: report.numPassedTests }));
    },
  });
}

export function validateStandaloneReceipt(receipt, invocationId, project, expectedFiles) {
  assert.equal(receipt.invocationId, invocationId, "Foreign standalone receipt");
  assert(receipt.selected > 0, "Empty standalone Web selection");
  assert.deepEqual(receipt.projects, [project], "Unexpected standalone project");
  assert.deepEqual(receipt.files, receipt.requested, "Incomplete Web collection");
  assert.equal(receipt.passed, receipt.selected, "Incomplete standalone execution");
  assert.equal(receipt.retries, 0, "Retried standalone Web case");
  assert.match(receipt.digest, /^[a-f0-9]{64}$/);
  assert.equal(receipt.executed, receipt.digest, "Changed standalone Web titles");
  for (const file of expectedFiles)
    assert.equal(receipt.files.filter(name => name === file).length, 1, "Missing or ambiguous Web selection: " + file);
}

export async function runStandaloneWeb(project, filters) {
  assert(["integration", "qualification"].includes(project), "Unknown Web project");
  const files = filters.filter(value => value.endsWith("." + project + ".test.ts") && !value.startsWith("-"));
  const reporter = fileURLToPath(new URL("./standalone-case-reporter.mjs", import.meta.url));
  const customReporter = filters.some(value => /^--reporter(?:=|$)/.test(value));
  const customReport = customReporter || filters.some(value => /^--outputFile(?:[.=]|$)/.test(value));
  return runOwnedVitest({
    slice: "web", files, project, evidenceDirectory: process.env.MAISTER_TEST_EVIDENCE_DIR,
    command(reportPath) {
      return ["node_modules/vitest/vitest.mjs", "run", "--project", project, "--reporter=" + reporter,
        ...(customReporter ? [] : ["--reporter=default"]),
        ...(customReport ? [] : ["--reporter=json", "--outputFile=" + reportPath]), ...filters];
    },
    validate: customReport ? undefined : (report) => {
      assert(report.success && report.numPassedTests > 0, "Empty or failed standalone Web selection");
    },
  });
}

async function runOwnedVitest({ slice, files, evidenceDirectory, owningInvocation, buildWeb, command, validate, project }) {
  const startedAt = Date.now();
  const defaultConcurrency = laneConcurrency(availableParallelism(), slice);
  const concurrency = Math.min(defaultConcurrency, testMaxWorkers(process.env) ?? defaultConcurrency);
  assertSupportedNode(process.versions.node);
  assert(Object.hasOwn(laneSuites, slice ?? ""), "usage: run-stage-ab-tests.mjs web|supervisor|isolation");
  const cwd = fileURLToPath(new URL(`../${lanePackages[slice]}/`, import.meta.url));

  // A private nested control may pre-mint its own lane capability so its
  // parent can reclaim exact resources even if this runner dies before IPC.
  if (owningInvocation) assert.deepEqual(invocationFromEnvironment(), owningInvocation,
    "A/B supplied invocation must match the inherited private lane capability");
  await Promise.all(files.map((file) => access(resolve(cwd, file))));
  const directory = await mkdtemp(join(evidenceDirectory ?? tmpdir(), `maister-ab-${slice}-`));
  const invocation = owningInvocation ?? await createInvocation(directory);
  const reportPath = join(directory, "vitest.json");
  const env = { ...process.env, ...await fixtureProcessEnvironment(invocation), MAISTER_TEST_DOCKER_PROBE_TIMEOUT_MS: "30000" };

  // The outer lane owns the cold build budget. Real-Web suites must not
  // spend an individual case or hook timeout compiling the shared artifact.
  delete env.MAISTER_ISOLATION_WEB_BUILD_LOG;
  if (buildWeb) {
    env.MAISTER_ISOLATION_WEB_BUILD_LOG = join(directory, "next-build.log");
  }
  const args = ["--import", FIXTURE_WATCHDOG, ...command(reportPath, concurrency)];
  let child;
  let escalation;
  let caughtSignal;
  const observation = process.env.MAISTER_TEST_OBSERVATION_ID;
  const recordLane = process.env.MAISTER_TEST_CI_RECEIPT === "1" && observation && !project && slice !== "isolation";
  const timeModules = recordLane && slice === "web" && files.every(file => laneSuites.web.includes(file));
  if (recordLane) args.push("--reporter=" + fileURLToPath(new URL("./case-failure-reporter.mjs", import.meta.url)));
  if (timeModules) args.push("--reporter=" + fileURLToPath(new URL("./web-module-timing-reporter.mjs", import.meta.url)));
  // Nested Vitest helpers cannot publish evidence for their outer lane.
  delete env.MAISTER_TEST_CI_RECEIPT;
  let phase = "setup";
  let passed = null;
  let digest = null;
  let moduleMs = null;
  let failure;
  let status;
  const signalDeliveries = [];
  const acquisition = new AbortController();
  const onSignal = (signal) => {
    caughtSignal ??= signal;
    acquisition.abort(new Error(`A/B runner interrupted by ${signal}`));
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    signalDeliveries.push(signalInvocationGroup(invocation, child.pid, signal).catch((error) => {
      failure = failure ? new AggregateError([failure, error], "A/B group signal failed") : error;
      // The direct child is still ours; a failed group check never authorizes wider signaling.
      child.kill("SIGKILL");
    }));
    escalation ??= setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, 5_000);
  };
  const runChild = async (program, args, role) => {
    assert.equal(caughtSignal, undefined, `A/B runner interrupted by ${caughtSignal}`);
    const processChild = spawn(program, args, { cwd, stdio: "inherit", env, detached: true });

    child = processChild;
    const exited = new Promise((resolve, reject) => {
      processChild.once("error", reject);
      processChild.once("exit", (code, signal) => resolve({ code, signal }));
    });

    // Registration failure must not leave a concurrently rejected exit promise unobserved.
    void exited.catch(() => {});
    await registerSpawnedProcess(invocation, { role, caseName: slice, rootRole: "invocation", root: null, bootId: invocation.id, logFile: null }, processChild);
    return await exited;
  };
  const onInterrupt = () => onSignal("SIGINT");
  const onTerminate = () => onSignal("SIGTERM");

  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    await registerProcess(invocation, { role: "runner", caseName: slice, rootRole: "invocation", root: null, bootId: invocation.id, logFile: null }, process.pid);
    logInvocation(invocation, "lane-selection", {
      platform: process.platform, slice, files, concurrency,
      requiredCases: files.flatMap((file) => isolationCaseTitles(file)),
    });
    if (slice === "web" && project !== "qualification") {
      phase = "build";
      const build = await runChild("pnpm", ["--filter", "@maister/mcp", "--fail-if-no-match", "build"], "build");

      assert.equal(build.code, 0, `Web integration MCP build failed (exit ${build.code ?? build.signal})`);
    }
    if (slice !== "supervisor") {
      phase = "reaper";
      const reaper = await retainLaneReaper(acquisition.signal);

      logInvocation(invocation, "lane-reaper-retained", { role: "runner", caseName: slice, pid: process.pid, rootRole: "shared-reaper", containerId: reaper.containerId, sessionId: reaper.sessionId, outcome: "retained-until-runner-exit" });
    }
    phase = "vitest";
    const vitestStartedAt = Date.now();
    status = await runChild(process.execPath, args, "vitest");
    logInvocation(invocation, "lane-suite-complete", { pid: process.pid, caseName: slice, durationMs: Date.now() - startedAt });
    console.log(JSON.stringify({ slice, files, invocationId: invocation.id, ledger: invocation.directory, node: process.versions.node, bundledUndici: process.versions.undici, concurrency, reportPath, ...status }));
    assert.equal(caughtSignal, undefined, `A/B runner interrupted by ${caughtSignal}`);
    assert.equal(status.code, 0, "A/B integration runner failed");
    if (project) {
      const receipt = JSON.parse(await readFile(join(invocation.directory, "standalone.json"), "utf8"));
      validateStandaloneReceipt(receipt, invocation.id, project, files.map(file => resolve(cwd, file)));
      console.log(JSON.stringify({ event: "standalone-selection", project, selected: receipt.selected,
        filteredOrPending: receipt.filtered, digest: receipt.digest, fullLane: false }));
    }
    if (validate) {
      phase = "collection";
      const report = JSON.parse(await readFile(reportPath, "utf8"));

      if (!project) assertCurrentReport(report, vitestStartedAt);
      validate(report, files);
      if (recordLane) {
        const inventory = caseInventory(report, cwd, "integration");

        digest = createHash("sha256").update(JSON.stringify(inventory)).digest("hex");
        passed = report.numPassedTests;
        if (timeModules) {
          const rows = JSON.parse(await readFile(join(invocation.directory, "module-times.json"), "utf8"));
          const durations = new Map(rows);
          assert.equal(rows.length, files.length, "Wrong Web A/B timing count");
          assert.equal(durations.size, files.length, "Duplicate Web A/B timings");
          moduleMs = files.map(file => durations.get(resolve(cwd, file)));
          assert(moduleMs.every(ms => Number.isSafeInteger(ms) && ms > 0), "Invalid Web A/B timing");
        }
      }
      console.log(JSON.stringify({ slice, passed: report.numPassedTests, suites: report.testResults.length, concurrency, reportPath }));
    }
  } catch (error) {
    failure = failure ? new AggregateError([failure, error], "A/B execution and signal failed") : error;
  } finally {
    const cleanupStartedAt = Date.now();

    if (escalation) clearTimeout(escalation);
    await Promise.all(signalDeliveries);
    const cleanupErrors = await releaseInvocation(invocation, "A/B invocation");

    if (!failure && !caughtSignal) phase = cleanupErrors.length ? "cleanup" : "complete";
    failure = laneFailure(failure, cleanupErrors, caughtSignal);
    if (recordLane) {
      try {
        const receipt = { observation, phase, files, passed, digest, moduleMs, concurrency, cleanupErrors: cleanupErrors.length };

        await writeFile(join(directory, "lane.json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
      } catch (error) {
        failure = laneFailure(failure, [error]);
      }
    }
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    logInvocation(invocation, "lane-complete", { role: "runner", caseName: slice, pid: process.pid, pgid: 0, rootRole: "invocation", bootId: invocation.id, outcome: failure ? "failed" : "passed", reportPath, cleanupDurationMs: Date.now() - cleanupStartedAt, durationMs: Date.now() - startedAt });
  }
  if (failure) {
    try {
      const emitted = new Set();
      const maxLogs = 16;
      for (const record of await invocationRecords(invocation)) {
        if (record.kind === "process" && record.logFile && !emitted.has(record.logFile)) {
          if (emitted.size >= maxLogs) {
            logInvocation(invocation, "fixture-failure-truncated", { maxLogs, maxBytesPerLog: 16 * 1024 });
            break;
          }
          emitted.add(record.logFile);
          logInvocation(invocation, "fixture-failure", { role: record.role, caseName: record.caseName, pid: record.identity.pid, pgid: record.identity.pgid, rootRole: record.rootRole, bootId: record.bootId, outcome: "failed", logTail: await fixtureLogTail(invocation, record.logFile) });
        }
      }
    } catch (diagnosticError) {
      throw new AggregateError([failure, diagnosticError], "A/B failure and fixture diagnostics failed");
    }
    throw failure;
  }

  return { directory, reportPath, invocation, status };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await runStageAbLane(parseLaneInvocation(process.argv.slice(2)));
