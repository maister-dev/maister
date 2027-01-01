import "server-only";

import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { Assignment, HitlRequest, RunnerSnapshot } from "@/lib/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  HitlAnswerState,
  HitlStoredResponse,
} from "@/lib/hitl-response-contract";
import {
  projectAssignedQuestionContinuationView,
  type AssignedQuestionContinuationView,
} from "@/lib/hitl-assigned-question-view";

import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { projectSessionRunStructuredAsk } from "@/lib/services/structured-ask-references";
import { ownsStructuredAskFileDelivery } from "@/lib/hitl-response-contract";
import {
  projectUnresolvedStructuredAsk,
  structuredAskDeclaration,
  structuredAskSchema,
  versionedStructuredAskSchema,
} from "@/lib/structured-ask";
import pino from "pino";

import {
  readableKnowledgeRunIds,
  runDisclosureGovernedSql,
  assertRunsKnowledgeDisclosure,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import {
  projectHitlAnswer,
  projectStoredStructuredAskDisplay,
} from "@/lib/hitl-answer-view";
import {
  activeSessionCapabilityAgent,
  activeSessionRunnerSnapshot,
} from "@/lib/runs/active-run-session";
import {
  resolveNodeInterruptMatrices,
  resolveStages,
  type StageChip,
} from "@/lib/queries/hitl-stage";
import { runnerAgentFromFields } from "@/lib/queries/runner-agent";
import { type NodeInterruptOptionMatrix } from "@/lib/runs/node-interrupt";
import { withProjectRunKind } from "@/lib/runs/run-kind-invariants";
import {
  budgetBreachClaimStage,
  getBudgetBreachAvailableOptions,
  isActiveBudgetBreachClaim,
  type BudgetBreachAvailableOption,
  type BudgetBreachAvailabilityContext,
  type BudgetBreachClaimStage,
  type BudgetBreachRunStatus,
} from "@/lib/runs/budget-breach-fork";
import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility-sql";

const log = pino({
  name: "queries-hitl",
  level: process.env.LOG_LEVEL ?? "info",
});

const {
  actorIdentities,
  assignments,
  flows,
  hitlRequests,
  projects,
  runs,
  tasks,
  workspaces,
} = schema;

/** Resuming an idle permission changes the Run to Running before the
 * adapter acknowledges the stored answer. Every Inbox keeps it until ACK. */
export function unacknowledgedPermission() {
  return and(
    eq(runs.status, "Running"),
    eq(hitlRequests.kind, "permission"),
    isNotNull(hitlRequests.response),
    isNull(hitlRequests.respondedAt),
    isNull(hitlRequests.supersededAt),
  );
}

/** A checkpoint can supersede a permission without answering it. The Run
 * can also park before its assigned or Flow node question activates. */
export function visibleFlowNodeQuestion() {
  return sql`${hitlRequests.supersededAt} IS NULL AND (
    ${hitlRequests.kind} <> 'permission' OR NOT EXISTS (
      SELECT 1 FROM runs budget_owner WHERE budget_owner.id=${hitlRequests.runId}
        AND budget_owner.budget_state->'pauseCheckpoint' IS NOT NULL
    )
  ) AND (
    ${hitlRequests.assignedQuestionVersion} IS NULL OR ${hitlRequests.activationState}='active'
  ) AND (${hitlRequests.flowNodeAttemptId} IS NULL OR (
    ${hitlRequests.activationState}='active' AND EXISTS (
      SELECT 1 FROM runs qrun JOIN node_attempts n ON n.run_id=qrun.id AND n.id=${hitlRequests.flowNodeAttemptId}
      WHERE qrun.id=${hitlRequests.runId} AND qrun.status IN ('Running','NeedsInput','NeedsInputIdle')
        AND n.status IN ('Running','NeedsInput') AND n.action_resume->>'questionId'=${hitlRequests.id}
        AND NOT EXISTS (SELECT 1 FROM node_attempts later WHERE later.run_id=n.run_id AND later.node_id=n.node_id AND later.attempt>n.attempt))))`;
}

import { visibleScratchQuestion } from "./hitl-visibility";

export { visibleScratchQuestion };

/** A saved decision remains actionable while the source is parked without a
 * Resume grant. A new open question takes precedence over that decision. */
export function openOrRecoverableHitl(runStatus: typeof runs.status | schema.Run["status"]) {
  return or(
    isNull(hitlRequests.respondedAt),
    and(
      eq(hitlRequests.kind, "agent_question"),
      isNotNull(hitlRequests.assignedQuestionVersion),
      eq(hitlRequests.activationState, "active"),
      isNull(hitlRequests.supersededAt),
      sql`${runStatus} = 'NeedsInputIdle'`,
      inArray(hitlRequests.continuationOutcome, ["refused", "pending", "skipped", "queued"]),
      sql`${hitlRequests.response}->'_agentResume' IS NULL`,
      sql`NOT EXISTS (
        SELECT 1 FROM hitl_requests newer_open
        WHERE newer_open.run_id = ${hitlRequests.runId}
          AND newer_open.responded_at IS NULL
          AND newer_open.superseded_at IS NULL
      )`,
    ),
  );
}

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

/**
 * Returns pending (respondedAt IS NULL) hitl_requests rows for the given run,
 * scoped to the given projectId so callers cannot leak rows across projects.
 * Consumed by the P6 external-access list route.
 */
export async function getHitlRequestsForRun(
  runId: string,
  projectId: string | null,
  deps?: {
    db?: NodePgDatabase<typeof schema>;
    hitlRequestId?: string;
    viewerUserId?: string | null;
    scratchAuthorId?: string | null;
  },
): Promise<(HitlRequest & { responseIsNotNull: boolean })[]> {
  const client = deps?.db ?? db();

  // A normal HITL is visible only while its run awaits input. A task-bound
  // agent_question is intentionally different: its source agent is terminal
  // before activation, so its own active/unanswered state is the visibility
  // authority. This mirrors both Inbox queries below.
  const runRows = await client
    .select({ id: runs.id, status: runs.status })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        projectId === null
          ? and(isNull(runs.projectId), isNotNull(runs.companyId))
          : eq(runs.projectId, projectId),
        runIdVisibleToViewerSql(runs.id, deps?.viewerUserId ?? null),
      ),
    );

  const run = runRows[0];

  if (!run) {
    return [];
  }

  if (run.status === "NeedsInput" || run.status === "NeedsInputIdle") {
    return client
      .select({
        ...getTableColumns(hitlRequests),
        responseIsNotNull: sql<boolean>`${hitlRequests.response} is not null`,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, runId),
          deps?.hitlRequestId ? eq(hitlRequests.id, deps.hitlRequestId) : undefined,
          visibleScratchQuestion(deps?.scratchAuthorId),
          isNull(hitlRequests.respondedAt),
          visibleFlowNodeQuestion(),
        ),
      )
      .orderBy(asc(hitlRequests.createdAt));
  }

  return client
    .select({
      ...getTableColumns(hitlRequests),
      responseIsNotNull: sql<boolean>`${hitlRequests.response} is not null`,
    })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        deps?.hitlRequestId ? eq(hitlRequests.id, deps.hitlRequestId) : undefined,
        visibleScratchQuestion(deps?.scratchAuthorId),
        isNull(hitlRequests.respondedAt),
        visibleFlowNodeQuestion(),
        or(
          and(
            eq(hitlRequests.kind, "agent_question"),
            eq(hitlRequests.activationState, "active"),
            isNull(hitlRequests.supersededAt),
          ),
          run.status === "Running"
            ? and(
                eq(hitlRequests.kind, "permission"),
                isNotNull(hitlRequests.response),
                isNull(hitlRequests.supersededAt),
              )
            : sql<boolean>`false`,
        ),
      ),
    )
    .orderBy(asc(hitlRequests.createdAt));
}

export type HitlAgent = AdapterId;

export interface HitlOption {
  optionId: string;
  label: string;
}

export interface HitlItem {
  hitlRequestId: string;
  runId: string;
  runKind: BudgetBreachAvailabilityContext["runKind"];
  kind: HitlRequest["kind"];
  answerState: HitlAnswerState;
  canRetryDelivery?: boolean;
  displayedAskResponse?: { answers: Record<string, unknown> };
  lookupLabels?: Record<string, Record<string, string>>;
  declarationFingerprint?: string;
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
  agent: HitlAgent | null;
  branch: string;
  flowRef: string;
  // Originating flow node: label (= step_id) + resolved node kind.
  stage: StageChip;
  // ADR-078: KEY-N of the launching task (null for scratch-run HITL).
  taskRef: string | null;
  // Human task title (null for scratch-run HITL).
  taskTitle: string | null;
  prompt: string;
  options: HitlOption[];
  availableOptions?: BudgetBreachAvailableOption[];
  // ADR-161: the server-owned option matrix for a pending operator interrupt.
  // Present ONLY on `node_interrupt` rows; without it the card falls back to a
  // raw JSON textarea and the interrupt is effectively unanswerable here.
  nodeInterrupt?: NodeInterruptOptionMatrix;
  claimStage?: BudgetBreachClaimStage | null;
  time: string;
  // Absolute ISO 8601 counterpart of the relative `time` — the external
  // inbox contract (ExtHitlInboxItem.createdAt) needs the raw timestamp.
  createdAt: string;
  schema: unknown;
  criticality: "low" | "medium" | "high" | "critical" | null;
  assignedContinuation?: AssignedQuestionContinuationView | null;
}

export interface HitlInbox {
  items: HitlItem[];
  count: number;
  oldest: string | null;
}

function relativeTime(from: Date, now: Date): string {
  const seconds = Math.max(
    0,
    Math.round((now.getTime() - from.getTime()) / 1000),
  );

  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);

  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);

  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);

  return `${days}d`;
}

export function extractOptions(
  kind: HitlRequest["kind"],
  raw: unknown,
): HitlOption[] {
  if (raw === null || typeof raw !== "object") return [];
  const opts = (raw as { options?: unknown }).options;

  if (!Array.isArray(opts)) return [];

  if (kind === "decision_request") {
    return opts
      .map((option) => {
        if (option === null || typeof option !== "object") return null;
        const optionId = (option as { id?: unknown }).id;
        const label = (option as { label?: unknown }).label;

        return typeof optionId === "string" && optionId.length > 0
          ? {
              optionId,
              label:
                typeof label === "string" && label.length > 0
                  ? label
                  : optionId,
            }
          : null;
      })
      .filter((option): option is HitlOption => option !== null);
  }

  return opts
    .map((o) => {
      if (o === null || typeof o !== "object") return null;
      const optionId = (o as { optionId?: unknown }).optionId;

      if (typeof optionId !== "string" || optionId.length === 0) return null;
      const label = (o as { label?: unknown }).label;

      return {
        optionId,
        label: typeof label === "string" && label.length > 0 ? label : optionId,
      };
    })
    .filter((o): o is HitlOption => o !== null)
    .concat(
      kind === "permission" && opts.length === 0
        ? [
            { optionId: "allow", label: "allow this run" },
            { optionId: "deny", label: "deny" },
          ]
        : [],
    );
}

// Shared select shape for hitl_requests rows (used by getHitlInbox and getCrossProjectHitlInbox).
export type HitlRowBase = {
  hitlRequestId: string;
  runId: string;
  kind: HitlRequest["kind"];
  prompt: string;
  rawSchema: unknown;
  flowNodeAttemptId?: string | null;
  scratchQuestionSource?: unknown;
  answerAttribution?: HitlRequest["answerAttribution"];
  additionalNote?: string | null;
  storedResponse: unknown;
  responseIsNotNull: boolean;
  humanConfidence?: number | null;
  criticality: "low" | "medium" | "high" | "critical" | null;
  createdAt: Date;
  capabilityAgent: AdapterId | null;
  runnerSnapshot: RunnerSnapshot | null;
  branch: string;
  flowRef: string;
  runKind: BudgetBreachAvailabilityContext["runKind"];
  runStatus: BudgetBreachRunStatus;
  taskId: string | null;
  agentId: string | null;
  parentRunId: string | null;
  agentWorkspace: BudgetBreachAvailabilityContext["agentWorkspace"];
  agentKind?: BudgetBreachAvailabilityContext["agentKind"];
  workspaceId: string | null;
  workspaceRemovedAt: Date | null;
  hasBranchContinuation: boolean;
  hostOwnedWorkspace: boolean;
  taskNumber: number | null;
  taskKey: string | null;
  taskTitle: string | null;
  stepId: string;
  flowRevisionId: string | null;
  flowId: string | null;
  assignedQuestionVersion?: number | null;
  requestedDisposition?: string | null;
  chosenDisposition?: string | null;
  continuationOutcome?: string | null;
  continuationReason?: string | null;
  successorRunId?: string | null;
  respondedAt?: Date | null;
};

// Map a batch of HitlRowBase rows + pre-fetched assignment/actor maps to HitlItem[].
export function mapRowsToHitlItems(
  rows: HitlRowBase[],
  assignmentsByHitlId: Map<
    string | null,
    {
      id: string;
      status: Assignment["status"];
      actionKind: Assignment["actionKind"];
      roleRefs: string[];
      staleEvidenceSummary: Record<string, unknown> | null;
      assigneeActorId: string | null;
    }
  >,
  actorsById: Map<
    string,
    { id: string; label: string | null; userId: string | null }
  >,
  stagesByHitlId: Map<string, StageChip>,
  now: Date,
  nodeInterruptByHitlId: Map<string, NodeInterruptOptionMatrix> = new Map(),
): HitlItem[] {
  return rows.map((row) => {
    const assignment = assignmentsByHitlId.get(row.hitlRequestId) ?? null;
    const assignee =
      assignment?.assigneeActorId != null
        ? (actorsById.get(assignment.assigneeActorId) ?? null)
        : null;
    const claimStage =
      row.kind === "budget_breach"
        ? budgetBreachClaimStage(row.storedResponse)
        : null;
    const activeBudgetClaim =
      row.kind === "budget_breach" &&
      isActiveBudgetBreachClaim(row.storedResponse);
    const answer = projectHitlAnswer({
      kind: row.kind,
      schema: row.rawSchema,
      response: row.storedResponse,
      responseIsNotNull: row.responseIsNotNull,
      respondedAt: null,
      confidence: row.humanConfidence,
      answerAttribution: row.answerAttribution,
      additionalNote: row.additionalNote,
    });
    const budgetAvailableOptions =
      row.kind === "budget_breach"
        ? activeBudgetClaim
          ? []
          : getBudgetBreachAvailableOptions({
              runKind: row.runKind,
              status: row.runStatus,
              taskId: row.taskId,
              flowId: row.flowId,
              agentId: row.agentId,
              parentRunId: row.parentRunId,
              agentWorkspace: row.agentWorkspace,
              agentKind: row.agentKind,
              hasBranchContinuation: row.hasBranchContinuation,
              hostOwnedWorkspace: row.hostOwnedWorkspace,
              hasOwnedWorkspace:
                row.workspaceId !== null && row.workspaceRemovedAt === null,
            })
        : undefined;

    const assignedContinuation = projectAssignedQuestionContinuationView({
      schema: row.rawSchema,
      assignedQuestionVersion: row.assignedQuestionVersion,
      requestedDisposition: row.requestedDisposition,
      chosenDisposition: row.chosenDisposition,
      continuationOutcome: row.continuationOutcome,
      continuationReason: row.continuationReason,
      successorRunId: row.successorRunId,
      respondedAt: row.respondedAt,
      runStatus: row.runStatus,
      adapter: row.runnerSnapshot?.adapter ?? row.capabilityAgent,
    });

    return {
      runKind: row.runKind,
      hitlRequestId: row.hitlRequestId,
      runId: row.runId,
      kind: row.kind,
      ...answer,
      ...(assignedContinuation ? { assignedContinuation } : {}),
      displayedAskResponse: projectStoredStructuredAskDisplay(
        row.rawSchema,
        row.storedResponse,
      ),
      canRetryDelivery: ownsStructuredAskFileDelivery({
        kind: row.kind,
        flowNodeAttemptId: row.flowNodeAttemptId,
        scratchQuestionSource: row.scratchQuestionSource,
      }),
      assignmentId: assignment?.id ?? null,
      assignmentStatus: assignment?.status ?? null,
      assignmentActionKind: assignment?.actionKind ?? null,
      assignmentRoleRefs: assignment?.roleRefs ?? [],
      assignmentStaleEvidenceSummary: assignment?.staleEvidenceSummary ?? null,
      assigneeLabel: assignee?.label ?? null,
      assigneeUserId: assignee?.userId ?? null,
      agent: runnerAgentFromFields({
        capabilityAgent: row.capabilityAgent,
        runnerSnapshot: row.runnerSnapshot,
        context: row.runId,
      }),
      branch: row.branch,
      flowRef: row.flowRef,
      stage: stagesByHitlId.get(row.hitlRequestId) ?? {
        label: row.stepId,
        type: null,
      },
      taskRef:
        row.taskNumber !== null && row.taskKey
          ? `${row.taskKey}-${row.taskNumber}`
          : null,
      taskTitle: row.taskTitle,
      prompt: row.prompt,
      options:
        budgetAvailableOptions !== undefined
          ? budgetAvailableOptions.map((option) => ({
              optionId: option.optionId,
              label: option.label,
            }))
          : extractOptions(row.kind, row.rawSchema),
      ...(budgetAvailableOptions !== undefined
        ? { availableOptions: budgetAvailableOptions }
        : {}),
      ...(nodeInterruptByHitlId.has(row.hitlRequestId)
        ? { nodeInterrupt: nodeInterruptByHitlId.get(row.hitlRequestId) }
        : {}),
      claimStage,
      time: relativeTime(row.createdAt, now),
      createdAt: row.createdAt.toISOString(),
      // Permission schemas carry supervisor-internal handles (requestId,
      // supervisorSessionId, toolCall) written by runner-agent — NEVER serialize
      // them to the browser. Mirrors the ext-API DTO guard; the actionable
      // surface for permission is `options` (already projected above).
      schema:
        row.kind === "permission"
          ? null
          : projectQuestionForm(row.kind, row.rawSchema, { includeMedia: true }),
      criticality: row.criticality,
    };
  });
}

/** Browser form data excludes the native question's server-owned execution witnesses. */
export function projectQuestionForm(kind: string, schema: unknown, options?: { includeMedia: true }): unknown {
  const declaration = structuredAskDeclaration(schema);

  if (declaration !== undefined) {
    const parsed = (options?.includeMedia ? versionedStructuredAskSchema : structuredAskSchema)
      .safeParse(declaration);

    return parsed.success ? projectUnresolvedStructuredAsk(parsed.data) : null;
  }

  if (
    (kind !== "agent_question" && kind !== "hook_trip" && kind !== "budget_breach") ||
    schema === null ||
    typeof schema !== "object" ||
    Array.isArray(schema)
  )
    return schema;

  if (kind !== "agent_question") {
    const { parkedWorkspaceSnapshot: _snapshot, ...form } = schema as Record<string, unknown>;
    return form;
  }

  if ("requestingAgent" in schema && "flowQuestion" in schema) {
    const form = schema as Record<string, unknown>;

    return {
      schemaVersion: form.schemaVersion,
      fields: form.fields,
      requestingAgent: form.requestingAgent,
    };
  }

  return Object.fromEntries(
    Object.entries(schema).filter(
      ([key]) =>
        ![
          "kind",
          "assignmentQuestion",
          "agentPrompt",
          "flowQuestion",
          "supervisorSessionId",
          "parkedWorkspaceSnapshot",
        ].includes(key),
    ),
  );
}

export function isInboxVisibleHitlRow(
  row: Pick<HitlRowBase, "kind" | "storedResponse">,
): boolean {
  return (
    row.kind !== "budget_breach" ||
    !isActiveBudgetBreachClaim(row.storedResponse)
  );
}

export async function getHitlInbox(
  projectId: string,
  deps?: {
    db?: NodePgDatabase<typeof schema>;
    recipient?: KnowledgeRecipient;
    viewerUserId?: string | null;
  },
): Promise<HitlInbox> {
  const now = new Date();
  const client = deps?.db ?? db();
  const viewerUserId =
    deps?.viewerUserId !== undefined
      ? deps.viewerUserId
      : deps?.recipient?.kind === "user"
        ? deps.recipient.userId
        : null;

  const rows = await client
    .select({
      hitlRequestId: hitlRequests.id,
      runId: hitlRequests.runId,
      nativeKnowledge: runDisclosureGovernedSql(runs),
      kind: hitlRequests.kind,
      prompt: hitlRequests.prompt,
      rawSchema: hitlRequests.schema,
      flowNodeAttemptId: hitlRequests.flowNodeAttemptId,
      scratchQuestionSource: hitlRequests.scratchQuestionSource,
      answerAttribution: hitlRequests.answerAttribution,
      additionalNote: hitlRequests.additionalNote,
      storedResponse: hitlRequests.response,
      responseIsNotNull: sql<boolean>`${hitlRequests.response} is not null`,
      humanConfidence: hitlRequests.humanConfidence,
      criticality: hitlRequests.criticality,
      createdAt: hitlRequests.createdAt,
      capabilityAgent: activeSessionCapabilityAgent(runs.id),
      runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
      branch: sql<string>`coalesce(${workspaces.branch}, ${runs.agentId}, ${projects.mainBranch})`,
      flowRef: sql<string>`coalesce(${flows.flowRefId}, 'scratch')`,
      runKind: runs.runKind,
      runStatus: runs.status,
      taskId: runs.taskId,
      agentId: runs.agentId,
      parentRunId: runs.parentRunId,
      agentWorkspace: runs.agentWorkspace,
      agentKind: runs.agentKind,
      workspaceId: workspaces.id,
      workspaceRemovedAt: workspaces.removedAt,
      hostOwnedWorkspace: sql<boolean>`${workspaces.ownershipKind} IS NOT DISTINCT FROM 'host_owned'`,
      hasBranchContinuation: sql<boolean>`(${workspaces.branchDelivery}->>'continuationWitness') IS NOT NULL`,
      taskNumber: tasks.number,
      taskKey: projects.taskKey,
      taskTitle: tasks.title,
      stepId: hitlRequests.stepId,
      flowRevisionId: runs.flowRevisionId,
      flowId: runs.flowId,
      assignedQuestionVersion: hitlRequests.assignedQuestionVersion,
      requestedDisposition: hitlRequests.requestedDisposition,
      chosenDisposition: hitlRequests.chosenDisposition,
      continuationOutcome: hitlRequests.continuationOutcome,
      continuationReason: hitlRequests.continuationReason,
      successorRunId: hitlRequests.successorRunId,
      respondedAt: hitlRequests.respondedAt,
    })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .leftJoin(flows, eq(flows.id, runs.flowId))
    .leftJoin(tasks, eq(tasks.id, runs.taskId))
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .where(
      and(
        openOrRecoverableHitl(runs.status),
        visibleFlowNodeQuestion(),
        visibleScratchQuestion(viewerUserId),
        eq(runs.projectId, projectId),
        runIdVisibleToViewerSql(runs.id, viewerUserId),
        or(
          inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
          unacknowledgedPermission(),
          and(
            eq(hitlRequests.kind, "agent_question"),
            eq(hitlRequests.activationState, "active"),
            isNull(hitlRequests.supersededAt),
          ),
        ),
      ),
    )
    .orderBy(asc(hitlRequests.createdAt));
  const nativeIds = rows
    .filter((row) => row.nativeKnowledge)
    .map((row) => row.runId);
  const readable = await readableKnowledgeRunIds(
    client,
    deps?.recipient,
    nativeIds,
  );
  const visibleRows = rows
    .filter((row) => !row.nativeKnowledge || readable.has(row.runId))
    .map(withProjectRunKind)
    .filter(isInboxVisibleHitlRow);
  const hitlIds = visibleRows.map((row) => row.hitlRequestId);
  const assignmentRows =
    hitlIds.length > 0
      ? await client
          .select()
          .from(assignments)
          .where(inArray(assignments.hitlRequestId, hitlIds))
      : [];
  const actorIds = assignmentRows
    .map((assignment) => assignment.assigneeActorId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const actorRows =
    actorIds.length > 0
      ? await client
          .select({
            id: actorIdentities.id,
            label: actorIdentities.label,
            userId: actorIdentities.userId,
          })
          .from(actorIdentities)
          .where(inArray(actorIdentities.id, actorIds))
      : [];
  const actorsById = new Map(actorRows.map((actor) => [actor.id, actor]));
  const assignmentsByHitlId = new Map(
    assignmentRows.map((assignment) => [assignment.hitlRequestId, assignment]),
  );

  const stagesByHitlId = await resolveStages(client, visibleRows);
  const nodeInterruptByHitlId = await resolveNodeInterruptMatrices(
    client,
    visibleRows,
  );
  const baseItems = mapRowsToHitlItems(
    visibleRows,
    assignmentsByHitlId,
    actorsById,
    stagesByHitlId,
    now,
    nodeInterruptByHitlId,
  );

  const userId = deps?.recipient?.kind === "user" ? deps.recipient.userId : undefined;
  const items = userId ? await Promise.all(baseItems.map(async (item, index) => {
    const row = visibleRows[index];
    const projection = await projectSessionRunStructuredAsk(client, userId, { runId: row.runId, projectId }, row.rawSchema, row.storedResponse);

    return { ...item, ...projection };
  })) : baseItems;

  if (deps?.recipient)
    await assertRunsKnowledgeDisclosure(
      client,
      deps.recipient,
      visibleRows.filter((row) => row.nativeKnowledge).map((row) => row.runId),
    );

  log.debug(
    {
      surface: "hitl_inbox",
      viewerId: viewerUserId,
      returnedCount: items.length,
    },
    "hitl inbox filtered",
  );

  return {
    items,
    count: items.length,
    oldest: items.length > 0 ? items[0].time : null,
  };
}
