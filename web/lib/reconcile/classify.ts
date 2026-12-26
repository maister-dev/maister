import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { RunKind } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { RunFlowOptions } from "@/lib/flows/graph/runner-core";
import type { PromptEvidenceClass } from "@/lib/reconcile-evidence";
import type { CrashReason } from "@/lib/runs/state-transitions";
import type { WorktreeInfo } from "@/lib/worktree";

import pino from "pino";

import { routeCrashRecover } from "@/lib/runs/crash-recover-route";
import { isTerminalRunStatus } from "@/lib/runs/run-status-sets";

const log = pino({
  name: "reconcile",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ReconcileDbInput =
  | ExecutionDb
  | NodePgDatabase<Record<string, never>>;

// --- T2.1: pure classifier ------------------------------------------------

export type ReconcileAction =
  | "skip"
  | "reattach"
  // A live agent session whose ONLY in-process reader is gone (web restart, or
  // the observer's supervisor exhausted its retries).
  | "reobserve"
  | "redispatch"
  | "wake-coordinator"
  // ADR-175: a COMMITTED crash-recover intent whose dispatcher died.
  | "recover"
  | "crash"
  // ADR-141: a `Running` run with a non-terminal `run_sync_attempts` row.
  | "sync-recover"
  // An orphaned `Pending` child: abandon rather than surface "Crashed".
  | "abandon"
  // ADR-185 (D19): a librarian run whose running turn lost its host.
  | "librarian-park";

export type ReconcileReason =
  | "not-running"
  | "live-librarian-session"
  | "librarian-host-lost"
  | "worktree-gone"
  | "live-session"
  | "live-session-by-step"
  | "live-scratch-session"
  | "scratch-pre-create-leased"
  | "agent-observer-live"
  | "agent-observer-gone"
  | "gate-redispatch"
  | "live-cli-driver"
  | "addressed-cli-workload"
  | "cli-not-retry-safe"
  | "grace-window"
  | "agent-session-gone"
  | "crash-recover-pending"
  | "sync-driver-live"
  | "sync-orphaned-live"
  | "sync-orphaned-idle"
  | "orphaned-child"
  | "orphaned-orchestrator"
  | "orphaned-human-working"
  | "orchestrator-stuck"
  | "orchestrator-waiting"
  | "company-coordinator-wake-ready"
  | "evidence-applied"
  | "evidence-pending"
  | "evidence-inflight"
  | "turn-lost"
  | "stream-lost"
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
  liveRunStepSession?: boolean;
  cliDriverActive?: boolean;
  addressedCliWorkloadOwned?: boolean;
  crashRecoverPending?: boolean;
  scratchPreCreateLeased?: boolean;
  resumeStartedAt: Date | null;
  latestAttemptStartedAt: Date | null;
  nowMs: number;
  graceSeconds: number;
  parentRunId?: string | null;
  parentStatus?: string | null;
  hasPendingChildren?: boolean;
  nativeCoordinator?: boolean;
  activeSyncAttempt?: boolean;
  syncDriverActive?: boolean;
  agentObserverActive?: boolean;
  retainedSpecialistWait?: boolean;
  promptEvidence?: PromptEvidenceClass;
  promptEvidenceStreamLost?: boolean;
}

export interface ReconcileDecision {
  action: ReconcileAction;
  reason: ReconcileReason;
}

export interface RunReconcileSweepOptions {
  db?: ReconcileDbInput;
  executionHosts?: ExecutionHosts;
  listWorktrees?: (repoPath: string) => Promise<WorktreeInfo[]>;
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
  cutoverSessionsStopped: number;
  staleClaimsCleared: number;
  syncRecovered: number;
  reobserved: number;
  orphanSessionsReaped: number;
  handlesLost: number;
  abandoned: number;
  crashRecoverReentered: number;
  runningIdleSession: number;
  evidencePending: number;
  evidenceApplied: number;
  turnLost: number;
  ownerPoisoned: number;
}

export const ZERO_SUMMARY: ReconcileSweepSummary = {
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

// Pure (no db/clock): the §0.3 decision table, asserted in EXACT order.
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

function coordinatorGone(input: ReconcileInput): boolean {
  return (
    input.parentRunId != null &&
    (input.parentStatus == null || isTerminalRunStatus(input.parentStatus))
  );
}

const ORPHANABLE_PAUSED_STATUSES: ReadonlySet<string> = new Set([
  "NeedsInput",
  "NeedsInputIdle",
  "Review",
]);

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

  if (input.runStatus === "WaitingOnChildren") {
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

  if (input.runStatus !== "Running") {
    return { action: "skip", reason: "not-running" };
  }

  if (!input.worktreeExists) {
    return { action: "crash", reason: "worktree-gone" };
  }

  if (coordinatorGone(input)) {
    return { action: "crash", reason: "orphaned-child" };
  }

  if (input.activeSyncAttempt) {
    if (input.syncDriverActive) {
      return { action: "skip", reason: "sync-driver-live" };
    }

    if (input.liveSession) {
      return { action: "sync-recover", reason: "sync-orphaned-live" };
    }

    return { action: "sync-recover", reason: "sync-orphaned-idle" };
  }

  if (
    input.runKind === "flow" &&
    (input.promptEvidence === "poisoned" ||
      input.promptEvidence === "quarantined")
  )
    return { action: "crash", reason: "owner-poisoned" };

  if (input.liveSession) {
    if (input.runKind === "scratch") {
      return { action: "skip", reason: "live-scratch-session" };
    }
    if (input.runKind === "agent") {
      return input.agentObserverActive
        ? { action: "skip", reason: "agent-observer-live" }
        : { action: "reobserve", reason: "agent-observer-gone" };
    }

    if (input.crashRecoverPending)
      return crashRecoverClassification(input, true);

    return { action: "reattach", reason: "live-session" };
  }

  if (input.liveRunStepSession) {
    return { action: "skip", reason: "live-session-by-step" };
  }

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

    return { action: "crash", reason: "cli-not-retry-safe" };
  }

  if (kind === "ai_coding" || kind === "orchestrator") {
    if (input.crashRecoverPending)
      return crashRecoverClassification(input, false);

    if (input.runKind === "scratch" && input.scratchPreCreateLeased) {
      return { action: "skip", reason: "scratch-pre-create-leased" };
    }

    const evidence = evidenceClassification(input);

    if (evidence) return evidence;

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

  return { action: "redispatch", reason: "gate-redispatch" };
}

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

export function evidenceClassification(
  input: Pick<
    ReconcileInput,
    "runKind" | "promptEvidence" | "promptEvidenceStreamLost"
  >,
): ReconcileDecision | null {
  if (input.runKind !== "flow" && input.runKind !== "agent") return null;
  if (
    input.runKind === "agent" &&
    ["none", "applied", "pending_ingest", "inflight"].includes(
      input.promptEvidence ?? "none",
    )
  )
    return null;
  const decision = EVIDENCE_DECISIONS[input.promptEvidence ?? "none"];

  if (!decision) return null;

  if (
    input.promptEvidenceStreamLost &&
    (input.promptEvidence === "pending_ingest" ||
      input.promptEvidence === "inflight")
  )
    return { action: "crash", reason: "stream-lost" };

  return decision;
}

export function mostRecentMs(a: Date | null, b: Date | null): number | null {
  const am = a?.getTime() ?? null;
  const bm = b?.getTime() ?? null;

  if (am === null) return bm;
  if (bm === null) return am;

  return Math.max(am, bm);
}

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
    case "turn-lost":
      return "turn-lost";
    case "stream-lost":
      return "stream-lost";
    case "owner-poisoned":
      return "owner-poisoned";
    default:
      return "agent-session-gone";
  }
}
