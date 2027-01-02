// Flow execution-control policy. Composable axes grouped A (machine
// self-correction) / B (human escalation) / C (output shaping); see
// docs/plans/2026-06-18-flow-execution-control-policy-plan.md for the axis map.
// A run carries a preset that sets every axis, plus optional per-axis overrides,
// snapshotted onto runs.execution_policy at launch (resume/recover read the
// snapshot, like runner_snapshot). This module is client-safe (errors-core, no
// server-only): the launch UI reuses expandExecutionPolicy + isBlindShip.

import type { HookTripHaltRule } from "./hook-trip-rule";
import type { NoProgressDiagnostics } from "./no-progress-diagnostics";

import { z } from "zod";

import { RETRYABLE_ERROR_CODES, type RetryPolicy } from "@/lib/config.schema";
import { MaisterError } from "@/lib/errors-core";

export type ExecutionPreset = "supervised" | "assisted" | "unattended";

// A1 — rework on-exhaustion action (the judge loop's cap is the flow author's;
// policy may lower it and pick what happens when it is exhausted).
export type ReworkExhaustionAction = "escalate" | "ship_with_warning" | "fail";

// A2 — crash / hard-failure handling. `ralph_loop` relaunches the WHOLE run on
// Failed (the run.failed consumer); `auto_retry` re-dispatches a failed
// `retry_safe` node IN-RUN on a transient code — synthesizing an ADR-080 retry
// (resolveAutoRetryPolicy) bounded by MAISTER_AUTO_RETRY_MAX_ATTEMPTS, with the
// author's per-node retry_policy taking precedence when present.
export type CrashRetryMode = "fail" | "ralph_loop" | "auto_retry";

// A3 — non-review check-gate strictness (promotion-block only; never the judge).
export type CheckStrictness = "strict" | "advisory" | "skip";

// B1 — ACP tool-permission autonomy.
export type PermissionAutonomy = "ask" | "auto_approve";

// B2 — human-gate autonomy (auto_pass fires only after Group A passed).
export type HumanGateAutonomy = "stop" | "auto_pass";

// B3 — what happens when the machine is stuck.
export type OnStuckAction = "escalate" | "ship_with_warning" | "notify_only";

// C1 — promotion trigger.
export type PromotionTrigger = "manual" | "auto_on_ready";

export type AutonomousCompletion = "off" | "evidence_gated";

// C2 — how much commit history survives.
export type CommitPolicy =
  "keep_all" | "squash_rework" | "squash_on_promote" | "defer";

// C3 — dirty-worktree resolution (discard is never an automatic value).
export type DirtyResolution = "ask" | "commit" | "proceed";

// Budget-breach terminal handling (ADR-106, the agent runner-policy axis). What a
// cost-budget breach does to the run: `escalate` pauses to NeedsInput with a
// budget_breach HITL (slot held); `terminate` fails the run (non-recoverable);
// `terminate_restorable` checkpoints + frees the slot to the recoverable
// NeedsInputIdle (raise-and-resume via session/resume). `null` (unset) ⇒ the
// caller applies today's run_kind default (flow non-tree → escalate, else
// terminate), so the snapshot reader fails CLOSED to null (behaves like today).
export type OnBudgetBreach = "escalate" | "terminate" | "terminate_restorable";

export type ExecutionPolicyOverrides = {
  reworkExhaustion?: ReworkExhaustionAction;
  crashRetry?: CrashRetryMode;
  checks?: CheckStrictness;
  permissions?: PermissionAutonomy;
  humanGate?: HumanGateAutonomy;
  onStuck?: OnStuckAction;
  promotion?: PromotionTrigger;
  autonomousCompletion?: AutonomousCompletion;
  commits?: CommitPolicy;
  dirtyResolve?: DirtyResolution;
  budget?: BudgetAxis;
  onBudgetBreach?: OnBudgetBreach;
};

export type ExecutionPolicy = {
  preset: ExecutionPreset;
  overrides?: ExecutionPolicyOverrides;
};

// Every axis resolved to a concrete value (preset expansion + overrides folded).
export type ResolvedExecutionPolicy = {
  preset: ExecutionPreset;
  reworkExhaustion: ReworkExhaustionAction;
  crashRetry: CrashRetryMode;
  checks: CheckStrictness;
  permissions: PermissionAutonomy;
  humanGate: HumanGateAutonomy;
  onStuck: OnStuckAction;
  promotion: PromotionTrigger;
  autonomousCompletion: AutonomousCompletion;
  commits: CommitPolicy;
  dirtyResolve: DirtyResolution;
  budget: BudgetAxis;
  onBudgetBreach: OnBudgetBreach | null;
};

type PresetAxes = Omit<ResolvedExecutionPolicy, "preset">;

// The canonical preset → axes table (umbrella design "Preset levels"). No preset
// alone trips the no-blind-ship guard: checks stay `strict` at every level, so
// auto-pass / auto-promote always sit behind at least one validation layer.
const PRESET_AXES: Record<ExecutionPreset, PresetAxes> = {
  supervised: {
    reworkExhaustion: "escalate",
    crashRetry: "fail",
    checks: "strict",
    permissions: "ask",
    humanGate: "stop",
    onStuck: "escalate",
    promotion: "manual",
    autonomousCompletion: "off",
    commits: "keep_all",
    dirtyResolve: "ask",
    budget: {},
    onBudgetBreach: null,
  },
  assisted: {
    reworkExhaustion: "escalate",
    crashRetry: "fail",
    checks: "strict",
    permissions: "auto_approve",
    humanGate: "stop",
    onStuck: "escalate",
    promotion: "manual",
    autonomousCompletion: "off",
    commits: "keep_all",
    dirtyResolve: "proceed",
    budget: {},
    onBudgetBreach: null,
  },
  unattended: {
    reworkExhaustion: "escalate",
    crashRetry: "ralph_loop",
    checks: "strict",
    permissions: "auto_approve",
    humanGate: "auto_pass",
    onStuck: "escalate",
    promotion: "auto_on_ready",
    autonomousCompletion: "off",
    commits: "squash_rework",
    dirtyResolve: "proceed",
    budget: {},
    onBudgetBreach: null,
  },
};

export function expandExecutionPolicy(
  policy: ExecutionPolicy,
): ResolvedExecutionPolicy {
  const base = PRESET_AXES[policy.preset];
  const o = policy.overrides ?? {};

  return {
    preset: policy.preset,
    reworkExhaustion: o.reworkExhaustion ?? base.reworkExhaustion,
    crashRetry: o.crashRetry ?? base.crashRetry,
    checks: o.checks ?? base.checks,
    permissions: o.permissions ?? base.permissions,
    humanGate: o.humanGate ?? base.humanGate,
    onStuck: o.onStuck ?? base.onStuck,
    promotion: o.promotion ?? base.promotion,
    autonomousCompletion: o.autonomousCompletion ?? base.autonomousCompletion,
    commits: o.commits ?? base.commits,
    dirtyResolve: o.dirtyResolve ?? base.dirtyResolve,
    budget: o.budget ?? base.budget,
    onBudgetBreach: o.onBudgetBreach ?? base.onBudgetBreach,
  };
}

export function defaultExecutionPolicy(): ExecutionPolicy {
  return { preset: "supervised" };
}

// Precedence: launch override → task default → project default → supervised.
// A platform-default tier slots in before `supervised` once a platform settings
// column backs it (migration 0055 ships project + task defaults only).
export function resolveExecutionPolicy(args: {
  launchOverride?: ExecutionPolicy | null;
  taskDefault?: ExecutionPolicy | null;
  projectDefault?: ExecutionPolicy | null;
}): ExecutionPolicy {
  return (
    args.launchOverride ??
    args.taskDefault ??
    args.projectDefault ??
    defaultExecutionPolicy()
  );
}

// The no-blind-ship invariant: never ship with zero validation. Relaxing the
// check gates (A3 advisory/skip) is forbidden in combination with EITHER
// auto-passing the human gate (B2) OR auto-promotion (C1) — at least one of a
// human review or a manual promote must remain to gate an automatic ship.
export function isBlindShip(policy: ExecutionPolicy): boolean {
  const r = expandExecutionPolicy(policy);
  const checksRelaxed = r.checks !== "strict";
  const noHumanFloor =
    r.humanGate === "auto_pass" ||
    r.promotion === "auto_on_ready" ||
    r.autonomousCompletion === "evidence_gated";

  return checksRelaxed && noHumanFloor;
}

export function assertNoBlindShip(policy: ExecutionPolicy): void {
  if (isBlindShip(policy)) {
    throw new MaisterError(
      "PRECONDITION",
      "Execution policy would ship with no validation: relaxed checks (advisory/skip) cannot be combined with auto-passed human gates, auto-promotion, or evidence-gated completion. Keep checks strict, or keep a human review / manual promotion.",
    );
  }
}

// Execution-policy axis A2 (crashRetry=auto_retry): synthesize an ADR-080 retry
// policy for a `retry_safe` node so a failed transient in-run dispatch is
// re-dispatched within the same run (no whole-run ralph relaunch). Returns null
// when the node is not retry_safe OR the run is not auto_retry. The caller lets
// an explicit per-node retry_policy WIN (author authoritative) and only falls
// back to this. on_errors is the transient allow-list (RETRYABLE_ERROR_CODES —
// SPAWN/EXECUTOR_UNAVAILABLE/CHECKPOINT/ACP_PROTOCOL; deterministic codes never
// retry); workspace=keep (no checkpoint dependency, mirrors the degraded path).
export function resolveAutoRetryPolicy(args: {
  retrySafe: boolean;
  executionPolicy: unknown;
  maxAttempts: number;
}): RetryPolicy | null {
  if (!args.retrySafe) return null;
  if (crashRetryFromSnapshot(args.executionPolicy) !== "auto_retry") {
    return null;
  }

  return {
    attempts: args.maxAttempts,
    on_errors: [...RETRYABLE_ERROR_CODES],
    workspace: "keep",
  };
}

// A policy needs the privileged `launchUnattended` project action when it lowers
// human oversight or validation below the supervised floor: auto-passing the
// human gate, auto-promoting, relaxing checks, or not escalating when stuck. The
// `unattended` preset is always covered (it sets auto_pass + auto_on_ready);
// `assisted` only auto-approves permissions + proceeds on a dirty tree — it
// keeps human review and manual promotion, so it stays at the launchRun level.
// NOTE: `reworkExhaustion=ship_with_warning` is intentionally NOT gated here.
// It can only ship behind a remaining human floor: the no-blind-ship guard
// forbids it with relaxed checks + auto-pass/auto-promote, so a human review or
// a manual promote still sees the result. It is launch-level by design (owner
// decision 2026-06-20) — revisit only if it becomes UI-reachable.
export function requiresLaunchUnattended(policy: ExecutionPolicy): boolean {
  const r = expandExecutionPolicy(policy);

  return (
    r.humanGate === "auto_pass" ||
    r.promotion === "auto_on_ready" ||
    r.autonomousCompletion === "evidence_gated" ||
    r.checks !== "strict" ||
    r.onStuck !== "escalate"
  );
}

// Launch-UI projection of the no-blind-ship invariant: given the current
// A3/B2/C1 selections, which conflicting options the launch dialog must disable
// so an operator cannot pick a blind-ship combo in the first place (the server
// still re-validates via assertNoBlindShip).
export type BlindShipAxes = {
  checks: CheckStrictness;
  humanGate: HumanGateAutonomy;
  promotion: PromotionTrigger;
  autonomousCompletion?: AutonomousCompletion;
};

export function blindShipLockedOptions(current: BlindShipAxes): {
  relaxedChecksDisabled: boolean;
  autoPassDisabled: boolean;
  autoPromoteDisabled: boolean;
} {
  const autoShip =
    current.humanGate === "auto_pass" ||
    current.promotion === "auto_on_ready" ||
    current.autonomousCompletion === "evidence_gated";
  const checksRelaxed = current.checks !== "strict";

  return {
    relaxedChecksDisabled: autoShip,
    autoPassDisabled: checksRelaxed,
    autoPromoteDisabled: checksRelaxed,
  };
}

export const executionPresetSchema = z.enum([
  "supervised",
  "assisted",
  "unattended",
]);

// ── Budget axis (cost-budget governance, 10th execution-policy axis) ──────────
// Token / consecutive-failure / wall-clock ceilings at run + task + tree scope.
// Fail-OPEN: absent OR 0 ⇒ unlimited ("run, don't constrain"). The axis itself
// rides the existing runs.execution_policy jsonb snapshot; the per-run mutable
// budget state (raise-and-resume ceiling + per-scope notified rung) is persisted
// separately as runs.budget_state (migration 0061).
export type BudgetScope = "run" | "task" | "tree";
export type BudgetRung = "warn" | "escalate" | "terminate";
export type BudgetVerdict = {
  rung: BudgetRung;
  scope: BudgetScope;
  meter: "tokens" | "failures" | "wallclock";
  current: number;
  limit: number;
  specialistAssignmentId?: string;
};
export type BudgetLimits = {
  maxTokens?: number | null;
  hardMaxTokens?: number | null;
  consecutiveFailures?: number | null;
  wallClockMinutes?: number | null;
  warnAtPct?: number | null;
};
export type BudgetAxis = {
  run?: BudgetLimits;
  task?: BudgetLimits;
  tree?: BudgetLimits;
};
export type BudgetState = {
  ceilingOverride?: BudgetAxis;
  notified?: Partial<Record<BudgetScope, BudgetRung>>;
  termination?: BudgetTermination;
  /** One durable checkpoint per agent prompt, shared by permission, budget and guardrail pauses. */
  pauseCheckpoint?: {
    checkpointCommandId: string;
    promptCommandId: string;
    /** A halt owns the human decision. Re-evaluate spend on the next prompt. */
    haltRule?: HookTripHaltRule;
    haltDiagnostics?: NoProgressDiagnostics;
    haltToolTitle?: string;
    /** A permission expiry owns this stop unless a halt joins before settlement. */
    permissionExpiry?: true;
    /** Older checkpoints require re-reading the meter to recover the decision. */
    decision?: { verdict: BudgetVerdict; mode: "escalate" | "restorable" };
  };
};

/** Server-owned stop cause, retained before teardown without declaring a terminal outcome. */
export type BudgetTermination = Readonly<{
  version: 1;
  id: string;
  scope: BudgetScope;
  meter: "tokens" | "failures" | "wallclock";
  /** Absent on historical and run/task/tree budget stops. */
  trigger?: "node_duration";
  /** Business assignment whose retained meter owns a tree teardown. */
  specialistAssignmentId?: string;
  current: number;
  limit: number;
  requestedAt: string;
  assignmentId: string | null;
  driverToken: string | null;
  nodeId: string | null;
  nodeAttemptId: string | null;
  sessionId: string | null;
  runSessionId: string | null;
  incarnationId: string | null;
}>;

// Sink-invariant validation: token/failure/minute fields are positive ints (a
// non-positive token ceiling makes no sense and `0` already means unlimited);
// warnAtPct is a 1..100 percentage.
const tokenLimitField = z.number().int().positive().nullable().optional();

export const budgetLimitsSchema = z
  .object({
    maxTokens: tokenLimitField,
    hardMaxTokens: tokenLimitField,
    consecutiveFailures: tokenLimitField,
    wallClockMinutes: tokenLimitField,
    warnAtPct: z.number().int().min(1).max(100).nullable().optional(),
  })
  .strict();

export const budgetAxisSchema = z
  .object({
    run: budgetLimitsSchema.optional(),
    task: budgetLimitsSchema.optional(),
    tree: budgetLimitsSchema.optional(),
  })
  .strict();

export const executionPolicyOverridesSchema = z
  .object({
    reworkExhaustion: z.enum(["escalate", "ship_with_warning", "fail"]),
    crashRetry: z.enum(["fail", "ralph_loop", "auto_retry"]),
    checks: z.enum(["strict", "advisory", "skip"]),
    permissions: z.enum(["ask", "auto_approve"]),
    humanGate: z.enum(["stop", "auto_pass"]),
    onStuck: z.enum(["escalate", "ship_with_warning", "notify_only"]),
    promotion: z.enum(["manual", "auto_on_ready"]),
    autonomousCompletion: z.enum(["off", "evidence_gated"]),
    commits: z.enum([
      "keep_all",
      "squash_rework",
      "squash_on_promote",
      "defer",
    ]),
    dirtyResolve: z.enum(["ask", "commit", "proceed"]),
    budget: budgetAxisSchema.optional(),
    onBudgetBreach: z.enum(["escalate", "terminate", "terminate_restorable"]),
  })
  .partial()
  .strict();

export const executionPolicySchema = z
  .object({
    preset: executionPresetSchema,
    overrides: executionPolicyOverridesSchema.optional(),
  })
  .strict();

// Resolve just the check-strictness axis (A3) from a run's execution_policy
// snapshot. The column is open jsonb (validated at launch, read back untyped),
// so fail closed: a null / absent / malformed snapshot resolves to `strict` —
// a corrupt policy can never silently relax the promotion checks.
export function checksFromSnapshot(snapshot: unknown): CheckStrictness {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success ? expandExecutionPolicy(parsed.data).checks : "strict";
}

// Resolve just the rework-exhaustion axis (A1) from a run's execution_policy
// snapshot. Same fail-closed discipline as checksFromSnapshot: a null / absent /
// malformed snapshot resolves to `escalate` (the safe default — pause for a
// human rather than ship or fail on a corrupt policy).
export function reworkExhaustionFromSnapshot(
  snapshot: unknown,
): ReworkExhaustionAction {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success
    ? expandExecutionPolicy(parsed.data).reworkExhaustion
    : "escalate";
}

// Resolve just the execution preset from a run's execution_policy snapshot. The
// guardrail two-tier default (ADR-108 D4) keys off `unattended`; fail-safe: a
// null / absent / malformed snapshot resolves to `supervised` (non-unattended →
// the liveness breakers never auto-arm).
export function presetFromSnapshot(snapshot: unknown): ExecutionPreset {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success
    ? expandExecutionPolicy(parsed.data).preset
    : "supervised";
}

// Resolve just the crash-retry axis (A2) from a run's execution_policy snapshot.
// Fail closed: a null / absent / malformed snapshot resolves to `fail` — a
// corrupt policy must NEVER silently auto-relaunch (ralph_loop) a failed run.
export function crashRetryFromSnapshot(snapshot: unknown): CrashRetryMode {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success
    ? expandExecutionPolicy(parsed.data).crashRetry
    : "fail";
}

// Resolve just the permission-autonomy axis (B1) from a run's execution_policy
// snapshot. Fail closed: a null / absent / malformed snapshot resolves to `ask`
// — a corrupt policy must NEVER silently auto-approve tool permissions.
export function permissionsFromSnapshot(snapshot: unknown): PermissionAutonomy {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success
    ? expandExecutionPolicy(parsed.data).permissions
    : "ask";
}

// Resolve just the human-gate axis (B2) from a run's execution_policy snapshot.
// Fail closed: a null / absent / malformed snapshot resolves to `stop` — a
// corrupt policy must NEVER silently auto-pass a human gate.
export function humanGateFromSnapshot(snapshot: unknown): HumanGateAutonomy {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success ? expandExecutionPolicy(parsed.data).humanGate : "stop";
}

// Resolve just the on-stuck axis (B3) from a run's execution_policy snapshot.
// Fail closed: a null / absent / malformed snapshot resolves to `escalate` —
// a corrupt policy must NEVER silently ship or notify-without-escalating.
export function onStuckFromSnapshot(snapshot: unknown): OnStuckAction {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success
    ? expandExecutionPolicy(parsed.data).onStuck
    : "escalate";
}

// Resolve just the promotion axis (C1) from a run's execution_policy snapshot.
// Fail closed: a null / absent / malformed snapshot resolves to `manual` — a
// corrupt policy must NEVER silently auto-promote.
export function promotionFromSnapshot(snapshot: unknown): PromotionTrigger {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success
    ? expandExecutionPolicy(parsed.data).promotion
    : "manual";
}

export function autonomousCompletionFromSnapshot(
  snapshot: unknown,
): AutonomousCompletion {
  const parsed = executionPolicySchema.safeParse(snapshot);

  if (!parsed.success || isBlindShip(parsed.data)) return "off";

  return expandExecutionPolicy(parsed.data).autonomousCompletion;
}

// Resolve just the commit-policy axis (C2) from a run's execution_policy
// snapshot. Fail closed: a null / absent / malformed snapshot resolves to
// `keep_all` — a corrupt policy must NEVER silently rewrite run history.
export function commitsFromSnapshot(snapshot: unknown): CommitPolicy {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success
    ? expandExecutionPolicy(parsed.data).commits
    : "keep_all";
}

// Resolve just the dirty-resolution axis (C3) from a run's execution_policy
// snapshot. Fail closed: a null / absent / malformed snapshot resolves to `ask`
// — a corrupt policy must NEVER silently auto-commit or proceed on a dirty tree.
export function dirtyResolveFromSnapshot(snapshot: unknown): DirtyResolution {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success
    ? expandExecutionPolicy(parsed.data).dirtyResolve
    : "ask";
}

// Resolve just the budget axis from a run's execution_policy snapshot. NOTE the
// inversion: the safety axes fail-closed to a strict scalar; budget fails OPEN
// to all-unset (unlimited), because "no limit ⇒ don't constrain" and a
// malformed snapshot must never ADD a constraint (ADR-101, spec §8 E2). A
// present-but-invalid budget value fails the strict parse → {}, never a partial
// limit.
export function budgetFromSnapshot(snapshot: unknown): BudgetAxis {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success ? expandExecutionPolicy(parsed.data).budget : {};
}

// Resolve the budget-breach axis (ADR-106) from a run's execution_policy
// snapshot. Returns `null` when the axis is unset OR the snapshot is
// null/absent/malformed — `null` means "apply the run_kind default" (flow
// non-tree → escalate, else terminate), so a corrupt policy can never silently
// switch a run away from today's terminal behavior.
export function onBudgetBreachFromSnapshot(
  snapshot: unknown,
): OnBudgetBreach | null {
  const parsed = executionPolicySchema.safeParse(snapshot);

  return parsed.success
    ? expandExecutionPolicy(parsed.data).onBudgetBreach
    : null;
}

// Default warn band when warnAtPct is unset. Single source of truth: this module
// is client-safe, so the run-detail badge AND the server watchdog
// (keepalive-sweeper.ts) both import it and derive the SAME threshold.
export const DEFAULT_BUDGET_WARN_PCT = 80;

// Derived run-scope warn signal for the run-detail badge (AC-BADGE-1). Given the
// current live run-scope token sum, the run-scope effective maxTokens (snapshot ⊕
// raise-and-resume ceilingOverride) and warnAtPct, returns the consumed percent
// and whether the run is at/over the warn band. Mirrors the watchdog's run-scope
// math: warn fires at `maxTokens × warnAtPct%`. Returns null when the run scope
// has no positive maxTokens ceiling (fail-open: nothing to warn about) so the
// badge disappears once a Raise lifts the ceiling above the current sum.
export function budgetWarnStatus(args: {
  currentTokens: number;
  snapshotBudget: BudgetAxis;
  ceilingOverride?: BudgetAxis;
}): { warn: boolean; pct: number } | null {
  const overrideLimit = args.ceilingOverride?.run?.maxTokens;
  const snapshotLimit = args.snapshotBudget.run?.maxTokens;
  const limit =
    typeof overrideLimit === "number" && overrideLimit > 0
      ? overrideLimit
      : typeof snapshotLimit === "number" && snapshotLimit > 0
        ? snapshotLimit
        : null;

  if (limit === null) return null;

  const overridePct = args.ceilingOverride?.run?.warnAtPct;
  const snapshotPct = args.snapshotBudget.run?.warnAtPct;
  const warnPct =
    typeof overridePct === "number" && overridePct > 0
      ? overridePct
      : typeof snapshotPct === "number" && snapshotPct > 0
        ? snapshotPct
        : DEFAULT_BUDGET_WARN_PCT;

  const pct = Math.round((args.currentTokens / limit) * 100);

  return { warn: args.currentTokens >= (limit * warnPct) / 100, pct };
}

// B2/B3 decision matrix for a human gate (pure). The runner computes the policy
// axes + whether the node has a safe-default (forward, non-rework) decision +
// whether Group-A machine review passed (assertEvidenceReady), then dispatches:
//  - `pause`     — the normal HITL pause; `assign:false` is B3 notify_only
//                  (pause WITHOUT a human assignment — emit-and-don't-block).
//  - `auto_pass` — B2: machine review passed → resolve the gate with the
//                  safe-default decision, no human.
//  - `ship_with_warning` — B3: ship forward on the safe-default + a warning.
// `humanGate==="stop"` (supervised/assisted) always pauses with an assignment —
// the pre-B2 behavior. Under `auto_pass`, a not-ready / no-safe-default gate is
// "stuck" and routes per `onStuck` (default escalate ⇒ pause+assign).
export type HumanGateDisposition =
  | { action: "pause"; assign: boolean }
  | { action: "auto_pass" }
  | { action: "ship_with_warning" };

export function resolveHumanGateDisposition(args: {
  humanGate: HumanGateAutonomy;
  onStuck: OnStuckAction;
  hasSafeDefault: boolean;
  evidenceReady: boolean;
}): HumanGateDisposition {
  if (args.humanGate !== "auto_pass") return { action: "pause", assign: true };

  if (args.hasSafeDefault && args.evidenceReady) return { action: "auto_pass" };

  // Stuck (machine review not ready, or no safe default) → route per onStuck.
  if (args.onStuck === "ship_with_warning" && args.hasSafeDefault) {
    return { action: "ship_with_warning" };
  }
  if (args.onStuck === "notify_only") return { action: "pause", assign: false };

  // escalate (default), or ship_with_warning with no safe default to ship onto.
  return { action: "pause", assign: true };
}
