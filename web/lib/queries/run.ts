import "server-only";

import type { CapabilityAgent } from "@/lib/config.schema";
import type {
  Assignment,
  AssignmentEvent,
  Workspace,
  CapabilityImport,
  EnforcementSnapshotEntry,
  GateResult,
  GateVerdict,
  HitlRequest,
  MaterializationPlan,
  NodeAttempt,
  NodeAttemptType,
  ResolvedCapabilitySet,
  DelegationSnapshot,
} from "@/lib/db/schema";
import type { DeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { SettingsNodeView } from "@/lib/flows/settings-view";
import type { HitlOption } from "@/lib/queries/hitl";
import type {
  HitlAnswerState,
  HitlStoredResponse,
} from "@/lib/hitl-response-contract";
import {
  projectAssignedQuestionContinuationView,
  type AssignedQuestionContinuationView,
} from "@/lib/hitl-assigned-question-view";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { RunnerResolutionWarning } from "@/lib/acp-runners/resolve";
import type {
  BudgetBreachAvailableOption,
  BudgetBreachClaimStage,
  BudgetBreachProgressDto,
} from "@/lib/runs/budget-breach-fork";
import type { ResultStatus } from "@/lib/run-results/types";
import type { TerminalCause } from "@/lib/domain-events/taxonomy";

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { cache } from "react";
import pino from "pino";
import { ownsStructuredAskFileDelivery } from "@/lib/hitl-response-contract";
import { publicCapabilitySet } from "@/lib/capabilities/package-delivery";
import {
  flowPermissionEnvelopeSchema,
  gatePermissionSourceSchema,
} from "@/lib/execution-host/flow-permission-source";
import { loadRunTerminalCause } from "@/lib/runs/terminal-cause";
import {
  projectHitlAnswer,
  projectStoredStructuredAskDisplay,
} from "@/lib/hitl-answer-view";
import { isMaisterErrorCode } from "@/lib/errors-core";
import { getDb } from "@/lib/db/client";
import {
  computeRunAutoPromotion,
  type RunAutoPromotionPanel,
} from "@/lib/auto-promotion/panel";
import { deriveTtlInfo } from "@/lib/gc/ttl";
import {
  activeSessionAcpSessionId,
  activeSessionCapabilityAgent,
  activeSessionRunnerSnapshot,
} from "@/lib/runs/active-run-session";
import {
  classifyRecover,
  type ConsensusRecoverEvidence,
} from "@/lib/runs/recover-classify";
import { loadConsensusRecoveryEvidence } from "@/lib/flows/graph/consensus/recovery-evidence";
import { loadGateCrashRecoveryWitness } from "@/lib/flows/graph/gate-crash-recovery";
import {
  requireRunProjectId,
  withProjectRunKind,
} from "@/lib/runs/run-kind-invariants";
import * as schema from "@/lib/db/schema";
import {
  isReworkClaimDecision,
  reworkClaimOriginStatus,
  type ReworkClaimOriginStatus,
} from "@/lib/flows/graph/attempt-decisions";
import { compileManifest } from "@/lib/flows/graph/compile";
import { getNodeAttemptsForRun } from "@/lib/flows/graph/ledger";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import {
  loadNodeInterruptMatrices,
  type NodeInterruptOptionMatrix,
} from "@/lib/runs/node-interrupt";
import { resolveReentryNode } from "@/lib/runs/reentry";
import { isMaisterError } from "@/lib/errors";
import {
  assertReworkClaimEligible,
  evaluateCompleteNodePreflight,
  resolveFailedOrCrashedClaimAnchor,
  type CompleteNodePreflightReason,
  type FailedReworkReturnMode,
  type ReworkClaimDisabledReasonCode,
} from "@/lib/runs/rework-claim";
import { resolveNodeRecoverInfo } from "@/lib/flows/graph/current-node-kind";
import { resolveNodeResumeSessionId } from "@/lib/runs/node-resume-session";
import {
  toPublicOutputRepair,
  type NodeAttemptOutputRepairPublic,
} from "@/lib/flows/graph/output-repair";
import {
  HOST_PRESSURED_REASON,
  localHostPressuredSince,
} from "@/lib/execution-host/host-pressure";
import { buildSettingsView } from "@/lib/flows/settings-view";
import { gcAgeDays, gcWarningDays } from "@/lib/instance-config";
import {
  extractOptions,
  projectQuestionForm,
  visibleFlowNodeQuestion,
} from "@/lib/queries/hitl";
import { getInboxCardContext } from "@/lib/queries/inbox-context";
import {
  getGraphOnlyCutoverFailure,
  type GraphOnlyCutoverFailure,
} from "@/lib/queries/run-cutover";
import { type WorkbenchLifecycleAction } from "@/lib/queries/portfolio";
import { loadWorkbenchGitFacts } from "@/lib/workbench-git/facts";
import { workbenchClaimHoldsTree } from "@/lib/runs/lifecycle-claim";
import {
  deriveWorkbenchGitActions,
  type WorkbenchGitPolicyInput,
} from "@/lib/workbench-git/policy";
import { runnerAgentFromFields } from "@/lib/queries/runner-agent";
import { loadRunManifest } from "@/lib/queries/run-manifest";
import {
  queryRunTokens,
  queryRunTreeTokensByKind,
  reconcileRunCostRollups,
} from "@/lib/runs/cost-rollups";
import { treeWallClockMinutes } from "@/lib/runs/budget-meters";
import { deriveResultStatus } from "@/lib/run-results/status";
import {
  budgetFromSnapshot,
  budgetWarnStatus,
} from "@/lib/runs/execution-policy";

const {
  actorIdentities,
  agents,
  assignmentEvents,
  assignments,
  capabilityImports,
  executionHosts,
  flows,
  gateResults,
  hitlRequests,
  nodeAttemptCostRollups,
  nodeAttempts,
  projects,
  runCostRollups,
  runs,
  specialistRunLinks,
  taskRelations,
  tasks,
  users,
  workspaces,
  runSessions,
} = schema;

const log = pino({
  name: "run-queries",
  level: process.env.LOG_LEVEL ?? "info",
});

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export interface RunPendingHitl {
  hitlRequestId: string;
  kind: HitlRequest["kind"];
  answerState: HitlAnswerState;
  canRetryDelivery?: boolean;
  displayedAskResponse?: { answers: Record<string, unknown> };
  storedResponse: HitlStoredResponse | null;
  answerAttribution?: HitlRequest["answerAttribution"];
  additionalNote?: string;
  assignmentId: string | null;
  assignmentStatus: Assignment["status"] | null;
  assignmentActionKind: Assignment["actionKind"] | null;
  assignmentRoleRefs: string[];
  assignmentStaleEvidenceSummary: Record<string, unknown> | null;
  assigneeLabel: string | null;
  assigneeUserId: string | null;
  prompt: string;
  options: HitlOption[];
  availableOptions?: BudgetBreachAvailableOption[];
  // ADR-161: the server-owned node_interrupt matrix, delivered on the SAME
  // channel `budget_breach` uses so the client never re-derives availability.
  nodeInterrupt?: NodeInterruptOptionMatrix | null;
  verificationGateRowId?: string;
  budgetProgress?: BudgetBreachProgressDto | null;
  claimStage?: BudgetBreachClaimStage | null;
  schema: unknown;
  criticality: "low" | "medium" | "high" | "critical" | null;
  // M30 (ADR-082): the reviewer's recorded dirty-worktree resolution for this
  // visit (null until chosen). Drives the persistent dirty badge after
  // "proceed" and hides the banner actions once a choice is recorded.
  dirtyResolution: "commit" | "discard" | "proceed" | null;
  assignedContinuation?: AssignedQuestionContinuationView | null;
}

async function pendingGateLinks(
  client: NodePgDatabase<typeof schema>,
  runId: string,
  hitlRows: readonly {
    id: string;
    kind: HitlRequest["kind"];
    stepId: string | null;
    rawSchema: unknown;
  }[],
): Promise<ReadonlyMap<string, string>> {
  const gateSources = hitlRows.flatMap((hitl) => {
    if (hitl.kind !== "permission") return [];
    const envelope = flowPermissionEnvelopeSchema.safeParse(hitl.rawSchema);

    if (!envelope.success) return [];
    const source = gatePermissionSourceSchema.safeParse(
      envelope.data.flowPrompt,
    );

    return source.success && hitl.stepId === source.data.gateId
      ? [{ hitlId: hitl.id, source: source.data }]
      : [];
  });
  const verifiedGateRows = new Map<string, string>();

  if (!gateSources.length) return verifiedGateRows;
  const evaluations = await client
    .select({
      id: gateResults.id,
      attemptId: nodeAttempts.id,
      gateId: gateResults.gateId,
      kind: gateResults.kind,
      ordinal: gateResults.promptOrdinal,
    })
    .from(gateResults)
    .innerJoin(nodeAttempts, eq(gateResults.nodeAttemptId, nodeAttempts.id))
    .where(
      and(
        eq(gateResults.runId, runId),
        eq(nodeAttempts.runId, runId),
        inArray(
          gateResults.id,
          gateSources.map(({ source }) => source.evaluationId),
        ),
        sql`not exists (select 1 from node_attempts newer where newer.run_id = ${nodeAttempts.runId} and newer.node_id = ${nodeAttempts.nodeId} and newer.attempt > ${nodeAttempts.attempt})`,
        sql`not exists (select 1 from gate_results newer where newer.run_id = ${gateResults.runId} and newer.node_attempt_id = ${gateResults.nodeAttemptId} and newer.gate_id = ${gateResults.gateId} and (newer.created_at, newer.id) > (${gateResults.createdAt}, ${gateResults.id}))`,
      ),
    );
  const byId = new Map(evaluations.map((row) => [row.id, row]));

  const matching = gateSources.filter(({ source }) => {
    const row = byId.get(source.evaluationId);

    return (
      row &&
      row.attemptId === source.nodeAttemptId &&
      row.gateId === source.gateId &&
      row.ordinal === source.promptOrdinal &&
      row.kind ===
        (source.variant === "gate_ai" ? "ai_judgment" : "skill_check")
    );
  });

  for (const [evaluationId, requests] of Map.groupBy(
    matching,
    ({ source }) => source.evaluationId,
  )) {
    if (requests.length === 1)
      verifiedGateRows.set(requests[0].hitlId, evaluationId);
  }

  return verifiedGateRows;
}

function isPlanReviewParentHitl(hitl: RunPendingHitl): boolean {
  return (
    hitl.kind === "human" &&
    typeof hitl.schema === "object" &&
    hitl.schema !== null &&
    "planReview" in hitl.schema
  );
}

export interface RunDetail {
  sourceAgentId: string | null;
  sourceAgentDisplayName?: string | null;
  retryOfRunId: string | null;
  agentWorkspace: "none" | "repo_read" | "worktree" | null;
  runId: string;
  projectId: string;
  projectSlug: string;
  // ADR-078: KEY-N back-reference to the launching task (null for scratch).
  taskNumber: number | null;
  taskRef: string | null;
  // ADR-078: task identity for the run-detail header (null for scratch runs).
  taskTitle: string | null;
  taskPrompt: string | null;
  // The flow ref id (e.g. "bugfix") for the run-detail header eyebrow; null for
  // scratch/agent runs with no flow.
  flowRef: string | null;
  status: string;
  // ADR-183 D-M4: why a `Pending` run waits, derived on read from the host's
  // pressure record (no column); null for a plain capacity queue.
  queueReason: typeof HOST_PRESSURED_REASON | null;
  startedAt: Date;
  endedAt: Date | null;
  currentStepId: string | null;
  branch: string;
  worktreePath: string | null;
  addressedCheckout?: Readonly<{ hostName: string; handle: string }>;
  agent: CapabilityAgent | null;
  // Run kind drives the Review surface: flow and worktree-agent runs use the
  // ReviewPanel; scratch runs keep their own promote affordance.
  agentKind: "code_delivery" | "operational" | null;
  executionRole?: "primary" | "auxiliary" | null;
  runKind: "flow" | "scratch" | "agent";
  // M18: the parent repo path + workspace branch/promotion ledger (nullable on
  // pre-M18 rows; the run-detail page derives safe fallbacks, see §3.6).
  parentRepoPath: string | null;
  projectMainBranch: string;
  projectRepoPath: string | null;
  baseBranch: string | null;
  baseCommit: string | null;
  targetBranch: string | null;
  promotionMode: string | null;
  prUrl: string | null;
  prNumber: number | null;
  // ADR-140 PR lifecycle: provider PR state + conflict flag from the run's
  // workspace row. Null until the pr_state_scan first records them.
  prState: "open" | "merged" | "closed" | null;
  prHasConflicts: boolean | null;
  // ADR-141: project-level branch-sync defaults seeding the sync dialog.
  syncStrategyDefault: "rebase" | "merge";
  syncRunnerId: string | null;
  deliveryPolicySnapshot: DeliveryPolicy | null;
  branchDelivery: {
    error: string | null;
    attempted: boolean;
    publication: { remote: string; branch: string } | null;
  } | null;
  executionPolicy: ExecutionPolicy | null;
  // Cost-budget governance (AC-BADGE-1): derived run-scope warn signal — the
  // live token sum vs the run-scope effective maxTokens × warnAtPct. Null when
  // the run scope carries no positive token ceiling (nothing to warn about).
  budgetStatus: { warn: boolean; pct: number } | null;
  pendingHitl: RunPendingHitl | null;
  pendingHitls: RunPendingHitl[];
  // M11b (ADR-030): the user holding an active takeover claim (null unless a
  // takeover node_attempts row is open). Drives the owner-gated Return action.
  takeoverOwnerUserId: string | null;
  // M19: whether a Crashed run can be recovered by the operator. True iff the
  // run is `Crashed` AND `classifyRecover` is not `discard-only` — i.e. an agent
  // node with an `acpSessionId` (`--resume`) OR any session-less node
  // (re-dispatch). Only an agent node with no `acpSessionId` is discard-only.
  // DTO-projected boolean — the raw `acpSessionId` is NEVER surfaced.
  recoverable: boolean;
  // B6: why a Failed | Crashed | Abandoned run ended (derived on read from its
  // newest matching terminal event); null otherwise.
  terminalCause: TerminalCause | null;
  // M19 Phase 5: GC TTL projection for terminal (Abandoned/Done) runs — drives
  // a removal-countdown surface on run-detail. DTO-only enums/booleans/Date.
  ttlState: "active" | "warning" | "due";
  effectiveRemovalAt: Date | null;
  archived: boolean;
  pruned: boolean;
  // Viewer-less: the ADR-160 carve-out is shut here (this row is `cache()`d
  // per runId, so it cannot depend on who asks). The run-detail layout derives
  // the viewer's set with `lifecycleActionsForViewer`.
  lifecycleActions: WorkbenchLifecycleAction[];
  // ADR-181 D2: the open rework claim's owner, and every other fact the git
  // policy reads — from the ONE fact loader.
  claimOwnerUserId: string | null;
  lifecycleFacts: Omit<WorkbenchGitPolicyInput, "viewerUserId">;
  // ADR-126 §4.8: the auto-promotion verdict panel object, embedded server-side
  // for first paint. `evaluation` is non-null only for Review flow runs; the GET
  // route computes the SAME object so the panel is byte-identical (INV-10).
  autoPromotion: RunAutoPromotionPanel;
  runnerResolutionWarnings: Array<{
    sessionName: string;
    warning: RunnerResolutionWarning;
  }>;
  cutoverFailure: GraphOnlyCutoverFailure | null;
  // ADR-160: the rework-claim surface. Availability is SERVER-OWNED (mirroring
  // the `budget_breach` availableOptions precedent) so the client never
  // re-derives eligibility; when unavailable it carries a typed reason the UI
  // turns into the "launch a new run from this branch" pointer.
  continuation: RunContinuation;
}

// ADR-160: derive the run-detail continuation block. Availability is decided
// here, server-side, so the client never re-derives eligibility — the same
// contract the `budget_breach` `availableOptions` channel already follows.
async function deriveRunContinuation(args: {
  // FIXME(any): dual drizzle-orm peer-dep variants — Db handle.
  client: any;
  runId: string;
  row: {
    status: string;
    runKind: string;
    companyId?: string | null;
    agentKind?: string | null;
    parentRunId?: string | null;
    workspaceMode?: string | null;
    workspaceId?: string | null;
    removedAt?: Date | null;
    workspaceArchivedAt?: Date | null;
    workspaceOwnership?: string | null;
    workspaceHandle?: string | null;
    workspaceGeneration?: number | null;
    gitRecoveryClaim?: Workspace["gitRecoveryClaim"];
    worktreePath?: string | null;
    projectId?: string | null;
    projectArchivedAt?: Date | null;
    publishedBranch?: string | null;
    publishedRemote?: string | null;
    handoffBranch?: string | null;
    handoffRemote?: string | null;
    promotionState?: string | null;
    promotionClaimedAt?: Date | null;
    lifecycleOperationState?: string | null;
    lifecycleOperationName?: string | null;
    lifecycleOperationClaimedAt?: Date | null;
    lifecycleOperationLeaseExpiresAt?: Date | null;
    resultContract?: {
      kind: string;
      required?: boolean;
      producerNodeIds?: readonly string[];
    } | null;
  };
  activeClaimRow: {
    ownerUserId: string | null;
    nodeId: string;
    nodeType?: string | null;
    startedAt: Date | null;
    decision?: string | null;
  } | null;
}): Promise<RunContinuation> {
  const { client, runId, row, activeClaimRow } = args;

  const claim: RunContinuationClaim | null =
    activeClaimRow &&
    activeClaimRow.ownerUserId !== null &&
    isReworkClaimDecision(activeClaimRow.decision)
      ? {
          ownerUserId: activeClaimRow.ownerUserId,
          anchorNodeId: activeClaimRow.nodeId,
          claimedAt: activeClaimRow.startedAt ?? null,
          originStatus: reworkClaimOriginStatus(activeClaimRow.decision),
          anchorNodeType: activeClaimRow.nodeType ?? null,
        }
      : null;

  const publishedSource: RunContinuationGitSource | null =
    row.publishedBranch && row.publishedRemote
      ? { remote: row.publishedRemote, branch: row.publishedBranch }
      : null;
  const handoffSource: RunContinuationGitSource | null =
    row.handoffBranch && row.handoffRemote
      ? { remote: row.handoffRemote, branch: row.handoffBranch }
      : null;

  const effectiveOriginStatus: ReworkClaimOriginStatus | null =
    claim !== null
      ? claim.originStatus
      : row.status === "Review" ||
          row.status === "Failed" ||
          row.status === "Crashed"
        ? row.status
        : null;

  const unavailable = (
    reason: string,
    reasonCode: ReworkClaimDisabledReasonCode,
    extra: Partial<RunContinuation> = {},
  ): RunContinuation => ({
    claim,
    reworkClaimAvailable: false,
    disabledReason: reason,
    disabledReasonCode: reasonCode,
    originStatus: effectiveOriginStatus,
    anchorNodeId: claim?.anchorNodeId ?? null,
    anchorNodeType: claim?.anchorNodeType ?? null,
    allowedReturnModes: [],
    defaultReturnMode: null,
    completeNodeDisabledReason: null,
    publishedSource,
    handoffSource,
    reentryNodeId: null,
    reentrySource: null,
    ...extra,
  });

  // Cheap gates first: everything below needs a manifest parse and DB probes.
  if (row.runKind !== "flow") {
    return unavailable(
      "only flow runs can be taken for rework — use branch sync, or launch a new run from this branch",
      "non_flow_run",
    );
  }
  if (effectiveOriginStatus === null) {
    return unavailable(
      `run must be Review, Failed, or Crashed to take for rework (is ${row.status})`,
      "ineligible_status",
    );
  }

  let isLaunchedLineage = false;
  let isSpecialistLinked = false;

  try {
    const [launched, specialistRows] = await Promise.all([
      isLaunchedLineageRun(client, runId),
      client
        .select({ runId: specialistRunLinks.runId })
        .from(specialistRunLinks)
        .where(eq(specialistRunLinks.runId, runId))
        .limit(1),
    ]);

    isLaunchedLineage = launched;
    isSpecialistLinked = specialistRows.length > 0;
  } catch (err) {
    // Degrade loudly rather than crashing the whole run-detail render: an
    // unreadable probe must not be indistinguishable from a healthy `false`.
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "[continuation] eligibility probe failed — treating as ineligible",
    );

    return unavailable(
      "could not evaluate rework eligibility",
      "ineligible_other",
    );
  }

  const claimBusy =
    row.workspaceId !== null &&
    row.workspaceId !== undefined &&
    workbenchClaimHoldsTree(row);

  try {
    assertReworkClaimEligible(
      {
        status: effectiveOriginStatus,
        runKind: row.runKind,
        companyId: row.companyId ?? null,
        agentKind: row.agentKind ?? null,
        parentRunId: row.parentRunId ?? null,
        workspaceMode: row.workspaceMode ?? null,
        isLaunchedLineage,
        isSpecialistLinked,
        projectArchivedAt: row.projectArchivedAt ?? null,
      },
      row.workspaceId
        ? {
            removedAt: row.removedAt ?? null,
            archivedAt: row.workspaceArchivedAt ?? null,
            worktreePath: row.worktreePath ?? null,
            ownershipKind: row.workspaceOwnership ?? null,
            workspaceHandle: row.workspaceHandle,
            workspaceGeneration: row.workspaceGeneration,
            claimBusy: claim === null ? claimBusy : false,
          }
        : null,
    );
  } catch (err) {
    const reasonCode =
      isMaisterError(err) && typeof err.details?.reason === "string"
        ? (err.details.reason as ReworkClaimDisabledReasonCode)
        : "ineligible_other";

    return unavailable(
      err instanceof Error ? err.message : "not eligible for rework",
      reasonCode,
    );
  }

  let graph;
  let ledger;

  try {
    const loadedManifest = await loadRunManifest(runId, client);

    if (!loadedManifest?.manifest) {
      return unavailable(
        "the run has no pinned flow manifest to re-enter",
        "manifest_unavailable",
      );
    }

    graph = compileManifest(loadedManifest.manifest);
    ledger = await getNodeAttemptsForRun(runId, client);
  } catch (err) {
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "[continuation] manifest/ledger load failed",
    );

    return unavailable(
      "could not resolve a re-entry node for this run",
      "manifest_unavailable",
    );
  }

  if (effectiveOriginStatus === "Review") {
    const reentry = resolveReentryNode(graph, ledger);

    if (!reentry.ok) {
      return unavailable(
        "this flow declares no re-entry node and no executed human node offers a takeover transition — launch a new run from this branch instead",
        "no_reentry_resolved",
      );
    }

    log.debug(
      {
        runId,
        status: row.status,
        originStatus: effectiveOriginStatus,
        reworkClaimAvailable: claim === null,
        disabledReason: claim === null ? null : "already claimed for rework",
        anchorNodeId: claim?.anchorNodeId ?? null,
        anchorNodeType: claim?.anchorNodeType ?? null,
        defaultReturnMode: null,
        completeNodeDisabledReason: null,
        hasHandoffSource: handoffSource !== null,
      },
      "[queries.runContinuation]",
    );

    return {
      claim,
      reworkClaimAvailable: claim === null,
      disabledReason: claim === null ? null : "already claimed for rework",
      disabledReasonCode: null,
      originStatus: "Review",
      anchorNodeId: claim?.anchorNodeId ?? null,
      anchorNodeType: claim?.anchorNodeType ?? null,
      allowedReturnModes: [],
      defaultReturnMode: null,
      completeNodeDisabledReason: null,
      publishedSource,
      handoffSource,
      reentryNodeId: reentry.nodeId,
      reentrySource: reentry.source,
    };
  }

  // Failed / Crashed branch (ADR-228): resolve anchor & return-mode preflight.
  let anchorNode = claim ? (graph.nodes.get(claim.anchorNodeId) ?? null) : null;

  if (!anchorNode) {
    try {
      const resolved = resolveFailedOrCrashedClaimAnchor(graph, ledger);

      anchorNode = resolved.node;
    } catch (err) {
      const reasonCode =
        isMaisterError(err) && typeof err.details?.reason === "string"
          ? (err.details.reason as ReworkClaimDisabledReasonCode)
          : "no_failed_anchor_attempt";

      return unavailable(
        err instanceof Error ? err.message : "no eligible anchor node to claim",
        reasonCode,
      );
    }
  }

  let allowedReturnModes: FailedReworkReturnMode[];
  let defaultReturnMode: FailedReworkReturnMode;
  let completeNodeDisabledReason: CompleteNodePreflightReason | null = null;

  if (anchorNode.nodeType === "ai_coding") {
    const preflight = evaluateCompleteNodePreflight(anchorNode, {
      graph,
      resultContract: row.resultContract ?? null,
    });

    if (preflight.ok) {
      allowedReturnModes = ["complete_node", "restart_node"];
      defaultReturnMode = "complete_node";
    } else {
      allowedReturnModes = ["restart_node"];
      defaultReturnMode = "restart_node";
      completeNodeDisabledReason = preflight.reason;
    }
  } else {
    allowedReturnModes = ["restart_node"];
    defaultReturnMode = "restart_node";
    completeNodeDisabledReason = "complete_node_unsupported_for_node_type";
  }

  const normalizedClaim: RunContinuationClaim | null = claim
    ? {
        ...claim,
        anchorNodeType: anchorNode.nodeType,
      }
    : null;

  log.debug(
    {
      runId,
      status: row.status,
      originStatus: effectiveOriginStatus,
      reworkClaimAvailable: normalizedClaim === null,
      disabledReason:
        normalizedClaim === null ? null : "already claimed for rework",
      anchorNodeId: anchorNode.id,
      anchorNodeType: anchorNode.nodeType,
      defaultReturnMode,
      completeNodeDisabledReason,
      hasHandoffSource: handoffSource !== null,
    },
    "[queries.runContinuation]",
  );

  return {
    claim: normalizedClaim,
    reworkClaimAvailable: normalizedClaim === null,
    disabledReason:
      normalizedClaim === null ? null : "already claimed for rework",
    disabledReasonCode: null,
    originStatus: effectiveOriginStatus,
    anchorNodeId: anchorNode.id,
    anchorNodeType: anchorNode.nodeType,
    allowedReturnModes,
    defaultReturnMode,
    completeNodeDisabledReason,
    publishedSource,
    handoffSource,
    reentryNodeId: null,
    reentrySource: null,
  };
}

export type RunContinuationClaim = {
  ownerUserId: string;
  anchorNodeId: string;
  claimedAt: Date | null;
  originStatus: ReworkClaimOriginStatus;
  anchorNodeType: string | null;
};

export type RunContinuationGitSource = {
  remote: string;
  branch: string;
};

export type RunContinuation = {
  // Non-null only while an ADR-160 / ADR-228 rework claim is open (an ADR-030
  // takeover leaves it null — the two are told apart by `node_attempts.decision`).
  claim: RunContinuationClaim | null;
  reworkClaimAvailable: boolean;
  disabledReason: string | null;
  disabledReasonCode: ReworkClaimDisabledReasonCode | null;
  originStatus: ReworkClaimOriginStatus | null;
  anchorNodeId: string | null;
  anchorNodeType: string | null;
  allowedReturnModes: FailedReworkReturnMode[];
  defaultReturnMode: FailedReworkReturnMode | null;
  completeNodeDisabledReason: CompleteNodePreflightReason | null;
  publishedSource: RunContinuationGitSource | null;
  handoffSource: RunContinuationGitSource | null;
  reentryNodeId: string | null;
  reentrySource: "manifest" | "takeover_transition" | null;
};

// Pure recoverability predicate (no db/clock) so it is fully unit-testable.
// `currentNodeKind` + `retrySafe` are resolved by the caller from the run's
// pinned manifest for the RECOVER TARGET node (resume_target_step_id, retained
// at crash time; current_step_id is nulled on a clean terminal crash).
// Recoverability MUST mirror the backend driver: a Crashed run is recoverable
// unless `classifyRecover` returns `discard-only` — an agent node with a session
// (--resume) or a `retry_safe` session-less node (re-dispatch). A session-less
// node that is NOT retry-safe, or an unresolvable target, is discard-only
// unless a closed gate attempt proves that only its gate needs re-asking
// (Codex M19c finding #1 + ADR-177 gate-crash amendment).
export function isRunRecoverable(input: {
  status: string;
  acpSessionId: string | null;
  currentNodeKind: NodeAttemptType | null;
  retrySafe: boolean;
  consensusEvidence: ConsensusRecoverEvidence | null;
  gateCrashWitness?: boolean;
  workspaceRemoved?: boolean;
}): boolean {
  return (
    input.workspaceRemoved !== true &&
    input.status === "Crashed" &&
    classifyRecover(
      { acpSessionId: input.acpSessionId },
      input.currentNodeKind,
      input.retrySafe,
      input.consensusEvidence,
      input.gateCrashWitness ?? false,
    ) !== "discard-only"
  );
}

// Only a crashed run can be resumed. Keeping this guard ahead of graph
// resolution lets terminal D2 history render its cut-over failure without
// re-parsing the retained legacy manifest.
export function shouldResolveRunRecoverTarget(status: string): boolean {
  return status === "Crashed";
}

// Wrapped in React `cache()` so the run-detail layout + the `?file=` page child
// (which both need this row) dedupe to a single query per request — the page
// re-renders on `?file=` soft-navs, the layout does not.
export const getRunDetail = cache(async function getRunDetail(
  runId: string,
): Promise<RunDetail | null> {
  const client = db();
  const rows = await client
    .select({
      runId: runs.id,
      projectId: runs.projectId,
      status: runs.status,
      startedAt: runs.startedAt,
      runKind: runs.runKind,
      agentKind: runs.agentKind,
      executionRole: runs.executionRole,
      // ADR-160: eligibility terms the continuation block gates on. Without
      // them the derivation reads `null` and would offer a claim on an
      // orchestrator child or a shared-tree run.
      parentRunId: runs.parentRunId,
      workspaceMode: runs.workspaceMode,
      agentId: runs.agentId,
      currentStepId: runs.currentStepId,
      resumeTargetStepId: runs.resumeTargetStepId,
      acpSessionId: activeSessionAcpSessionId(runs.id),
      flowId: runs.flowId,
      flowRevisionId: runs.flowRevisionId,
      projectSlug: projects.slug,
      projectTaskKey: projects.taskKey,
      taskNumber: tasks.number,
      taskTitle: tasks.title,
      taskPrompt: tasks.prompt,
      flowRef: flows.flowRefId,
      projectMainBranch: projects.mainBranch,
      projectRepoPath: projects.repoPath,
      workspaceId: workspaces.id,
      workspaceOwnership: workspaces.ownershipKind,
      workspaceHandle: workspaces.executionWorkspaceId,
      workspaceGeneration: workspaces.workspaceGeneration,
      gitRecoveryClaim: workspaces.gitRecoveryClaim,
      workspaceHostName: executionHosts.displayName,
      branch: workspaces.branch,
      worktreePath: workspaces.worktreePath,
      parentRepoPath: workspaces.parentRepoPath,
      baseBranch: workspaces.baseBranch,
      baseCommit: workspaces.baseCommit,
      targetBranch: workspaces.targetBranch,
      promotionMode: workspaces.promotionMode,
      prUrl: workspaces.prUrl,
      prNumber: workspaces.prNumber,
      prState: workspaces.prState,
      prHasConflicts: workspaces.prHasConflicts,
      syncStrategyDefault: projects.syncStrategyDefault,
      syncRunnerId: projects.syncRunnerId,
      deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
      executionPolicy: runs.executionPolicy,
      resultContract: runs.resultContract,
      budgetState: runs.budgetState,
      capabilityAgent: activeSessionCapabilityAgent(runs.id),
      runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
      endedAt: runs.endedAt,
      scheduledRemovalAt: workspaces.scheduledRemovalAt,
      archivedBranch: workspaces.archivedBranch,
      removedAt: workspaces.removedAt,
      workspaceArchivedAt: workspaces.archivedAt,
      companyId: runs.companyId,
      projectArchivedAt: projects.archivedAt,
      // ADR-181 D1a: the git fact loader's workspace inputs.
      agentWorkspace: runs.agentWorkspace,
      sourceAgentId: runs.sourceAgentId,
      sourceAgentDisplayName: sql<string | null>`coalesce(
        nullif(${runs.agentActivitySnapshot}->>'displayName', ''),
        (select ${agents.name} from ${agents} where ${agents.id} = ${runs.sourceAgentId})
      )`,
      retryOfRunId: runs.retryOfRunId,
      rootRunId: runs.rootRunId,
      publishedBranch: workspaces.publishedBranch,
      publishedRemote: workspaces.publishedRemote,
      handoffBranch: workspaces.handoffBranch,
      handoffRemote: workspaces.handoffRemote,
      branchDelivery: workspaces.branchDelivery,
      promotionState: workspaces.promotionState,
      promotionClaimedAt: workspaces.promotionClaimedAt,
      lifecycleOperationState: workspaces.lifecycleOperationState,
      lifecycleOperationName: workspaces.lifecycleOperationName,
      lifecycleOperationClaimedAt: workspaces.lifecycleOperationClaimedAt,
      lifecycleOperationLeaseExpiresAt:
        workspaces.lifecycleOperationLeaseExpiresAt,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .leftJoin(executionHosts, eq(executionHosts.id, workspaces.executionHostId))
    .leftJoin(tasks, eq(tasks.id, runs.taskId))
    .leftJoin(flows, eq(flows.id, runs.flowId))
    .where(eq(runs.id, runId));

  if (!rows[0]) return null;
  const row = withProjectRunKind(rows[0]);

  const branch = row.branch ?? row.agentId ?? row.projectMainBranch;
  const addressedWorkspace = row.workspaceOwnership === "host_owned";
  const worktreePath = addressedWorkspace
    ? null
    : (row.worktreePath ?? row.projectRepoPath);
  const parentRepoPath = addressedWorkspace
    ? null
    : (row.parentRepoPath ?? row.projectRepoPath);

  // Recoverability classifies the RECOVER TARGET node: the retained
  // resume_target_step_id (set at crash time), falling back to current_step_id
  // for live/hand-seeded rows. resolveNodeRecoverInfo yields {nodeKind, retrySafe}.
  const recoverTargetStepId = row.resumeTargetStepId ?? row.currentStepId;
  const {
    nodeKind: recoverNodeKind,
    retrySafe,
    sessionName: recoverSessionName,
  } = shouldResolveRunRecoverTarget(row.status)
    ? await resolveNodeRecoverInfo(client, {
        flowRevisionId: row.flowRevisionId,
        flowId: row.flowId,
        stepId: recoverTargetStepId,
      })
    : { nodeKind: null, retrySafe: false, sessionName: "default" };
  // ADR-175: the affordance MUST consume the same node-scoped handle the route
  // will, or the UI offers Recover on a run the route refuses (and vice versa).
  // `row.acpSessionId` is the run's ACTIVE session, which for a crashed run can
  // be a finished substep.
  const recoverAcpSessionId = shouldResolveRunRecoverTarget(row.status)
    ? await resolveNodeResumeSessionId(client, {
        runId,
        nodeId: recoverTargetStepId,
        sessionName: recoverSessionName,
      })
    : row.acpSessionId;
  const consensusEvidence =
    row.status === "Crashed" && recoverNodeKind === "consensus"
      ? await loadConsensusRecoveryEvidence(client, {
          runId,
          nodeId: recoverTargetStepId,
        })
      : null;
  const gateCrashWitness =
    row.status === "Crashed" && row.runKind === "flow"
      ? await loadGateCrashRecoveryWitness(client, {
          runId,
          nodeId: recoverTargetStepId,
        })
      : null;
  const terminalCause = await loadRunTerminalCause(client, runId, row.status);
  const recoverable = isRunRecoverable({
    status: row.status,
    acpSessionId: recoverAcpSessionId,
    currentNodeKind: recoverNodeKind,
    retrySafe,
    consensusEvidence,
    gateCrashWitness: gateCrashWitness !== null,
    workspaceRemoved: row.removedAt !== null,
  });
  const ttl = deriveTtlInfo({
    status: row.status,
    endedAt: row.endedAt,
    scheduledRemovalAt: row.scheduledRemovalAt,
    archivedBranch: row.archivedBranch,
    removedAt: row.removedAt,
    nowMs: Date.now(),
    ageDays: gcAgeDays(),
    warningDays: gcWarningDays(),
  });

  const activeTakeoverRows = await client
    .select({
      ownerUserId: nodeAttempts.ownerUserId,
      nodeId: nodeAttempts.nodeId,
      nodeType: nodeAttempts.nodeType,
      startedAt: nodeAttempts.startedAt,
      decision: nodeAttempts.decision,
    })
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, runId),
        isNull(nodeAttempts.endedAt),
        // ADR-160: NOT filtered to `human`. An M11b takeover claims the parked
        // human_review node, but a rework claim anchors on the LAST EXECUTED
        // node — usually `check` or `ai_coding` — so a nodeType filter would
        // read its owner as null and silently disable every owner-gated action.
        // `owner_user_id IS NOT NULL` is the claim predicate; the type is not.
        isNotNull(nodeAttempts.ownerUserId),
      ),
    )
    .orderBy(desc(nodeAttempts.attempt));
  const activeClaimRow = activeTakeoverRows[0] ?? null;
  const takeoverOwnerUserId = activeClaimRow?.ownerUserId ?? null;

  const hitlRows = await client
    .select({
      id: hitlRequests.id,
      kind: hitlRequests.kind,
      // ADR-161: the interrupted node, needed to derive the option matrix.
      stepId: hitlRequests.stepId,
      prompt: hitlRequests.prompt,
      rawSchema: hitlRequests.schema,
      flowNodeAttemptId: hitlRequests.flowNodeAttemptId,
      scratchQuestionSource: hitlRequests.scratchQuestionSource,
      answerAttribution: hitlRequests.answerAttribution,
      additionalNote: hitlRequests.additionalNote,
      response: hitlRequests.response,
      responseIsNotNull: sql<boolean>`${hitlRequests.response} is not null`,
      humanConfidence: hitlRequests.humanConfidence,
      criticality: hitlRequests.criticality,
      dirtyResolution: hitlRequests.dirtyResolution,
      assignedQuestionVersion: hitlRequests.assignedQuestionVersion,
      requestedDisposition: hitlRequests.requestedDisposition,
      chosenDisposition: hitlRequests.chosenDisposition,
      continuationOutcome: hitlRequests.continuationOutcome,
      continuationReason: hitlRequests.continuationReason,
      successorRunId: hitlRequests.successorRunId,
      respondedAt: hitlRequests.respondedAt,
    })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        or(
          isNull(hitlRequests.respondedAt),
          row.status === "NeedsInputIdle"
            ? and(
                eq(hitlRequests.kind, "agent_question"),
                isNotNull(hitlRequests.assignedQuestionVersion),
                eq(hitlRequests.activationState, "active"),
                isNull(hitlRequests.supersededAt),
                inArray(hitlRequests.continuationOutcome, [
                  "refused",
                  "pending",
                  "skipped",
                  "queued",
                ]),
                sql`${hitlRequests.response}->'_agentResume' IS NULL`,
                sql`NOT EXISTS (
                  SELECT 1 FROM hitl_requests newer_open
                  WHERE newer_open.run_id = ${hitlRequests.runId}
                    AND newer_open.responded_at IS NULL
                    AND newer_open.superseded_at IS NULL
                )`,
              )
            : sql`false`,
        ),
        visibleFlowNodeQuestion(),
      ),
    )
    .orderBy(desc(hitlRequests.createdAt));
  const verifiedGateRows = await pendingGateLinks(client, runId, hitlRows);
  const pendingHitlIds = hitlRows.map((hitl) => hitl.id);
  const pendingAssignmentRows =
    pendingHitlIds.length > 0
      ? await client
          .select()
          .from(assignments)
          .where(inArray(assignments.hitlRequestId, pendingHitlIds))
      : [];
  const assignmentByHitlRequestId = new Map(
    pendingAssignmentRows
      .filter((assignment) => assignment.hitlRequestId !== null)
      .map((assignment) => [assignment.hitlRequestId, assignment]),
  );
  const pendingAssigneeActorIds = pendingAssignmentRows
    .map((assignment) => assignment.assigneeActorId)
    .filter((actorId): actorId is string => actorId !== null);
  const pendingAssigneeRows =
    pendingAssigneeActorIds.length > 0
      ? await client
          .select({
            id: actorIdentities.id,
            label: actorIdentities.label,
            userId: actorIdentities.userId,
          })
          .from(actorIdentities)
          .where(inArray(actorIdentities.id, pendingAssigneeActorIds))
      : [];
  const pendingAssigneeByActorId = new Map(
    pendingAssigneeRows.map((assignee) => [assignee.id, assignee]),
  );
  const pendingBudgetContexts: Array<
    [string, Awaited<ReturnType<typeof getInboxCardContext>>]
  > = await Promise.all(
    hitlRows
      .filter((hitl) => hitl.kind === "budget_breach")
      .map(
        async (hitl) =>
          [
            hitl.id,
            await getInboxCardContext({
              id: row.runId,
              projectId: requireRunProjectId(row.projectId, row.runId),
              currentStepId: row.currentStepId,
              flowRevisionId: row.flowRevisionId,
              flowId: row.flowId,
            }),
          ] as [string, Awaited<ReturnType<typeof getInboxCardContext>>],
      ),
  );
  const pendingBudgetContextByHitlRequestId = new Map(pendingBudgetContexts);

  // ADR-161: assembled by the shared loader so run detail, the inbox, and the
  // board card offer the SAME option matrix.
  const nodeInterruptMatrices = await loadNodeInterruptMatrices({
    runId,
    pending: hitlRows,
    db: client,
  });
  const pendingHitls: RunPendingHitl[] = hitlRows.map((pending) => {
    const assignment = assignmentByHitlRequestId.get(pending.id) ?? null;
    const assigneeActorId = assignment?.assigneeActorId ?? null;
    const assignee =
      assigneeActorId !== null
        ? (pendingAssigneeByActorId.get(assigneeActorId) ?? null)
        : null;
    const budgetContext =
      pendingBudgetContextByHitlRequestId.get(pending.id) ?? null;

    const assignedContinuation = projectAssignedQuestionContinuationView({
      assignedQuestionVersion: pending.assignedQuestionVersion,
      requestedDisposition: pending.requestedDisposition,
      chosenDisposition: pending.chosenDisposition,
      continuationOutcome: pending.continuationOutcome,
      continuationReason: pending.continuationReason,
      successorRunId: pending.successorRunId,
      respondedAt: pending.respondedAt,
      runStatus: row.status,
      adapter: row.runnerSnapshot?.adapter ?? row.capabilityAgent,
    });

    return {
      hitlRequestId: pending.id,
      verificationGateRowId: verifiedGateRows.get(pending.id),
      kind: pending.kind,
      canRetryDelivery: ownsStructuredAskFileDelivery(pending),
      displayedAskResponse: projectStoredStructuredAskDisplay(
        pending.rawSchema,
        pending.response,
      ),
      ...projectHitlAnswer({
        kind: pending.kind,
        schema: pending.rawSchema,
        response: pending.response,
        responseIsNotNull: pending.responseIsNotNull,
        respondedAt: null,
        confidence: pending.humanConfidence,
        answerAttribution: pending.answerAttribution,
        additionalNote: pending.additionalNote,
      }),
      ...(assignedContinuation ? { assignedContinuation } : {}),
      assignmentId: assignment?.id ?? null,
      assignmentStatus: assignment?.status ?? null,
      assignmentActionKind: assignment?.actionKind ?? null,
      assignmentRoleRefs: assignment?.roleRefs ?? [],
      assignmentStaleEvidenceSummary: assignment?.staleEvidenceSummary ?? null,
      assigneeLabel: assignee?.label ?? null,
      assigneeUserId: assignee?.userId ?? null,
      prompt: pending.prompt,
      options:
        budgetContext?.availableOptions.map((option) => ({
          optionId: option.optionId,
          label: option.label,
        })) ?? extractOptions(pending.kind, pending.rawSchema),
      ...(budgetContext?.availableOptions
        ? { availableOptions: budgetContext.availableOptions }
        : {}),
      ...(nodeInterruptMatrices.has(pending.id)
        ? { nodeInterrupt: nodeInterruptMatrices.get(pending.id) }
        : {}),
      budgetProgress: budgetContext?.budgetProgress ?? null,
      claimStage: budgetContext?.claimStage ?? null,
      schema:
        pending.kind === "permission"
          ? null
          : projectQuestionForm(pending.kind, pending.rawSchema, { includeMedia: true }),
      criticality: pending.criticality ?? null,
      dirtyResolution: pending.dirtyResolution ?? null,
    };
  });
  const orderedPendingHitls = [
    ...pendingHitls.filter(isPlanReviewParentHitl),
    ...pendingHitls.filter((hitl) => !isPlanReviewParentHitl(hitl)),
  ];
  const pending = orderedPendingHitls[0] ?? null;
  const runnerResolutionWarningRows = await client
    .select({
      sessionName: runSessions.sessionName,
      warning: runSessions.resolutionWarning,
    })
    .from(runSessions)
    .where(
      and(
        eq(runSessions.runId, runId),
        isNotNull(runSessions.resolutionWarning),
      ),
    )
    .orderBy(asc(runSessions.sessionName));

  // Derived run-scope budget warn signal (AC-BADGE-1). Fail-open fast path: only
  // query the live token sum when the run scope carries a positive maxTokens
  // ceiling (snapshot ⊕ raise-and-resume override) — the common no-budget run
  // skips the extra read entirely. Single-run query (run-detail only, not the
  // board list) so no N+1.
  const snapshotBudget = budgetFromSnapshot(row.executionPolicy);
  const ceilingOverride = row.budgetState?.ceilingOverride;
  const runCeiling =
    ceilingOverride?.run?.maxTokens ?? snapshotBudget.run?.maxTokens;
  const budgetStatus =
    typeof runCeiling === "number" && runCeiling > 0
      ? budgetWarnStatus({
          currentTokens: await queryRunTokens(row.runId, { client }),
          snapshotBudget,
          ceilingOverride,
        })
      : null;
  const cutoverFailure =
    row.status === "Failed" && row.runKind === "flow"
      ? await getGraphOnlyCutoverFailure(client, row.runId)
      : null;

  // ADR-126: the auto-promotion panel object for first paint. Best-effort — a
  // git/diff failure inside computeRunAutoPromotion degrades to a null evaluation
  // (the run-detail page must never crash on the auto-promotion surface).
  let autoPromotion: RunAutoPromotionPanel = {
    evaluation: null,
    promotedLane: null,
  };

  try {
    autoPromotion = await computeRunAutoPromotion(client, row.runId);
  } catch (err) {
    log.warn(
      {
        runId: row.runId,
        err: err instanceof Error ? err.message : String(err),
      },
      "auto-promotion panel computation failed",
    );
  }

  const gitFacts = await loadWorkbenchGitFacts({
    db: client,
    run: {
      id: row.runId,
      runKind: row.runKind,
      status: row.status,
      workspaceMode: row.workspaceMode,
      agentWorkspace: row.agentWorkspace,
      agentKind: row.agentKind,
      rootRunId: row.rootRunId,
      parentRunId: row.parentRunId,
    },
    workspace:
      row.workspaceId && !addressedWorkspace
        ? {
            branch: row.branch!,
            worktreePath: row.worktreePath!,
            parentRepoPath: row.parentRepoPath!,
            removedAt: row.removedAt,
            archivedBranch: row.archivedBranch,
            lifecycleOperationState: row.lifecycleOperationState,
            lifecycleOperationName: row.lifecycleOperationName,
            lifecycleOperationClaimedAt: row.lifecycleOperationClaimedAt,
            lifecycleOperationLeaseExpiresAt:
              row.lifecycleOperationLeaseExpiresAt,
            promotionState: row.promotionState,
            promotionClaimedAt: row.promotionClaimedAt,
            prUrl: row.prUrl,
            prState: row.prState,
            branchDelivery: row.branchDelivery,
            publishedBranch: row.publishedBranch,
            publishedRemote: row.publishedRemote,
          }
        : null,
  });
  const lifecycleFacts: Omit<WorkbenchGitPolicyInput, "viewerUserId"> =
    addressedWorkspace
      ? {
          ...gitFacts.policy,
          addressedWorkspace: true,
          hasWorkspace: true,
          promotionState: row.promotionState,
          updateSupported:
            gitFacts.policy.updateSupported && !gitFacts.hasActiveAssignment,
          worktreePresent: Boolean(row.workspaceHandle),
          workspaceRemoved: row.removedAt !== null,
          busy:
            gitFacts.hasLiveSharedSibling ||
            (row.lifecycleOperationName !== "archive" &&
              workbenchClaimHoldsTree(row)),
        }
      : gitFacts.policy;

  // ADR-160 / ADR-228: server-owned continuation availability for Review,
  // Failed, Crashed (claimable) and HumanWorking (claimed) flow runs — other
  // statuses resolve to "unavailable" from the row alone.
  const continuation = await deriveRunContinuation({
    client,
    runId,
    row,
    activeClaimRow,
  });
  const queueReason =
    row.status === "Pending" && (await localHostPressuredSince(client)) !== null
      ? HOST_PRESSURED_REASON
      : null;

  return {
    runId: row.runId,
    sourceAgentId: row.sourceAgentId,
    sourceAgentDisplayName: row.sourceAgentDisplayName,
    retryOfRunId: row.retryOfRunId,
    agentWorkspace: row.agentWorkspace,
    // The inner join on projects guarantees a project here; a project-less
    // local-package run (ADR-097) matches zero rows and getRunDetail returns
    // null above, so this narrowing never throws on a real row.
    projectId: requireRunProjectId(row.projectId, row.runId),
    projectSlug: row.projectSlug,
    taskNumber: row.taskNumber,
    taskRef:
      row.taskNumber !== null
        ? `${row.projectTaskKey}-${row.taskNumber}`
        : null,
    taskTitle: row.taskTitle,
    taskPrompt: row.taskPrompt,
    flowRef: row.flowRef,
    status: row.status,
    queueReason,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    runKind: row.runKind,
    currentStepId: row.currentStepId,
    agentKind: row.agentKind,
    executionRole: row.executionRole,
    branch,
    worktreePath,
    ...(row.workspaceOwnership === "host_owned" &&
    row.workspaceHandle &&
    row.workspaceHostName
      ? {
          addressedCheckout: {
            hostName: row.workspaceHostName,
            handle: row.workspaceHandle,
          },
        }
      : {}),
    parentRepoPath,
    projectMainBranch: row.projectMainBranch,
    projectRepoPath: row.projectRepoPath,
    baseBranch: row.baseBranch,
    baseCommit: row.baseCommit,
    targetBranch: row.targetBranch,
    promotionMode: row.promotionMode,
    prUrl: row.prUrl,
    prNumber: row.prNumber,
    prState: row.prState ?? null,
    prHasConflicts: row.prHasConflicts ?? null,
    syncStrategyDefault: row.syncStrategyDefault ?? "rebase",
    syncRunnerId: row.syncRunnerId ?? null,
    deliveryPolicySnapshot: row.deliveryPolicySnapshot ?? null,
    branchDelivery:
      row.deliveryPolicySnapshot?.strategy === "publish_branch"
        ? {
            error: row.branchDelivery?.error ?? null,
            attempted: row.promotionMode === "publish_branch",
            publication:
              row.promotionMode === "publish_branch" &&
              row.promotionState === "done" &&
              row.branchDelivery?.target
                ? {
                    remote: row.branchDelivery.target.remote,
                    branch: row.branchDelivery.target.remoteBranch,
                  }
                : null,
          }
        : null,
    executionPolicy: row.executionPolicy ?? null,
    budgetStatus,
    cutoverFailure,
    agent: runnerAgentFromFields({
      capabilityAgent: row.capabilityAgent,
      runnerSnapshot: row.runnerSnapshot,
      context: row.runId,
    }),
    takeoverOwnerUserId,
    recoverable,
    terminalCause,
    ttlState: ttl.ttlState,
    effectiveRemovalAt: ttl.effectiveRemovalAt,
    archived: ttl.archived,
    pruned: ttl.pruned,
    continuation,
    lifecycleActions: lifecycleActionsForViewer({ lifecycleFacts }, null),
    claimOwnerUserId: gitFacts.claimOwnerUserId,
    lifecycleFacts,
    runnerResolutionWarnings: runnerResolutionWarningRows.map((warningRow) => ({
      sessionName: warningRow.sessionName,
      warning: warningRow.warning as RunnerResolutionWarning,
    })),
    autoPromotion,
    pendingHitl: pending,
    pendingHitls: orderedPendingHitls,
  };
});

// ADR-181 D2: the viewer-dependent projection of a run's git actions. The same
// predicate as every other surface, one level above the `cache()`d loader.
export function lifecycleActionsForViewer(
  detail: Pick<RunDetail, "lifecycleFacts">,
  viewerUserId: string | null,
): WorkbenchLifecycleAction[] {
  return deriveWorkbenchGitActions({ ...detail.lifecycleFacts, viewerUserId })
    .filter((action) => action.enabled)
    .map((action) => action.id);
}

// --- M37 Phase 6 (ADR-098): orchestrator run-tree children -----------------

export interface ChildRunRef {
  runId: string;
  status: string;
  currentStepId: string | null;
  // KEY-N back-reference to the child's launching task (null for a task-less
  // "as-run" child spawned directly into the run tree).
  taskNumber: number | null;
  taskKey: string | null;
  taskTitle: string | null;
  // ADR-163: what the child was delegated TO, narrowed on the snapshot's kind —
  // a catalog agent (its definition id), a flow (its flow ref) or a consensus
  // runner. Null on a child with no recorded delegation snapshot.
  delegationTarget: { kind: "agent" | "flow" | "runner"; ref: string } | null;
  launchMode: "auto" | "manual" | null;
  startedAt: Date;
  endedAt: Date | null;
  // ADR-165: the child's public-result state, or null when it declares no
  // contract AND published nothing. Derived by the ONE predicate.
  resultStatus: ResultStatus | null;
}

export function delegationTarget(
  snapshot: DelegationSnapshot | null,
): ChildRunRef["delegationTarget"] {
  if (!snapshot) return null;
  if (snapshot.kind === "flow") {
    return { kind: "flow", ref: snapshot.flowRefId };
  }
  if (snapshot.kind === "runner") {
    return { kind: "runner", ref: snapshot.runnerId };
  }

  return "agentDefinitionId" in snapshot
    ? { kind: "agent", ref: snapshot.agentDefinitionId }
    : null;
}

// The run-tree children of an orchestrator run, oldest-first. DTO-projected:
// the raw `acp_session_id` and any internal handle are NEVER surfaced. A
// non-orchestrator run (no children) yields an empty array.
export async function getChildRuns(
  parentRunId: string,
  database?: NodePgDatabase<typeof schema>,
): Promise<ChildRunRef[]> {
  const client = database ?? db();

  const rows = await client
    .select({
      runId: runs.id,
      status: runs.status,
      currentStepId: runs.currentStepId,
      delegationSnapshot: runs.delegationSnapshot,
      launchMode: runs.launchMode,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      taskNumber: tasks.number,
      taskTitle: tasks.title,
      projectTaskKey: projects.taskKey,
      resultContract: runs.resultContract,
      // ADR-165: the newest and the current-valid rows, as correlated scalars.
      // `newestValidity` is the highest-revision row's validity; `hasValid` is
      // whether a current `valid` row exists at all. Two scalars beat a join
      // here — the derivation needs only these two facts, and a join would
      // multiply the child rows.
      newestValidity: sql<string | null>`(
        SELECT rr.validity FROM run_results rr
         WHERE rr.run_id = ${runs.id}
         ORDER BY rr.revision DESC LIMIT 1
      )`,
      hasValid: sql<boolean>`EXISTS (
        SELECT 1 FROM run_results rr
         WHERE rr.run_id = ${runs.id} AND rr.validity = 'valid'
      )`,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .leftJoin(tasks, eq(tasks.id, runs.taskId))
    .where(eq(runs.parentRunId, parentRunId))
    .orderBy(asc(runs.startedAt));

  return rows.map((row) => ({
    runId: row.runId,
    status: row.status,
    currentStepId: row.currentStepId,
    taskNumber: row.taskNumber,
    taskKey: row.taskNumber !== null ? row.projectTaskKey : null,
    taskTitle: row.taskTitle,
    delegationTarget: delegationTarget(row.delegationSnapshot ?? null),
    launchMode: row.launchMode,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    resultStatus:
      row.resultContract || row.newestValidity
        ? deriveResultStatus({
            runStatus: row.status,
            contract: row.resultContract,
            newestRow: row.newestValidity
              ? {
                  id: "",
                  revision: 0,
                  validity: row.newestValidity as never,
                  invalidReason: null,
                }
              : null,
            validRow: row.hasValid
              ? { id: "", revision: 0, validity: "valid", invalidReason: null }
              : null,
          })
        : null,
  }));
}

// --- M37 Phase 7 (T7.4): orchestrator cancel/abandon cascade walks ----------

// The non-terminal run statuses an abandon-cascade flips. WaitingOnChildren is
// included so a re-rooted cascade also releases a parked descendant coordinator.
const CASCADE_NON_TERMINAL_RUN_STATUSES = [
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
  "WaitingOnChildren",
  "Waiting",
  "Review",
  "Crashed",
] as const;

// Every descendant run id below `rootRunId` (the whole sub-tree, EXCLUDING the
// root). Iterative BFS over `runs.parent_run_id`; a `visited` set guards against
// a pathological cycle (parent_run_id should form a DAG-to-root, but a stray
// self/back edge must not loop forever). Bounded by the candidate count per
// level — each id is expanded at most once.
export async function getRunSubtreeIds(
  rootRunId: string,
  database?: NodePgDatabase<typeof schema>,
): Promise<string[]> {
  const client = database ?? db();
  const collected: string[] = [];
  const visited = new Set<string>([rootRunId]);
  let frontier: string[] = [rootRunId];

  while (frontier.length > 0) {
    const childRows = await client
      .select({ id: runs.id, parentRunId: runs.parentRunId })
      .from(runs)
      .where(inArray(runs.parentRunId, frontier));

    const next: string[] = [];

    for (const row of childRows) {
      if (visited.has(row.id)) continue;
      visited.add(row.id);
      collected.push(row.id);
      next.push(row.id);
    }

    frontier = next;
  }

  return collected;
}

// As-plan child tasks (`task_relations` kind='parent_of' FROM the orchestrator's
// task → tasks WHERE launch_mode='auto') that have NO run yet and are not
// terminal. These are the un-launched dependents an abandon cascade marks
// Abandoned so the plan does not later fire them into the cancelled tree.
export async function getUnlaunchedAutoChildTaskIds(
  orchestratorTaskId: string,
  database?: NodePgDatabase<typeof schema>,
): Promise<string[]> {
  const client = database ?? db();

  // ADR-155 D5: a parent_of edge may now cross projects, but an abandon
  // cascade in project A must never mark tasks Abandoned in project B. The
  // orchestrator end is self-joined so the predicate lives in the query — a
  // threaded projectId argument would move the invariant to every call site,
  // where the next new one can forget it.
  const orchestratorTask = alias(tasks, "orchestrator_task");

  const rows = await client
    .select({ id: tasks.id })
    .from(taskRelations)
    .innerJoin(tasks, eq(tasks.id, taskRelations.toTaskId))
    .innerJoin(
      orchestratorTask,
      eq(orchestratorTask.id, taskRelations.fromTaskId),
    )
    .where(
      and(
        eq(taskRelations.kind, "parent_of"),
        eq(taskRelations.fromTaskId, orchestratorTaskId),
        eq(tasks.projectId, orchestratorTask.projectId),
        eq(tasks.launchMode, "auto"),
        notInArray(tasks.status, ["Done", "Abandoned"]),
        sql`NOT EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.taskId} = ${tasks.id})`,
      ),
    );

  return rows.map((row) => row.id);
}

export { CASCADE_NON_TERMINAL_RUN_STATUSES };

// --- M11b: run-detail timeline read model (ADR-030) -----------------------

export interface TimelineGate {
  promptFailureReason?: GateResult["promptFailureReason"];
  gateId: string;
  kind: GateResult["kind"];
  mode: GateResult["mode"];
  status: GateResult["status"];
  verdict: GateVerdict | null;
  // `status === 'stale'`: the gate's prior verdict was invalidated (by rework
  // or a takeover return) and MUST rerun before the run can advance.
  stale: boolean;
  endedAt: string | null;
}

// Takeover handoff block, present only on a `human_review` takeover attempt
// (the row carries `owner_user_id`). Owner name falls back to email (name is
// nullable). Returned commits/diff are raw `git log`/`git diff` text.
export interface TimelineHandoff {
  ownerUserId: string;
  ownerName: string | null;
  ownerEmail: string | null;
  baseRef: string | null;
  returnedCommits: string | null;
  returnedDiff: string | null;
}

export interface TimelineAssignmentEvent {
  id: string;
  assignmentId: string;
  actionKind: Assignment["actionKind"];
  title: string;
  eventKind: AssignmentEvent["eventKind"];
  fromStatus: string | null;
  toStatus: string | null;
  actorLabel: string | null;
  actorKind: string | null;
  nodeId: string | null;
  stepId: string | null;
  createdAt: string;
}

export interface TimelineEntry {
  nodeAttemptId: string;
  nodeId: string;
  nodeType: NodeAttempt["nodeType"];
  attempt: number;
  status: NodeAttempt["status"];
  errorCode: string | null;
  errorReason?: NodeAttempt["errorReason"];
  exitCode: number | null;
  decision: string | null;
  reworkFromNode: string | null;
  acpSessionId: string | null;
  // The resolved (Mustache-rendered) prompt captured for this attempt at
  // dispatch (migration 0053). Null for cli/check/human nodes and pre-0053 runs.
  resolvedPrompt: string | null;
  // M30 (ADR-080): true when this attempt was auto-scheduled by retry_policy.
  autoRetry: boolean;
  workspacePolicy?: NodeAttempt["workspacePolicy"];
  sessionPolicy?: NodeAttempt["sessionPolicy"];
  sessionFallback?: boolean;
  checkpointRef?: string | null;
  actionPromptOrdinal?: number;
  outputRepair?: NodeAttemptOutputRepairPublic | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    total: number;
  };
  gates: TimelineGate[];
  handoff: TimelineHandoff | null;
}

export interface RunTimeline {
  entries: TimelineEntry[];
  assignmentEvents: TimelineAssignmentEvent[];
}

export interface RunCostSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  resumeTokens: number;
  totalTokens: number;
  byModel: Record<string, Record<string, number>>;
}

/**
 * ADR-165 (T8.3): tree-wide cost facts for a TREE ROOT that has children.
 *
 * Returns null for a non-root run and for a childless root — a "tree total"
 * that equals the run total is not a fact, it is noise, and rendering it would
 * make every ordinary run look like a tree.
 */
export interface RunTreeCostSummary {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  byModel: Record<string, Record<string, number>>;
  wallClockMinutes: number;
  runCount: number;
}

export async function getRunTreeCostSummary(
  runId: string,
): Promise<RunTreeCostSummary | null> {
  const client = db();
  const runRows = await client
    .select({ parentRunId: runs.parentRunId })
    .from(runs)
    .where(eq(runs.id, runId));
  const row = runRows[0];

  // A tree ROOT is a run with no PARENT. It is not `root_run_id === id`:
  // nothing self-stamps a root, so that predicate is never true in production
  // and the facts would never render on the one run they describe.
  if (!row || row.parentRunId !== null) return null;

  const childRows = await client
    .select({ n: sql<number>`count(*)::int` })
    .from(runs)
    .where(eq(runs.parentRunId, runId));

  if (Number(childRows[0]?.n ?? 0) === 0) return null;

  const tokens = await queryRunTreeTokensByKind(runId, { client });
  const wallClockMinutes = await treeWallClockMinutes(runId, { client });

  return {
    totalTokens: tokens.totalTokens,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheReadTokens: tokens.cacheReadTokens,
    cacheCreationTokens: tokens.cacheCreationTokens,
    byModel: tokens.byModel,
    wallClockMinutes,
    runCount: tokens.runCount,
  };
}

function zeroCostSummary(): RunCostSummary {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    resumeTokens: 0,
    totalTokens: 0,
    byModel: {},
  };
}

export async function getRunCostSummary(
  runId: string,
): Promise<RunCostSummary> {
  await reconcileRunCostRollups(runId);

  return readRunCostSummary(runId);
}

async function readRunCostSummary(runId: string): Promise<RunCostSummary> {
  const rows = await db()
    .select({
      inputTokens: runCostRollups.inputTokens,
      outputTokens: runCostRollups.outputTokens,
      cacheReadTokens: runCostRollups.cacheReadTokens,
      cacheCreationTokens: runCostRollups.cacheCreationTokens,
      resumeInputTokens: runCostRollups.resumeInputTokens,
      resumeOutputTokens: runCostRollups.resumeOutputTokens,
      resumeCacheReadTokens: runCostRollups.resumeCacheReadTokens,
      resumeCacheCreationTokens: runCostRollups.resumeCacheCreationTokens,
      byModel: runCostRollups.byModel,
    })
    .from(runCostRollups)
    .where(eq(runCostRollups.runId, runId));
  const row = rows[0];

  if (!row) return zeroCostSummary();

  const resumeTokens =
    row.resumeInputTokens +
    row.resumeOutputTokens +
    row.resumeCacheReadTokens +
    row.resumeCacheCreationTokens;

  return {
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheCreationTokens: row.cacheCreationTokens,
    resumeTokens,
    totalTokens:
      row.inputTokens +
      row.outputTokens +
      row.cacheReadTokens +
      row.cacheCreationTokens,
    byModel: row.byModel ?? {},
  };
}

export async function getRunTimelineAndCostSummary(
  runId: string,
): Promise<{ timeline: RunTimeline; costSummary: RunCostSummary }> {
  await reconcileRunCostRollups(runId);
  const [timeline, costSummary] = await Promise.all([
    readRunTimeline(runId),
    readRunCostSummary(runId),
  ]);

  return { timeline, costSummary };
}

function durationMs(row: {
  startedAt: Date;
  endedAt: Date | null;
}): number | null {
  if (!row.endedAt) return null;

  return Math.max(0, row.endedAt.getTime() - row.startedAt.getTime());
}

// One ordered read model over the append-only M11a ledger: every node attempt
// (chronological by started_at then attempt — highest-attempt-wins ordering
// matching M11a templating), its joined gate_results flagged current-vs-stale,
// the acp_session_id checkpoint ref, and the takeover handoff block (owner +
// returned commits/diff/base ref). A legacy linear run with no node_attempts
// yields an empty-but-valid timeline.
export async function getRunTimeline(runId: string): Promise<RunTimeline> {
  await reconcileRunCostRollups(runId);

  return readRunTimeline(runId);
}

async function readRunTimeline(runId: string): Promise<RunTimeline> {
  const client = db();

  const attemptRows = await client
    .select({
      id: nodeAttempts.id,
      nodeId: nodeAttempts.nodeId,
      nodeType: nodeAttempts.nodeType,
      attempt: nodeAttempts.attempt,
      status: nodeAttempts.status,
      errorCode: nodeAttempts.errorCode,
      errorReason: nodeAttempts.errorReason,
      exitCode: nodeAttempts.exitCode,
      decision: nodeAttempts.decision,
      autoRetry: nodeAttempts.autoRetry,
      workspacePolicy: nodeAttempts.workspacePolicy,
      sessionPolicy: nodeAttempts.sessionPolicy,
      sessionFallback: nodeAttempts.sessionFallback,
      checkpointRef: nodeAttempts.checkpointRef,
      actionPromptOrdinal: nodeAttempts.actionPromptOrdinal,
      outputRepair: nodeAttempts.outputRepair,
      reworkFromNode: nodeAttempts.reworkFromNode,
      acpSessionId: nodeAttempts.acpSessionId,
      resolvedPrompt: nodeAttempts.resolvedPrompt,
      ownerUserId: nodeAttempts.ownerUserId,
      baseRef: nodeAttempts.baseRef,
      returnedCommits: nodeAttempts.returnedCommits,
      returnedDiff: nodeAttempts.returnedDiff,
      startedAt: nodeAttempts.startedAt,
      endedAt: nodeAttempts.endedAt,
      ownerName: users.name,
      ownerEmail: users.email,
    })
    .from(nodeAttempts)
    .leftJoin(users, eq(users.id, nodeAttempts.ownerUserId))
    .where(eq(nodeAttempts.runId, runId))
    .orderBy(asc(nodeAttempts.startedAt), asc(nodeAttempts.attempt));

  const gateRows = await client
    .select({
      nodeAttemptId: gateResults.nodeAttemptId,
      gateId: gateResults.gateId,
      kind: gateResults.kind,
      mode: gateResults.mode,
      status: gateResults.status,
      verdict: gateResults.verdict,
      promptFailureReason: gateResults.promptFailureReason,
      endedAt: gateResults.endedAt,
    })
    .from(gateResults)
    .where(eq(gateResults.runId, runId))
    .orderBy(asc(gateResults.createdAt), asc(gateResults.id));
  const assignmentEventRows = await client
    .select({
      id: assignmentEvents.id,
      assignmentId: assignmentEvents.assignmentId,
      actionKind: assignments.actionKind,
      title: assignments.title,
      eventKind: assignmentEvents.eventKind,
      fromStatus: assignmentEvents.fromStatus,
      toStatus: assignmentEvents.toStatus,
      actorLabel: actorIdentities.label,
      actorKind: actorIdentities.kind,
      nodeId: assignments.nodeId,
      stepId: assignments.stepId,
      createdAt: assignmentEvents.createdAt,
    })
    .from(assignmentEvents)
    .innerJoin(assignments, eq(assignments.id, assignmentEvents.assignmentId))
    .leftJoin(actorIdentities, eq(actorIdentities.id, assignmentEvents.actorId))
    .where(eq(assignmentEvents.runId, runId))
    .orderBy(asc(assignmentEvents.createdAt));
  const costRows = await client
    .select({
      nodeAttemptId: nodeAttemptCostRollups.nodeAttemptId,
      inputTokens: nodeAttemptCostRollups.inputTokens,
      outputTokens: nodeAttemptCostRollups.outputTokens,
      cacheReadTokens: nodeAttemptCostRollups.cacheReadTokens,
      cacheCreationTokens: nodeAttemptCostRollups.cacheCreationTokens,
    })
    .from(nodeAttemptCostRollups)
    .where(eq(nodeAttemptCostRollups.runId, runId));

  const gatesByAttempt = new Map<string, TimelineGate[]>();
  const costByAttempt = new Map<
    string,
    {
      input: number;
      output: number;
      cacheRead: number;
      cacheCreation: number;
      total: number;
    }
  >();

  for (const g of gateRows) {
    const list = gatesByAttempt.get(g.nodeAttemptId) ?? [];

    list.push({
      gateId: g.gateId,
      kind: g.kind,
      mode: g.mode,
      status: g.status,
      verdict: g.verdict ?? null,
      ...(g.promptFailureReason
        ? { promptFailureReason: g.promptFailureReason }
        : {}),
      stale: g.status === "stale",
      endedAt: g.endedAt ? g.endedAt.toISOString() : null,
    });
    gatesByAttempt.set(g.nodeAttemptId, list);
  }

  for (const cost of costRows) {
    const current = costByAttempt.get(cost.nodeAttemptId) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheCreation: 0,
      total: 0,
    };
    const next = {
      input: current.input + cost.inputTokens,
      output: current.output + cost.outputTokens,
      cacheRead: current.cacheRead + cost.cacheReadTokens,
      cacheCreation: current.cacheCreation + cost.cacheCreationTokens,
      total:
        current.total +
        cost.inputTokens +
        cost.outputTokens +
        cost.cacheReadTokens +
        cost.cacheCreationTokens,
    };

    costByAttempt.set(cost.nodeAttemptId, next);
  }

  const entries: TimelineEntry[] = attemptRows.map((r) => ({
    nodeAttemptId: r.id,
    nodeId: r.nodeId,
    nodeType: r.nodeType,
    attempt: r.attempt,
    status: r.status,
    errorCode: isMaisterErrorCode(r.errorCode) ? r.errorCode : null,
    ...(r.errorReason ? { errorReason: r.errorReason } : {}),
    exitCode: r.exitCode ?? null,
    decision: r.decision,
    reworkFromNode: r.reworkFromNode,
    acpSessionId: r.acpSessionId,
    resolvedPrompt: r.resolvedPrompt,
    autoRetry: r.autoRetry ?? false,
    workspacePolicy: r.workspacePolicy ?? null,
    sessionPolicy: r.sessionPolicy ?? null,
    sessionFallback: r.sessionFallback ?? false,
    checkpointRef: r.checkpointRef ?? null,
    actionPromptOrdinal: r.actionPromptOrdinal ?? 0,
    outputRepair: toPublicOutputRepair(r.outputRepair),
    startedAt: r.startedAt.toISOString(),
    endedAt: r.endedAt ? r.endedAt.toISOString() : null,
    durationMs: durationMs({ startedAt: r.startedAt, endedAt: r.endedAt }),
    tokens: costByAttempt.get(r.id) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheCreation: 0,
      total: 0,
    },
    gates: gatesByAttempt.get(r.id) ?? [],
    handoff: r.ownerUserId
      ? {
          ownerUserId: r.ownerUserId,
          ownerName: r.ownerName,
          ownerEmail: r.ownerEmail,
          baseRef: r.baseRef,
          returnedCommits: r.returnedCommits,
          returnedDiff: r.returnedDiff,
        }
      : null,
  }));
  const events: TimelineAssignmentEvent[] = assignmentEventRows.map((r) => ({
    id: r.id,
    assignmentId: r.assignmentId,
    actionKind: r.actionKind,
    title: r.title,
    eventKind: r.eventKind,
    fromStatus: r.fromStatus,
    toStatus: r.toStatus,
    actorLabel: r.actorLabel,
    actorKind: r.actorKind,
    nodeId: r.nodeId,
    stepId: r.stepId,
    createdAt: r.createdAt.toISOString(),
  }));

  log.debug(
    {
      runId,
      attemptCount: entries.length,
      hasOutputRepair: entries.some((entry) => entry.outputRepair != null),
      assignmentEventCount: events.length,
    },
    "[FIX:M13] assignment timeline events loaded",
  );

  return { entries, assignmentEvents: events };
}

// --- M11c: run-detail settings-visibility read model (ADR-032) ------------

export interface RunSettings {
  nodes: SettingsNodeView[];
  // Present only when the run carries a recorded `refused` verdict — a strict
  // intent the resolved agent could not honor at launch. Human-readable detail
  // reconstructed from the first refused snapshot entry.
  refusalReason: string | null;
}

function firstRefused(
  snapshotByNode: Record<string, EnforcementSnapshotEntry[]>,
): { nodeId: string; entry: EnforcementSnapshotEntry } | null {
  for (const [nodeId, entries] of Object.entries(snapshotByNode)) {
    const entry = entries.find((e) => e.verdict === "refused");

    if (entry) return { nodeId, entry };
  }

  return null;
}

// The capability-class view for the run-detail panel: the pinned-manifest nodes
// (via runs.flow_revision_id → flow_revisions.manifest), the resolved executor
// agent, and the persisted node_attempts.enforcement_snapshot keyed by nodeId.
// Carries only classes + verdicts — never executor env or any secret.
export async function getRunSettings(
  runId: string,
): Promise<RunSettings | null> {
  const client = db();

  const rows = await client
    .select({
      flowId: runs.flowId,
      flowRevisionId: runs.flowRevisionId,
      runId: runs.id,
      capabilityAgent: activeSessionCapabilityAgent(runs.id),
      runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const row = rows[0];

  if (!row) return null;

  const loadedManifest = await loadRunManifest(runId, client);

  if (!loadedManifest?.compatible) return null;

  const attemptRows = await client
    .select({
      nodeId: nodeAttempts.nodeId,
      enforcementSnapshot: nodeAttempts.enforcementSnapshot,
    })
    .from(nodeAttempts)
    .where(eq(nodeAttempts.runId, runId))
    .orderBy(asc(nodeAttempts.attempt));

  const snapshotByNode: Record<string, EnforcementSnapshotEntry[]> = {};

  for (const r of attemptRows) {
    if (r.enforcementSnapshot) {
      snapshotByNode[r.nodeId] = r.enforcementSnapshot;
    }
  }

  const graph = compileManifest(loadedManifest.manifest);
  const nodes = [...graph.nodes.values()].map((n) => ({
    id: n.id,
    type: n.nodeType,
    settings: n.settings,
  }));

  const agent = runnerAgentFromFields({
    capabilityAgent: row.capabilityAgent,
    runnerSnapshot: row.runnerSnapshot,
    context: row.runId,
  });
  const view = buildSettingsView(nodes, agent, snapshotByNode);

  const refused = firstRefused(snapshotByNode);
  const refusalReason = refused
    ? `node "${refused.nodeId}" declares ${refused.entry.declared} enforcement of "${refused.entry.class}" but the resolved agent can only ${refused.entry.capability} it`
    : null;

  return { nodes: view, refusalReason };
}

// --- M14 T6.1 (ADR-040/041): run-detail capability-profile read model ---------

// A resolved capability revision with its project-scoped trust verdict attached
// from capability_imports. `trustStatus` is null when no import row matches
// (e.g. a built-in capability) — the view never blocks on trust.
export interface CapabilityProfileRevisionView {
  refId: string;
  kind: string;
  sha: string;
  trustStatus: CapabilityImport["trustStatus"] | null;
}

// One ai_coding/judge node attempt's recorded materialization plan (what was
// resolved + materialized at launch), plus its enforcement snapshot. This is
// the HONEST current state: classes are recorded; live enforcement is pending
// verification (ADR-041 — verdicts are still `instructed`). Never surfaces any
// secret — only digests, shas, refIds, kinds, and class names.
export interface CapabilityProfileNode {
  nodeId: string;
  nodeType: NodeAttempt["nodeType"];
  attempt: number;
  enforcementSnapshot: EnforcementSnapshotEntry[] | null;
  plan: Omit<MaterializationPlan, "resolvedRevisions"> & {
    resolvedRevisions: CapabilityProfileRevisionView[];
  };
}

export interface RunCapabilityProfiles {
  nodes: CapabilityProfileNode[];
}

function trustKey(refId: string, sha: string): string {
  return `${refId}@${sha}`;
}

// The capability-profile view for the run-detail panel: every ai_coding/judge
// node_attempt that carries a recorded materialization_plan, in attempt order,
// with each resolved revision's project-scoped trust verdict attached. Returns
// M27/T-B6: the run's launch-frozen resolved capability set (read-only). The
// set is snapshotted at launch (services/runs.ts) and never mutates for the
// life of the run; null for runs launched before the column existed.
export async function getRunResolvedCapabilitySet(
  runId: string,
): Promise<ResolvedCapabilitySet | null> {
  const rows = await db()
    .select({
      resolved: runs.resolvedCapabilitySet,
      withheld: runs.withheldMcps,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const row = rows[0];

  if (!row?.resolved) return null;

  // ADR-129 (W-E): merge the run-level withheld-MCP sink into the read model so
  // the run-detail panel surfaces trust/exec-trust withholds (visible but not
  // executed) alongside the frozen resolved set.
  const publicSet = publicCapabilitySet(row.resolved);

  return row.withheld && row.withheld.length > 0
    ? { ...publicSet, withheldMcps: row.withheld }
    : publicSet;
}

// null when the run has no such node (no capability materialization happened).
export async function getRunCapabilityProfiles(
  runId: string,
): Promise<RunCapabilityProfiles | null> {
  const client = db();

  const runRows = await client
    .select({ projectId: runs.projectId })
    .from(runs)
    .where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run) return null;
  // A project-less local-package run (ADR-097) has no project-scoped capability
  // imports/trust to attach — no capability-profile view applies.
  if (!run.projectId) return null;
  const projectId = run.projectId;

  const attemptRows = await client
    .select({
      nodeId: nodeAttempts.nodeId,
      nodeType: nodeAttempts.nodeType,
      attempt: nodeAttempts.attempt,
      enforcementSnapshot: nodeAttempts.enforcementSnapshot,
      materializationPlan: nodeAttempts.materializationPlan,
    })
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, runId),
        inArray(nodeAttempts.nodeType, ["ai_coding", "judge"]),
        isNotNull(nodeAttempts.materializationPlan),
      ),
    )
    .orderBy(asc(nodeAttempts.attempt));

  if (attemptRows.length === 0) return null;

  const trustRows = await client
    .select({
      capabilityRefId: capabilityImports.capabilityRefId,
      resolvedRevision: capabilityImports.resolvedRevision,
      trustStatus: capabilityImports.trustStatus,
    })
    .from(capabilityImports)
    .where(eq(capabilityImports.projectId, projectId));

  const trustByRevision = new Map<string, CapabilityImport["trustStatus"]>();

  for (const t of trustRows) {
    trustByRevision.set(
      trustKey(t.capabilityRefId, t.resolvedRevision),
      t.trustStatus,
    );
  }

  const nodes: CapabilityProfileNode[] = attemptRows.map((r) => {
    const plan = r.materializationPlan as MaterializationPlan;

    return {
      nodeId: r.nodeId,
      nodeType: r.nodeType,
      attempt: r.attempt,
      enforcementSnapshot: r.enforcementSnapshot ?? null,
      plan: {
        ...plan,
        resolvedRevisions: plan.resolvedRevisions.map((rev) => ({
          refId: rev.refId,
          kind: rev.kind,
          sha: rev.sha,
          trustStatus:
            trustByRevision.get(trustKey(rev.refId, rev.sha)) ?? null,
        })),
      },
    };
  });

  return { nodes };
}
