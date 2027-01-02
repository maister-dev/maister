import "server-only";

import type { Db as QualificationDb } from "@/lib/execution-host/db";
import type { Task } from "@/lib/db/schema";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { TaskPriority } from "@/lib/tasks/criticality";
import type { TaskSource } from "@/lib/tasks/external-source/model";
import type {
  ExecutionTarget,
  TaskTargetSource,
} from "@/lib/tasks/execution-witness-types";

import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, notExists, sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  lockAgentEventClaim,
  linkEventTask,
  type EventSource,
} from "@/lib/agents/event-claims";
import * as schemaModule from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError } from "@/lib/errors";
import {
  formatFlowRefError,
  resolveFlowRef,
} from "@/lib/flows/resolve-flow-ref";
import {
  actorForUserId,
  recordTaskActivity,
  recordTaskTargetActivity,
  type SocialActor,
} from "@/lib/social/activity";
import {
  validateVerdictRefs,
  type PromotionMode,
  type TaskVerdictPatch,
} from "@/lib/services/triage";
import { subscribe } from "@/lib/social/subscriptions";
import {
  assertAttachmentEligibleForTaskAssignment,
  explicitTaskTargetChange,
  parseTaskExecutionTargetInput,
  taskExecutionTargetFromColumns,
} from "@/lib/tasks/execution-target";
import { isRetryBacklogTask } from "@/lib/tasks/execution-target-schema";
import { getLatestPrimaryRunsByTaskIds } from "@/lib/tasks/primary-execution";
import {
  lockTaskLaunchesForEdit,
  holdChangedTaskLaunches,
} from "@/lib/tasks/launch-edit";
import { applyQueueWriteFields } from "@/lib/tasks/queue-fields";
import { cancelClarificationsForAbandonedTasks } from "@/lib/tasks/clarification-requests";
import {
  insertTaskSourceInTx,
  loadTaskSources,
  requireTaskSource,
} from "@/lib/tasks/external-source/service";
import {
  getTaskQualificationSummaries,
  type TaskQualificationSummary,
} from "@/lib/tasks/qualification-queries";

// FIXME(any): dual drizzle-orm peer-dep variants (matches app/api/projects/[slug]/tasks/route.ts).
const { projects, runs, tasks } = schemaModule as unknown as Record<
  string,
  any
>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "service-tasks",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Session identity carries write authority. Other callers own separate token or workflow grants. */
async function requireTaskSessionGrant(
  tx: QualificationDb,
  projectId: string,
  sessionUserId: string,
  action: "createTask" | "editTask",
): Promise<void> {
  const allowed = await lockProjectWriteGrant(tx, projectId, sessionUserId, [action]);

  if (!allowed) {
    log.warn({ projectId, action }, "[FIX:task-grant] rejected changed session authority");
    throw new MaisterError("UNAUTHORIZED", "Project access denied");
  }
  log.debug({ projectId, action }, "[FIX:task-grant] locked session authority");
}

export type CreateTaskInput = {
  title: string;
  prompt: string;
  // M34 (ADR-089): optional — a flowless task is a simple-intent task that
  // classifies as `unconfigured` until triage (or a human) fills the flow.
  flowId?: string | null;
  // ADR-255: explicit mutually exclusive execution target selector.
  executionTarget?: ExecutionTarget;
  // ADR-248. Only a server-created carrier can have a scoped event claim.
  agentTrigger?: EventSource["trigger"];
  agentId?: string | null;
  triggerEventId?: number | null;
  // ADR-206: optional structured external source, bound in the create tx.
  // Raw input — validated at the service seam (CONFIG on invalid).
  source?: unknown;
};

export type CreateTaskContext = {
  projectId: string;
  sessionUserId?: string;
  actorUserId?: string | null;
  librarianOperationId?: string;
  // ADR-156: the run that authored this task, when one did. Without it
  // `domain_events.run_id` is NULL for agent-authored `task.created` and the
  // agent-chain-depth walk has nothing to resolve, so the cap never binds on
  // the loop `tasks:create` opens.
  producedByRunId?: string | null;
  // ADR-156: the authoring actor when it is NOT a user. `actorUserId` alone
  // cannot express an agent — it degrades to `{type:"system"}` — which made
  // every agent-created task emit `task.created` with `actor_type='system'`.
  // That silently disarmed BOTH the chain-depth walk (which keys on
  // `actor_type='agent'`) and the trigger self-exclusion, leaving the loop
  // `tasks:create` opens unbounded. Pass the token-derived actor here.
  actor?: SocialActor;
};

type CreateTaskResult = {
  taskId: string;
  number: number;
  taskKey: string;
  // A replay reuses the original scoped carrier and emits no activity.
  deduped: boolean;
  // ADR-206: the normalized binding created with the task, or null.
  source: TaskSource | null;
};

async function prepareTaskCreation(
  input: CreateTaskInput,
  ctx: CreateTaskContext,
  db: Db,
): Promise<{
  flowId: string | null;
  assignedAgentLinkId: string | null;
  targetRevision: number;
  targetSource: TaskTargetSource;
  recordTargetActivity: boolean;
  viaLegacyFlowId: boolean;
  source: TaskSource | null;
}> {
  const source =
    input.source === undefined ? null : requireTaskSource(input.source);
  const parsedTarget = parseTaskExecutionTargetInput({
    executionTarget: input.executionTarget,
    flowId: input.flowId,
  });

  if (parsedTarget.kind === "omitted") {
    return {
      flowId: null,
      assignedAgentLinkId: null,
      targetRevision: 0,
      targetSource: "legacy",
      recordTargetActivity: false,
      viaLegacyFlowId: false,
      source,
    };
  }

  if (parsedTarget.target.kind === "unassigned") {
    return {
      flowId: null,
      assignedAgentLinkId: null,
      targetRevision: parsedTarget.viaLegacyFlowId ? 0 : 1,
      targetSource: parsedTarget.viaLegacyFlowId ? "legacy" : "explicit",
      recordTargetActivity: !parsedTarget.viaLegacyFlowId,
      viaLegacyFlowId: parsedTarget.viaLegacyFlowId,
      source,
    };
  }

  if (parsedTarget.target.kind === "flow") {
    // Resolve the body-controlled flowId against server state — accepts the
    // `flows.id` UUID or the project's `flows.flow_ref_id`, and it is the
    // resolved id that is stored below.
    const resolution = await resolveFlowRef(
      ctx.projectId,
      parsedTarget.target.flowId,
      db,
    );

    if (!resolution.ok) {
      throw new MaisterError("CONFIG", formatFlowRefError(resolution.detail));
    }

    return {
      flowId: resolution.flowId,
      assignedAgentLinkId: null,
      targetRevision: 1,
      targetSource: "explicit",
      recordTargetActivity: true,
      viaLegacyFlowId: parsedTarget.viaLegacyFlowId,
      source,
    };
  }

  return {
    flowId: null,
    assignedAgentLinkId: parsedTarget.target.attachmentId,
    targetRevision: 1,
    targetSource: "explicit",
    recordTargetActivity: true,
    viaLegacyFlowId: false,
    source,
  };
}

async function writeTask(
  tx: Db,
  input: CreateTaskInput,
  ctx: CreateTaskContext,
  prepared: Awaited<ReturnType<typeof prepareTaskCreation>>,
): Promise<CreateTaskResult> {
  const {
    flowId,
    assignedAgentLinkId,
    targetRevision,
    targetSource,
    recordTargetActivity,
    viaLegacyFlowId,
    source,
  } = prepared;
  const taskId = randomUUID();
  const claim =
    input.agentId && input.agentTrigger
      ? await lockAgentEventClaim(tx, {
          projectId: ctx.projectId,
          agentId: input.agentId,
          trigger: input.agentTrigger,
        })
      : null;

  if ((claim?.externalEventId ?? null) !== (input.triggerEventId ?? null))
    throw new MaisterError("CONFLICT", "Missing or inconsistent carrier event");
  if (claim?.taskId) {
    const [original] = await tx
      .select({ number: tasks.number, taskKey: projects.taskKey })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(
        and(
          eq(tasks.id, claim.taskId),
          eq(tasks.agentEventClaimId, claim.id),
          eq(tasks.projectId, ctx.projectId),
        ),
      );

    if (!original)
      throw new MaisterError(
        "CONFLICT",
        "Original event carrier is unavailable",
      );

    return {
      taskId: claim.taskId,
      number: original.number,
      taskKey: original.taskKey,
      deduped: true,
      source: null,
    };
  }

  // ADR-078 D1: number allocation and native effects share the caller's
  // transaction. NO KEY UPDATE serializes allocation without a lock upgrade
  // for concurrent writers holding a project FK reference.
  // Lock `projects` BEFORE `agent_project_links` (canonical lock order) so
  // concurrent `detachAgent`/`updateAgentLink` cannot deadlock.
  const locked = await tx
    .select({ nextTaskNumber: projects.nextTaskNumber })
    .from(projects)
    .where(eq(projects.id, ctx.projectId))
    .for("no key update");

  if (locked.length === 0) {
    throw new MaisterError(
      "PRECONDITION",
      `project ${ctx.projectId} not found`,
    );
  }

  // Acquire the allocation lock first to avoid upgrading two shared project locks.
  if (ctx.sessionUserId !== undefined)
    await requireTaskSessionGrant(tx, ctx.projectId, ctx.sessionUserId, "createTask");
  const authorUserId = ctx.sessionUserId ?? ctx.actorUserId;

  if (assignedAgentLinkId !== null) {
    await assertAttachmentEligibleForTaskAssignment(tx, {
      projectId: ctx.projectId,
      linkId: assignedAgentLinkId,
      requireOptIn: true,
      lockLinkShare: true,
    });
  }

  // Read MAX after acquiring the lock, on a fresh READ COMMITTED snapshot.
  // Never lower the high-water mark, including after tasks are deleted.
  const allocated = await tx
    .update(projects)
    .set({
      nextTaskNumber: sql`GREATEST(${projects.nextTaskNumber}, COALESCE(
        (SELECT MAX(${tasks.number}) + 1 FROM ${tasks}
         WHERE ${tasks.projectId} = ${ctx.projectId}), 1
      )) + 1`,
    })
    .where(eq(projects.id, ctx.projectId))
    .returning({
      allocated: projects.nextTaskNumber,
      taskKey: projects.taskKey,
    });

  const allocatedNumber = (allocated[0].allocated as number) - 1;

  if (allocatedNumber > locked[0].nextTaskNumber) {
    log.warn(
      {
        projectId: ctx.projectId,
        previousNextTaskNumber: locked[0].nextTaskNumber,
        allocated: allocatedNumber,
      },
      "[FIX] allocating task above lagging project counter",
    );
  }

  log.debug(
    { projectId: ctx.projectId, allocated: allocatedNumber },
    "task number allocated",
  );

  // Target only the scoped carrier index so unrelated conflicts stay visible.
  const inserted = await tx
    .insert(tasks)
    .values({
      id: taskId,
      projectId: ctx.projectId,
      number: allocatedNumber,
      title: input.title,
      prompt: input.prompt,
      flowId,
      assignedAgentLinkId,
      targetRevision,
      targetSource,
      agentId: input.agentId ?? null,
      triggerEventId: input.triggerEventId ?? null,
      agentEventClaimId: claim?.id ?? null,
      createdByUserId: authorUserId ?? null,
      revision: ctx.librarianOperationId ? 1 : 0,
      statementRevision: ctx.librarianOperationId ? 1 : null,
      launchIntent: ctx.librarianOperationId ? "none" : null,
      createdViaOperationId: ctx.librarianOperationId ?? null,
      status: "Backlog",
      stage: "Backlog",
      // ADR-119 allocates the first run by atomically incrementing this
      // high-water mark. A newly created task has no attempts yet, so it
      // must start at zero regardless of the legacy database default.
      attemptNumber: 0,
    })
    .onConflictDoNothing({
      target: tasks.agentEventClaimId,
      where: sql`${tasks.agentEventClaimId} IS NOT NULL`,
    })
    .returning({ id: tasks.id })
    .catch((error: unknown) => {
      const pg = pgErrorOf(error);

      if (pg?.code !== "23505") throw error;

      const details = {
        projectId: ctx.projectId,
        number: allocatedNumber,
        constraint: pg.constraint,
        sqlState: pg.code,
      };

      log.error(details, "[FIX] task insert violated a unique constraint");
      throw new MaisterError(
        "CONFLICT",
        `task insert violates unique constraint ${pg.constraint} for project ${ctx.projectId}, number ${allocatedNumber}`,
        { cause: error, details },
      );
    });

  if (inserted.length === 0) {
    if (input.agentId == null || input.triggerEventId == null || !claim) {
      throw new MaisterError(
        "CONFLICT",
        "task trigger claim conflict without agent/trigger context",
        { details: { projectId: ctx.projectId, number: allocatedNumber } },
      );
    }
    // Verify every scope dimension before returning an existing carrier.
    const existing = await tx
      .select({ id: tasks.id, number: tasks.number })
      .from(tasks)
      .where(
        and(
          eq(tasks.agentId, input.agentId),
          eq(tasks.triggerEventId, input.triggerEventId),
          eq(tasks.projectId, ctx.projectId),
          eq(tasks.agentEventClaimId, claim.id),
        ),
      );

    if (!existing[0]) {
      throw new MaisterError(
        "CONFLICT",
        `task insert conflicted but no claim row found for agent ${input.agentId} / trigger ${input.triggerEventId}`,
      );
    }

    return {
      taskId: existing[0].id as string,
      number: existing[0].number as number,
      taskKey: allocated[0].taskKey as string,
      deduped: true,
      source: null,
    };
  }

  const actor = ctx.actor ?? actorForUserId(authorUserId);

  if (source) {
    await insertTaskSourceInTx(tx, {
      projectId: ctx.projectId,
      taskId,
      source,
      origin: "import",
      actor,
    });
  }

  if (claim) await linkEventTask(tx, claim.id, taskId);
  await recordTaskActivity(tx, {
    taskId,
    projectId: ctx.projectId,
    actor,
    eventKind: "task_created",
    payload: {},
  });

  if (recordTargetActivity) {
    await recordTaskTargetActivity(tx, {
      taskId,
      projectId: ctx.projectId,
      actor,
      payload: {
        previousTarget: { kind: "unassigned" },
        nextTarget: taskExecutionTargetFromColumns({
          flowId,
          assignedAgentLinkId,
        }),
        previousTargetRevision: 0,
        nextTargetRevision: targetRevision,
        targetSource,
        viaLegacyFlowId,
      },
    });
  }

  await emitDomainEvent({
    db: tx,
    kind: "task.created",
    projectId: ctx.projectId,
    taskId,
    runId: ctx.producedByRunId ?? null,
    actor,
    payload: {
      taskKey: `${allocated[0].taskKey as string}-${allocatedNumber}`,
      title: input.title,
    },
  });

  if (actor.type === "user") {
    await subscribe(tx, {
      taskId,
      subscriber: { type: "user", id: actor.id },
      reason: "creator",
    });
  }

  return {
    taskId,
    number: allocatedNumber,
    taskKey: allocated[0].taskKey as string,
    deduped: false,
    source,
  };
}

/** The caller owns commit, rollback and the final operation log. */
export async function createTaskInTransaction(
  input: CreateTaskInput,
  ctx: CreateTaskContext,
  tx: QualificationDb,
): Promise<CreateTaskResult> {
  const prepared = await prepareTaskCreation(input, ctx, tx);
  return writeTask(tx, input, ctx, prepared);
}

export async function createTask(
  input: CreateTaskInput,
  ctx: CreateTaskContext,
  db?: Db,
): Promise<CreateTaskResult> {
  const _db = db ?? getDb();
  const prepared = await prepareTaskCreation(input, ctx, _db);
  const created: CreateTaskResult = await _db.transaction((tx: Db) =>
    writeTask(tx, input, ctx, prepared),
  );

  log.info(
    {
      projectId: ctx.projectId,
      taskId: created.taskId,
      flowId: prepared.flowId,
      taskKey: created.taskKey,
      number: created.number,
      deduped: created.deduped,
    },
    created.deduped ? "task trigger redelivery deduped" : "task created",
  );

  return created;
}

export type TaskDTO = {
  qualification: TaskQualificationSummary;
  // ADR-206: structured external source binding, or null.
  source: TaskSource | null;
  id: string;
  number: number;
  taskKey: string;
  title: string;
  prompt: string;
  revision: number;
  status: Task["status"];
  // Persisted pre-launch spec phase, not the derived board/work position.
  // It intentionally may remain Backlog after status becomes Done.
  stage: Task["stage"];
  flowId: string | null;
  executionTarget: ExecutionTarget;
  targetRevision: number;
  targetSource: TaskTargetSource;
  // M34 launch-verdict fields (ADR-089): triage stamps them, the board's
  // launch popover edits them pre-launch. ADR-112: `flagged` marks a confirmed
  // duplicate / triage-rejected intake (held — non-launchable until resolved).
  triageStatus: "triaged" | "flagged" | null;
  triageFlagOrigin?: Task["triageFlagOrigin"];
  runnerId: string | null;
  baseBranch: string | null;
  targetBranch: string | null;
  promotionMode: "local_merge" | "pull_request" | null;
  latestRunId: string | null;
  latestPrimaryRunId: string | null;
  attemptNumber: number;
  createdByUserId: string | null;
  createdAt: Date;
};

function projectTask(
  row: Task,
  summary: TaskQualificationSummary,
  source: TaskSource | null,
  taskKey: string,
  latestRunId: string | null,
  latestPrimaryRunId: string | null,
): TaskDTO {
  return {
    qualification: summary,
    source,
    id: row.id,
    number: row.number,
    taskKey,
    title: row.title,
    prompt: row.prompt,
    revision: row.revision,
    status: row.status,
    stage: row.stage,
    flowId: row.flowId ?? null,
    executionTarget: taskExecutionTargetFromColumns({
      flowId: row.flowId ?? null,
      assignedAgentLinkId: row.assignedAgentLinkId ?? null,
    }),
    targetRevision: Number(row.targetRevision ?? 0),
    targetSource: (row.targetSource ?? "legacy") as TaskTargetSource,
    triageStatus: row.triageStatus ?? null,
    triageFlagOrigin: row.triageFlagOrigin ?? null,
    runnerId: row.runnerId ?? null,
    baseBranch: row.baseBranch ?? null,
    targetBranch: row.targetBranch ?? null,
    promotionMode: row.promotionMode ?? null,
    latestRunId,
    latestPrimaryRunId,
    attemptNumber: row.attemptNumber,
    createdByUserId: row.createdByUserId ?? null,
    createdAt: row.createdAt,
  };
}

export async function getTaskDTO(
  taskId: string,
  projectId: string,
  db?: Db,
): Promise<TaskDTO | null> {
  const _db = (db ?? getDb()) as unknown as { select: any };
  const rows = await (_db as any)
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));

  if (rows.length === 0) return null;

  return (await projectTaskRows(_db as QualificationDb, rows))[0];
}

export async function listTaskDTOs(
  projectId: string,
  db?: Db,
): Promise<TaskDTO[]> {
  const _db = (db ?? getDb()) as unknown as { select: any };
  const rows = await (_db as any)
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .orderBy(desc(tasks.createdAt));

  return projectTaskRows(_db as QualificationDb, rows);
}

export async function projectTaskRows(
  _db: QualificationDb,
  rows: Task[],
): Promise<TaskDTO[]> {
  if (!rows.length) return [];
  const ids = rows.map((row) => row.id);
  const projectIds = [...new Set(rows.map((row) => row.projectId))];
  const { projects: projectTable, runs: runTable } = schemaModule;
  const [summaries, sources, keys, latest, primary] = await Promise.all([
    getTaskQualificationSummaries(_db, ids),
    loadTaskSources(_db, ids),
    _db.select({ id: projectTable.id, key: projectTable.taskKey })
      .from(projectTable).where(inArray(projectTable.id, projectIds)),
    _db.selectDistinctOn([runTable.taskId], {
      id: runTable.id, projectId: runTable.projectId, taskId: runTable.taskId,
    }).from(runTable)
      .where(and(inArray(runTable.taskId, ids), inArray(runTable.projectId, projectIds)))
      .orderBy(runTable.taskId, desc(runTable.startedAt), desc(runTable.id)),
    getLatestPrimaryRunsByTaskIds(ids, _db),
  ]);
  const latestByTask = new Map(latest.map((run) => [run.taskId, run]));
  const keyByProject = new Map(keys.map(({ id, key }) => [id, key]));

  return rows.map((row) => {
    const summary = summaries.get(row.id);
    const taskKey = keyByProject.get(row.projectId);
    const run = latestByTask.get(row.id);
    const owner = primary.get(row.id);

    if (!summary || !taskKey) {
      throw new MaisterError("PRECONDITION", "Task project or qualification state is unavailable");
    }

    return projectTask(
      row, summary, sources.get(row.id) ?? null, taskKey,
      run?.projectId === row.projectId ? run.id : null,
      owner?.projectId === row.projectId ? owner.id : null,
    );
  });
}

export type UpdateTaskInput = {
  expectedRevision?: number;
  expectedTargetRevision?: number;
  title?: string;
  prompt?: string;
  flowId?: string | null;
  executionTarget?: ExecutionTarget;
  /**
   * Legacy PUT routes send `flowId: null` as a default field when omitting
   * `executionTarget`. Set true so legacy PUT never silently clears an assigned agent.
   */
  legacyPutPreserveAgent?: boolean;
  sessionUserId?: string;
  actorUserId?: string | null;
  actor?: SocialActor;
  runnerId?: string | null;
  baseBranch?: string | null;
  targetBranch?: string | null;
  promotionMode?: PromotionMode | null;
  executionPolicy?: ExecutionPolicy | null;
  // ADR-121: priority + advisory confidence are Backlog-gated (config) fields;
  // queuePaused is the status-agnostic pause valve (allowed while InFlight too).
  priority?: TaskPriority | null;
  triageConfidence?: number | null;
  queuePaused?: boolean;
};

// ADR-121: the Backlog-gated config fields. `queuePaused` is deliberately NOT
// here — the pause valve must work while a task is InFlight (to stop an
// auto-relaunch / dequeue a resume), so it bypasses the Backlog gate (INV-10).
const BACKLOG_GATED_FIELDS = [
  "title",
  "prompt",
  "flowId",
  "executionTarget",
  "runnerId",
  "baseBranch",
  "targetBranch",
  "promotionMode",
  "executionPolicy",
  "priority",
  "triageConfidence",
] as const;

const NON_TARGET_BACKLOG_FIELDS = [
  "title",
  "prompt",
  "runnerId",
  "baseBranch",
  "targetBranch",
  "promotionMode",
  "executionPolicy",
  "priority",
  "triageConfidence",
] as const;

function hasBacklogGatedField(input: UpdateTaskInput): boolean {
  return BACKLOG_GATED_FIELDS.some((f) => input[f] !== undefined);
}

function hasNonTargetBacklogField(input: UpdateTaskInput): boolean {
  return NON_TARGET_BACKLOG_FIELDS.some((f) => input[f] !== undefined);
}

function updateColumns(input: UpdateTaskInput): Record<string, unknown> {
  const patch: Record<string, unknown> = { updatedAt: new Date() };

  if (input.title !== undefined) patch.title = input.title;
  if (input.prompt !== undefined) patch.prompt = input.prompt;
  if (input.runnerId !== undefined) patch.runnerId = input.runnerId;
  if (input.baseBranch !== undefined) patch.baseBranch = input.baseBranch;
  if (input.targetBranch !== undefined) patch.targetBranch = input.targetBranch;
  if (input.promotionMode !== undefined) {
    patch.promotionMode = input.promotionMode;
  }
  if (input.executionPolicy !== undefined) {
    patch.executionPolicy = input.executionPolicy;
  }
  if (input.queuePaused !== undefined) patch.queuePaused = input.queuePaused;

  applyQueueWriteFields(input, patch);

  return patch;
}

function verdictPatch(
  input: UpdateTaskInput,
  flowIdOverride?: string | null,
): TaskVerdictPatch {
  const patch: TaskVerdictPatch = {};

  if (flowIdOverride !== undefined) patch.flowId = flowIdOverride;
  if (input.runnerId !== undefined) patch.runnerId = input.runnerId;
  if (input.baseBranch !== undefined) patch.baseBranch = input.baseBranch;
  if (input.targetBranch !== undefined) patch.targetBranch = input.targetBranch;
  if (input.promotionMode !== undefined) {
    patch.promotionMode = input.promotionMode;
  }

  return patch;
}

export async function updateTask(
  taskId: string,
  projectId: string,
  input: UpdateTaskInput,
  db?: Db,
): Promise<TaskDTO> {
  const _db = db ?? getDb();

  return _db.transaction(async (tx: Db) => {
    const launches = await lockTaskLaunchesForEdit(tx, projectId, taskId);
    const rows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)))
      .for("update");

    if (rows.length === 0) {
      throw new MaisterError("PRECONDITION", `task not found: ${taskId}`);
    }

    if (input.sessionUserId !== undefined)
      await requireTaskSessionGrant(tx, projectId, input.sessionUserId, "editTask");
    const task = rows[0];

    if (
      input.expectedRevision !== undefined &&
      task.revision !== input.expectedRevision
    ) {
      log.warn(
        {
          taskId,
          expectedRevision: input.expectedRevision,
          actualRevision: task.revision,
        },
        "task revision is stale",
      );
      throw new MaisterError(
        "CONFLICT",
        "task has changed; reload before updating",
        {
          details: { reason: "stale_revision", actualRevision: task.revision },
        },
      );
    }

    const currentTargetRevision = Number(task.targetRevision ?? 0);

    if (
      input.expectedTargetRevision !== undefined &&
      currentTargetRevision !== input.expectedTargetRevision
    ) {
      log.warn(
        {
          taskId,
          projectId,
          expectedTargetRevision: input.expectedTargetRevision,
          actualTargetRevision: currentTargetRevision,
        },
        "task execution target revision is stale",
      );
      throw new MaisterError(
        "CONFLICT",
        "Task execution target has changed; reload before updating",
        {
          details: {
            reason: "assignment_changed",
            actualTargetRevision: currentTargetRevision,
          },
        },
      );
    }

    // Legacy PUT sends `flowId: null` without `executionTarget`; preserve an
    // existing assigned agent rather than silently clearing it.
    const preserveAgentOnLegacyPut =
      input.legacyPutPreserveAgent === true &&
      input.executionTarget === undefined &&
      input.flowId === null &&
      task.assignedAgentLinkId !== null;

    const parsedTarget = preserveAgentOnLegacyPut
      ? ({ kind: "omitted" } as const)
      : parseTaskExecutionTargetInput({
          executionTarget: input.executionTarget,
          flowId: input.flowId,
          runnerId: input.runnerId,
        });

    const currentTarget = taskExecutionTargetFromColumns({
      flowId: task.flowId ?? null,
      assignedAgentLinkId: task.assignedAgentLinkId ?? null,
    });

    // Reject setting a Flow runnerId on a task that already targets an agent
    // when the target itself is not being switched away from the agent.
    const effectiveTargetKind =
      parsedTarget.kind === "set" ? parsedTarget.target.kind : currentTarget.kind;

    if (effectiveTargetKind === "agent" && input.runnerId != null) {
      throw new MaisterError(
        "CONFIG",
        "Flow runner fields cannot be set when targeting a project agent",
        { details: { reason: "execution_target_runner_forbidden" } },
      );
    }

    const displayedBacklogAfterFailure =
      !launches.hasActivePrimaryOwner &&
      isRetryBacklogTask(task.status, launches.latestPrimaryStatus);

    const requestedTargetChange = parsedTarget.kind === "set";

    if (requestedTargetChange) {
      if (task.status === "Done" || task.status === "Abandoned") {
        throw new MaisterError(
          "PRECONDITION",
          `task is terminal (got ${task.status}); cannot change execution target`,
        );
      }
      if (launches.hasActivePrimaryOwner) {
        log.warn(
          { taskId, projectId, status: task.status },
          "task execution target edit refused while primary owner active",
        );
        throw new MaisterError(
          "CONFLICT",
          "Resolve or cancel the active primary Run before changing the execution target",
          { details: { reason: "primary_owner_active" } },
        );
      }
      if (
        task.status !== "Backlog" &&
        !launches.queuedEditable &&
        !displayedBacklogAfterFailure
      ) {
        throw new MaisterError(
          "PRECONDITION",
          `task is not in Backlog (got ${task.status})`,
        );
      }
    }

    // ADR-121 (INV-10): the pause valve works while a task is InFlight (to dequeue
    // a resume / stop an auto-relaunch); config fields stay Backlog-gated. Terminal
    // tasks accept neither.
    if (
      task.status !== "Backlog" &&
      !launches.queuedEditable &&
      hasBacklogGatedField(input) &&
      !(
        displayedBacklogAfterFailure &&
        requestedTargetChange &&
        !hasNonTargetBacklogField(input)
      )
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `task is not in Backlog (got ${task.status})`,
      );
    }

    if (
      input.queuePaused !== undefined &&
      task.status !== "Backlog" &&
      task.status !== "InFlight"
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `task is terminal (got ${task.status}); cannot change pause`,
      );
    }

    const patch = updateColumns(input);
    let nextFlowId: string | null = task.flowId ?? null;
    let nextAssignedAgentLinkId: string | null =
      task.assignedAgentLinkId ?? null;
    let flowIdToValidate: string | null | undefined;
    let targetChanged = false;
    let viaLegacyFlowId = false;

    if (parsedTarget.kind === "set") {
      viaLegacyFlowId = parsedTarget.viaLegacyFlowId;
      if (parsedTarget.target.kind === "unassigned") {
        nextFlowId = null;
        nextAssignedAgentLinkId = null;
        patch.flowId = null;
        patch.assignedAgentLinkId = null;
        targetChanged =
          task.flowId !== null ||
          task.assignedAgentLinkId !== null ||
          (!viaLegacyFlowId && task.targetSource !== "explicit");
      } else if (parsedTarget.target.kind === "flow") {
        flowIdToValidate = parsedTarget.target.flowId;
        nextAssignedAgentLinkId = null;
        patch.assignedAgentLinkId = null;
      } else {
        await assertAttachmentEligibleForTaskAssignment(tx, {
          projectId,
          linkId: parsedTarget.target.attachmentId,
          requireOptIn: true,
          lockLinkShare: true,
        });
        nextFlowId = null;
        nextAssignedAgentLinkId = parsedTarget.target.attachmentId;
        patch.flowId = null;
        patch.assignedAgentLinkId = parsedTarget.target.attachmentId;
        // Switching to an agent target discards incompatible Flow runner defaults
        // while preserving compatible branch/delivery/priority/manual-hold fields.
        patch.runnerId = null;
        targetChanged =
          task.flowId !== null ||
          task.assignedAgentLinkId !== parsedTarget.target.attachmentId ||
          task.targetSource !== "explicit";
      }
    }

    if (
      Object.keys(patch).length === 1 &&
      !requestedTargetChange &&
      !preserveAgentOnLegacyPut
    ) {
      throw new MaisterError("CONFIG", "at least one task field is required");
    }

    const resolvedVerdict = await validateVerdictRefs(
      projectId,
      verdictPatch(input, flowIdToValidate),
      tx,
    );

    // `patch` was built before validation, so the resolved id has to be applied
    // onto it explicitly — otherwise a flowId given as a ref is written verbatim.
    if (resolvedVerdict.flowId !== undefined) {
      nextFlowId = resolvedVerdict.flowId;
      patch.flowId = resolvedVerdict.flowId;
      targetChanged =
        task.flowId !== resolvedVerdict.flowId ||
        task.assignedAgentLinkId !== null ||
        (!viaLegacyFlowId && task.targetSource !== "explicit");
    }

    await tx
      .update(tasks)
      .set({
        ...patch,
        // Any accepted task edit ends the active consent. Only the separate
        // qualifier clarification writer can carry it across an input revision.
        reassignmentConsent: null,
        ...(targetChanged
          ? explicitTaskTargetChange(task, currentTargetRevision + 1)
          : {}),
        revision: sql`${tasks.revision} + 1`,
      })
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));

    if (targetChanged) {
      const nextTarget = taskExecutionTargetFromColumns({
        flowId: nextFlowId,
        assignedAgentLinkId: nextAssignedAgentLinkId,
      });
      const actor = input.actor ?? actorForUserId(input.sessionUserId ?? input.actorUserId);

      await recordTaskTargetActivity(tx, {
        taskId,
        projectId,
        actor,
        payload: {
          previousTarget: currentTarget,
          nextTarget,
          previousTargetRevision: currentTargetRevision,
          nextTargetRevision: currentTargetRevision + 1,
          targetSource: "explicit",
          viaLegacyFlowId,
        },
      });
      log.info(
        {
          projectId,
          taskId,
          previousTargetKind: currentTarget.kind,
          nextTargetKind: nextTarget.kind,
          previousTargetRevision: currentTargetRevision,
          nextTargetRevision: currentTargetRevision + 1,
        },
        "task execution target updated",
      );
    }

    await holdChangedTaskLaunches(tx, projectId, taskId, launches, {
      targetChanged,
      inputChanged: input.title !== undefined || input.prompt !== undefined,
      settingsChanged:
        targetChanged ||
        input.runnerId !== undefined ||
        input.baseBranch !== undefined ||
        input.targetBranch !== undefined ||
        input.promotionMode !== undefined ||
        input.executionPolicy !== undefined ||
        input.queuePaused !== undefined,
    });

    const updatedRows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));

    log.debug(
      {
        taskId, from: task.revision, to: updatedRows[0].revision,
        retiredConsent: task.reassignmentConsent != null,
      },
      "[FIX:task-consent] task revision advanced",
    );

    return (await projectTaskRows(tx, [updatedRows[0]]))[0];
  });
}

/**
 * Abandon tasks that never launched — the ONE terminal exit for a task that
 * automation created and can no longer use (an orchestrator cascade's
 * un-launched as-plan children, a delegation whose launch failed after its
 * carrier task committed).
 *
 * The "no run" guard is part of the UPDATE, not a prior SELECT: `runs.task_id`
 * cascades on delete and a run inserted between a check and a write must keep
 * its task. Never a hard delete — `domain_events.task_id` cascades too, and the
 * `task.created` fact must survive its task's failure.
 *
 * Returns the ids actually abandoned.
 */
export async function abandonUnlaunchedTasks(
  db: Db,
  taskIds: string[],
  at: Date,
): Promise<string[]> {
  if (taskIds.length === 0) return [];

  const rows = (await db
    .update(tasks)
    .set({ status: "Abandoned", updatedAt: at })
    .where(
      and(
        inArray(tasks.id, taskIds),
        notExists(db.select().from(runs).where(eq(runs.taskId, tasks.id))),
        notExists(
          db
            .select()
            .from(schemaModule.taskLaunchIntents)
            .where(
              and(
                eq(schemaModule.taskLaunchIntents.taskId, tasks.id),
                inArray(schemaModule.taskLaunchIntents.state, [
                  "queued",
                  "preparing",
                  "run_bound",
                  "held",
                ]),
              ),
            ),
        ),
        notExists(
          db
            .select()
            .from(schemaModule.taskLaunchRequests)
            .where(
              and(
                eq(schemaModule.taskLaunchRequests.taskId, tasks.id),
                eq(schemaModule.taskLaunchRequests.policyVersion, 2),
                inArray(schemaModule.taskLaunchRequests.state, [
                  "pending_source",
                  "held",
                ]),
              ),
            ),
        ),
      ),
    )
    .returning({ id: tasks.id })) as { id: string }[];

  const abandonedIds = rows.map((row) => row.id);

  await cancelClarificationsForAbandonedTasks(db, abandonedIds);

  return abandonedIds;
}
