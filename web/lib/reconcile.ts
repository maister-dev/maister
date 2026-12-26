import "server-only";

import type { SQL } from "drizzle-orm";
import type {
  CrashReason,
  StateTransitionResult,
} from "@/lib/runs/state-transitions";
import type { RunKind } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  ExecutionHosts,
  SupervisorSessionRecord,
} from "@/lib/execution-host";
import type {
  EvidenceCrashReason,
  PromptEvidenceClass,
} from "@/lib/reconcile-evidence";
import type { WorktreeInfo } from "@/lib/worktree";
import type { RunFlowOptions } from "@/lib/flows/graph/runner-core";

import { randomUUID } from "node:crypto";

import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  sharedAgentWorktreeBranchName,
  sharedAgentWorktreePath,
} from "@/lib/agents/workspace-paths";
import {
  childObligationCounts,
  hasUnobservedChildOutcome,
} from "@/lib/orchestrator/child-obligations";
import { cleanupRunMaterializations } from "@/lib/capabilities/cleanup";
import { getDb } from "@/lib/db/client";
import { hasPendingTakeoverResume } from "@/lib/flows/graph/ledger";
import * as schemaModule from "@/lib/db/schema";
import {
  executionAssignments as executionAssignmentRows,
  executionHosts as executionHostRows,
  runSessionIncarnations,
  runs as runRows,
  RUN_SYNC_TERMINAL_PHASES,
} from "@/lib/db/schema";
import { resolveCurrentNodeContext } from "@/lib/flows/graph/current-node-kind";
import {
  NO_PROMPT_EVIDENCE,
  resolveConsensusPoisonEvidence,
  resolveAgentPromptEvidence,
  resolvePoisonedPromptEvidence,
  resolvePromptEvidence,
} from "@/lib/reconcile-evidence-db";
import { EVIDENCE_CRASH_REASONS } from "@/lib/reconcile-evidence";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { listGraphOnlyCutoverRunIds } from "@/lib/queries/run-cutover";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { reconcileGraceSeconds } from "@/lib/instance-config";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { loadActiveRunSessionsByRunId } from "@/lib/runs/active-run-session";
import { routeCrashRecover } from "@/lib/runs/crash-recover-route";
import { reconcileClosedFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import {
  isTerminalRunStatus,
  TERMINAL_RUN_STATUSES,
} from "@/lib/runs/run-status-sets";
import { findSharedTreeWorkspace } from "@/lib/runs/shared-tree";
import {
  currentCoordinator,
  wakeParkedCoordinator,
} from "@/lib/flows/graph/coordinator-wake";
import { crashRunningRun } from "@/lib/runs/state-transitions";
import { hasSyncDriver } from "@/lib/runs/sync-driver-registry";
import {
  hasAgentSessionObserver,
  recordAgentObserverFailure,
  takeAgentObserverFailure,
} from "@/lib/agents/session-observer-registry";
import { promoteNextPending } from "@/lib/scheduler";
import { canRedriveConditionWait } from "@/lib/waits/lifecycle";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import { readAddressedWorkspaceStatus } from "@/lib/execution-host/workspace-preparation";
import { listWorktrees } from "@/lib/worktree";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  assignments,
  executionAssignments,
  executionCommands,
  hitlRequests,
  librarianConversations,
  librarianTurns,
  nodeAttempts,
  projects,
  runMessages,
  runs,
  runSyncAttempts,
  scratchRuns,
  spaceDiscussionTurns,
  tasks,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "reconcile",
  level: process.env.LOG_LEVEL ?? "info",
});

const PER_TICK_LIMIT = 100;
const PER_PASS_CONCURRENCY = 4;
// Server-owned liveness key: a session's (runId, stepId). It no longer backs the
// in-flight guard — that reads `liveByRun`, because a session's stepId is a label
// the host rewrites per prompt (see the comment at the guard). Its only remaining
// job is to de-duplicate the per-run session index built below, which the D3
// cutover stop and the identity-scan pass iterate whole.
function runStepKey(runId: string, stepId: string | null): string {
  return `${runId}\u0000${stepId ?? ""}`;
}

// --- T2.1: pure classifier ------------------------------------------------

export type ReconcileAction =
  | "skip"
  | "reattach"
  // A live agent session whose ONLY in-process reader is gone (web restart, or
  // the observer's supervisor exhausted its retries). Puts an observer back on
  // the session; it never drives a prompt and never writes run state — the
  // outcome still belongs to the run's own prompt owner.
  | "reobserve"
  | "redispatch"
  | "wake-coordinator"
  // ADR-175: a COMMITTED crash-recover intent whose dispatcher died. Re-entered
  // through the recover driver itself — one owner for the whole evidence →
  // close → dispatch sequence, instead of a second copy of that ordering here.
  | "recover"
  | "crash"
  // ADR-141: a `Running` run with a non-terminal `run_sync_attempts`
  // row is routed to the branch-sync recovery executor, NEVER the flow
  // reattach/redispatch arms.
  | "sync-recover"
  // An orphaned `Pending` child: it never started, so there is nothing to
  // recover — abandon it rather than surface a "Crashed" run that has no
  // session to resume, and stop the scheduler starting it under a dead
  // coordinator later.
  | "abandon"
  // ADR-185 (D19): a librarian run whose running turn lost its host. The turn
  // fails `host_lost`, its token dies, the run parks and the next queued turn
  // is admitted — a librarian run is never `Crashed`.
  | "librarian-park";

export type ReconcileReason =
  | "not-running"
  // ADR-185: the librarian turn's session is live — its owner settles it.
  | "live-librarian-session"
  // ADR-185 (D19): `running` turn × run not live, past grace.
  | "librarian-host-lost"
  | "worktree-gone"
  | "live-session"
  | "live-session-by-step"
  | "live-scratch-session"
  // Local input publication and the owned session-create lease have their
  // own deadlines. Neither has a host session yet.
  | "scratch-pre-create-leased"
  // A live agent session with / without an in-process observer.
  | "agent-observer-live"
  | "agent-observer-gone"
  | "gate-redispatch"
  | "live-cli-driver"
  | "addressed-cli-workload"
  | "cli-not-retry-safe"
  | "grace-window"
  | "agent-session-gone"
  // ADR-175: `Running` + `resume_started_at` set + a parked `current_step_id`,
  // past grace with no live session — the state a web death between the recover
  // claim and its dispatch leaves. Crashing it again would discard the
  // operator's decision; re-entry needs no second click.
  | "crash-recover-pending"
  // ADR-141 branch-sync recovery discriminants.
  | "sync-driver-live"
  | "sync-orphaned-live"
  | "sync-orphaned-idle"
  // M36 (ADR-095) T7.1: a Running child whose coordinator parent is gone
  // (terminal/missing) can no longer be coordinated → crash it. Also
  // the reason for a Pending/NeedsInput/NeedsInputIdle/Review orphan: the
  // action differs by status (abandon vs crash), the cause is the same.
  | "orphaned-child"
  // A parked sub-orchestrator whose OWN parent is gone. Routed through the
  // stuck path so its children are cascaded first — crashing it directly would
  // recreate the orphan problem one level down.
  | "orphaned-orchestrator"
  // A HumanWorking child of a dead coordinator: a human holds the worktree, so
  // reconcile MUST NOT terminalize it. Skipped, but at WARN — it needs a person.
  | "orphaned-human-working"
  // M36 (ADR-095) T7.1: a parked orchestrator whose session died, with no
  // pending children left and past the grace window → genuinely stuck → crash.
  | "orchestrator-stuck"
  // M36 (ADR-095) T7.1: a parked orchestrator that is still waiting on
  // non-terminal children (or whose session is live) → leave it parked.
  | "orchestrator-waiting"
  | "company-coordinator-wake-ready"
  // ADR-177: the current attempt's owned prompt reached the ledger — the flow
  // continuation worker drives the next node, so age proves nothing.
  | "evidence-applied"
  // ADR-177: a NAMED writer still owes the next move (the event consumer, the
  // prompt-owner worker, or the worker holding the application claim).
  | "evidence-pending"
  // ADR-177: the host says the turn is still running. Not a dead session.
  | "evidence-inflight"
  // ADR-177: the host restarted mid-turn and reported the turn lost.
  | "turn-lost"
  // ADR-177: pending evidence on a host whose event stream is `lost` — nobody
  // owes the next move, because it can never be ingested. The ONLY bound on
  // the `evidence-pending` skip.
  | "stream-lost"
  // ADR-177: owner application is quarantined or poisoned. The sub-reason
  // rides `node_attempts.error_code`, never a second `CrashReason` member.
  | "owner-poisoned";

export interface ReconcileInput {
  runStatus: string;
  runKind: RunKind;
  acpSessionId: string | null;
  currentStepId: string | null;
  currentNodeKind:
    | "ai_coding"
    | "cli"
    | "check"
    | "judge"
    | "guard"
    | "wait"
    | "publish"
    | "human"
    | "form"
    | "orchestrator"
    | "consensus"
    | null;
  worktreeExists: boolean;
  liveSession: boolean;
  // True when the supervisor reports a LIVE session for this run's
  // (runId, currentStepId) but it did NOT match by acp_session_id — i.e. the
  // run row's acp_session_id is still null because the agent node's prompt is
  // in-flight (it is persisted only AFTER the prompt returns). The node is
  // genuinely running; reconcile must NOT crash it. Default false/omitted.
  liveRunStepSession?: boolean;
  // Database-clock lease bound to the active current assignment.
  cliDriverActive?: boolean;
  // Durable host-owned workspace.run receipt or persisted actionCompletion on
  // the active assignment: continuation owns completion without re-running.
  addressedCliWorkloadOwned?: boolean;
  // ADR-175: this run carries a committed crash-recover intent that no driver
  // has taken yet (`resume_started_at` set with `current_step_id` parked).
  // Resolved by the caller from the run row; the classifier stays pure.
  crashRecoverPending?: boolean;
  // Local upload recovery or a claimed session create (120 s > 90 s grace).
  scratchPreCreateLeased?: boolean;
  resumeStartedAt: Date | null;
  latestAttemptStartedAt: Date | null;
  nowMs: number;
  graceSeconds: number;
  // M36 (ADR-095) T7.1: the run's delegator (null for a top-level run). When
  // set, the sweep also loads `parentStatus` so an orphaned child (parent
  // terminal/missing) is caught regardless of session liveness.
  parentRunId?: string | null;
  // The parent run's status, loaded by the sweep when `parentRunId` is set;
  // null when the parent row is missing (a hard orphan) OR there is no parent.
  // The pure classifier reads it ONLY when `parentRunId` is non-null.
  parentStatus?: string | null;
  // M36 (ADR-095) T7.1: meaningful only for the WaitingOnChildren pass — true
  // when the parked orchestrator still has at least one non-terminal child, so
  // it must stay parked (a later child-terminal event wakes it). Default false.
  hasPendingChildren?: boolean;
  nativeCoordinator?: boolean;
  // ADR-141: true when this run has a non-terminal `run_sync_attempts`
  // row (an in-flight branch sync). Routes the run to branch-sync recovery BEFORE
  // the flow reattach/redispatch arms so a sync row is never mis-driven as a
  // graph session. Default false.
  activeSyncAttempt?: boolean;
  // ADR-141: true when an in-process sync driver owns this run in THIS
  // process (registry membership). The skip-vs-abort discriminant for a live
  // resolver session: WITH a driver → healthy (skip); WITHOUT one (post-restart)
  // → orphaned (W2 recover). Default false.
  syncDriverActive?: boolean;
  // True when an in-process observer reads this run's live agent session in
  // THIS process (`@/lib/agents/session-observer-registry`). Same skip-vs-recover
  // shape as `syncDriverActive`: WITH an observer → healthy (skip); WITHOUT one
  // → the session is live and unread (a web restart, or the observer's
  // supervisor gave up) → re-observe. Read ONLY for `runKind === "agent"`.
  // Default false — a fresh process has no observers, which is exactly the
  // state that needs recovery.
  agentObserverActive?: boolean;
  retainedSpecialistWait?: boolean;
  // ADR-177: the classification of the current attempt's newest owned
  // `session.prompt` command. Resolved by the caller (cheap SQL, plus ONE
  // `GET /commands/{id}` receipt probe for an `accepted` row with no terminal
  // evidence); the classifier stays pure. `none` for every non-flow run and for
  // every arm other than the no-live-session agent branch.
  promptEvidence?: PromptEvidenceClass;
  // ADR-177: the host holding that command has an `execution_event_streams` row
  // in state `lost`, so the pending evidence can never be ingested. The ONLY
  // bound on `evidence-pending` — read from `commandStreamLost()`, never a timer.
  promptEvidenceStreamLost?: boolean;
}

export interface ReconcileDecision {
  action: ReconcileAction;
  reason: ReconcileReason;
}

// ADR-176 D1: the single mapping from the shared crash-recover route to this
// classifier's vocabulary. Total, so neither arm can silently grow a case the
// continuation worker does not also serve; `reattach` maps to the same
// `live-session` reason the non-recover live arm returns, and `wait` to the
// same `grace-window` skip, which is what keeps this refactor byte-identical.
function crashRecoverClassification(
  input: ReconcileInput,
  liveSession: boolean,
): ReconcileDecision {
  const route = routeCrashRecover({
    liveSession,
    resumeStartedAt: input.resumeStartedAt,
    latestAttemptStartedAt: input.latestAttemptStartedAt,
    nowMs: input.nowMs,
    graceSeconds: input.graceSeconds,
  });

  if (route === "reattach")
    return { action: "reattach", reason: "live-session" };
  if (route === "wait") return { action: "skip", reason: "grace-window" };

  return { action: "recover", reason: "crash-recover-pending" };
}

// Pure (no db/clock): the §0.3 decision table, asserted in EXACT order. A
// scratch or platform-agent run carries no compiled graph node, so when it
// reaches the no-live-session branch its kind is FORCED to 'ai_coding'
// regardless of currentNodeKind. That forcing is reached only there: a live
// session short-circuits both kinds earlier (`live-scratch-session` /
// `agent-observer-live|gone`).
export function classifyRunReconcile(
  input: ReconcileInput,
  runId?: string,
): ReconcileDecision {
  const decision = classifyInner(input);

  log.debug(
    { runId, action: decision.action, reason: decision.reason },
    "[reconcile.classify]",
  );

  return decision;
}

// The delegator can no longer drive this run: its parent row is in ANY
// terminal status, or missing. The single predicate every orphan arm keys on.
// Keyed on TERMINAL_RUN_STATUSES, not on the two statuses a cascade writes:
// a `Running` orchestrator that trips its own run-scope budget or fails at a
// node goes `Failed` WITHOUT cascading, and a `Done` coordinator can leave a
// child behind too — both stranded their children while only Crashed/Abandoned
// counted as death. The candidate loader below MUST use the same set.
function coordinatorGone(input: ReconcileInput): boolean {
  return (
    input.parentRunId != null &&
    (input.parentStatus == null || isTerminalRunStatus(input.parentStatus))
  );
}

// Non-Running statuses a child can be stranded in under a dead coordinator.
// The candidate loader fetches these ONLY when the parent is gone, so the
// orphan arm is the sole thing that can fire for them; a healthy-parent run in
// any of these statuses is never a candidate and would `not-running` anyway.
const ORPHANABLE_PAUSED_STATUSES: ReadonlySet<string> = new Set([
  "NeedsInput",
  "NeedsInputIdle",
  "Review",
]);

// ADR-185 (D19): a librarian run is driven by its current turn, never by a
// graph, and parks between turns. Reconcile owns exactly one window: a
// `Running` run whose session is gone past grace. Queued and admitted turns
// belong to admission; a live session belongs to the turn's prompt owner.
function classifyLibrarian(input: ReconcileInput): ReconcileDecision {
  if (input.runStatus !== "Running")
    return { action: "skip", reason: "not-running" };
  if (input.liveSession || input.liveRunStepSession)
    return { action: "skip", reason: "live-librarian-session" };
  const anchorMs = mostRecentMs(
    input.resumeStartedAt,
    input.latestAttemptStartedAt,
  );

  if (anchorMs !== null && (input.nowMs - anchorMs) / 1000 < input.graceSeconds)
    return { action: "skip", reason: "grace-window" };

  return { action: "librarian-park", reason: "librarian-host-lost" };
}

function classifyInner(input: ReconcileInput): ReconcileDecision {
  if (input.runKind === "librarian" || input.runKind === "space_librarian")
    return classifyLibrarian(input);

  // 0. M36 (ADR-095) T7.1: a parked orchestrator (WaitingOnChildren). It is
  //    woken by a child-terminal event (orchestrator_resume) or a manual resume,
  //    so it is NOT crashed while it can still be woken. Crash it ONLY when it is
  //    genuinely stuck: no live session, no non-terminal children remain, AND
  //    past the grace window. A live session (came back) or remaining pending
  //    children → leave it parked.
  if (input.runStatus === "WaitingOnChildren") {
    // A sub-orchestrator whose own coordinator is gone can never be woken by
    // it — checked BEFORE liveness/pending/grace, which only describe whether
    // it could still be resumed by a parent that no longer exists.
    if (coordinatorGone(input)) {
      return { action: "crash", reason: "orphaned-orchestrator" };
    }
    if (input.liveSession) {
      return { action: "skip", reason: "orchestrator-waiting" };
    }
    if (input.hasPendingChildren) {
      return { action: "skip", reason: "orchestrator-waiting" };
    }
    if (input.nativeCoordinator)
      return {
        action: "wake-coordinator",
        reason: "company-coordinator-wake-ready",
      };

    const anchorMs = mostRecentMs(
      input.resumeStartedAt,
      input.latestAttemptStartedAt,
    );

    if (
      anchorMs !== null &&
      (input.nowMs - anchorMs) / 1000 < input.graceSeconds
    ) {
      return { action: "skip", reason: "grace-window" };
    }

    return { action: "crash", reason: "orchestrator-stuck" };
  }

  // 0.5. Orphans in a NON-Running status. The Running-only allow-list below
  //      used to hide these forever: a Running orchestrator that crashes via
  //      worktree-gone / heartbeat does not cascade, so its children were left
  //      in whatever status they held — a Pending child kept its queue place
  //      and promoteNextPending would start it under a dead coordinator; a
  //      paused or reviewing child waited on a resume that could never come.
  if (coordinatorGone(input)) {
    if (input.runStatus === "Pending" || input.runStatus === "Waiting") {
      return { action: "abandon", reason: "orphaned-child" };
    }
    if (ORPHANABLE_PAUSED_STATUSES.has(input.runStatus)) {
      return { action: "crash", reason: "orphaned-child" };
    }
    if (input.runStatus === "HumanWorking") {
      return { action: "skip", reason: "orphaned-human-working" };
    }
  }

  // A retained permission wait can adopt its observer without applying the answer or issuing a prompt.
  if (
    input.retainedSpecialistWait &&
    input.runStatus === "NeedsInput" &&
    input.runKind === "agent" &&
    input.liveSession &&
    input.worktreeExists
  )
    return input.agentObserverActive
      ? { action: "skip", reason: "agent-observer-live" }
      : { action: "reobserve", reason: "agent-observer-gone" };

  // 1. allow-list: reconcile only owns `Running` rows outside retained waits.
  if (input.runStatus !== "Running") {
    return { action: "skip", reason: "not-running" };
  }

  // 2. worktree gone: cannot continue regardless of session/node.
  if (!input.worktreeExists) {
    return { action: "crash", reason: "worktree-gone" };
  }

  // 2.5. M36 (ADR-095) T7.1: an orphaned child — a Running run whose delegator
  //      parent is gone (terminal/missing). The coordinator can no
  //      longer drive it, so crash it. Checked BEFORE the session/grace checks
  //      so an orphan is caught even while its own session still looks live.
  if (coordinatorGone(input)) {
    return { action: "crash", reason: "orphaned-child" };
  }

  // 2.75. ADR-141: a `Running` run with an in-flight branch sync
  //       (a non-terminal `run_sync_attempts` row). This is the AGENT resolver
  //       path (mechanical sync never leaves `Review`). It is checked BEFORE the
  //       live-session/node-kind arms so a sync row NEVER enters
  //       `runResumedSession`/`redispatch` — those would mis-drive it as a graph
  //       session. The skip-vs-abort discriminant is the in-proc driver registry:
  //         - live session WITH a driver → healthy, skip (a periodic sweep during
  //           an active in-process resolver);
  //         - live session WITHOUT a driver → orphaned session (post-restart, when
  //           the registry is empty) → W2 recover (tear down + abort);
  //         - no live session → W2/W3 recover (idempotent re-verify → finalize or
  //           abort).
  if (input.activeSyncAttempt) {
    // The REGISTRY is the discriminant, and it must be consulted FIRST — it is
    // the only signal that means "a driver in THIS process owns this run".
    // `liveSession` cannot gate it: that answers "does a supervisor session
    // exist", which is a different question, and nesting this skip under it once
    // made the skip unreachable — every live resolver classified as an orphan,
    // and the sweep hard-reset the worktree under the running agent and released
    // its claim.
    if (input.syncDriverActive) {
      return { action: "skip", reason: "sync-driver-live" };
    }

    // No driver here → a post-restart orphan. `liveSession` only distinguishes
    // W2 (a supervisor session still up → tear it down) from W3 (already gone).
    if (input.liveSession) {
      return { action: "sync-recover", reason: "sync-orphaned-live" };
    }

    return { action: "sync-recover", reason: "sync-orphaned-idle" };
  }

  // A quarantined or poisoned prompt has no writer left, live session or not
  // (ADR-184 amendment 2026-09-28): reattaching or re-dispatching only re-runs
  // a driver that meets the same command and yields again. Ahead of the live
  // arm, like the consensus arm it widened, and for every node kind.
  if (
    input.runKind === "flow" &&
    (input.promptEvidence === "poisoned" ||
      input.promptEvidence === "quarantined")
  )
    return { action: "crash", reason: "owner-poisoned" };

  // 3. A live Flow session is recovered through its durable graph driver.
  //
  // Liveness alone does not authorize a continuation prompt: the original
  // driver may still own the turn. runFlow claims the durable lease and reuses
  // the immutable command when recovery is needed. A scratch run is
  // a plain conversational dialog — after a turn ends (`end_turn`) its session
  // stays live waiting for the NEXT user message; it has no prior tool call and
  // no stored HITL intent. Reattaching such a run drives a continuation prompt
  // it can never satisfy and the watchdog crashes it (`resume-prompt-no-
  // permission`). A live `Running` scratch dialog is healthy → skip it; the
  // next user message resumes it through the scratch message path, not here.
  //
  // An agent run (platform agent, consensus draft, orchestrator child) has no
  // continuation driver either — its live path is a single in-process OBSERVER
  // of the canonical stream (`consumeAgentSession`). This arm used to return
  // `reattach`, which the sweep then refused for every non-flow kind, so a run
  // whose observer was gone held a live session nobody read until the session
  // died and the sweep crashed it under a borrowed name. Give it an observer
  // back instead; with one already running here, it is healthy → skip. The
  // branch ORDER is unchanged — both outcomes replace what was previously
  // classified `reattach` and then discarded as a no-op skip.
  if (input.liveSession) {
    if (input.runKind === "scratch") {
      return { action: "skip", reason: "live-scratch-session" };
    }
    if (input.runKind === "agent") {
      return input.agentObserverActive
        ? { action: "skip", reason: "agent-observer-live" }
        : { action: "reobserve", reason: "agent-observer-gone" };
    }

    // ADR-176 D1: a committed recover intent is routed by the SHARED decision
    // the continuation worker also asks, so the two cannot hold different views
    // of when `driveResume` is safe. Liveness outranks grace here exactly as it
    // does in the helper, which is why this arm precedes the grace guard below.
    if (input.crashRecoverPending)
      return crashRecoverClassification(input, true);

    return { action: "reattach", reason: "live-session" };
  }

  // 3.5. The supervisor has a LIVE session for this (runId, stepId) but it did
  // not match by acp_session_id — the run row's acp_session_id is null because
  // the agent node's prompt is still in-flight (persisted only AFTER it
  // returns). The node is genuinely running: do NOT crash it (the bug this
  // guards), and do NOT reattach (that would double-drive an actively-running
  // node). Skip; a later sweep handles a real orphan once the session resolves.
  if (input.liveRunStepSession) {
    return { action: "skip", reason: "live-session-by-step" };
  }

  // 4. no live session — branch on node kind. Scratch and platform-agent
  //    runs carry no compiled graph node; both behave as an agent node.
  const kind: ReconcileInput["currentNodeKind"] =
    input.runKind === "scratch" || input.runKind === "agent"
      ? "ai_coding"
      : input.currentNodeKind;

  if (kind === "cli") {
    if (input.cliDriverActive)
      return { action: "skip", reason: "live-cli-driver" };
    if (input.addressedCliWorkloadOwned)
      return { action: "skip", reason: "addressed-cli-workload" };
    const anchorMs = mostRecentMs(
      input.resumeStartedAt,
      input.latestAttemptStartedAt,
    );

    if (
      anchorMs !== null &&
      (input.nowMs - anchorMs) / 1000 < input.graceSeconds
    )
      return { action: "skip", reason: "grace-window" };

    // A dead driver may have partial side effects — never silently re-run.
    return { action: "crash", reason: "cli-not-retry-safe" };
  }

  if (kind === "ai_coding" || kind === "orchestrator") {
    // M36 (ADR-095): an orchestrator node is a live agent session — same
    // grace-window-then-crash treatment as ai_coding.
    // ADR-175: past grace with a committed crash-recover intent still unclaimed
    // means the operator's Recover lost its dispatcher, NOT that the run is
    // unrecoverable. Crashing it here is what made a recovered run loop: the
    // click is discarded and the operator has to click again. Ordered AFTER the
    // grace guard so a live dispatch in flight is never raced.
    //
    // ADR-176 D1: when the intent is committed, the grace-vs-recover split is
    // the SHARED decision (`wait` <=> this classifier's `grace-window` skip),
    // so the sweep and the continuation worker cannot disagree about when a
    // dispatch may still be in flight. Reaching here means no live session.
    if (input.crashRecoverPending)
      return crashRecoverClassification(input, false);

    if (input.runKind === "scratch" && input.scratchPreCreateLeased) {
      return { action: "skip", reason: "scratch-pre-create-leased" };
    }

    // ADR-177: evidence BEFORE the grace anchor. The grace window is a timer
    // standing in for evidence; where evidence exists it answers directly, and
    // only `none` falls through to the timer. An exhaustive `satisfies` map
    // rather than an if-chain, so a future `PromptEvidenceClass` member is a
    // compile error instead of a silent fall-through to `agent-session-gone`.
    const evidence = evidenceClassification(input);

    if (evidence) return evidence;

    // Anchor = the MORE RECENT non-null of resume/latest-attempt. Within grace
    // (strict <) → skip; past grace (incl. both null) → crash.
    const anchorMs = mostRecentMs(
      input.resumeStartedAt,
      input.latestAttemptStartedAt,
    );

    if (
      anchorMs !== null &&
      (input.nowMs - anchorMs) / 1000 < input.graceSeconds
    ) {
      return { action: "skip", reason: "grace-window" };
    }

    return { action: "crash", reason: "agent-session-gone" };
  }

  // check / judge / guard / human / form / null → retry-safe graph re-dispatch.
  return { action: "redispatch", reason: "gate-redispatch" };
}

// ADR-177 D2. `null` means "this classifier has nothing to say" — the caller
// falls through to the grace arms, which is the `none` path and the ONLY path
// the grace window still governs.
//
// Every skip arm fires REGARDLESS of grace: a run whose result is still on its
// way must never be crashed for being old. Every crash arm fires regardless of
// grace too, for the mirror reason — waiting out a timer adds nothing once the
// evidence says no writer is coming.
const EVIDENCE_DECISIONS = {
  none: null,
  applied: { action: "skip", reason: "evidence-applied" },
  applying: { action: "skip", reason: "evidence-pending" },
  pending_application: { action: "skip", reason: "evidence-pending" },
  pending_ingest: { action: "skip", reason: "evidence-pending" },
  inflight: { action: "skip", reason: "evidence-inflight" },
  turn_lost: { action: "crash", reason: "turn-lost" },
  quarantined: { action: "crash", reason: "owner-poisoned" },
  poisoned: { action: "crash", reason: "owner-poisoned" },
} as const satisfies Record<PromptEvidenceClass, ReconcileDecision | null>;

function evidenceClassification(
  input: Pick<
    ReconcileInput,
    "runKind" | "promptEvidence" | "promptEvidenceStreamLost"
  >,
): ReconcileDecision | null {
  if (input.runKind !== "flow" && input.runKind !== "agent") return null;
  // A finished old agent turn cannot hold a current Run merely by existing.
  if (
    input.runKind === "agent" &&
    ["none", "applied", "pending_ingest", "inflight"].includes(
      input.promptEvidence ?? "none",
    )
  )
    return null;
  const decision = EVIDENCE_DECISIONS[input.promptEvidence ?? "none"];

  if (!decision) return null;

  // The only bound on the skip arms, and it is a state another sweep pass wrote
  // — never a timer this one keeps.
  //
  // It applies to exactly the two classes whose evidence is still ON THE HOST:
  // `pending_ingest` (the terminal event was never ingested) and `inflight`
  // (the turn is still running there). A dead stream makes those unreachable.
  //
  // It deliberately does NOT apply to `pending_application`, `applying` or
  // `applied`: for those the evidence has ALREADY been ingested and the writer
  // that owes the next move reads it from Postgres, not from the stream. The
  // stream's health cannot stall them, and crashing them would discard a result
  // that already landed — the precise failure the evidence arms exist to
  // prevent, reintroduced by their own bound.
  if (
    input.promptEvidenceStreamLost &&
    (input.promptEvidence === "pending_ingest" ||
      input.promptEvidence === "inflight")
  )
    return { action: "crash", reason: "stream-lost" };

  return decision;
}

function mostRecentMs(a: Date | null, b: Date | null): number | null {
  const am = a?.getTime() ?? null;
  const bm = b?.getTime() ?? null;

  if (am === null) return bm;
  if (bm === null) return am;

  return Math.max(am, bm);
}

// --- T2.2: sweep ----------------------------------------------------------

export interface RunReconcileSweepOptions {
  db?: Db;
  executionHosts?: ExecutionHosts;
  listWorktrees?: (repoPath: string) => Promise<WorktreeInfo[]>;
  // ADR-175: the sweep's reattach arm must be able to pass the crash-resume
  // signal, so the injection point carries the runner's options.
  runFlow?: (
    runId: string,
    opts?: Pick<
      RunFlowOptions,
      "crashResume" | "orchestratorResume" | "consensusResume"
    >,
  ) => Promise<void> | void;
  now?: () => Date;
}

export interface ReconcileSweepSummary {
  candidates: number;
  crashed: number;
  redispatched: number;
  reattached: number;
  skipped: number;
  // M43: D2 clears persisted ACP handles, so a surviving old supervisor
  // process is stopped by run identity before normal Running-only reconcile.
  cutoverSessionsStopped: number;
  // ADR-121 (T15, F1): stale C2 admission claims (tasks.queue_claimed_at set, no
  // run minted, past the grace window — a crash between claim and launchRun) cleared
  // this tick so the task becomes re-eligible.
  staleClaimsCleared: number;
  // ADR-141: `Running` runs with an in-flight branch sync recovered this
  // tick via the branch-sync recovery executor (W2/W3). A driver-owned live sync is
  // counted in `skipped`, not here.
  syncRecovered: number;
  // Live agent sessions handed a fresh in-process observer this tick. A session
  // this process already observes is counted in `skipped`, not here.
  reobserved: number;
  // Codex review F2 (ADR-163): live supervisor sessions found under an
  // `Abandoned` run row and stopped this tick — the recovery path for a
  // cascade whose best-effort session teardown did not complete.
  orphanSessionsReaped: number;
  // ADR-166 D7/D8: ACTIVE assignments whose adopted workspace handle the host
  // no longer knows (WARN `workspace-handle-lost`; the next create re-adopts).
  handlesLost: number;
  // Orphaned `Pending` children abandoned this tick (never started under a
  // coordinator that is now gone) — distinct from `crashed`, which is a
  // recoverable outcome; these have nothing to recover.
  abandoned: number;
  // ADR-175: runs carrying a committed crash-recover intent (`resume_started_at`
  // set with a parked `current_step_id`) that this tick re-entered through the
  // single-winner crash-resume claim rather than the bare `runFlow(runId)` the
  // already-owned graph guard no-ops. Counts BOTH arms — the `recover` action
  // (no live session, handed to `driveResume`) and the `reattach` action (live
  // session) — so it is NOT a subset of `reattached`; only the reattach half
  // overlaps it.
  crashRecoverReentered: number;
  // ADR-175: `Running` runs found holding a LIVE session with no driver lease.
  // The state is not silently skipped any more — a reattach goes out and this
  // counter makes the classification visible to an operator rather than only to
  // a log grep. A subset of `reattached`.
  runningIdleSession: number;
  // ADR-177: candidates SKIPPED this tick because a named writer still owes the
  // next move (`evidence-pending` + `evidence-inflight`). Before the evidence
  // arms existed these runs were CRASHED as `agent-session-gone`, so a non-zero
  // reading here measures exactly what the grace timer used to discard.
  evidencePending: number;
  // ADR-177: candidates skipped because the turn's result already reached the
  // ledger — the flow continuation worker drives the next node.
  evidenceApplied: number;
  // ADR-177: runs crashed through the shared boundary because the host reported
  // the turn lost, or because its stream can never deliver the evidence.
  turnLost: number;
  // ADR-177: runs crashed because owner application is quarantined or poisoned.
  ownerPoisoned: number;
}

const ZERO_SUMMARY: ReconcileSweepSummary = {
  candidates: 0,
  crashed: 0,
  abandoned: 0,
  redispatched: 0,
  reattached: 0,
  skipped: 0,
  cutoverSessionsStopped: 0,
  staleClaimsCleared: 0,
  syncRecovered: 0,
  reobserved: 0,
  orphanSessionsReaped: 0,
  handlesLost: 0,
  crashRecoverReentered: 0,
  runningIdleSession: 0,
  evidencePending: 0,
  evidenceApplied: 0,
  turnLost: 0,
  ownerPoisoned: 0,
};

// ADR-121 (T15): a C2 admission claim (tasks.queue_claimed_at) is held only across
// the worktree-first launchRun window; the gate clears it on run-exists or failure.
// A claim older than this grace window means the claimer crashed between the CAS and
// launchRun — the sweep clears it so the task re-enters the funnel. Generous so it
// never races a slow-but-live launch (git clone + capability materialize).
const STALE_QUEUE_CLAIM_GRACE_MS = 10 * 60 * 1000;
const TERMINAL_ASSIGNMENT_CLEANUP_STATUSES = [
  "Done",
  "Failed",
  "Abandoned",
  "Crashed",
] as const;

// Exported for the exhaustiveness assertion in `reconcile-classify.test.ts`.
// The `default` arm below is a silent absorber by design (only crash reasons
// reach a crash dispatch), and a new member added without a `case` would be
// recorded as `agent-session-gone` while every status-only test stayed green.
// A unit check over the union is the only thing that closes that.
export function mapReasonToCrashReason(reason: ReconcileReason): CrashReason {
  switch (reason) {
    case "worktree-gone":
      return "worktree-gone";
    case "agent-session-gone":
      return "agent-session-gone";
    case "cli-not-retry-safe":
      return "cli-not-retry-safe";
    case "orphaned-child":
    case "orphaned-orchestrator":
      return "orphaned-child";
    case "orchestrator-stuck":
      return "orchestrator-stuck";
    // ADR-177. These three exist so a lost turn, a dead stream and a poisoned
    // application stop hiding inside `agent-session-gone`. The `default` below
    // would have absorbed them silently — a run would still be `Crashed` and a
    // test asserting only the status would still pass, while measuring nothing.
    // `crashReasonExhaustiveness` in the unit suite is what keeps that closed.
    case "turn-lost":
      return "turn-lost";
    case "stream-lost":
      return "stream-lost";
    case "owner-poisoned":
      return "owner-poisoned";
    default:
      // Defensive: only crash reasons reach a crash dispatch.
      return "agent-session-gone";
  }
}

type CandidateRow = {
  runId: string;
  runKind: RunKind;
  status: string;
  retainedSpecialistWait?: boolean;
  companyId?: string | null;
  assignmentId: string | null;
  acpSessionId: string | null;
  currentStepId: string | null;
  resumeStartedAt: Date | null;
  runStartedAt: Date | null;
  flowId: string | null;
  flowRevisionId: string | null;
  // M36 (ADR-095) T7.1: the delegator (null for a top-level run). Drives
  // orphan detection (Running children) and routes the cascade (WaitingOnChildren).
  parentRunId: string | null;
  taskId: string | null;
  // null = no workspaces row (M34 agent runs with workspace none/repo_read).
  worktreePath: string | null;
  workspaceOwnership: typeof workspaces.$inferSelect.ownershipKind | null;
  workspaceRemovedAt: Date | null;
  // null = a project-less run (the Studio local-package AI assistant). Such a
  // run has no parent repo, so there is no worktree to lose either.
  projectId: string | null;
  repoPath: string | null;
  // ADR-141: the run has a non-terminal `run_sync_attempts` row.
  activeSyncAttempt: boolean;
};

async function runWithConcurrency<T>(
  items: ReadonlyArray<T>,
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workers: Promise<void>[] = [];

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;

      if (idx >= items.length) return;
      await fn(items[idx]);
    }
  }

  for (let i = 0; i < Math.min(limit, items.length); i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
}

// ADR-166 D7/D8: a read-only handle check for ACTIVE assignments — a host
// that forgot a handle it adopted (state dir wiped) → WARN
// `workspace-handle-lost`; the next create self-heals by re-adopting. Never
// throws: a host outage or a refused lookup is logged once and the tick goes
// on.
async function checkWorkspaceHandles(args: {
  db: Db;
  hosts: ExecutionHosts;
  assignmentScope?: SQL<boolean>;
}): Promise<number> {
  let lost = 0;

  try {
    const rows = (await args.db
      .select({
        id: executionAssignments.id,
        runId: executionAssignments.runId,
        executionWorkspaceId: executionAssignments.executionWorkspaceId,
      })
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.state, "active"),
          isNotNull(executionAssignments.executionWorkspaceId),
          args.assignmentScope,
        ),
      )
      .limit(500)) as Array<{
      id: string;
      runId: string;
      executionWorkspaceId: string;
    }>;

    await runWithConcurrency(rows, PER_PASS_CONCURRENCY, async (row) => {
      try {
        const { admin, client } = await args.hosts.executionFor(row.runId, { assignmentId: row.id });
        if (client.host.kind === "outbound") {
          const [workspace] = await args.db.select().from(workspaces).where(and(
            eq(workspaces.executionHostId, client.host.id),
            eq(workspaces.executionWorkspaceId, row.executionWorkspaceId),
            isNull(workspaces.removedAt),
          )).limit(1);
          if (!workspace)
            throw new MaisterError("PRECONDITION", "The bound workspace has no retained address", {
              details: { reason: "workspace_preparation_pending" },
            });
          await readAddressedWorkspaceStatus(args.db as unknown as ExecutionDb, workspace);
          return;
        }
        const record = await admin.getWorkspace(row.executionWorkspaceId);

        if (record !== null) return;
        lost += 1;
        log.warn(
          { runId: row.runId, assignmentId: row.id, executionWorkspaceId: row.executionWorkspaceId },
          "workspace-handle-lost",
        );
      } catch (error) {
        if (isMaisterError(error) && error.details?.httpStatus === 404 &&
          error.details.reason === "resource_not_found") {
          lost += 1;
          log.warn({ runId: row.runId, assignmentId: row.id, executionWorkspaceId: row.executionWorkspaceId }, "workspace-handle-lost");
          return;
        }
        log.warn(
          { runId: row.runId, assignmentId: row.id, errorType: error instanceof Error ? error.name : typeof error },
          "reconcile: owning host workspace inventory unavailable",
        );
      }
    });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "reconcile sweep: workspace handle check skipped",
    );
  }

  return lost;
}

async function stopGraphOnlyCutoverSessions(args: {
  db: Db;
  records: readonly SupervisorSessionRecord[];
  hosts: ExecutionHosts;
}): Promise<number> {
  let cutoverRunIds: Set<string>;

  try {
    cutoverRunIds = await listGraphOnlyCutoverRunIds(args.db);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "[FIX:M43] reconcile could not load D2 cut-over runs — leaving supervisor sessions untouched",
    );

    return 0;
  }

  const candidates = args.records.filter(
    (record) => record.status === "live" && cutoverRunIds.has(record.runId),
  );
  let stopped = 0;

  await runWithConcurrency(candidates, PER_PASS_CONCURRENCY, async (record) => {
    try {
      await (
        await args.hosts.forRun(record.runId, { teardown: true })
      ).deleteSession(record.sessionId);
      stopped += 1;
      log.warn(
        { runId: record.runId, sessionId: record.sessionId },
        "[FIX:M43] stopped stale supervisor session for D2 cut-over run",
      );
    } catch (err) {
      log.warn(
        {
          runId: record.runId,
          sessionId: record.sessionId,
          err: err instanceof Error ? err.message : String(err),
        },
        "[FIX:M43] failed to stop stale supervisor session for D2 cut-over run",
      );
    }
  });

  return stopped;
}

// Codex review F2 (ADR-163): a live supervisor session under an `Abandoned`
// row is an orphan. The cascade flips a descendant's row BEFORE its session
// teardown runs and that teardown is best-effort, so a web crash or a
// supervisor hiccup between the two leaves an agent spending under a terminal
// row the Running-only candidate query never revisits. Allow-list exactly
// `Abandoned` — the one status the cascade writes.
async function reapAbandonedRunSessions(args: {
  db: Db;
  records: readonly SupervisorSessionRecord[];
  // ADR-166: the stop rides the run's own teardown-bound client (fenced +
  // ledgered), so the reaper hands over the whole record, not a bare id.
  stopSession: (record: SupervisorSessionRecord) => Promise<void>;
}): Promise<number> {
  const live = args.records.filter((record) => record.status === "live");
  const liveRunIds = [...new Set(live.map((record) => record.runId))];

  if (liveRunIds.length === 0) return 0;

  let abandonedRunIds: Set<string>;

  try {
    const rows: Array<{ id: string }> = await args.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(inArray(runs.id, liveRunIds), eq(runs.status, "Abandoned")));

    abandonedRunIds = new Set(rows.map((row) => row.id));
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "[reconcile.reap] could not load Abandoned runs — leaving live sessions untouched",
    );

    return 0;
  }

  const candidates = live.filter((record) => abandonedRunIds.has(record.runId));
  let reaped = 0;

  await runWithConcurrency(candidates, PER_PASS_CONCURRENCY, async (record) => {
    try {
      await args.stopSession(record);
      reaped += 1;
      log.warn(
        { runId: record.runId, sessionId: record.sessionId },
        "[reconcile.reap] stopped a live session under an Abandoned run",
      );
    } catch (err) {
      log.warn(
        {
          runId: record.runId,
          sessionId: record.sessionId,
          err: err instanceof Error ? err.message : String(err),
        },
        "[reconcile.reap] failed to stop a live session under an Abandoned run — next tick",
      );
    }
  });

  return reaped;
}

/** Find remote orphan candidates through the current release and its owned session. */
async function remoteAbandonedRunSessions(
  db: ExecutionDb,
  hosts: ExecutionHosts,
): Promise<SupervisorSessionRecord[]> {
  const candidates = await db
    .select({ runId: runRows.id, assignmentId: executionAssignmentRows.id })
    .from(runRows)
    .innerJoin(
      executionAssignmentRows,
      eq(runRows.executionAssignmentId, executionAssignmentRows.id),
    )
    .innerJoin(
      executionHostRows,
      eq(executionAssignmentRows.executionHostId, executionHostRows.id),
    )
    .where(
      and(
        eq(runRows.status, "Abandoned"),
        sql`${executionHostRows.transport}->>'role' = 'secondary'`,
        inArray(executionAssignmentRows.state, ["active", "released"]),
        exists(
          db
            .select({ id: runSessionIncarnations.id })
            .from(runSessionIncarnations)
            .where(
              and(
                eq(runSessionIncarnations.runId, runRows.id),
                eq(
                  runSessionIncarnations.executionAssignmentId,
                  executionAssignmentRows.id,
                ),
                inArray(runSessionIncarnations.state, ["created", "active"]),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(runRows.endedAt), asc(runRows.id))
    .limit(PER_TICK_LIMIT);
  const records: SupervisorSessionRecord[] = [];

  await runWithConcurrency(
    candidates,
    PER_PASS_CONCURRENCY,
    async (candidate) => {
      try {
        const client = await hosts.forAssignment({
          id: candidate.assignmentId,
        });

        records.push(...(await client.sessionsForRun()));
      } catch (error) {
        log.warn(
          {
            ...candidate,
            code: isMaisterError(error) ? error.code : undefined,
          },
          "reconcile: remote orphan inventory unavailable; left for retry",
        );
      }
    },
  );

  return records;
}

// Latest node_attempts.started_at for a run (the grace anchor alongside
// resume_started_at). ORDER BY started_at DESC LIMIT 1.
async function latestAttemptStartedAt(
  db: Db,
  runId: string,
): Promise<Date | null> {
  const rows = await db
    .select({ startedAt: nodeAttempts.startedAt })
    .from(nodeAttempts)
    .where(eq(nodeAttempts.runId, runId))
    .orderBy(desc(nodeAttempts.startedAt))
    .limit(1);

  return rows[0]?.startedAt ?? null;
}

// A scratch dialog has no node ledger: every turn it starts is a user row, so the
// newest one is when the dialog last asked its host for work.
async function latestScratchMessageAt(
  db: Db,
  runId: string,
): Promise<Date | null> {
  const rows = await db
    .select({ createdAt: runMessages.createdAt })
    .from(runMessages)
    .where(and(eq(runMessages.runId, runId), eq(runMessages.role, "user")))
    .orderBy(desc(runMessages.createdAt))
    .limit(1);

  return rows[0]?.createdAt ?? null;
}

// ADR-185: the start of the conversation's admitted or running turn.
async function activeLibrarianTurnStartedAt(
  db: Db,
  runId: string,
): Promise<Date | null> {
  const rows = await db
    .select({
      startedAt: librarianTurns.startedAt,
      admittedAt: librarianTurns.admittedAt,
    })
    .from(librarianTurns)
    .innerJoin(
      librarianConversations,
      eq(librarianConversations.id, librarianTurns.conversationId),
    )
    .where(
      and(
        eq(librarianConversations.runId, runId),
        inArray(librarianTurns.status, ["admitted", "running"]),
      ),
    )
    .limit(1);

  return rows[0]?.startedAt ?? rows[0]?.admittedAt ?? null;
}

type GraceAnchor = {
  at: Date | null;
  source: "started_at" | "run_messages" | "node_attempts" | "librarian_turn";
};

async function resolveGraceAnchor(
  db: Db,
  cand: { runId: string; runKind: string; runStartedAt: Date | null },
): Promise<GraceAnchor> {
  if (cand.runKind === "agent") {
    return { at: cand.runStartedAt, source: "started_at" };
  }
  if (cand.runKind === "librarian") {
    return {
      at: await activeLibrarianTurnStartedAt(db, cand.runId),
      source: "librarian_turn",
    };
  }
  if (cand.runKind === "space_librarian") {
    const rows = await db
      .select({
        startedAt: spaceDiscussionTurns.startedAt,
        createdAt: spaceDiscussionTurns.createdAt,
      })
      .from(spaceDiscussionTurns)
      .where(
        and(
          eq(spaceDiscussionTurns.runId, cand.runId),
          inArray(spaceDiscussionTurns.status, ["queued", "running"]),
        ),
      )
      .limit(1);

    return {
      at: rows[0]?.startedAt ?? rows[0]?.createdAt ?? cand.runStartedAt,
      source: "librarian_turn",
    };
  }
  if (cand.runKind === "scratch") {
    const at = await latestScratchMessageAt(db, cand.runId);

    return at
      ? { at, source: "run_messages" }
      : { at: cand.runStartedAt, source: "started_at" };
  }

  return {
    at: await latestAttemptStartedAt(db, cand.runId),
    source: "node_attempts",
  };
}

// M36 (ADR-095 T7.1 / ADR-097): the SETTLED child statuses an orchestrator no
// longer actively waits on — terminal OR Review (a diff awaiting promote/rework).
// A parked orchestrator with only settled children is woken by run.review/
// run.done; if that wake genuinely failed (no live session past the grace
// window), the classifier crashes it as orchestrator-stuck rather than hanging.

// The parent run's status for orphan detection. null = the parent row is gone
// (a hard orphan) — the classifier treats a missing parent as coordinator-dead.
async function parentStatusOf(
  db: Db,
  parentRunId: string,
): Promise<string | null> {
  const rows: Array<{ status: string }> = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, parentRunId))
    .limit(1);

  return rows[0]?.status ?? null;
}

// True when a parked orchestrator still has at least one non-SETTLED child.
async function hasPendingChildren(
  db: Db,
  parentRunId: string,
): Promise<boolean> {
  return (
    (await childObligationCounts(db, parentRunId)).pending > 0 ||
    (await hasUnobservedChildOutcome(db, parentRunId))
  );
}

// A run belongs to the takeover-return sweep (NOT reconcile) ONLY while a
// takeover/rework return is actively pending resume (S1/S2: latest returned
// takeover row has no newer non-human attempt) OR an ADR-228 gates-only
// `human_rework` attempt is currently open on `runs.current_step_id` (S3).
// Once the run advances onto a subsequent normal node, reconcile resumes full
// crash protection so the run can never wedge in `Running`.
async function isTakeoverReturnCandidate(
  db: Db,
  runId: string,
): Promise<boolean> {
  if (await hasPendingTakeoverResume(runId, "", db)) {
    return true;
  }

  const [runRow] = await db
    .select({ currentStepId: runs.currentStepId })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  if (!runRow?.currentStepId) return false;

  const openHumanRework = await db
    .select({ id: nodeAttempts.id })
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, runId),
        eq(nodeAttempts.nodeId, runRow.currentStepId),
        isNull(nodeAttempts.ownerUserId),
        eq(nodeAttempts.status, "Running"),
        isNull(nodeAttempts.endedAt),
        sql`${nodeAttempts.actionCompletion}->>'source' = 'human_rework'`,
      ),
    )
    .limit(1);

  return openHumanRework.length > 0;
}

type CliDriverObservation = {
  status: string;
  currentStepId: string | null;
  assignmentId: string | null;
  token: string | null;
  active: boolean;
  addressedWorkloadOwned: boolean;
  resumeStartedAt: Date | null;
  startedAt: Date | null;
};

async function observeCliDriver(
  db: ExecutionDb,
  runId: string,
): Promise<CliDriverObservation | null> {
  const [driver]: CliDriverObservation[] = await db
    .select({
      status: runs.status,
      currentStepId: runs.currentStepId,
      assignmentId: runs.executionAssignmentId,
      token: runs.flowDriverToken,
      active: sql<boolean>`coalesce(${runs.flowDriverToken} IS NOT NULL
      AND ${runs.flowDriverLeaseExpiresAt} > clock_timestamp()
      AND ${executionAssignments.state} = 'active', false)`,
      addressedWorkloadOwned: sql<boolean>`coalesce(${executionAssignments.state} = 'active'
      AND (
        EXISTS (
          SELECT 1 FROM ${executionCommands}
          WHERE ${executionCommands.runId} = ${runs.id}
            AND ${executionCommands.executionAssignmentId} = ${runs.executionAssignmentId}
            AND ${executionCommands.kind} = 'workspace.run'
            AND ${executionCommands.state} IN ('queued', 'delivering', 'accepted', 'succeeded', 'failed')
        )
        OR EXISTS (
          SELECT 1 FROM ${nodeAttempts}
          WHERE ${nodeAttempts.runId} = ${runs.id}
            AND ${nodeAttempts.nodeId} = ${runs.currentStepId}
            AND ${nodeAttempts.executionAssignmentId} = ${runs.executionAssignmentId}
            AND ${nodeAttempts.status} = 'Running'
            AND ${nodeAttempts.endedAt} IS NULL
            AND ${nodeAttempts.actionCompletion} IS NOT NULL
        )
      ), false)`,
      resumeStartedAt: runs.resumeStartedAt,
      startedAt: runs.startedAt,
    })
    .from(runs)
    .leftJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
      ),
    )
    .where(eq(runs.id, runId))
    .limit(1);

  return driver ?? null;
}

/** Lock before the final lease read: an admission/renewal or successor waiting
 * behind this observer must not be overwritten by a cached no-session decision.
 */
async function crashUnownedCli(
  db: ExecutionDb,
  cand: CandidateRow,
  observed: CliDriverObservation | null,
  graceSeconds: number,
  now: () => Date,
): Promise<StateTransitionResult> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, cand.runId))
      .for("update");
    const current = await observeCliDriver(tx, cand.runId);
    const lost = { ok: false, reason: "status-guard-mismatch" } as const;

    if (
      !current ||
      !observed ||
      current.status !== cand.status ||
      current.currentStepId !== cand.currentStepId ||
      current.assignmentId !== observed.assignmentId ||
      current.active ||
      current.addressedWorkloadOwned
    ) {
      log.info(
        {
          runId: cand.runId,
          assignmentId: current?.assignmentId,
          token: current?.token,
          active: current?.active,
        },
        "reconcile-cli-driver-preserved",
      );

      return lost;
    }
    const anchor = await resolveGraceAnchor(tx, {
      ...cand,
      runStartedAt: current.startedAt,
    });
    const anchorMs = mostRecentMs(current.resumeStartedAt, anchor.at);

    if (anchorMs !== null && (now().getTime() - anchorMs) / 1000 < graceSeconds)
      return lost;

    return crashRunningRun(cand.runId, "cli-not-retry-safe", {
      db: tx,
      fromStatuses: [cand.status],
    });
  });
}

async function loadCandidates(
  db: Db,
  runScope?: SQL<boolean>,
): Promise<CandidateRow[]> {
  const retainedSpecialistWait = sql<boolean>`(${runs.status}='NeedsInput' AND ${runs.runKind}='agent'
    AND ${runs.executionAssignmentId} IS NOT NULL
    AND EXISTS(SELECT 1 FROM specialist_run_links link WHERE link.run_id=${runs.id}
      AND (link.work_witness IS NOT NULL OR (link.work_id IS NULL AND link.role IN ('specialist','continuation'))))
    AND EXISTS(SELECT 1 FROM run_session_incarnations incarnation WHERE incarnation.run_id=${runs.id}
      AND incarnation.execution_assignment_id=${runs.executionAssignmentId} AND incarnation.state IN ('created','active')))`;
  const orphanedParent = sql<boolean>`(${runs.parentRunId} IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM runs AS parent
    WHERE parent.id=${runs.parentRunId}
      AND parent.status NOT IN (${sql.join(
        TERMINAL_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})
  ))`;
  const projectRows: Array<{ id: string; repoPath: string | null }> = await db
    .select({ id: projects.id, repoPath: projects.repoPath })
    .from(projects);

  const all: CandidateRow[] = [];

  for (const project of projectRows) {
    const rows: Array<{
      runId: string;
      runKind: RunKind;
      status: string;
      retainedSpecialistWait: boolean;
      assignmentId: string | null;
      acpSessionId: string | null;
      currentStepId: string | null;
      resumeStartedAt: Date | null;
      runStartedAt: Date | null;
      flowId: string | null;
      flowRevisionId: string | null;
      parentRunId: string | null;
      taskId: string | null;
      worktreePath: string | null;
      workspaceOwnership: CandidateRow["workspaceOwnership"];
      workspaceRemovedAt: Date | null;
    }> = await db
      .select({
        runId: runs.id,
        runKind: runs.runKind,
        status: runs.status,
        retainedSpecialistWait,
        assignmentId: runs.executionAssignmentId,
        currentStepId: runs.currentStepId,
        resumeStartedAt: runs.resumeStartedAt,
        runStartedAt: runs.startedAt,
        flowId: runs.flowId,
        flowRevisionId: runs.flowRevisionId,
        parentRunId: runs.parentRunId,
        taskId: runs.taskId,
        worktreePath: workspaces.worktreePath,
        workspaceOwnership: workspaces.ownershipKind,
        workspaceRemovedAt: workspaces.removedAt,
      })
      .from(runs)
      // M34: agent runs with workspace=none/repo_read have no workspaces row —
      // a left join keeps them in the sweep's candidate set.
      .leftJoin(workspaces, eq(workspaces.runId, runs.id))
      // M36 (ADR-095) T7.1: the sweep ALSO owns parked orchestrators
      // (WaitingOnChildren) so a stuck coordinator reconciles to Crashed.
      .where(
        and(
          eq(runs.projectId, project.id),
          runScope,
          or(
            inArray(runs.status, ["Running", "WaitingOnChildren"]),
            retainedSpecialistWait,
          ),
        ),
      )
      .orderBy(asc(runs.startedAt))
      .limit(PER_TICK_LIMIT);

    // Orphans in a non-Running status. Deliberately NOT folded into the status
    // list above: that would pull every paused, queued and reviewing run in the
    // project through the sweep each tick and let them starve real candidates
    // under PER_TICK_LIMIT. This loads only children whose coordinator is
    // gone — no row for the parent exists that is still alive — which is small
    // by construction. Same shape as the main query so the mapping below is
    // shared.
    const orphanRows: typeof rows = await db
      .select({
        runId: runs.id,
        runKind: runs.runKind,
        status: runs.status,
        retainedSpecialistWait: sql<boolean>`false`,
        assignmentId: runs.executionAssignmentId,
        currentStepId: runs.currentStepId,
        resumeStartedAt: runs.resumeStartedAt,
        runStartedAt: runs.startedAt,
        flowId: runs.flowId,
        flowRevisionId: runs.flowRevisionId,
        parentRunId: runs.parentRunId,
        taskId: runs.taskId,
        worktreePath: workspaces.worktreePath,
        workspaceOwnership: workspaces.ownershipKind,
        workspaceRemovedAt: workspaces.removedAt,
      })
      .from(runs)
      .leftJoin(workspaces, eq(workspaces.runId, runs.id))
      .where(
        and(
          eq(runs.projectId, project.id),
          runScope,
          inArray(runs.status, [
            "Pending",
            "Waiting",
            "NeedsInput",
            "NeedsInputIdle",
            "Review",
            "HumanWorking",
          ]),
          sql`NOT ${retainedSpecialistWait}`,
          // The SQL twin of `coordinatorGone`: derived from the same set so the
          // loader can never hide an orphan the classifier would recover.
          orphanedParent,
        ),
      )
      .orderBy(asc(runs.startedAt))
      .limit(PER_TICK_LIMIT);

    rows.push(...orphanRows);

    // M42 (ADR-114): the resume handle now lives on `run_sessions`, not the run
    // row. Classification keys on the run's ACTIVE session's acp_session_id.
    const activeByRun = await loadActiveRunSessionsByRunId(
      db,
      rows.map((row: { runId: string }) => row.runId),
    );

    for (const row of rows) {
      // Exclude the takeover-return sweep's candidate set (disjoint sweeps).
      if (await isTakeoverReturnCandidate(db, row.runId)) continue;

      if (project.repoPath === null && row.workspaceOwnership === "legacy_path") {
        log.warn(
          { projectId: project.id, runId: row.runId, reason: "project_binding_required" },
          "reconcile refused a local workspace for a remote project",
        );
        continue;
      }
      all.push({
        ...row,
        acpSessionId: activeByRun.get(row.runId)?.acpSessionId ?? null,
        projectId: project.id,
        repoPath: project.repoPath,
        activeSyncAttempt: false,
      });
    }
  }

  // Project-less runs (the Studio local-package AI assistant: run_kind='scratch',
  // project_id NULL, no workspace) are invisible to the per-project loop above —
  // no project row references them. Without this pass a dead assistant session
  // stays `Running` forever and leaks its concurrency slot: keep-alive/resume
  // sweeps only act on NeedsInput*, and reconcile never saw it. repo_path is null
  // (no parent repo) and there is no worktree to reconcile against.
  const projectlessRows: Array<{
    runId: string;
    runKind: RunKind;
    status: string;
    retainedSpecialistWait: boolean;
    companyId: string | null;
    assignmentId: string | null;
    acpSessionId: string | null;
    currentStepId: string | null;
    resumeStartedAt: Date | null;
    runStartedAt: Date | null;
    flowId: string | null;
    flowRevisionId: string | null;
    parentRunId: string | null;
    taskId: string | null;
    worktreePath: string | null;
      workspaceOwnership: CandidateRow["workspaceOwnership"];
      workspaceRemovedAt: Date | null;
  }> = await db
    .select({
      runId: runs.id,
      runKind: runs.runKind,
      status: runs.status,
      retainedSpecialistWait,
      companyId: runs.companyId,
      assignmentId: runs.executionAssignmentId,
      currentStepId: runs.currentStepId,
      resumeStartedAt: runs.resumeStartedAt,
      runStartedAt: runs.startedAt,
      flowId: runs.flowId,
      flowRevisionId: runs.flowRevisionId,
      parentRunId: runs.parentRunId,
      taskId: runs.taskId,
      worktreePath: workspaces.worktreePath,
        workspaceOwnership: workspaces.ownershipKind,
        workspaceRemovedAt: workspaces.removedAt,
    })
    .from(runs)
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(
      and(
        isNull(runs.projectId),
        runScope,
        or(
          inArray(runs.status, ["Running", "WaitingOnChildren"]),
          retainedSpecialistWait,
          and(
            isNotNull(runs.companyId),
            eq(runs.status, "Pending"),
            orphanedParent,
          ),
        ),
      ),
    )
    .orderBy(asc(runs.startedAt))
    .limit(PER_TICK_LIMIT);

  const activeProjectless = await loadActiveRunSessionsByRunId(
    db,
    projectlessRows.map((row: { runId: string }) => row.runId),
  );

  for (const row of projectlessRows) {
    if (await isTakeoverReturnCandidate(db, row.runId)) continue;

    all.push({
      ...row,
      acpSessionId: activeProjectless.get(row.runId)?.acpSessionId ?? null,
      projectId: null,
      repoPath: null,
      activeSyncAttempt: false,
    });
  }

  // ADR-141: mark candidates carrying a non-terminal `run_sync_attempts`
  // row so the classifier routes them to branch-sync recovery (never the flow
  // reattach/redispatch arms). One batched query over all candidate run ids.
  const syncActive = await loadActiveSyncAttemptRunIds(
    db,
    all.map((c) => c.runId),
  );

  for (const cand of all) {
    if (syncActive.has(cand.runId)) cand.activeSyncAttempt = true;
  }

  return all;
}

// ADR-141: the set of run ids with a non-terminal `run_sync_attempts`
// row (phase not in succeeded/failed/aborted) — an in-flight branch sync.
async function loadActiveSyncAttemptRunIds(
  db: Db,
  runIds: string[],
): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const rows: Array<{ runId: string }> = await db
    .selectDistinct({ runId: runSyncAttempts.runId })
    .from(runSyncAttempts)
    .where(
      and(
        inArray(runSyncAttempts.runId, runIds),
        notInArray(runSyncAttempts.phase, [...RUN_SYNC_TERMINAL_PHASES]),
      ),
    );

  return new Set(rows.map((r) => r.runId));
}

async function closeTerminalRunAssignments(db: Db): Promise<number> {
  await reconcileClosedFlowNodeQuestions(db);
  const rows: Array<{ runId: string }> = await db
    .select({ runId: assignments.runId })
    .from(assignments)
    .innerJoin(runs, eq(runs.id, assignments.runId))
    .leftJoin(hitlRequests, eq(hitlRequests.id, assignments.hitlRequestId))
    .where(
      and(
        inArray(assignments.status, ["open", "claimed"]),
        inArray(runs.status, [...TERMINAL_ASSIGNMENT_CLEANUP_STATUSES]),
        // ADR-136: agent questions deliberately outlive their terminal source
        // run. Every other terminal-run assignment remains cleanup-eligible.
        or(
          ne(assignments.actionKind, "agent_question"),
          isNull(hitlRequests.id),
          ne(hitlRequests.activationState, "active"),
          isNotNull(hitlRequests.respondedAt),
          isNotNull(hitlRequests.supersededAt),
        ),
      ),
    )
    .limit(PER_TICK_LIMIT);
  const runIds = [...new Set(rows.map((row) => row.runId))];

  for (const runId of runIds) {
    await systemCloseActiveAssignmentsForRun({
      db,
      runId,
      reason: "terminal run reconciliation",
    });
  }

  if (runIds.length > 0) {
    log.info(
      { runCount: runIds.length },
      "[FIX:M13] terminal run assignments closed by reconcile",
    );
  }

  return runIds.length;
}

// ADR-121 (T15, F1): clear STALE C2 admission claims. The gate CAS-sets
// tasks.queue_claimed_at before the worktree-first launchRun and clears it on
// run-exists or launch failure; a claim still set past STALE_QUEUE_CLAIM_GRACE_MS
// means the claimer crashed between the CAS and run-insert. Clearing it returns the
// task to the funnel (the per-task live-flow-run guard prevents a double-mint if a
// run WAS actually created before the crash). Idempotent; runs every tick
// independent of the run-candidate set.
async function sweepStaleQueueClaims(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - STALE_QUEUE_CLAIM_GRACE_MS);
  const cleared: Array<{ id: string }> = await db
    .update(tasks)
    .set({ queueClaimedAt: null })
    .where(
      and(isNotNull(tasks.queueClaimedAt), lt(tasks.queueClaimedAt, cutoff)),
    )
    .returning({ id: tasks.id });

  if (cleared.length > 0) {
    log.warn(
      { count: cleared.length },
      "reconcile: cleared stale C2 admission claims (claimer crashed before launch)",
    );
  }

  return cleared.length;
}

// F3 (ADR-102): recover ORPHAN shared trees. A crash between addWorktree (git,
// outside the runs+workspaces tx) and the workspaces insert can leave a shared
// tree (root_run_id with shared writable children) carrying NO workspaces row,
// while the deterministic path is on disk. Such a tree is unresolvable for
// promote/diff/GC. Per project, find each shared tree with no row whose
// `sharedAgentWorktreePath` exists on disk and insert a synthetic row owned by
// the EARLIEST shared child (started_at, then created_at), base_commit=null
// (the true base is lost; promote/diff tolerate null). Idempotent: a tree that
// already has a row, or whose path is gone, is skipped. The insert is
// onConflictDoNothing on worktree_path so it cannot race a concurrent claimer
// into a 23505.
export async function recoverOrphanSharedTrees(
  opts: {
    db?: Db;
    listWorktrees?: (repoPath: string) => Promise<WorktreeInfo[]>;
  } = {},
): Promise<number> {
  const db = opts.db ?? getDb();
  const worktreesFor = opts.listWorktrees ?? listWorktrees;

  const projectRows: Array<{
    id: string;
    repoPath: string | null;
    slug: string;
    branchPrefix: string;
    mainBranch: string;
  }> = await db
    .select({
      id: projects.id,
      repoPath: projects.repoPath,
      slug: projects.slug,
      branchPrefix: projects.branchPrefix,
      mainBranch: projects.mainBranch,
    })
    .from(projects);

  let recovered = 0;

  for (const project of projectRows) {
    if (project.repoPath === null) continue;
    // The distinct tree roots with shared writable children in this project.
    const rootRows: Array<{ rootRunId: string }> = await db
      .selectDistinct({ rootRunId: runs.rootRunId })
      .from(runs)
      .where(
        and(
          eq(runs.projectId, project.id),
          eq(runs.workspaceMode, "shared"),
          eq(runs.agentWorkspace, "worktree"),
          isNotNull(runs.rootRunId),
        ),
      );

    if (rootRows.length === 0) continue;

    // One listWorktrees call per project; absent path → nothing to recover.
    const onDisk = new Set(
      (await worktreesFor(project.repoPath)).map((w) => w.path),
    );

    for (const { rootRunId } of rootRows) {
      // Already has a row → resolvable, skip (idempotent).
      if (await findSharedTreeWorkspace(db, rootRunId)) continue;

      const worktreePath = sharedAgentWorktreePath(project.slug, rootRunId);

      if (!onDisk.has(worktreePath)) continue;

      // The earliest shared child of the tree owns the synthetic row (by
      // started_at; the allocator child always started, so it sorts first).
      const earliestRows: Array<{ id: string }> = await db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.rootRunId, rootRunId),
            eq(runs.workspaceMode, "shared"),
            eq(runs.agentWorkspace, "worktree"),
          ),
        )
        .orderBy(asc(runs.startedAt))
        .limit(1);
      const earliest = earliestRows[0];

      if (!earliest) continue;

      await db
        .insert(workspaces)
        .values({
          id: randomUUID(),
          runId: earliest.id,
          projectId: project.id,
          branch: sharedAgentWorktreeBranchName({
            prefix: project.branchPrefix,
            rootRunId,
          }),
          worktreePath,
          parentRepoPath: project.repoPath,
          baseBranch: project.mainBranch,
          baseCommit: null,
          targetBranch: project.mainBranch,
        })
        .onConflictDoNothing({ target: workspaces.worktreePath });

      recovered += 1;
      log.warn(
        { rootRunId, worktreePath, ownerRunId: earliest.id },
        "reconcile: orphan shared tree recovered — synthetic workspaces row created",
      );
    }
  }

  if (recovered > 0) {
    log.info({ recovered }, "reconcile: orphan shared trees recovered");
  }

  return recovered;
}

export async function runReconcileSweep(
  opts: RunReconcileSweepOptions = {},
): Promise<ReconcileSweepSummary> {
  const db = opts.db ?? getDb();
  const hosts =
    opts.executionHosts ??
    createExecutionHosts({ db: db as unknown as ExecutionDb });
  const worktreesFor = opts.listWorktrees ?? listWorktrees;
  const runFlow =
    opts.runFlow ??
    (async (
      runId: string,
      runOpts?: Parameters<NonNullable<RunReconcileSweepOptions["runFlow"]>>[1],
    ) => {
      const mod = await import("@/lib/flows/runner");

      await mod.runFlow(runId, { ...runOpts, db, executionHosts: hosts });
    });
  // Both crash arms free a concurrency slot and promote the next queued run.
  // The dispatch is fire-and-forget — the sweep must not wait on a paid turn —
  // so it is RETURNED, never `void`-ed: `promoteNextPending` owns the only
  // catch, and a discarded promise is one it cannot reach.
  const promoteDispatch = (next: string) => runFlow(next);
  const now = opts.now ?? (() => new Date());
  const graceSeconds = reconcileGraceSeconds();

  try {
    const { reconcilePlanReviewDecisionHandoffs } =
      await import("@/lib/services/hitl");
    const resumed = await reconcilePlanReviewDecisionHandoffs({ db });

    if (resumed > 0) {
      log.info(
        { resumed },
        "reconcile: recovered plan-review decision handoffs",
      );
    }
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "reconcile: plan-review handoff recovery failed — continuing sweep",
    );
  }

  try {
    const { recoverPersistedFlowNodeAnswers } =
      await import("@/lib/db/flow-node-answer-delivery");

    await recoverPersistedFlowNodeAnswers(db as unknown as ExecutionDb);
  } catch (error) {
    log.warn({ err: error }, "Flow node answer receipt recovery unavailable");
  }

  try {
    const { recoverFlowNodeQuestions } =
      await import("@/lib/services/flow-node-question");

    await recoverFlowNodeQuestions(db as unknown as ExecutionDb, hosts);
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "INTERNAL" },
      "Flow node question recovery unavailable",
    );
  }
  const scratchSweepNow = now();

  try {
    const { reconcileLegacyPendingScratchRuns } =
      await import("@/lib/scratch-runs/pending-recovery");

    await reconcileLegacyPendingScratchRuns(db as unknown as ExecutionDb, {
      now: scratchSweepNow,
    });
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "INTERNAL" },
      "Legacy pending scratch recovery unavailable",
    );
  }
  try {
    const { reconcileExpiredPendingScratchDeadlines } =
      await import("@/lib/scratch-runs/pending-recovery");

    await reconcileExpiredPendingScratchDeadlines(
      db as unknown as ExecutionDb,
      { now: scratchSweepNow },
    );
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "INTERNAL" },
      "Expired pending scratch deadline recovery unavailable",
    );
  }
  try {
    const { recoverExpiredScratchPreCreateClaims } =
      await import("@/lib/scratch-runs/owned-create-dispatch");

    await recoverExpiredScratchPreCreateClaims(db as unknown as ExecutionDb, {
      executionHosts: hosts,
      now: scratchSweepNow,
    });
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "INTERNAL" },
      "Expired scratch pre-create recovery unavailable",
    );
  }
  await closeTerminalRunAssignments(db);

  // ADR-121 (T15): clear stale C2 admission claims first — independent of the run
  // candidate set, so a no-candidates tick still recovers a crashed claimer.
  const staleClaimsCleared = await sweepStaleQueueClaims(db, now());

  // F3 (ADR-102): recover any orphan shared tree (path on disk, no workspaces
  // row) BEFORE classifying — a recovered row makes the tree resolvable for the
  // rest of the sweep + later promote/diff/GC. Best-effort: a failure here must
  // not abort the whole tick.
  try {
    await recoverOrphanSharedTrees({ db, listWorktrees: worktreesFor });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "reconcile: orphan shared-tree recovery threw — continuing sweep",
    );
  }

  // The default inventory is used by legacy recovery and orphan cleanup.
  // Addressed candidates independently observe their persisted assignment.
  const liveByRunStep = new Map<string, SupervisorSessionRecord>();
  let defaultInventoryAvailable = false;
  // One live session per run — the in-flight guard's index.
  let cutoverSessionsStopped = 0;
  const orphanRecords: SupervisorSessionRecord[] = [];

  try {
    const records = await hosts.local().listSessions();

    orphanRecords.push(...records);

    const { recoverPendingAgentQuestions } =
      await import("@/lib/services/agent-question");

    await recoverPendingAgentQuestions({
      db,
      sessions: records,
      executionHosts: hosts,
    });

    try {
      const { recoverExpiredGateChatTurns } =
        await import("@/lib/services/gate-chat");
      const recovered = await recoverExpiredGateChatTurns({
        db,
        sessions: records,
        executionHosts: hosts,
      });

      if (recovered > 0) {
        log.warn(
          { recovered },
          "[FIX:gate-chat-recovery] reconcile restored expired gate-chat turns",
        );
      }
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "[FIX:gate-chat-recovery] reconcile could not recover expired turns; continuing sweep",
      );
    }

    cutoverSessionsStopped = await stopGraphOnlyCutoverSessions({
      db,
      records,
      hosts,
    });
    for (const rec of records) {
      if (rec.status !== "live") continue;
      // Per-(run, step) index of positive live observations. The in-flight
      // guard probes each run's attested inventory separately. Consumed whole
      // by the D3 cutover stop and the host identity scan, which need every
      // live session of this supervisor, de-duplicated per (run, step).
      liveByRunStep.set(runStepKey(rec.runId, rec.stepId), rec);
    }
    defaultInventoryAvailable = true;
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "reconcile sweep: default inventory unavailable; continuing with addressed candidates",
    );
  }

  try {
    orphanRecords.push(...(await remoteAbandonedRunSessions(db, hosts)));
  } catch (err) {
    log.warn({ err }, "reconcile: peer orphan inventory unavailable");
  }
  const orphanSessionsReaped = await reapAbandonedRunSessions({
    db,
    records: orphanRecords,
    stopSession: async (record) => {
      const client = await hosts.forRun(record.runId, { teardown: true });

      await client.deleteSession(record.sessionId);
    },
  });

  const handlesLost = await checkWorkspaceHandles({ db, hosts });
  const candidates = (await loadCandidates(db)).filter(
    (candidate) => defaultInventoryAvailable || candidate.workspaceOwnership === "host_owned",
  );

  log.info({ candidates: candidates.length }, "reconcile sweep start");

  if (candidates.length === 0) {
    return {
      ...ZERO_SUMMARY,
      staleClaimsCleared,
      cutoverSessionsStopped,
      orphanSessionsReaped,
      handlesLost,
    };
  }

  // One listWorktrees call per distinct repoPath → Set of worktree paths.
  const worktreesByRepo = new Map<string, Set<string>>();

  for (const repoPath of new Set(candidates.filter((c) => c.workspaceOwnership !== "host_owned").map((c) => c.repoPath))) {
    // Project-less candidates carry a null repoPath (no parent repo) — there is
    // no worktree list to fetch for them.
    if (repoPath == null) continue;
    const infos = await worktreesFor(repoPath);

    worktreesByRepo.set(repoPath, new Set(infos.map((w) => w.path)));
  }

  const nowMs = now().getTime();

  let crashed = 0;
  let abandoned = 0;
  let redispatched = 0;
  let reattached = 0;
  let skipped = 0;
  let syncRecovered = 0;
  let reobserved = 0;
  let crashRecoverReentered = 0;
  let runningIdleSession = 0;
  let evidencePending = 0;
  let evidenceApplied = 0;
  let turnLost = 0;
  let ownerPoisoned = 0;

  // ADR-177: the evidence-driven crash reasons. They share ONE boundary because
  // each of them owes the same three writes in one transaction.
  const isEvidenceCrashReason = (
    reason: ReconcileReason,
  ): reason is EvidenceCrashReason =>
    (EVIDENCE_CRASH_REASONS as readonly string[]).includes(reason);
  const evidenceCrash = async (
    cand: { runId: string; currentStepId: string | null; status: string },
    reason: EvidenceCrashReason,
    classified: { nodeAttemptId: string | null; commandId: string | null },
  ): Promise<{ ok: boolean; reason?: string }> => {
    if (!cand.currentStepId) return { ok: false, reason: "no-current-step" };
    const { applyTurnLostBoundary } =
      await import("@/lib/runs/turn-lost-boundary");
    const outcome = await applyTurnLostBoundary({
      db,
      runId: cand.runId,
      nodeId: cand.currentStepId,
      reason,
      fromStatuses: [cand.status],
      // The identity this tick CLASSIFIED. Without it the boundary re-derives
      // the attempt, and a Recover landing in between would hand A's diagnosis
      // to B's healthy in-flight turn.
      ...(classified.nodeAttemptId
        ? { expectedAttemptId: classified.nodeAttemptId }
        : {}),
      ...(classified.commandId ? { commandId: classified.commandId } : {}),
    });

    return outcome === "applied"
      ? { ok: true }
      : { ok: false, reason: outcome };
  };

  await runWithConcurrency(candidates, PER_PASS_CONCURRENCY, async (cand) => {
    if (
      cand.runKind === "flow" &&
      cand.status === "Running" &&
      cand.assignmentId &&
      cand.currentStepId &&
      (await canRedriveConditionWait(
        db,
        cand.runId,
        cand.assignmentId,
        cand.currentStepId,
      ))
    ) {
      // Flow driver lease and the admitted assignment fence own repeat dispatch.
      // A session inventory cannot classify a graph continuation with no ACP session.
      await runFlow(cand.runId);
      redispatched += 1;

      return;
    }
    let scopedRecords: SupervisorSessionRecord[];

    try {
      if (cand.workspaceOwnership === "host_owned") {
        if (!cand.assignmentId) {
          skipped += 1;
          log.warn({ runId: cand.runId }, "reconcile: addressed workspace has no active assignment");

          return;
        }
        const client = await hosts.forAssignment({ id: cand.assignmentId });
        scopedRecords = await client.sessionsForRun();
      } else {
        scopedRecords = await hosts.local().listSessionsForRun(cand.runId);
      }
    } catch (error) {
      skipped += 1;
      log.warn(
        {
          runId: cand.runId,
          errorType: error instanceof Error ? error.name : typeof error,
        },
        "reconcile: process inventory unproven; retaining candidate",
      );

      return;
    }
    // Addressed workspaces have no manager-local path. Only a durable removal
    // or a missing legacy checkout means the workspace is gone.
    const worktreeExists =
      cand.workspaceOwnership === "host_owned"
        ? cand.workspaceRemovedAt === null
        : cand.worktreePath == null
          ? cand.runKind === "agent" || cand.projectId == null
          : cand.repoPath != null &&
            (worktreesByRepo.get(cand.repoPath)?.has(cand.worktreePath) ?? false);
    const live = cand.acpSessionId
      ? scopedRecords.find(
          (record) =>
            record.status === "live" &&
            record.acpSessionId === cand.acpSessionId,
        )
      : undefined;
    // acp_session_id unmatched but the RUN has a live session → its prompt is
    // still in-flight (acp_session_id is persisted only after it returns).
    // Keyed by the run alone: a session's stepId is a label the host rewrites
    // per prompt and never equals the cursor for a gate or a consensus substep,
    // so keying on it left this guard unable to fire for them — and a live node
    // was crashed as `agent-session-gone`. Over-matching here only skips a
    // tick; under-matching kills a working run.
    const liveRunStep = !live
      ? scopedRecords.find((record) => record.status === "live")
      : undefined;

    // A parked orchestrator (WaitingOnChildren) is classified by the §0
    // branch which reads no node-kind — skip the resolve.
    const { nodeKind: currentNodeKind } =
      cand.runKind === "scratch" ||
      cand.runKind === "agent" ||
      cand.runKind === "librarian" ||
      cand.runKind === "space_librarian" ||
      cand.status === "WaitingOnChildren"
        ? { nodeKind: null }
        : await resolveCurrentNodeContext(db, {
            flowRevisionId: cand.flowRevisionId,
            flowId: cand.flowId,
            currentStepId: cand.currentStepId,
          });

    // Agent runs anchor the grace window on the run's own startedAt so a
    // just-spawned session is never crashed before it registers; a scratch run
    // (project or project-less) on its newest user message, because a dialog
    // re-asks its host at every turn and a Recover — both far past startedAt.
    // `resume_started_at`, written at every scratch host effect, is folded in
    // by the classifier for every kind.
    const anchor = await resolveGraceAnchor(db, cand);
    const attemptStartedAt = anchor.at;

    if (!live) {
      log.debug(
        {
          runId: cand.runId,
          runKind: cand.runKind,
          source: anchor.source,
          anchorAt: anchor.at?.toISOString() ?? null,
          resumeStartedAt: cand.resumeStartedAt?.toISOString() ?? null,
        },
        "reconcile-anchor-resolved",
      );
    }

    // ADR-177. Resolved HERE, beside the `crashRecoverPending` computation, so
    // it inherits this loop's PER_PASS_CONCURRENCY and needs no bound of its
    // own — and so the classifier keeps taking pure inputs.
    //
    // Gated to the candidate class that can actually carry a lost turn: a flow
    // run, no live session, on an agent node. That gate is what keeps the ONE
    // host call inside it per-rare-candidate rather than per-tick.
    const wantsEvidence =
      cand.runKind === "flow" &&
      !live &&
      !liveRunStep &&
      (currentNodeKind === "ai_coding" || currentNodeKind === "orchestrator");
    // ADR-184 amendment 2026-09-28: a quarantined or poisoned prompt has no
    // writer left, and this read is DB-only. It covers every node the host
    // read above does not: a live agent node, and any other node — a judge, or
    // an AI gate on a check node — which would gate-redispatch into the same
    // command every tick.
    const wantsDbPoisonCheck =
      cand.runKind === "flow" && currentNodeKind !== null && !wantsEvidence;
    const promptEvidence =
      cand.runKind === "agent" && !live && !liveRunStep
        ? await resolveAgentPromptEvidence(db, { runId: cand.runId })
        : cand.runKind === "flow" &&
            currentNodeKind === "consensus" &&
            cand.currentStepId
          ? await resolveConsensusPoisonEvidence(db, {
              runId: cand.runId,
              nodeId: cand.currentStepId,
            })
          : wantsDbPoisonCheck && cand.currentStepId
            ? await resolvePoisonedPromptEvidence(db, {
                runId: cand.runId,
                nodeId: cand.currentStepId,
              })
            : wantsEvidence && cand.currentStepId
              ? await resolvePromptEvidence(db, hosts.transport, {
                  runId: cand.runId,
                  // The CURRENT NODE's open attempt, which is what the boundary will
                  // act on. Deliberately not `latestAttempt` (the run-scoped grace
                  // anchor): classifying from one attempt and writing to another is
                  // how a run ends up crashed for evidence that was never its own.
                  nodeId: cand.currentStepId,
                })
              : NO_PROMPT_EVIDENCE;

    // M36 (ADR-095) T7.1: orphan detection needs the parent's status; the
    // parked-orchestrator pass needs to know if any child is still pending.
    const parentStatus =
      cand.parentRunId != null
        ? await parentStatusOf(db, cand.parentRunId)
        : null;
    const pendingChildren =
      cand.status === "WaitingOnChildren"
        ? await hasPendingChildren(db, cand.runId)
        : false;
    const nativeCoordinator =
      cand.status === "WaitingOnChildren" &&
      cand.companyId &&
      !live &&
      !pendingChildren
        ? await currentCoordinator(db as ExecutionDb, cand.runId)
        : null;

    const cliDriver =
      currentNodeKind === "cli" ? await observeCliDriver(db, cand.runId) : null;

    let scratchPreCreateLeased = false;
    if (cand.runKind === "scratch" && !live && !liveRunStep) {
      const [preCreateRow]: Array<{
        preCreateStage: string | null;
        preCreateLeaseExpiresAt: Date | null;
      }> = await db
        .select({
          preCreateStage: scratchRuns.preCreateStage,
          preCreateLeaseExpiresAt: scratchRuns.preCreateLeaseExpiresAt,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, cand.runId))
        .limit(1);
      // The dedicated recovery pass is bounded, and a lease can expire after
      // it selects work. Leave expired claims for that pass's next tick.
      scratchPreCreateLeased =
        preCreateRow?.preCreateStage === "pending_inputs" ||
        preCreateRow?.preCreateStage === "ready_for_create" ||
        (preCreateRow?.preCreateStage === "claimed_for_create" &&
          preCreateRow.preCreateLeaseExpiresAt != null);
    }

    const { action, reason } = classifyRunReconcile(
      {
        runStatus: cand.status,
        retainedSpecialistWait: cand.retainedSpecialistWait,
        runKind: cand.runKind,
        acpSessionId: cand.acpSessionId,
        currentStepId: cand.currentStepId,
        currentNodeKind,
        worktreeExists,
        liveSession: Boolean(live),
        liveRunStepSession: Boolean(liveRunStep),
        cliDriverActive: cliDriver?.active ?? false,
        addressedCliWorkloadOwned: cliDriver?.addressedWorkloadOwned ?? false,
        scratchPreCreateLeased,
        // ADR-175 recovery predicate, named exactly: a flow run left `Running`
        // with the recover claim's marker still set and its target node parked.
        // A non-null marker means no driver has taken the re-entry — enforced by
        // BOTH release paths, which together cover every arm that takes it:
        // `runGraph`'s CAS-clear for a `crashResume` entry, and
        // `clearCrashRecoverMarker` for the two arms that re-enter without that
        // signal (applied evidence, all-settled orchestrator). Leaving either
        // uncleared would make this predicate fire on the run's NEXT, unrelated
        // crash and re-dispatch a paid turn with no operator decision.
        crashRecoverPending:
          cand.runKind === "flow" &&
          cand.resumeStartedAt !== null &&
          cand.currentStepId !== null,
        resumeStartedAt: cand.resumeStartedAt,
        latestAttemptStartedAt: attemptStartedAt,
        nowMs,
        graceSeconds,
        parentRunId: cand.parentRunId,
        parentStatus,
        hasPendingChildren: pendingChildren,
        nativeCoordinator: nativeCoordinator?.status === "WaitingOnChildren",
        activeSyncAttempt: cand.activeSyncAttempt,
        syncDriverActive: cand.activeSyncAttempt
          ? hasSyncDriver(cand.runId)
          : false,
        // Keyed on the HOST session id, which is what an observer claims —
        // `acpSessionId` is the adapter's resume handle and is reused across
        // incarnations.
        agentObserverActive:
          cand.runKind === "agent" && live
            ? hasAgentSessionObserver(live.sessionId)
            : false,
        promptEvidence: promptEvidence.evidence,
        promptEvidenceStreamLost: promptEvidence.streamLost,
      },
      cand.runId,
    );

    switch (action) {
      case "wake-coordinator": {
        const result = await wakeParkedCoordinator({
          db: db as ExecutionDb,
          parentRunId: cand.runId,
          cause: "reconcile",
          expectedAttemptId: nativeCoordinator?.nodeAttemptId,
          resumeFlow: opts.runFlow,
          resumeOptions: { executionHosts: hosts },
        });

        if (result.kind === "woken") reattached += 1;
        else skipped += 1;

        return;
      }
      case "crash": {
        if (
          reason === "orchestrator-stuck" ||
          reason === "orphaned-orchestrator"
        ) {
          // M36 (ADR-095) T7.1: a stuck parked orchestrator. Cascade-abandon any
          // leftover children FIRST (children-first), THEN crash the coordinator
          // via the WaitingOnChildren-guarded transition. The cascade owns its
          // own per-pool promote; crashWaitingOnChildren is status-guarded so a
          // concurrent wake that already moved it to Running loses.
          const { cascadeAbandonRunTreeAndStopSessions } =
            await import("@/lib/orchestrator/cascade");
          const { crashWaitingOnChildren } =
            await import("@/lib/runs/state-transitions");

          // Stop the coordinator's OWN live session(s) FIRST (E5 discipline,
          // as the budget tree arm does). `orphaned-orchestrator` is the one
          // crash reason that can carry a live session — coordinator death is
          // checked before liveness — and the cascade tears down DESCENDANT
          // sessions only, while nothing reaps a live session under a Crashed
          // row. A supervisor 5xx means "cannot confirm it stopped": leave the
          // whole sub-tree for the next tick rather than cascade under a
          // coordinator that is still spending. A terminal (non-5xx) failure
          // means the session is already gone; proceed.
          const ownSessions = scopedRecords.filter(
            (record) => record.status === "live",
          );

          for (const record of ownSessions) {
            try {
              const client = await hosts.forRun(cand.runId, { teardown: true });

              await client.deleteSession(record.sessionId);
            } catch (err) {
              if (
                (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") ||
                isFencedError(err)
              ) {
                skipped += 1;
                log.warn(
                  {
                    runId: cand.runId,
                    reason,
                    sessionId: record.sessionId,
                    err: err instanceof Error ? err.message : String(err),
                  },
                  "reconcile: could not confirm the orchestrator's own session stopped — leaving its sub-tree for the next tick",
                );

                return;
              }
              log.warn(
                {
                  runId: cand.runId,
                  reason,
                  sessionId: record.sessionId,
                  err: err instanceof Error ? err.message : String(err),
                },
                "reconcile: orchestrator session teardown failed terminally — proceeding",
              );
            }
          }

          await cascadeAbandonRunTreeAndStopSessions(
            cand.runId,
            cand.taskId,
            "orchestrator-stuck",
            {
              db,
              executionHosts: hosts,
              records: [...liveByRunStep.values()],
              logLabel: "[reconcile] orchestrator-stuck",
            },
          );
          let finalized: boolean;

          if (
            cand.companyId &&
            cand.runKind === "flow" &&
            cand.parentRunId &&
            reason === "orphaned-orchestrator"
          ) {
            const { finalizeCompanyFlowRun } =
              await import("@/lib/run-results/company-flow-terminal");

            finalized = await finalizeCompanyFlowRun({
              db,
              rootDb: db,
              hosts,
              runId: cand.runId,
              requested: "Crashed",
              errorCode: "CRASH",
              reason: "orphaned_child",
              orphan: {
                parentRunId: cand.parentRunId,
                status: "WaitingOnChildren",
                nodeId: cand.currentStepId,
              },
            });
          } else {
            finalized = (
              await crashWaitingOnChildren(
                cand.runId,
                mapReasonToCrashReason(reason),
                { db },
              )
            ).ok;
          }

          if (!finalized) {
            // A concurrent wake won the CAS — the run is Running again; nothing
            // to crash. Count as skipped, not crashed.
            //
            // "Skipped" understates it: the cascade above ALREADY committed, so
            // this coordinator is now Running again with its whole sub-tree
            // Abandoned under it, and nothing un-abandons them. WARN, and say so
            // — an operator reading "skipped crash" would reasonably assume the
            // tick was a no-op. (The cascade's own `run.abandoned` events are
            // what wake a parked parent, but they reach the consumer on the
            // dispatcher clock, so this stays a narrow window rather than a
            // chain this code sets off itself.)
            skipped += 1;
            log.warn(
              { runId: cand.runId, reason },
              "reconcile: orchestrator wake won — crash skipped, but its sub-tree was already cascade-abandoned",
            );

            return;
          }

          if (cand.worktreePath) {
            await cleanupRunMaterializations({
              runId: cand.runId,
              worktreePath: cand.worktreePath,
              db,
            });
          }
          await systemCloseActiveAssignmentsForRun({
            db,
            runId: cand.runId,
            reason: `reconcile crashed orchestrator: ${reason}`,
          });
          await promoteNextPending({
            db,
            runFlow: promoteDispatch,
          });
          crashed += 1;
          log.info(
            { runId: cand.runId, reason },
            "reconcile: crashed stuck orchestrator",
          );

          return;
        }
        if (cand.runKind === "agent") {
          // M34: finalizeAgentRun owns the agent terminal choke point —
          // token revoke + emits + agent-pool promote. Lazy import keeps the
          // pure classifier importable standalone.
          const { finalizeAgentRun } = await import("@/lib/agents/finalization");
          // `agent-session-gone` names what the SWEEP noticed. When this
          // process also recorded WHY the run lost its observer, the terminal
          // status carries that instead of only its own classification — that
          // gap is what made the stand failure unknowable. Absent (the web
          // process that observed it died), the classification stands alone.
          const observerFailure = takeAgentObserverFailure(cand.runId);

          // closeOpenHitl: an orphan paused on a permission request must not
          // keep counting toward "Needs you" under a Crashed row — the flow
          // crash transition closes its open hitl_requests in-tx for the same
          // reason. `finalized: false` means NO row was touched (a concurrent
          // transition won the CAS, or the finalize is deferred to a pending
          // human-ask activation): nothing was crashed, so nothing downstream
          // may pretend it was.
          const crashOptions = {
            db,
            causeReason: causeReason(reason),
            reason: observerFailure
              ? `reconcile: ${reason} (observer gave up after ${observerFailure.attempts} attempts: ${observerFailure.code} ${observerFailure.message})`
              : `reconcile: ${reason}`,
            closeOpenHitl: true,
          };
          let result: { finalized: boolean };

          if (reason === "agent-session-gone") {
            const { prepareAgentRunFinalization } =
              await import("@/lib/agents/finalization");
            const prepared = await prepareAgentRunFinalization(
              cand.runId,
              "Crashed",
              crashOptions,
            );
            const application = await db.transaction(
              async (tx: ExecutionDb) => {
                // Canonical settlement also locks the Run before its command.
                const [locked] = await tx
                  .select({
                    id: schemaModule.runs.id,
                    status: schemaModule.runs.status,
                    assignmentId: schemaModule.runs.executionAssignmentId,
                    resumeStartedAt: schemaModule.runs.resumeStartedAt,
                  })
                  .from(schemaModule.runs)
                  .where(eq(schemaModule.runs.id, cand.runId))
                  .for("update");

                if (
                  !locked ||
                  locked.status !== cand.status ||
                  locked.assignmentId !== cand.assignmentId ||
                  locked.resumeStartedAt?.getTime() !==
                    cand.resumeStartedAt?.getTime()
                )
                  return { finalized: false };
                const current = await resolveAgentPromptEvidence(tx, {
                  runId: cand.runId,
                });

                if (current.commandId !== promptEvidence.commandId)
                  return { finalized: false };
                const disposition = evidenceClassification({
                  runKind: "agent",
                  promptEvidence: current.evidence,
                });

                if (disposition !== null) {
                  log.info(
                    {
                      runId: cand.runId,
                      commandId: current.commandId,
                      evidence: current.evidence,
                      disposition: disposition.action,
                    },
                    "reconcile: current prompt evidence superseded the generic missing-session diagnosis",
                  );

                  return { finalized: false };
                }

                return prepared.apply(tx);
              },
            );

            await prepared.afterCommit(application);
            result = application;
          } else
            result = await finalizeAgentRun(
              cand.runId,
              "Crashed",
              crashOptions,
            );

          if (!result.finalized) {
            // Nothing was crashed, so the evidence this arm consumed was not
            // spent — hand it back for whichever tick does write the terminal
            // status.
            if (observerFailure)
              recordAgentObserverFailure(cand.runId, observerFailure);
            skipped += 1;
            log.warn(
              { runId: cand.runId, reason },
              "reconcile: agent crash not finalized — current ownership, prompt application or a concurrent transition retained the Run",
            );

            return;
          }
          await systemCloseActiveAssignmentsForRun({
            db,
            runId: cand.runId,
            reason: `reconcile crashed run: ${reason}`,
          });
          crashed += 1;
          log.info(
            {
              runId: cand.runId,
              reason,
              ...(observerFailure ? { observerFailure } : {}),
            },
            "reconcile: crashed agent",
          );

          return;
        }
        if (cand.runKind === "scratch") {
          // Lazy import: the scratch service pulls in the authz/next-auth
          // chain, which must NOT load when the pure classifier is imported
          // standalone (the T2.1 unit test imports `@/lib/reconcile`).
          const { markScratchCrashed } =
            await import("@/lib/scratch-runs/service");

          const { applied } = await markScratchCrashed({
            db,
            executionHosts: hosts,
            runId: cand.runId,
            err: new MaisterError("CRASH", `reconcile: ${reason}`, {
              details: { reason: causeReason(reason) },
            }),
          });

          if (!applied) {
            // Same rule as the flow arm below: a lost CAS crashed nothing, so
            // it neither counts nor frees a slot to promote into.
            skipped += 1;
            log.warn(
              { runId: cand.runId, reason, from: cand.status },
              "reconcile: scratch crash CAS lost — a concurrent transition moved the run; left alone",
            );

            return;
          }
        } else {
          // Guard on the status this candidate was CLASSIFIED in — for every
          // pre-existing reason that is `Running`, unchanged; for a paused or
          // reviewing orphan it is the status the orphan arm saw. A run that
          // moved in between loses the CAS instead of being clobbered.
          //
          // ADR-177: the three evidence-driven reasons go through the SHARED
          // boundary instead, because they owe two more writes than a bare
          // crash — closing the attempt and discharging the command — and
          // because the flow prompt owner can reach the same state
          // concurrently. `crashRunningRun` is still what flips the run inside
          // that transaction, so every terminal side effect it owns (HITL
          // close, sync-claim and assignment release, the `run.crashed` webhook
          // and domain event) is inherited rather than re-implemented.
          // A poisoned turn can carry a live session, and nothing reaps a
          // live session under a Crashed row: stop the run's own sessions
          // first. A 5xx/fenced stop cannot confirm it — leave the run for the
          // next tick; any other failure means the session is already gone.
          if (reason === "owner-poisoned") {
            const ownSessions = [
              ...new Set(
                [
                  live,
                  liveRunStep,
                  ...scopedRecords.filter((record) => record.status === "live"),
                ].filter((record) => record !== undefined),
              ),
            ];
            let stopped = true;

            for (const record of ownSessions) {
              try {
                const client = await hosts.forRun(cand.runId, {
                  teardown: true,
                });

                await client.deleteSession(record.sessionId);
              } catch (err) {
                if (
                  (isMaisterError(err) &&
                    err.code === "EXECUTOR_UNAVAILABLE") ||
                  isFencedError(err)
                ) {
                  stopped = false;
                  break;
                }
              }
            }
            if (!stopped) {
              skipped += 1;
              log.warn(
                { runId: cand.runId, reason },
                "reconcile: could not confirm the poisoned turn's session stopped — leaving the run for the next tick",
              );

              return;
            }
          }
          const crashResult = isEvidenceCrashReason(reason)
            ? await evidenceCrash(cand, reason, promptEvidence)
            : reason === "cli-not-retry-safe"
              ? await crashUnownedCli(
                  db,
                  cand,
                  cliDriver,
                  graceSeconds,
                  opts.now ?? (() => new Date()),
                )
              : await crashRunningRun(
                  cand.runId,
                  mapReasonToCrashReason(reason),
                  { db, fromStatuses: [cand.status] },
                );

          if (!crashResult.ok) {
            // A concurrent transition moved the run after it was loaded — the
            // CAS is the only thing that says "this crash landed". Nothing
            // below (materialization cleanup, assignment close, slot promote,
            // the crashed count) may run against a row that is still alive.
            skipped += 1;
            log.warn(
              {
                runId: cand.runId,
                reason,
                from: cand.status,
                cause: crashResult.reason,
              },
              "reconcile: crash CAS lost — a concurrent transition moved the run; left alone",
            );

            return;
          }
          if (cand.worktreePath) {
            await cleanupRunMaterializations({
              runId: cand.runId,
              worktreePath: cand.worktreePath,
              db,
            });
          }
        }
        await systemCloseActiveAssignmentsForRun({
          db,
          runId: cand.runId,
          reason: `reconcile crashed run: ${reason}`,
        });
        await promoteNextPending({
          db,
          runFlow: promoteDispatch,
        });
        crashed += 1;
        // ADR-177: subsets of `crashed`, naming the cause the manager PROVED
        // rather than inferred from age. `stream-lost` counts with `turnLost`
        // because it takes the same boundary and produces the same row set —
        // the difference is which writer failed to come, not what was written.
        if (reason === "turn-lost" || reason === "stream-lost") turnLost += 1;
        if (reason === "owner-poisoned") ownerPoisoned += 1;
        log.info({ runId: cand.runId, reason }, "reconcile: crashed");

        return;
      }
      case "abandon": {
        // An orphaned Pending child. markAbandoned's guard admits Pending; it
        // emits run.abandoned, stamps the workspace for GC and releases context
        // mounts. No promote: a queued run never held a slot.
        const [agent] =
          cand.runKind === "agent"
            ? await db
                .select({ kind: runs.agentKind })
                .from(runs)
                .where(eq(runs.id, cand.runId))
            : [];
        let finalized: boolean;

        if (cand.companyId && cand.runKind === "flow" && cand.parentRunId) {
          const { finalizeCompanyFlowRun } =
            await import("@/lib/run-results/company-flow-terminal");

          finalized = await finalizeCompanyFlowRun({
            db,
            rootDb: db,
            hosts,
            runId: cand.runId,
            requested: "Abandoned",
            cascadeParentRunId: cand.parentRunId,
            orphan: { status: "Pending", nodeId: null },
            errorCode: null,
            reason: "orphaned_child",
          });
        } else if (agent?.kind === "operational") {
          const { finalizeAgentRun } = await import("@/lib/agents/finalization");
          const result = await finalizeAgentRun(cand.runId, "Abandoned", {
            db,
            executionHosts: hosts,
            reason: `reconcile: ${reason}`,
            closeOpenHitl: true,
          });

          finalized = result.finalized;
        } else {
          const { markAbandoned } =
            await import("@/lib/runs/state-transitions");
          const result = await markAbandoned(cand.runId, {
            db,
            cause: { code: null, reason: "orphan", source: "reconcile" },
          });

          finalized = result.ok;
        }

        if (!finalized) {
          skipped += 1;
          log.info(
            { runId: cand.runId, reason },
            "reconcile: orphan abandon lost the status guard — skipped",
          );

          return;
        }
        await systemCloseActiveAssignmentsForRun({
          db,
          runId: cand.runId,
          reason: `reconcile abandoned orphan: ${reason}`,
        });
        abandoned += 1;
        log.warn(
          { runId: cand.runId, parentRunId: cand.parentRunId, reason },
          "reconcile: abandoned a queued child of a dead coordinator",
        );

        return;
      }
      case "redispatch": {
        await runFlow(cand.runId);
        redispatched += 1;
        log.info({ runId: cand.runId, reason }, "reconcile: redispatched");

        return;
      }
      case "recover": {
        // ADR-175: hand the committed intent back to the recover driver, which
        // owns the whole evidence → close → dispatch sequence and is safe to
        // call standalone on an already-`Running` run. Re-implementing that
        // ordering here would be a second dispatcher — the exact shape this
        // change exists to remove. Idempotent: the graph's `resume_started_at`
        // CAS-clear makes the re-entry single-winner and a loser no-ops, so no
        // attempt counter is added. The bound is the existing grace window plus
        // `crashRunningRun`: a run that cannot be re-entered returns to
        // `Crashed` and stops.
        crashRecoverReentered += 1;
        log.info(
          { runId: cand.runId, targetStepId: cand.currentStepId, reason },
          "reconcile: crash-recover re-entry",
        );
        queueMicrotask(() => {
          void import("@/lib/runs/recover")
            .then((mod) =>
              mod.driveResume(cand.runId, { db, executionHosts: hosts }),
            )
            .catch((error: unknown) => {
              log.error(
                { runId: cand.runId, err: error },
                "reconcile: crash-recover re-entry failed",
              );
            });
        });

        return;
      }
      case "reattach": {
        // Scratch and standalone agents have their own continuation owners.
        if (cand.runKind !== "flow") {
          skipped += 1;
          log.warn(
            { runId: cand.runId, runKind: cand.runKind, reason },
            "reconcile: refusing reattach for non-flow run — skipping",
          );

          return;
        }
        // ADR-175: a run carrying a COMMITTED crash-recover intent
        // (`resume_started_at` stamped with `current_step_id` parked at the
        // recover target) is the state a web death between the recover claim and
        // its dispatch leaves. A bare `runFlow(runId)` no-ops on the
        // already-owned graph guard, which is how such a run looped forever;
        // the crash-resume signal re-enters through the single-winner CAS-clear
        // instead. The bounded continuation worker cannot serve this state — its
        // `node_attempts` arm needs an open `Running` attempt on the ACTIVE
        // assignment — so the sweep owns it. Record that, so P0-2 can adopt it
        // later without re-deriving the reason.
        const crashResume =
          cand.resumeStartedAt !== null && cand.currentStepId !== null
            ? { crashResume: { targetStepId: cand.currentStepId } }
            : undefined;

        // No attempt counter is added: the re-entry is idempotent (the CAS-clear
        // makes it single-winner and a loser no-ops), and the bound is the
        // existing grace window plus `crashRunningRun` — a run that cannot be
        // re-entered returns to `Crashed` and stops.
        if (crashResume) {
          crashRecoverReentered += 1;
          log.info(
            {
              runId: cand.runId,
              targetStepId: cand.currentStepId,
            },
            "reconcile: crash-recover re-entry",
          );
        } else {
          // Classified, logged and COUNTED — never a silent no-op. This is the
          // shape the pre-ADR-175 recover arm left behind: a live session with
          // nobody driving it.
          runningIdleSession += 1;
          log.warn(
            { runId: cand.runId, sessionId: cand.acpSessionId },
            "reconcile: running-with-idle-session",
          );
        }
        // A recovered paid turn can be long-lived. Keep the sweep bounded;
        // runFlow's database lease serializes this wake with every other driver.
        queueMicrotask(() => {
          void Promise.resolve()
            .then(() => runFlow(cand.runId, crashResume))
            .catch((error: unknown) => {
              log.error(
                { runId: cand.runId, err: error },
                "reconcile: durable Flow reattachment failed",
              );
            });
        });
        reattached += 1;
        log.info({ runId: cand.runId, reason }, "reconcile: reattached");

        return;
      }
      case "reobserve": {
        // The run's live session has no reader in this process. Put one back:
        // the observer records permission HITL rows, halting hook trips and the
        // unowned terminal transitions — nothing else on this path does. It
        // never drives a prompt and never terminalizes a run with an owned
        // prompt, so this arm writes NO run state.
        if (!live) {
          // Unreachable through the classifier (the arm requires a live
          // session); defensive so a future caller cannot re-observe nothing.
          skipped += 1;

          return;
        }
        try {
          const { reobserveAgentSession } = await import("@/lib/agents/launch");
          const started = await reobserveAgentSession({
            db,
            runId: cand.runId,
            sessionId: live.sessionId,
            executionHosts: hosts,
          });

          if (!started) {
            skipped += 1;
            log.debug(
              { runId: cand.runId, sessionId: live.sessionId, reason },
              "reconcile: agent session already observed or unplaced — nothing to re-observe",
            );

            return;
          }
          reobserved += 1;
          log.warn(
            { runId: cand.runId, sessionId: live.sessionId, reason },
            "reconcile: re-observed a live agent session that had no reader",
          );
        } catch (err) {
          // ADR-166: a fenced assignment means a newer generation owns the run
          // — yield WITHOUT writing run state. Any other failure leaves the run
          // exactly as it was for the next tick; a reader that cannot attach is
          // never a reason to tear a live session down.
          skipped += 1;
          log.warn(
            {
              runId: cand.runId,
              sessionId: live.sessionId,
              reason,
              fenced: isFencedError(err),
              err: err instanceof Error ? err.message : String(err),
            },
            "reconcile: could not re-observe the agent session — retrying next tick",
          );
        }

        return;
      }
      case "sync-recover": {
        // ADR-141: a Running run with an in-flight branch sync whose
        // in-proc driver is gone. `live` present ⇒ W2 (orphaned live resolver
        // session to tear down); absent ⇒ W2/W3 (idempotent re-verify → finalize
        // or abort). A concurrent in-process finalize that already terminalized
        // the attempt returns `noop`.
        const { recoverSyncAttemptOnReconcile } =
          await import("@/lib/runs/sync-recovery");
        const result = await recoverSyncAttemptOnReconcile({
          db,
          runId: cand.runId,
          liveSessionId: live?.sessionId ?? null,
          executionHosts: hosts,
          now,
        });

        if (result.outcome === "noop") {
          skipped += 1;
        } else {
          syncRecovered += 1;
        }
        log.info(
          {
            runId: cand.runId,
            reason,
            window: result.window,
            outcome: result.outcome,
          },
          "reconcile: sync recovery",
        );

        return;
      }
      case "librarian-park": {
        if (cand.runKind === "space_librarian") {
          const { failSpaceDiscussionTurnForHostLoss } =
            await import("@/lib/spaces/scoped-turns");
          const outcome = await failSpaceDiscussionTurnForHostLoss(
            db,
            cand.runId,
          );

          log.warn(
            { runId: cand.runId, reason, outcome },
            "reconcile: space discussion turn lost its host",
          );
          if (outcome === "failed") crashed += 1;
          else skipped += 1;

          return;
        }
        // Lazy import: the librarian runtime pulls in the execution host and
        // token modules, which the pure classifier must not load.
        const { failLibrarianTurnForHostLoss } =
          await import("@/lib/librarian/turn-recovery");
        const outcome = await failLibrarianTurnForHostLoss(db, cand.runId);

        log.warn(
          { runId: cand.runId, reason, outcome },
          "reconcile: librarian turn lost its host",
        );
        if (outcome === "parked") crashed += 1;
        else skipped += 1;

        return;
      }
      case "skip": {
        skipped += 1;
        // ADR-177: these two are SUBSETS of `skipped`, not siblings of it. The
        // whole point is that the run was NOT crashed, so it belongs in the
        // skip total; the counters say WHY, which is the difference between a
        // healthy hand-off and the silent discard this replaces.
        if (reason === "evidence-pending" || reason === "evidence-inflight")
          evidencePending += 1;
        if (reason === "evidence-applied") evidenceApplied += 1;
        if (reason === "orphaned-human-working") {
          // Deliberately untouched — a person holds the worktree — but this
          // run now has no coordinator and only a human can settle it.
          log.warn(
            { runId: cand.runId, parentRunId: cand.parentRunId },
            "reconcile: HumanWorking child of a dead coordinator left in place — needs a person",
          );

          return;
        }
        log.debug({ runId: cand.runId, reason }, "reconcile: skipped");

        return;
      }
    }
  });

  const summary: ReconcileSweepSummary = {
    candidates: candidates.length,
    crashed,
    abandoned,
    redispatched,
    reattached,
    skipped,
    cutoverSessionsStopped,
    staleClaimsCleared,
    syncRecovered,
    reobserved,
    orphanSessionsReaped,
    handlesLost,
    crashRecoverReentered,
    runningIdleSession,
    evidencePending,
    evidenceApplied,
    turnLost,
    ownerPoisoned,
  };

  log.info(summary, "reconcile sweep complete");

  return summary;
}
