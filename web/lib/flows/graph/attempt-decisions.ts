// The `node_attempts.decision` values that carry PROVENANCE — who closed the
// attempt and why — as opposed to a flow-declared transition name.
//
// Pure on purpose: no `server-only`, no db, no logging deps. The readers are
// split across the server boundary (the ledger writer and the HITL service are
// server-only; Observatory rollups and the rework-budget math are pure and
// unit-tested without Postgres), so a single importable definition is the only
// way both halves agree. Keeping a literal copy on the pure side is what these
// constants replace.
export const REVIEW_REWORK_CLAIM_DECISION = "review_rework_claim";

export const FAILED_REWORK_CLAIM_DECISION = "failed_rework_claim";

export const CRASHED_REWORK_CLAIM_DECISION = "crashed_rework_claim";

export const REWORK_CLAIM_DECISIONS = [
  REVIEW_REWORK_CLAIM_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
  CRASHED_REWORK_CLAIM_DECISION,
] as const;

export type ReworkClaimDecision = (typeof REWORK_CLAIM_DECISIONS)[number];

export type ReworkClaimOriginStatus = "Review" | "Failed" | "Crashed";

export const HUMAN_REWORK_ACTION_SOURCE = "human_rework" as const;

export function isReworkClaimDecision(
  decision: string | null | undefined,
): decision is ReworkClaimDecision {
  return (
    decision === REVIEW_REWORK_CLAIM_DECISION ||
    decision === FAILED_REWORK_CLAIM_DECISION ||
    decision === CRASHED_REWORK_CLAIM_DECISION
  );
}

export function reworkClaimOriginStatus(
  decision: ReworkClaimDecision,
): ReworkClaimOriginStatus;
export function reworkClaimOriginStatus(
  decision: string | null | undefined,
): ReworkClaimOriginStatus | null;
export function reworkClaimOriginStatus(
  decision: string | null | undefined,
): ReworkClaimOriginStatus | null {
  switch (decision) {
    case REVIEW_REWORK_CLAIM_DECISION:
      return "Review";
    case FAILED_REWORK_CLAIM_DECISION:
      return "Failed";
    case CRASHED_REWORK_CLAIM_DECISION:
      return "Crashed";
    default:
      return null;
  }
}

export function reworkClaimDecisionForStatus(
  status: ReworkClaimOriginStatus,
): ReworkClaimDecision;
export function reworkClaimDecisionForStatus(
  status: string | null | undefined,
): ReworkClaimDecision | null;
export function reworkClaimDecisionForStatus(
  status: string | null | undefined,
): ReworkClaimDecision | null {
  switch (status) {
    case "Review":
      return REVIEW_REWORK_CLAIM_DECISION;
    case "Failed":
      return FAILED_REWORK_CLAIM_DECISION;
    case "Crashed":
      return CRASHED_REWORK_CLAIM_DECISION;
    default:
      return null;
  }
}

export const OPERATOR_INTERRUPT_DECISION = "operator_interrupt";

// ADR-175: marks the attempt an operator Recover closed so a crashed agent node
// could be re-dispatched as a fresh attempt under the epoch the recover claim
// minted. Excluded from `rework.maxLoops` and from BOTH Observatory correction
// counters, for the same reason operator restarts are — the attempt counter
// advanced without a failed automated iteration. Deliberately NOT part of the
// `MAISTER_MAX_OPERATOR_RESTARTS` budget: a crash is not an operator action, and
// charging it there would let crashes consume a reviewer's restart allowance.
export const CRASH_RECOVER_DECISION = "crash_recover";

// ADR-177: marks the attempt the shared crash boundary closed because the HOST
// reported the turn lost (or because its evidence can never arrive, or its
// application is poisoned). Distinct from `crash_recover`, which marks an
// attempt an operator's Recover closed: this one is written at crash time, by
// whichever writer got there first, and it is what makes both orders converge
// on one row set. Like `crash_recover` it is deliberately NOT part of the
// `MAISTER_MAX_OPERATOR_RESTARTS` budget — a host restart is not an operator
// action.
export const TURN_LOST_DECISION = "turn_lost";

// The decisions that close an attempt WITHOUT it counting as a correction: the
// attempt number advanced, but no automated iteration failed. Both counters and
// the rework budget subtract this whole set, never one member of it.
export const NON_CORRECTION_DECISIONS: readonly string[] = [
  OPERATOR_INTERRUPT_DECISION,
  CRASH_RECOVER_DECISION,
  // ADR-177: a host restart is not an agent correction. The attempt counter
  // advanced, but no automated iteration failed — the same reason the two above
  // are here. Adding it to THIS constant is the whole fan-out: both Observatory
  // correction counters and the rework budget subtract this set, never one
  // member of it.
  //
  // `clusterRetrySignals` is deliberately NOT in that fan-out: it does not
  // filter on `decision` at all, so `turn_lost` attempts DO reach the signal
  // clusters. That is chosen, not inherited — a host that keeps restarting is a
  // real operational signal, unlike a correction counter, which measures agent
  // quality. The `CRASH` error-code normalization is what keeps that signal in
  // its own cluster instead of contaminating genuine failures.
  TURN_LOST_DECISION,
  // ADR-228: reclaiming a Failed or Crashed run into HumanWorking is human
  // intervention, not an automated agent iteration; review_rework_claim stays
  // outside this set to preserve ADR-160 accounting unchanged.
  FAILED_REWORK_CLAIM_DECISION,
  CRASHED_REWORK_CLAIM_DECISION,
];

export function isNonCorrectionAttempt(attempt: {
  decision?: string | null;
  isHumanReworkCompletion?: boolean;
  actionCompletion?: { source?: string | null } | null;
}): boolean {
  return (
    (attempt.decision != null &&
      NON_CORRECTION_DECISIONS.includes(attempt.decision)) ||
    attempt.isHumanReworkCompletion === true ||
    attempt.actionCompletion?.source === HUMAN_REWORK_ACTION_SOURCE
  );
}
