import type { CompiledNode, FlowGraph } from "@/lib/flows/graph/compile";

import { MaisterError } from "@/lib/errors-core";
import {
  isReworkClaimDecision,
  type ReworkClaimOriginStatus,
} from "@/lib/flows/graph/attempt-decisions";
import { getActiveTakeover } from "@/lib/flows/graph/ledger";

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
  | "complete_node_requires_decide_output";

export type CompleteNodePreflightResult =
  | { ok: true }
  | { ok: false; reason: CompleteNodePreflightReason; message: string };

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
    );
  }

  if (run.companyId != null) {
    throw new MaisterError(
      "PRECONDITION",
      "a company flow run cannot be taken for rework — rework claims are limited to top-level project flows",
    );
  }

  if (run.agentKind != null) {
    throw new MaisterError(
      "PRECONDITION",
      `a specialized agent flow run (${run.agentKind}) cannot be taken for rework`,
    );
  }

  if (run.parentRunId !== null) {
    throw new MaisterError(
      "PRECONDITION",
      "an orchestrator child run cannot be taken for rework — claiming it would un-settle a parked parent",
    );
  }

  if (run.workspaceMode === "shared") {
    throw new MaisterError(
      "PRECONDITION",
      "a shared-tree run cannot be taken for rework — the tree is one branch",
    );
  }

  if (run.isLaunchedLineage) {
    throw new MaisterError(
      "PRECONDITION",
      "a launched evaluation participant cannot be taken for rework — decide the study first",
    );
  }

  if (run.isSpecialistLinked === true) {
    throw new MaisterError(
      "PRECONDITION",
      "a specialist-linked run cannot be taken for rework",
    );
  }

  if (run.projectArchivedAt != null) {
    throw new MaisterError(
      "PRECONDITION",
      "an archived project run cannot be taken for rework",
    );
  }

  if (workspace === null) {
    throw new MaisterError(
      "PRECONDITION",
      "the run has no workspace — nothing to take for rework",
    );
  }

  if (workspace.removedAt !== null) {
    throw new MaisterError(
      "PRECONDITION",
      "the run workspace was removed — nothing to take for rework",
    );
  }

  if (workspace.archivedAt != null) {
    throw new MaisterError(
      "PRECONDITION",
      "the run workspace was archived — nothing to take for rework",
    );
  }

  if (workspace.ownershipKind === "host_owned") {
    throw new MaisterError(
      "PRECONDITION",
      "a host-owned workspace cannot be taken for local rework claim",
    );
  }

  if (
    workspace.worktreePath !== undefined &&
    (workspace.worktreePath === null ||
      workspace.worktreePath.trim().length === 0)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "the run workspace has no local worktree path — nothing to take for rework",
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

/**
 * ADR-228 REQ-FC12: static output-contract preflight for `complete_node`.
 * Checked both in read models (to disable `complete_node` in UI) and on Return
 * Phase 1/2a before any DB mutation.
 */
export function evaluateCompleteNodePreflight(
  node: Pick<CompiledNode, "id" | "nodeType" | "output" | "decide">,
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

  return { ok: true };
}
