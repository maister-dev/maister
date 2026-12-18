import type { CompiledNode, FlowGraph } from "@/lib/flows/graph/compile";

import { MaisterError } from "@/lib/errors-core";
import {
  isReworkClaimDecision,
  type ReworkClaimOriginStatus,
} from "@/lib/flows/graph/attempt-decisions";
import { getActiveTakeover } from "@/lib/flows/graph/ledger";
import {
  transitionFailureReason,
  transitionNodeId,
} from "@/lib/flows/graph/transition-target";

export const REWORK_CLAIM_ELIGIBLE_STATUSES: readonly ReworkClaimOriginStatus[] =
  ["Review", "Failed", "Crashed"] as const;

export const FAILED_CLAIM_ANCHOR_NODE_TYPES = [
  "ai_coding",
  "cli",
  "check",
] as const;

export type FailedClaimAnchorNodeType =
  (typeof FAILED_CLAIM_ANCHOR_NODE_TYPES)[number];

export type FailedReworkReturnMode = "complete_node" | "restart_node";

export type CompleteNodePreflightReason =
  | "complete_node_unsupported_for_node_type"
  | "complete_node_requires_structured_output"
  | "complete_node_requires_decide_output"
  | "complete_node_terminal_failure_transition"
  | "complete_node_requires_plan_review_artifacts"
  | "complete_node_requires_result_contract";

export type CompleteNodePreflightResult =
  | { ok: true }
  | { ok: false; reason: CompleteNodePreflightReason; message: string };

export type ReworkClaimDisabledReasonCode =
  | "ineligible_status"
  | "non_flow_run"
  | "company_flow_run"
  | "agent_kind_run"
  | "orchestrator_child"
  | "shared_tree"
  | "launched_lineage"
  | "specialist_linked"
  | "project_archived"
  | "workspace_missing"
  | "workspace_removed"
  | "workspace_archived"
  | "workspace_host_owned"
  | "workspace_path_missing"
  | "workspace_busy"
  | "no_failed_anchor_attempt"
  | "unsupported_anchor_node_type"
  | "no_reentry_resolved"
  | "manifest_unavailable"
  | "ineligible_other";

export function isFailedClaimAnchorNodeType(
  nodeType: string | null | undefined,
): nodeType is FailedClaimAnchorNodeType {
  return nodeType === "ai_coding" || nodeType === "cli" || nodeType === "check";
}

// ADR-181 D2 + ADR-228: "who owns the OPEN rework claim on this run?" — one
// predicate for the lifecycle service, the run detail and the git read model.
// An ADR-030 takeover writes no `decision`, so it never matches and opens no
// carve-out. All three rework-claim provenance decisions (`review_rework_claim`,
// `failed_rework_claim`, `crashed_rework_claim`) open the owner-only carve-out.
export async function openReworkClaimOwnerUserId(
  runId: string,
  db?: Parameters<typeof getActiveTakeover>[1],
): Promise<string | null> {
  const claim = await getActiveTakeover(runId, db);

  return isReworkClaimDecision(claim?.decision) ? claim.ownerUserId : null;
}

// ADR-181 D2: a `HumanWorking` git operation was admitted for the claim's
// owner. Its claim re-checks, inside the tx that holds the run's row lock, that
// the actor STILL owns it — a return and a re-claim in between leave the status
// `HumanWorking` and hand the tree to someone else, which a status re-check
// cannot see.
export async function requireReworkClaimOwner(
  runId: string,
  actorUserId: string | null | undefined,
  tx: Parameters<typeof getActiveTakeover>[1],
): Promise<void> {
  const owner = await openReworkClaimOwnerUserId(runId, tx);

  if (owner !== null && owner === actorUserId) return;

  throw new MaisterError(
    "PRECONDITION",
    `run ${runId} is claimed by another operator`,
    { details: { reason: "human_owned" } },
  );
}

// ADR-160 + ADR-228: the readiness contract for taking a finished `Review`,
// `Failed`, or `Crashed` top-level project Flow run into `HumanWorking`.
// Deliberately NOT shared with ADR-141's `assertSyncEligible`: sync is a BRANCH
// operation, while a rework claim is a GRAPH RE-ENTRY / CONTINUATION operation.
export type ReworkClaimEligibilityRun = {
  status: string;
  runKind: string;
  companyId?: string | null;
  agentKind?: string | null;
  parentRunId: string | null;
  workspaceMode: string | null;
  // A launched evaluation participant (ADR-150 launched-lineage membership).
  isLaunchedLineage: boolean;
  isSpecialistLinked?: boolean;
  projectArchivedAt?: Date | null;
};

export type ReworkClaimEligibilityWorkspace = {
  removedAt: Date | null;
  archivedAt?: Date | null;
  worktreePath?: string | null;
  ownershipKind?: string | null;
  workspaceHandle?: string | null;
  workspaceGeneration?: number | null;
  claimBusy?: boolean;
};

/**
 * Allow-list gate. Every term must hold; a status this does not name is
 * refused by default rather than falling through to admission.
 */
export function assertReworkClaimEligible(
  run: ReworkClaimEligibilityRun,
  workspace: ReworkClaimEligibilityWorkspace | null,
): void {
  if (
    !(REWORK_CLAIM_ELIGIBLE_STATUSES as readonly string[]).includes(run.status)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `run must be Review, Failed, or Crashed to take for rework (is ${run.status})`,
      { details: { reason: "ineligible_status" } },
    );
  }

  // NARROWER than sync on purpose: an agent run's stepId is the constant
  // "agent" and it carries no node_attempts rows at all, so there is no node to
  // anchor the claim on, no re-entry node to resolve, nothing to stale, and no
  // runGraph traversal to resume. Refuse early with the alternatives named.
  if (run.runKind !== "flow") {
    throw new MaisterError(
      "PRECONDITION",
      `only flow runs can be taken for rework (is ${run.runKind}) — a non-flow run has no graph to re-enter; use branch sync, or launch a new run from this branch`,
      { details: { reason: "non_flow_run" } },
    );
  }

  if (run.companyId != null) {
    throw new MaisterError(
      "PRECONDITION",
      "a company flow run cannot be taken for rework — rework claims are limited to top-level project flows",
      { details: { reason: "company_flow_run" } },
    );
  }

  if (run.agentKind != null) {
    throw new MaisterError(
      "PRECONDITION",
      `a specialized agent flow run (${run.agentKind}) cannot be taken for rework`,
      { details: { reason: "agent_kind_run" } },
    );
  }

  if (run.parentRunId !== null) {
    throw new MaisterError(
      "PRECONDITION",
      "an orchestrator child run cannot be taken for rework — claiming it would un-settle a parked parent",
      { details: { reason: "orchestrator_child" } },
    );
  }

  if (run.workspaceMode === "shared") {
    throw new MaisterError(
      "PRECONDITION",
      "a shared-tree run cannot be taken for rework — the tree is one branch",
      { details: { reason: "shared_tree" } },
    );
  }

  if (run.isLaunchedLineage) {
    throw new MaisterError(
      "PRECONDITION",
      "a launched evaluation participant cannot be taken for rework — decide the study first",
      { details: { reason: "launched_lineage" } },
    );
  }

  if (run.isSpecialistLinked === true) {
    throw new MaisterError(
      "PRECONDITION",
      "a specialist-linked run cannot be taken for rework",
      { details: { reason: "specialist_linked" } },
    );
  }

  if (run.projectArchivedAt != null) {
    throw new MaisterError(
      "PRECONDITION",
      "an archived project run cannot be taken for rework",
      { details: { reason: "project_archived" } },
    );
  }

  if (workspace === null) {
    throw new MaisterError(
      "PRECONDITION",
      "the run has no workspace — nothing to take for rework",
      { details: { reason: "workspace_missing" } },
    );
  }

  if (workspace.removedAt !== null) {
    throw new MaisterError(
      "PRECONDITION",
      "the run workspace was removed — nothing to take for rework",
      { details: { reason: "workspace_removed" } },
    );
  }

  if (workspace.archivedAt != null) {
    throw new MaisterError(
      "PRECONDITION",
      "the run workspace was archived — nothing to take for rework",
      { details: { reason: "workspace_archived" } },
    );
  }

  const addressed = workspace.ownershipKind === "host_owned";
  if (
    workspace.ownershipKind != null &&
    workspace.ownershipKind !== "legacy_path" &&
    !(addressed && workspace.workspaceHandle && workspace.workspaceGeneration)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "The workspace lacks a verified checkout owner and generation",
      { details: { reason: "workspace_host_owned" } },
    );
  }

  if (
    !addressed &&
    workspace.worktreePath !== undefined &&
    (workspace.worktreePath === null ||
      workspace.worktreePath.trim().length === 0)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "the run workspace has no local worktree path — nothing to take for rework",
      { details: { reason: "workspace_path_missing" } },
    );
  }

  if (workspace.claimBusy === true) {
    throw new MaisterError(
      "CONFLICT",
      "another workspace git or promotion operation is currently in progress",
      { details: { reason: "workspace_busy" } },
    );
  }
}

export type FailedClaimAnchorAttempt = {
  id: string;
  nodeId: string;
  nodeType: string;
  attempt: number;
  status: string;
  ownerUserId?: string | null;
  startedAt?: Date | null;
  endedAt: Date | null;
};

export type ResolvedFailedClaimAnchor = {
  attempt: FailedClaimAnchorAttempt;
  node: CompiledNode;
  nodeType: FailedClaimAnchorNodeType;
};

function compareAnchorCandidateDesc(
  left: FailedClaimAnchorAttempt,
  right: FailedClaimAnchorAttempt,
): number {
  const leftTime = left.startedAt?.getTime() ?? 0;
  const rightTime = right.startedAt?.getTime() ?? 0;

  if (leftTime !== rightTime) return rightTime - leftTime;
  if (left.attempt !== right.attempt) return right.attempt - left.attempt;
  if (left.id === right.id) return 0;

  return right.id > left.id ? 1 : -1;
}

/**
 * ADR-228 REQ-FC2: select the latest non-human `Failed` or open `Running`
 * attempt (`started_at DESC, attempt DESC, id DESC`), verify it exists in the
 * pinned compiled graph, and enforce `nodeType ∈ {ai_coding, cli, check}`.
 */
export function resolveFailedOrCrashedClaimAnchor(
  graph: Pick<FlowGraph, "nodes">,
  ledger: ReadonlyArray<FailedClaimAnchorAttempt>,
): ResolvedFailedClaimAnchor {
  const candidates = ledger
    .filter(
      (row) =>
        (row.ownerUserId ?? null) === null &&
        (row.status === "Failed" ||
          (row.status === "Running" && row.endedAt === null)),
    )
    .sort(compareAnchorCandidateDesc);

  const latest = candidates[0];

  if (!latest) {
    throw new MaisterError(
      "PRECONDITION",
      "no failed or open crashed node attempt exists to anchor a rework claim on",
      { details: { reason: "no_failed_anchor_attempt" } },
    );
  }

  const node = graph.nodes.get(latest.nodeId);

  if (!node) {
    throw new MaisterError(
      "PRECONDITION",
      `anchor node "${latest.nodeId}" is missing from the pinned flow graph`,
      { details: { reason: "no_failed_anchor_attempt" } },
    );
  }

  if (
    !isFailedClaimAnchorNodeType(latest.nodeType) ||
    !isFailedClaimAnchorNodeType(node.nodeType) ||
    latest.nodeType !== node.nodeType
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `rework claim on Failed/Crashed nodes supports ai_coding, cli, and check nodes (got ${latest.nodeType})`,
      {
        details: {
          reason: "unsupported_anchor_node_type",
          nodeType: latest.nodeType,
        },
      },
    );
  }

  return {
    attempt: latest,
    node,
    nodeType: node.nodeType,
  };
}

/**
 * ADR-228 REQ-FC11: server-enforced return mode matrix for `Failed`/`Crashed`
 * claims. `cli`/`check` admit ONLY `restart_node`; `ai_coding` defaults to
 * `complete_node` with `restart_node` as opt-in.
 */
export function resolveFailedReturnMode(
  nodeType: FailedClaimAnchorNodeType,
  requestedMode?: FailedReworkReturnMode | null,
): FailedReworkReturnMode {
  if (nodeType === "cli" || nodeType === "check") {
    if (requestedMode === "complete_node") {
      throw new MaisterError(
        "PRECONDITION",
        `complete_node is only supported for ai_coding nodes (anchor is ${nodeType}) — use restart_node instead`,
        {
          details: {
            reason: "complete_node_unsupported_for_node_type",
            nodeType,
          },
        },
      );
    }

    return "restart_node";
  }

  return requestedMode ?? "complete_node";
}

export type CompleteNodePreflightOptions = {
  graph?: Pick<FlowGraph, "nodes">;
  resultContract?: {
    kind: string;
    required?: boolean;
    producerNodeIds?: readonly string[];
  } | null;
};

function isPlanReviewProducerNode(
  node: Pick<CompiledNode, "id" | "transitions">,
  graph: Pick<FlowGraph, "nodes">,
): boolean {
  const directTargets = new Set<string>();

  for (const target of Object.values(node.transitions ?? {})) {
    const nextId = transitionNodeId(target);

    if (nextId) directTargets.add(nextId);
  }

  for (const targetId of directTargets) {
    const reviewNode = graph.nodes.get(targetId);

    if (
      reviewNode &&
      reviewNode.nodeType === "human" &&
      reviewNode.settings &&
      typeof reviewNode.settings === "object" &&
      "plan_review" in reviewNode.settings &&
      (reviewNode.settings as { plan_review?: unknown }).plan_review != null
    ) {
      return true;
    }
  }

  return false;
}

/**
 * ADR-228 REQ-FC12: static output-contract preflight for `complete_node`.
 * Checked both in read models (to disable `complete_node` in UI) and on Return
 * Phase 1/2a before any DB mutation.
 */
export function evaluateCompleteNodePreflight(
  node: Pick<CompiledNode, "id" | "nodeType" | "output" | "decide"> &
    Partial<Pick<CompiledNode, "transitions" | "gates">>,
  opts?: CompleteNodePreflightOptions,
): CompleteNodePreflightResult {
  if (node.nodeType !== "ai_coding") {
    return {
      ok: false,
      reason: "complete_node_unsupported_for_node_type",
      message: `complete_node is only supported for ai_coding nodes (node "${node.id}" is ${node.nodeType})`,
    };
  }

  if (node.output?.result?.required === true) {
    return {
      ok: false,
      reason: "complete_node_requires_structured_output",
      message: `node "${node.id}" requires structured JSON output (output.result.required) — use restart_node instead`,
    };
  }

  if (
    typeof node.decide?.from === "string" &&
    node.decide.from.startsWith("output.")
  ) {
    return {
      ok: false,
      reason: "complete_node_requires_decide_output",
      message: `node "${node.id}" routes on structured output (${node.decide.from}) — use restart_node instead`,
    };
  }

  if (
    node.transitions?.success !== undefined &&
    transitionFailureReason(node.transitions.success) !== null
  ) {
    return {
      ok: false,
      reason: "complete_node_terminal_failure_transition",
      message: `node "${node.id}" transitions.success ends in a classified failure — use restart_node instead`,
    };
  }

  if (
    opts?.graph &&
    node.transitions &&
    isPlanReviewProducerNode(
      { id: node.id, transitions: node.transitions },
      opts.graph,
    )
  ) {
    return {
      ok: false,
      reason: "complete_node_requires_plan_review_artifacts",
      message: `node "${node.id}" produces plan-review artifacts sealed by the agent host — use restart_node instead`,
    };
  }

  const contract = opts?.resultContract ?? null;
  const isTerminalNoGates =
    (node.gates?.length ?? 0) === 0 &&
    node.transitions !== undefined &&
    transitionNodeId(node.transitions.success) === null;

  if (
    contract &&
    isTerminalNoGates &&
    (contract.kind === "result_only" ||
      contract.required === true ||
      (contract.producerNodeIds?.includes(node.id) ?? false))
  ) {
    return {
      ok: false,
      reason: "complete_node_requires_result_contract",
      message: `node "${node.id}" must satisfy a flow result contract before terminal settlement — use restart_node instead`,
    };
  }

  return { ok: true };
}
