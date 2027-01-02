import "server-only";

import type { DelegationBounds } from "@/lib/run-results/types";
import type { Db as HostDb } from "@/lib/execution-host/db";
import type { SchedulerPool } from "@/lib/scheduler/capacity";
import type { SQL } from "drizzle-orm";
import type { ConversationPreflight, ConversationPreflightState } from "./promotion-claim-types";

import {
  and,
  asc,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql,
} from "drizzle-orm";

import { resolveAgentLaunchRuntime } from "@/lib/agents/launch-runtime";
import { projectRolesForActions } from "@/lib/authz";
import {
  agentProjectLinks,
  projects,
  runs,
  taskLaunchHostReservations,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { hasActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { currentFlowQuestionResumeEligible } from "@/lib/execution-host/flow-question-source";
import {
  previewRetainedHostSlot,
  reserveRunHostCapacity,
} from "@/lib/execution-host/host-capacity";
import {
  previewAutomaticAgentTaskHost,
  previewFreshTaskLaunchHost,
} from "@/lib/execution-host/project-placement";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { resolveNodeRecoverInfo } from "@/lib/flows/graph/current-node-kind";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { resolveNodeResumeSessionId } from "@/lib/runs/node-resume-session";
import {
  SETTLED_RUN_STATUSES,
  SLOT_HOLDING_RUN_STATUSES,
} from "@/lib/runs/run-status-sets";
import {
  intentAttachmentCapacityAvailableSql,
  ownsPendingAttachmentDebitSql,
  runAttachmentCapacityAvailableSql,
} from "@/lib/scheduler/attachment-capacity";
import { automaticProjectFootprintSql, loadC2CandidateRows } from "@/lib/scheduler/c2-eligibility";
import {
  countLiveRuns,
  effectivePoolCap,
  POOL_RUN_KINDS,
} from "@/lib/scheduler/capacity";
import { assignmentBudgetAllowsDispatchSql } from "@/lib/specialist-assignments/delegated-budget";
import { assignedQuestionResumeAllowedSql } from "@/lib/services/hitl/assigned-question-state";
import {
  CLASS_RANK,
  orderAdmissions,
  priorityWeightSql,
  type AdmissionCandidate,
} from "@/lib/tasks/admission-selector";
import { weightOf, type TaskPriority } from "@/lib/tasks/criticality";
import { automaticTaskLaunchDrainSql, boundAgentDispatchEligibleSql } from "@/lib/tasks/launch-capacity";
import { previewLaunchPolicy } from "@/lib/tasks/launch-placement-policy";
import {
  resolveAutoReserve,
  resolveEdgeDrain,
} from "@/lib/tasks/queue-settings";

export const pendingWaitColumn = (column: "id" | "queued_at") =>
  sql`(SELECT w.${sql.identifier(column)} FROM run_waits w WHERE w.run_id=runs.id AND w.resume_state='queued' ORDER BY w.queued_at DESC LIMIT 1)`;

export const queuedWaitHostIsReady = (db: HostDb) => sql`(
  ${pendingWaitColumn("id")} IS NULL OR EXISTS (
    SELECT 1 FROM execution_assignments a
    JOIN execution_hosts h ON h.id = a.execution_host_id
    WHERE a.id=runs.execution_assignment_id AND a.run_id=runs.id
      AND a.state='released' AND (
        a.released_reason='waiting_condition' OR (
          a.released_reason='sync_finished' AND EXISTS (
            SELECT 1 FROM run_waits w
            JOIN node_attempts n ON n.id=w.node_attempt_id AND n.run_id=w.run_id
            WHERE w.id=${pendingWaitColumn("id")} AND w.condition_kind='pr'
              AND n.finish_continuation->'prConflict'->>'waitId'=w.id
          )
        )
      )
      AND h.retired_at IS NULL AND (
        (h.kind <> 'outbound' AND h.readiness='ready') OR
        (h.kind = 'outbound' AND ${hasActiveDeliveryLease(db, sql`h.id`, ["sendWorkspaceWorkload"])})
      )
  )
)`;

export const queuedRunFifo = sql`coalesce(${pendingWaitColumn("queued_at")}, ${runs.startedAt},
  CASE WHEN ${runs.agentConversationId} IS NOT NULL THEN ${runs.launchedAt} END)`;

/** Presentation only. Admission and promotion still count every occupied slot. */
export async function sharedQueuePosition(
  db: Pick<HostDb, "select">,
  runId: string,
  pool: SchedulerPool,
): Promise<number> {
  const [ahead] = await db
    .select({ count: count() })
    .from(runs)
    .where(
      and(
        eq(runs.status, "Pending"),
        isNull(runs.agentConversationId),
        inArray(runs.runKind, POOL_RUN_KINDS[pool]),
        sql`${queuedRunFifo} < (SELECT ${queuedRunFifo} FROM runs
          WHERE id=${runId} AND status='Pending' AND agent_conversation_id IS NULL)`,
      ),
    );

  return ahead.count + 1;
}

// M37 Phase 10 (ADR-099): one active WRITER per shared worktree.
export async function sharedWriterSiblingActive(
  tx: HostDb,
  rootRunId: string,
  excludeRunId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ count: count() })
    .from(runs)
    .where(
      and(
        eq(runs.rootRunId, rootRunId),
        eq(runs.workspaceMode, "shared"),
        ne(runs.id, excludeRunId),
        inArray(runs.status, [...SLOT_HOLDING_RUN_STATUSES]),
      ),
    );

  return Number(rows[0]?.count ?? 0) > 0;
}

// ADR-165 (D7/T6.3): the per-orchestrator ACTIVE-CHILDREN cap.
export async function orchestratorActiveChildrenAtCap(
  tx: HostDb,
  parentRunId: string,
  excludeRunId: string,
): Promise<{ atCap: boolean; active: number; cap: number } | null> {
  const parentRows = await tx
    .select({ delegationBounds: runs.delegationBounds })
    .from(runs)
    .where(eq(runs.id, parentRunId));
  const cap =
    (parentRows[0]?.delegationBounds as DelegationBounds | null)
      ?.maxActiveChildren ?? null;

  if (cap === null) return null;

  const rows = await tx
    .select({ count: count() })
    .from(runs)
    .where(
      and(
        eq(runs.parentRunId, parentRunId),
        ne(runs.id, excludeRunId),
        inArray(runs.status, [...SLOT_HOLDING_RUN_STATUSES]),
      ),
    );
  const active = Number(rows[0]?.count ?? 0);

  return { atCap: active >= cap, active, cap };
}

/** Filter stable slot exclusions before the bounded C1/C3 window. */
export function queuedRunHasAvailableSlots(): SQL<boolean> {
  const holdingStatuses = sql.join(
    SLOT_HOLDING_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );

  return sql<boolean>`(
    ${runs.workspaceMode} IS DISTINCT FROM 'shared'
    OR ${runs.rootRunId} IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM runs sibling
      WHERE sibling.root_run_id = ${runs.rootRunId}
        AND sibling.workspace_mode = 'shared'
        AND sibling.id <> ${runs.id}
        AND sibling.status IN (${holdingStatuses})
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM runs parent
    WHERE parent.id = ${runs.parentRunId}
      AND parent.delegation_bounds->>'maxActiveChildren' IS NOT NULL
      AND (
        SELECT count(*) FROM runs child
        WHERE child.parent_run_id = parent.id
          AND child.id <> ${runs.id}
          AND child.status IN (${holdingStatuses})
      ) >= (parent.delegation_bounds->>'maxActiveChildren')::integer
  ) AND (${assignmentBudgetAllowsDispatchSql(sql`runs.id`)})`;
}

export function scratchPreCreateReadySql(runId: SQL): SQL {
  return sql`(${runs.runKind} <> 'scratch' OR EXISTS (
    SELECT 1 FROM scratch_runs sr
    WHERE sr.run_id = ${runId}
      AND sr.pre_create_stage = 'ready_for_create'
      AND (sr.pre_create_deadline_at IS NULL OR sr.pre_create_deadline_at > clock_timestamp())
  ))`;
}

/** Check immutable attachment and deadline before the bounded C1 window.
 * Authorization and the accepted profile are checked again during the claim. */
export function conversationReadySql(): SQL<boolean> {
  return sql<boolean>`(${runs.agentConversationId} IS NULL OR EXISTS (
    SELECT 1 FROM project_agent_conversation_turns t
    JOIN project_agent_conversations c ON c.id=t.conversation_id AND c.archived_at IS NULL
    JOIN projects p ON p.id=c.project_id AND p.archived_at IS NULL
    JOIN agent_project_links l ON l.id=c.agent_link_id AND l.project_id=c.project_id
      AND l.agent_id=c.source_agent_id AND l.enabled
    JOIN agents a ON a.id=l.agent_id AND a.enabled AND a.quarantined_at IS NULL
      AND a.kind='code_delivery'
    JOIN users u ON u.id=c.owner_user_id AND u.account_status='active' AND NOT u.must_change_password
    JOIN project_members m ON m.project_id=c.project_id AND m.user_id=u.id
      AND m.role IN ${projectRolesForActions(["readBoard", "readRepoFiles", "launchRun"])}
    WHERE t.run_id=${runs.id} AND c.id=${runs.agentConversationId}
      AND c.project_id=${runs.projectId} AND c.source_agent_id=${runs.agentId}
      AND c.agent_link_id=${runs.agentLinkId} AND t.disposition='queued'
      AND t.stop_requested_at IS NULL AND t.queue_deadline_at > clock_timestamp()
  ))`;
}

export function pendingContinuationAvailable(db: HostDb, pool: SchedulerPool) {
  return and(
    eq(runs.status, "Pending"),
    workspacePreparationReadySql(sql`runs.id`),
    scratchPreCreateReadySql(sql`runs.id`),
    pool === "agent" ? conversationReadySql() : undefined,
    sql`(${runs.taskLaunchIntentId} IS NULL OR EXISTS (SELECT 1 FROM task_launch_intents continuation WHERE continuation.id=${runs.taskLaunchIntentId} AND continuation.dispatch_committed_at IS NOT NULL))`,
    inArray(runs.runKind, POOL_RUN_KINDS[pool]),
    queuedRunHasAvailableSlots(),
    runAttachmentCapacityAvailableSql(),
    queuedWaitHostIsReady(db),
  );
}

export function pendingContinuationOrder() {
  return [
    sql`${priorityWeightSql(tasks.priority)} desc`,
    asc(queuedRunFifo),
    asc(runs.id),
  ] as const;
}

// ADR-175: the resume handle a queued promotion should carry.
export async function resumeHandleForQueuedRun(
  tx: HostDb,
  runId: string,
): Promise<string | null> {
  const rows = await tx
    .select({
      currentStepId: runs.currentStepId,
      resumeTargetStepId: runs.resumeTargetStepId,
      resumeStartedAt: runs.resumeStartedAt,
      flowId: runs.flowId,
      flowRevisionId: runs.flowRevisionId,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const row = rows[0];
  const target = row?.currentStepId ?? row?.resumeTargetStepId ?? null;

  if (!row || !row.resumeStartedAt || !target)
    return (await loadActiveRunSession(tx, runId))?.acpSessionId ?? null;

  const { sessionName } = await resolveNodeRecoverInfo(tx, {
    flowRevisionId: row.flowRevisionId,
    flowId: row.flowId,
    stepId: target,
  });

  return resolveNodeResumeSessionId(tx, {
    runId,
    nodeId: target,
    sessionName,
  });
}

/** Version/lease churn is not progress if the same accepted request remains immediately eligible. */
export async function taskLaunchPromotionOutcome(
  db: HostDb,
  intentId: string,
): Promise<{ promotedRunId: string | null; taskLaunchProgress: boolean }> {
  const [current] = await db
    .select({
      runId: taskLaunchIntents.runId,
      progressed: sql<boolean>`coalesce(
        ${taskLaunchIntents.dispatchCommittedAt} IS NOT NULL
        OR ${taskLaunchIntents.state} NOT IN ('queued','preparing','run_bound')
        OR ${taskLaunchIntents.state} IN ('queued','run_bound') AND ${taskLaunchIntents.dueAt}>clock_timestamp()
        OR ${taskLaunchIntents.state}='preparing' AND ${taskLaunchIntents.leaseExpiresAt}>clock_timestamp()
        OR NOT ${boundAgentDispatchEligibleSql()}, false)`,
    })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, intentId));

  return {
    promotedRunId: current?.runId ?? null,
    taskLaunchProgress: !current || current.progressed,
  };
}

export async function assertPromotedHostCapacity(
  tx: HostDb,
  runId: string,
): Promise<void> {
  const reason = await reserveRunHostCapacity(tx, runId);

  if (reason)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected execution host cannot reserve a slot",
      {
        details: { reason, runId },
      },
    );
}

export type HostSlot = Readonly<{
  hostId: string;
  occupied: number;
  total: number;
}>;

// Undefined means no new debit (legacy execution or an already reserved slot).
// A required but unavailable host cannot contribute schedulable demand.
type HostPreview = HostSlot | undefined | "unavailable";

export type AcceptedPoolRow = {
  id: string;
  priority: TaskPriority | null;
  acceptedAt: Date;
  automaticDrain: boolean;
  attachmentId: string | null;
  ownsPreparation: boolean;
};

/**
 * Filter out queued and run_bound intents pinned to offline, retired, unready,
 * draining, pressured, or full hosts before LIMIT 100 so blocked hosts cannot
 * starve eligible peers (retaining intents/runs that already own a host slot).
 */
export function intentTargetHostCanRunSql(
  tx: HostDb,
  fullHosts: string[],
): SQL<boolean> {
  const targetHostId = sql`coalesce(
    CASE WHEN ${taskLaunchIntents.runId} IS NOT NULL THEN (
      SELECT latest.execution_host_id FROM execution_assignments latest
      WHERE latest.run_id = ${taskLaunchIntents.runId}
      ORDER BY latest.epoch DESC LIMIT 1
    ) END,
    ${taskLaunchIntents.preparationIdentity}->>'executionHostId',
    ${taskLaunchIntents.effectiveExecutionHostId},
    (SELECT request.policy_host_id FROM task_launch_requests request WHERE request.id = ${taskLaunchIntents.id})
  )`;

  return sql<boolean>`(
    ${taskLaunchIntents.state} NOT IN ('queued', 'run_bound')
    OR NOT EXISTS (
      SELECT 1 FROM execution_hosts owner
      WHERE owner.id = ${targetHostId}
        AND (
          owner.retired_at IS NOT NULL
          OR (owner.kind <> 'outbound' AND owner.readiness IS DISTINCT FROM 'ready')
          OR (owner.kind = 'outbound' AND NOT ${hasActiveDeliveryLease(tx, sql`owner.id`)})
          OR (
            (
              owner.id = ANY(${sql.param(fullHosts)}::text[])
              OR EXISTS (
                SELECT 1 FROM execution_host_enrollments enrollment
                WHERE enrollment.host_id = owner.id
                  AND enrollment.drain_requested_at IS NOT NULL
              )
              OR EXISTS (
                SELECT 1 FROM execution_host_pressure pressure
                WHERE pressure.execution_host_id = owner.id
              )
            )
            AND NOT (
              (${taskLaunchIntents.runId} IS NOT NULL AND EXISTS (
                SELECT 1 FROM execution_assignments active_owner
                JOIN execution_host_slot_reservations slot
                  ON slot.assignment_id = active_owner.id
                WHERE active_owner.run_id = ${taskLaunchIntents.runId}
                  AND active_owner.state = 'active'
                  AND active_owner.execution_host_id = owner.id
              ))
              OR EXISTS (
                SELECT 1 FROM task_launch_host_reservations debit
                WHERE debit.intent_id = ${taskLaunchIntents.id}
                  AND debit.host_id = owner.id AND debit.state = 'provisional'
              )
            )
          )
        )
    )
  )`;
}

export function retainedOwnerCanRunSql(
  tx: HostDb,
  fullHosts: string[],
): SQL<boolean> {
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM execution_assignments retained
    JOIN execution_hosts owner ON owner.id = retained.execution_host_id
    WHERE retained.id = (
      SELECT latest.id FROM execution_assignments latest
      WHERE latest.run_id = ${runs.id} ORDER BY latest.epoch DESC LIMIT 1
    ) AND (
      owner.retired_at IS NOT NULL
      OR (owner.kind <> 'outbound' AND owner.readiness IS DISTINCT FROM 'ready')
      OR (owner.kind = 'outbound' AND NOT ${hasActiveDeliveryLease(tx, sql`owner.id`)})
      OR (
        (owner.id = ANY(${sql.param(fullHosts)}::text[]) OR EXISTS (
          SELECT 1 FROM execution_host_enrollments enrollment
          WHERE enrollment.host_id = owner.id AND enrollment.drain_requested_at IS NOT NULL
        ) OR EXISTS (
          SELECT 1 FROM execution_host_pressure pressure WHERE pressure.execution_host_id = owner.id
        ))
        AND NOT (retained.state = 'active' AND EXISTS (
          SELECT 1 FROM execution_host_slot_reservations slot WHERE slot.assignment_id = retained.id
        ))
      )
    )
  )`;
}

/** Keep ineligible project owners out of both bounded C3 reads and priority counts. */
export function resumeOwnerEnabledSql(): SQL<boolean> {
  return sql<boolean>`(
    ${runs.projectId} IS NULL OR (
      EXISTS (SELECT 1 FROM projects p WHERE p.id = ${runs.projectId} AND p.archived_at IS NULL)
      AND (${runs.runKind} <> 'agent' OR ${runs.companyId} IS NOT NULL OR EXISTS (
        SELECT 1 FROM agent_project_links l
        JOIN agents a ON a.id = l.agent_id
        WHERE l.project_id = ${runs.projectId}
          AND l.enabled IS TRUE
          AND a.enabled IS TRUE
          AND a.quarantined_at IS NULL
          AND (
            (l.id = ${runs.agentLinkId}) OR
            (${runs.agentLinkId} IS NULL AND l.agent_id = coalesce(${runs.sourceAgentId}, ${runs.agentId}))
          )
      ))
    )
  )`;
}

/** Apply the same bounded, pre-filtered fresh-task window at both admission gates. */
export async function freshTaskCandidates(tx: HostDb, pool: "flow" | "agent"): Promise<AdmissionCandidate[]> {
  const rows = await loadC2CandidateRows(tx, pool, { filterSchedulableCapacity: true, limit: 50 });
  return rows.map((candidate) => ({
    cls: "C2",
    priority: candidate.priority,
    fifoMs: candidate.createdAt.getTime(),
    ref: {
      taskId: candidate.taskId, projectId: candidate.projectId,
      attachmentId: candidate.assignedAgentLinkId, candidate,
    },
  }));
}

/** Preview the pinned agent's runner and placement without launching or reserving. */
async function previewFreshAgentHost(
  tx: HostDb, projectId: string, linkId: string,
): Promise<HostPreview> {
  const [target] = await tx.select({ project: projects, agentId: agentProjectLinks.agentId })
    .from(projects)
    .innerJoin(agentProjectLinks, eq(projects.id, agentProjectLinks.projectId))
    .where(and(eq(projects.id, projectId), eq(agentProjectLinks.id, linkId)));
  if (!target) return "unavailable";
  try {
    const placement = await previewLaunchPolicy(tx, target.project, {});
    const runtime = await resolveAgentLaunchRuntime({
      db: tx, agentId: target.agentId, projectId, placement: placement ?? undefined, trigger: { source: "manual" },
    });
    if (runtime.link.id !== linkId) return "unavailable";
    if (!placement) return undefined;
    return await previewAutomaticAgentTaskHost(tx, placement, {
      projectId, agentId: target.agentId, runnerId: runtime.resolution.runnerId,
      workspace: runtime.effective.parsed.workspace,
    }) ?? "unavailable";
  } catch (error) {
    if (!isMaisterError(error)) throw error;
    return "unavailable";
  }
}

/** Keep the bounded C1 window open to ordinary Runs even after exhausting the probe budget. */
function privateTurnPredicate(preflight: ConversationPreflightState) {
  const { allowPreflight, claims, excluded } = preflight;
  if (!allowPreflight && !claims.size) return isNull(runs.agentConversationId);
  const ids = allowPreflight ? [...excluded] : [...claims.keys()];
  const inSet = sql`${runs.id}=ANY(${sql.param(ids)}::text[])`;

  return allowPreflight
    ? sql`(${runs.agentConversationId} IS NULL OR NOT (${inSet}))`
    : sql`(${runs.agentConversationId} IS NULL OR ${inSet})`;
}

export function createPromotionCandidateReaders(args: {
  tx: HostDb;
  pool: "flow" | "agent";
  fullHosts: string[];
  reservedC2ByPool: Readonly<{ flow: number; agent: number }>;
  preflight?: ConversationPreflightState;
}) {
  const { tx, pool, fullHosts, reservedC2ByPool, preflight } = args;

  const retainedOwnerCanRun = retainedOwnerCanRunSql(tx, fullHosts);
  const runLinkId = sql<string | null>`CASE WHEN ${runs.runKind} = 'agent' AND ${runs.companyId} IS NULL
    THEN coalesce(${runs.agentLinkId}, (SELECT l.id FROM agent_project_links l
      WHERE l.project_id = ${runs.projectId} AND l.agent_id = coalesce(${runs.sourceAgentId}, ${runs.agentId}))) END`;
  // A Pending Run already holding its assignment debit needs no second host slot.
  const slotHostId = sql<string | null>`(
    SELECT CASE WHEN latest.state = 'active' AND EXISTS (
      SELECT 1 FROM execution_host_slot_reservations slot WHERE slot.assignment_id = latest.id
    ) THEN NULL ELSE latest.execution_host_id END
    FROM execution_assignments latest WHERE latest.run_id = ${runs.id}
    ORDER BY latest.epoch DESC LIMIT 1
  )`;

  async function readContinuations(
    targetPool: SchedulerPool,
    poolCap: number,
  ): Promise<AdmissionCandidate[]> {
    const c1rows = await tx
      .select({
        id: runs.id,
        attachmentId: runLinkId,
        ownsAttachmentDebit: ownsPendingAttachmentDebitSql(),
        slotHostId,
        runKind: runs.runKind,
        privateTurn: isNotNull(runs.agentConversationId).mapWith(Boolean),
        companyId: runs.companyId,
        workspaceMode: runs.workspaceMode,
        rootRunId: runs.rootRunId,
        parentRunId: runs.parentRunId,
        priority: tasks.priority,
        fifo: queuedRunFifo.mapWith(runs.startedAt),
        resumeStartedAt: runs.resumeStartedAt,
        projectId: runs.projectId,
        waitId: pendingWaitColumn("id").mapWith((v) =>
          typeof v === "string" ? v : null,
        ),
      })
      .from(runs)
      .leftJoin(tasks, eq(runs.taskId, tasks.id))
      .where(
        and(
          pendingContinuationAvailable(tx, targetPool),
          retainedOwnerCanRun,
          preflight && targetPool === "agent"
            ? privateTurnPredicate(preflight)
            : undefined,
        ),
      )
      .orderBy(...pendingContinuationOrder())
      .limit(Math.max(1, poolCap));

    const c3rows = await tx
      .select({
        id: runs.id,
        attachmentId: runLinkId,
        slotHostId,
        runKind: runs.runKind,
        companyId: runs.companyId,
        workspaceMode: runs.workspaceMode,
        rootRunId: runs.rootRunId,
        parentRunId: runs.parentRunId,
        priority: tasks.priority,
        resumeRequestedAt: runs.resumeRequestedAt,
      })
      .from(runs)
      .leftJoin(tasks, eq(runs.taskId, tasks.id))
      .where(
        and(
          eq(runs.status, "NeedsInputIdle"),
          isNull(runs.agentConversationId),
          sql`${runs.resumeRequestedAt} <= clock_timestamp()`,
          currentFlowQuestionResumeEligible(tx),
          resumeOwnerEnabledSql(),
          inArray(runs.runKind, POOL_RUN_KINDS[targetPool]),
          sql`(${tasks.id} IS NULL OR ${tasks.queuePaused} = false)`,
          queuedRunHasAvailableSlots(),
          runAttachmentCapacityAvailableSql(),
          assignedQuestionResumeAllowedSql(runs.id),
          retainedOwnerCanRun,
        ),
      )
      .orderBy(
        sql`${priorityWeightSql(tasks.priority)} desc`,
        asc(runs.resumeRequestedAt),
        asc(runs.id),
      )
      .limit(Math.max(1, poolCap));

    return [
      ...c1rows.map((r) => ({
        cls: "C1" as const,
        priority: r.priority as TaskPriority | null,
        fifoMs: r.fifo?.getTime() ?? 0,
        ref: {
          runId: r.id,
          attachmentId: r.attachmentId,
          ownsAttachmentDebit: r.ownsAttachmentDebit,
          slotHostId: r.slotHostId,
          runKind: r.runKind,
          privateTurn: r.privateTurn,
          companyId: r.companyId,
          workspaceMode: r.workspaceMode,
          rootRunId: r.rootRunId,
          parentRunId: r.parentRunId,
          resumeStartedAt: r.resumeStartedAt,
          waitId: r.waitId,
          projectId: r.projectId,
        },
      })),
      ...c3rows.map((r) => ({
        cls: "C3" as const,
        priority: r.priority as TaskPriority | null,
        fifoMs: r.resumeRequestedAt?.getTime() ?? 0,
        ref: {
          runId: r.id,
          attachmentId: r.attachmentId,
          slotHostId: r.slotHostId,
          runKind: r.runKind,
          companyId: r.companyId,
          workspaceMode: r.workspaceMode,
          rootRunId: r.rootRunId,
          parentRunId: r.parentRunId,
        },
      })),
    ];
  }

  const selfPreparation = sql`CASE WHEN ${taskLaunchIntents.state} IN ('preparing','run_bound') AND ${taskLaunchIntents.preparationIdentity} IS NOT NULL THEN 1 ELSE 0 END`;
  const pinnedHost = sql`coalesce(${taskLaunchIntents.effectiveExecutionHostId},
    (SELECT request.policy_host_id FROM task_launch_requests request WHERE request.id=${taskLaunchIntents.id}))`;
  const settledStatuses = sql.join(
    SETTLED_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  const fullPinOrder = sql`CASE WHEN ${taskLaunchIntents.preparationIdentity} IS NULL
    AND ${taskLaunchIntents.runId} IS NULL
    AND ${pinnedHost}=ANY(${sql.param(fullHosts)}::text[]) THEN 1 ELSE 0 END`;

  async function acceptedInPool(
    budget: Readonly<{ pool: "flow" | "agent"; live: number; cap: number }>,
  ): Promise<AcceptedPoolRow[]> {
    const poolReservedC2 = reservedC2ByPool[budget.pool];
    const defaultEdgeDrain = resolveEdgeDrain({});
    const autoReserveClause =
      budget.pool === "flow"
        ? sql`${budget.live + poolReservedC2}-${selfPreparation}<${budget.cap - resolveAutoReserve()}`
        : sql`TRUE`;
    const isAutoDrainIntent = automaticTaskLaunchDrainSql();
    const rows = await tx
      .select({
        id: taskLaunchIntents.id,
        priority: tasks.priority,
        acceptedAt: taskLaunchIntents.acceptedAt,
        automaticDrain: sql<boolean>`${isAutoDrainIntent}`,
        ownsPreparation: sql<boolean>`${selfPreparation}>0`,
        attachmentId: sql<string | null>`coalesce(
          ${taskLaunchIntents.agentLinkId}, ${taskLaunchIntents.executionWitness}->>'attachmentId',
          ${taskLaunchIntents.settingsSnapshot}->'agentSnapshot'->>'linkId',
          (SELECT l.id FROM agent_project_links l WHERE l.project_id = ${taskLaunchIntents.projectId}
            AND l.agent_id = ${taskLaunchIntents.settingsSnapshot}->>'agentId'))`,
      })
      .from(taskLaunchIntents)
      .innerJoin(tasks, eq(tasks.id, taskLaunchIntents.taskId))
      .innerJoin(projects, eq(projects.id, taskLaunchIntents.projectId))
      .where(
        sql`(
      ${taskLaunchIntents.state}='queued' AND ${taskLaunchIntents.dueAt}<=clock_timestamp()
      OR ${taskLaunchIntents.state}='preparing' AND ${taskLaunchIntents.leaseExpiresAt}<=clock_timestamp()
      OR ${taskLaunchIntents.state}='run_bound' AND ${taskLaunchIntents.dispatchCommittedAt} IS NULL AND ${taskLaunchIntents.dueAt}<=clock_timestamp()
    ) AND ${taskLaunchIntents.settingsSnapshot}->>'kind'=${budget.pool}
      AND NOT (${taskLaunchIntents.state}='run_bound' AND EXISTS (
        SELECT 1 FROM runs settled WHERE settled.id=${taskLaunchIntents.runId} AND settled.status IN (${settledStatuses})))
      AND ${boundAgentDispatchEligibleSql()}
      AND ${intentAttachmentCapacityAvailableSql()}
      AND ${intentTargetHostCanRunSql(tx, fullHosts)}
      AND (${selfPreparation}>0 OR (${budget.live + poolReservedC2}-${selfPreparation}<${budget.cap}
      AND (NOT ${isAutoDrainIntent} OR (
        coalesce((${projects.taskQueueSettings}->>'edgeDrain')::boolean, ${defaultEdgeDrain}) IS TRUE
        AND ${autoReserveClause}
        AND (${projects.taskQueueSettings}->>'maxInFlightAuto' IS NULL OR
          ${automaticProjectFootprintSql(sql`${taskLaunchIntents.projectId}`)}-${selfPreparation}<(${projects.taskQueueSettings}->>'maxInFlightAuto')::bigint)
      ))))`,
      )
      .orderBy(
        ...(fullHosts.length ? [fullPinOrder] : []),
        sql`${priorityWeightSql(tasks.priority)} desc`,
        sql`CASE WHEN ${isAutoDrainIntent} THEN 1 ELSE 0 END asc`,
        asc(taskLaunchIntents.acceptedAt),
        asc(taskLaunchIntents.id),
      )
      .limit(100);

    return rows.map((row) => ({
      id: row.id,
      priority: row.priority as TaskPriority | null,
      acceptedAt: row.acceptedAt,
      automaticDrain: Boolean(row.automaticDrain),
      ownsPreparation: row.ownsPreparation,
      attachmentId: row.attachmentId,
    }));
  }

  const acceptedCandidates = (rows: AcceptedPoolRow[]): AdmissionCandidate[] =>
    rows.map((row) => ({
      cls: row.automaticDrain ? "C2" : "C1",
      priority: row.priority,
      fifoMs: row.acceptedAt.getTime(),
      ref: { intentId: row.id, attachmentId: row.attachmentId },
    }));

  const hostSlots = new Map<string, HostSlot | undefined>();
  const freshAgentHosts = new Map<string, HostPreview>();

  async function previewHost(hostId: string): Promise<HostSlot | undefined> {
    if (!hostSlots.has(hostId))
      hostSlots.set(hostId, await previewRetainedHostSlot(tx, hostId));
    return hostSlots.get(hostId);
  }

  async function previewIntent(
    intent: typeof taskLaunchIntents.$inferSelect,
  ): Promise<HostPreview> {
    if (intent.preparationIdentity) {
      if (intent.state !== "queued") return undefined;
      const [released] = await tx.select({ hostId: taskLaunchHostReservations.hostId })
        .from(taskLaunchHostReservations)
        .where(and(eq(taskLaunchHostReservations.intentId, intent.id), eq(taskLaunchHostReservations.state, "released")));
      return released ? previewHost(released.hostId) : undefined;
    }
    const [request] = await tx
      .select()
      .from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.id, intent.id));

    if (!request?.policyKind || intent.runId || intent.state !== "queued") return undefined;
    try {
      return await previewFreshTaskLaunchHost(tx, intent, request) ?? "unavailable";
    } catch (error) {
      if (!isMaisterError(error)) throw error;

      return "unavailable";
    }
  }

  async function previewRetention(
    candidate: AdmissionCandidate,
  ): Promise<HostSlot | undefined> {
    const { slotHostId, companyId, runKind } = candidate.ref;

    if (
      !slotHostId ||
      companyId !== null ||
      (runKind !== "flow" && runKind !== "agent")
    )
      return undefined;
    return previewHost(slotHostId);
  }

  async function previewCandidateHost(candidate: AdmissionCandidate): Promise<HostPreview> {
    const { taskId, attachmentId, projectId } = candidate.ref;
    if (taskId && attachmentId && projectId) {
      if (!freshAgentHosts.has(attachmentId))
        freshAgentHosts.set(attachmentId, await previewFreshAgentHost(tx, projectId, attachmentId));
      return freshAgentHosts.get(attachmentId);
    }
    if (typeof candidate.ref.intentId !== "string") return previewRetention(candidate);
    const [intent] = await tx.select().from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, candidate.ref.intentId));
    return intent ? previewIntent(intent) : undefined;
  }

  const peerPool: "flow" | "agent" = pool === "flow" ? "agent" : "flow";

  async function readPeerHead() {
    const { cap: peerCap, fence: peerFence } = await effectivePoolCap(
      tx,
      peerPool,
    );

    if (peerFence) return undefined;
    const live = await countLiveRuns(tx, peerPool);

    if (live >= peerCap) return undefined;
    const candidates = orderAdmissions([
      ...acceptedCandidates(
        await acceptedInPool({ pool: peerPool, live, cap: peerCap }),
      ),
      ...(await readContinuations(peerPool, peerCap)),
    ]);

    for (const peer of candidates) {
      const host = await previewCandidateHost(peer);
      if (host && host !== "unavailable") return { peer, host };
    }

    return undefined;
  }

  let opposingHead: ReturnType<typeof readPeerHead> | undefined;

  async function yieldLastSlotToPeer(
    candidate: AdmissionCandidate,
    host: HostPreview,
  ): Promise<boolean | ConversationPreflight> {
    if (!host || host === "unavailable" || host.occupied + 1 !== host.total) return false;
    opposingHead ??= readPeerHead();
    const contender = await opposingHead;

    if (!contender || contender.host.hostId !== host.hostId) return false;
    if (!await peerOutranks(candidate, contender.peer, host)) return false;
    // Never give a private peer the last slot on queue presence alone. The
    // caller probes diagnostics outside the scheduler lock and reselects.
    const { privateTurn, runId } = contender.peer.ref;
    if (privateTurn && runId && !preflight?.claims.has(runId)) {
      return { kind: "preflight_conversation", runIds: [runId] };
    }
    return true;
  }

  async function peerOutranks(
    candidate: AdmissionCandidate,
    peer: AdmissionCandidate,
    host: HostSlot,
  ): Promise<boolean> {
    const delta =
      weightOf(candidate.priority) - weightOf(peer.priority);

    if (delta) return delta < 0;
    const rank = CLASS_RANK[candidate.cls] - CLASS_RANK[peer.cls];

    if (rank) return rank > 0;
    const result = await tx.execute(sql`
      SELECT awards.pool FROM (
        SELECT debit.pool, debit.reserved_at, debit.intent_id AS id
        FROM task_launch_host_reservations debit WHERE debit.host_id=${host.hostId}
        UNION ALL
        SELECT run.run_kind, debit.reserved_at, assignment.id
        FROM execution_host_slot_reservations debit
        JOIN execution_assignments assignment ON assignment.id=debit.assignment_id
        JOIN runs run ON run.id=assignment.run_id
        WHERE assignment.execution_host_id=${host.hostId} AND run.company_id IS NULL
          AND run.run_kind IN ('flow','agent')
          AND NOT EXISTS (SELECT 1 FROM task_launch_host_reservations first_debit WHERE first_debit.assignment_id=assignment.id)
      ) awards ORDER BY awards.reserved_at DESC, awards.id DESC LIMIT 1
    `);
    const lastRow = result.rows[0];
    const lastPool =
      lastRow && (lastRow.pool === "flow" || lastRow.pool === "agent")
        ? lastRow.pool
        : null;

    if (lastPool) return lastPool === pool;
    const fifo = candidate.fifoMs - peer.fifoMs;

    return (
      fifo > 0 ||
      (fifo === 0 &&
        String(candidate.ref.intentId ?? candidate.ref.runId).localeCompare(
          String(peer.ref.intentId ?? peer.ref.runId),
        ) > 0)
    );
  }

  return {
    readContinuations,
    acceptedInPool,
    acceptedCandidates,
    previewHost,
    previewCandidateHost,
    previewIntent,
    previewRetention,
    yieldLastSlotToPeer,
  };
}
