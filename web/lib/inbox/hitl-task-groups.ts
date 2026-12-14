// Groups inbox HITL rows by the run (task) they pause, so one task with several
// open requests reads as one card. A Plan review (ADR-137) becomes a sequence:
// answer the blocking decisions, let the plan be reworked, then approve it.
// Presentation only: the server still decides what each request accepts.

import type { HitlItem } from "@/lib/queries/hitl";

import {
  planReviewDecisionFromSchema,
  planReviewParentFromSchema,
} from "@/lib/flows/plan-review-view";

export type PlanReviewStep = "decisions" | "rework" | "approve";

export interface PlanReviewSequence {
  /** The open Plan-review parent of this round, when the inbox carries it. */
  parent: HitlItem | null;
  /** Open decision requests, in the parent's decision order. */
  decisions: HitlItem[];
  /** Decisions this round asked: answered ones have left the inbox. */
  decisionCount: number;
  answeredCount: number;
  /** The plan was already reworked with earlier decision answers. */
  reworked: boolean;
  /**
   * The step waiting for the reader. The rework in between runs on its own:
   * the last answer closes the round, and a round whose decisions all kept
   * earlier answers opens straight at approval.
   */
  step: Exclude<PlanReviewStep, "rework">;
}

export type HitlInboxEntry =
  | { kind: "request"; item: HitlItem }
  | {
      kind: "task";
      runId: string;
      /** Requests in answering order; the first one is answered next. */
      items: HitlItem[];
      planReview: PlanReviewSequence | null;
    };

function isPlanReviewParent(item: HitlItem): boolean {
  return (
    item.kind === "human" && planReviewParentFromSchema(item.schema) !== null
  );
}

function planDecisionId(item: HitlItem): string | null {
  return item.kind === "decision_request"
    ? (planReviewDecisionFromSchema(item.schema)?.decisionId ?? null)
    : null;
}

function decisionReworkCount(schema: unknown): number {
  const planReview =
    typeof schema === "object" && schema !== null && !Array.isArray(schema)
      ? (schema as { planReview?: unknown }).planReview
      : undefined;
  const count =
    typeof planReview === "object" && planReview !== null
      ? (planReview as { decisionReworkCount?: unknown }).decisionReworkCount
      : undefined;

  return typeof count === "number" && Number.isFinite(count) ? count : 0;
}

function planReviewSequence(items: HitlItem[]): {
  sequence: PlanReviewSequence;
  ordered: HitlItem[];
} | null {
  const parent = items.find(isPlanReviewParent) ?? null;
  const decisionItems = items.filter((item) => planDecisionId(item) !== null);

  if (!parent && decisionItems.length === 0) return null;

  const parentView = parent ? planReviewParentFromSchema(parent.schema) : null;
  const order = new Map(
    (parentView?.decisions ?? []).map((decision, index) => [
      decision.id,
      index,
    ]),
  );
  const rank = (item: HitlItem): number =>
    order.get(planDecisionId(item) ?? "") ?? Number.MAX_SAFE_INTEGER;
  const decisions = decisionItems
    .map((item, position) => ({ item, position }))
    .sort(
      (left, right) =>
        rank(left.item) - rank(right.item) || left.position - right.position,
    )
    .map(({ item }) => item);
  const decisionCount = Math.max(
    parentView?.decisionCount ?? 0,
    decisions.length,
  );
  const step = decisions.length > 0 ? "decisions" : "approve";
  const others = items.filter(
    (item) => item !== parent && !decisions.includes(item),
  );

  return {
    sequence: {
      parent,
      decisions,
      decisionCount,
      answeredCount: decisionCount - decisions.length,
      reworked: parent ? decisionReworkCount(parent.schema) > 0 : false,
      step,
    },
    ordered: [...decisions, ...(parent ? [parent] : []), ...others],
  };
}

/** Inbox entries in the order their first request appears in `items`. */
export function groupHitlInbox(items: readonly HitlItem[]): HitlInboxEntry[] {
  const byRun = new Map<string, HitlItem[]>();

  for (const item of items) {
    const group = byRun.get(item.runId);

    if (group) group.push(item);
    else byRun.set(item.runId, [item]);
  }

  return Array.from(byRun, ([runId, group]): HitlInboxEntry => {
    const planReview = planReviewSequence(group);

    if (planReview) {
      return {
        kind: "task",
        runId,
        items: planReview.ordered,
        planReview: planReview.sequence,
      };
    }

    return group.length === 1
      ? { kind: "request", item: group[0] }
      : { kind: "task", runId, items: group, planReview: null };
  });
}
