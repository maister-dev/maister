import "server-only";

import type { Db as QualificationDb } from "@/lib/execution-host/db";
import type { Task } from "@/lib/db/schema";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { TaskPriority } from "@/lib/tasks/criticality";
import type { TaskSource } from "@/lib/tasks/external-source/model";

import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, notExists, sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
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
  type SocialActor,
} from "@/lib/social/activity";
import {
  validateVerdictRefs,
  type PromotionMode,
  type TaskVerdictPatch,
} from "@/lib/services/triage";
import { subscribe } from "@/lib/social/subscriptions";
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

export type CreateTaskInput = {
  title: string;
  prompt: string;
  // M34 (ADR-089): optional — a flowless task is a simple-intent task that
  // classifies as `unconfigured` until triage (or a human) fills the flow.
  flowId?: string | null;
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
): Promise<{ flowId: string | null; source: TaskSource | null }> {
  let flowId = input.flowId ?? null;
  const source =
    input.source === undefined ? null : requireTaskSource(input.source);

  // Resolve the body-controlled flowId against server state — accepts the
  // `flows.id` UUID or the project's `flows.flow_ref_id`, and it is the resolved
  // id that is stored below.
  if (flowId !== null) {
    const resolution = await resolveFlowRef(ctx.projectId, flowId, db);

    if (!resolution.ok) {
      throw new MaisterError("CONFIG", formatFlowRefError(resolution.detail));
    }

    flowId = resolution.flowId;
  }

  return { flowId, source };
}

async function writeTask(
  tx: Db,
  input: CreateTaskInput,
  ctx: CreateTaskContext,
  { flowId, source }: Awaited<ReturnType<typeof prepareTaskCreation>>,
): Promise<CreateTaskResult> {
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
      agentId: input.agentId ?? null,
      triggerEventId: input.triggerEventId ?? null,
      agentEventClaimId: claim?.id ?? null,
      createdByUserId: ctx.actorUserId ?? null,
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

  const actor = ctx.actor ?? actorForUserId(ctx.actorUserId);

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
  attemptNumber: number;
  createdByUserId: string | null;
  createdAt: Date;
};

async function taskToDTO(
  row: any,
  db: { select: any },
  qualification?: TaskQualificationSummary,
  prefetchedSources?: Map<string, TaskSource>,
): Promise<TaskDTO> {
  const sources = prefetchedSources ?? (await loadTaskSources(db, [row.id]));
  const summary =
    qualification ??
    (await getTaskQualificationSummaries(db as QualificationDb, [row.id])).get(
      row.id,
    );

  if (!summary)
    throw new MaisterError(
      "PRECONDITION",
      "Task qualification state is unavailable",
    );
  const keyRows = await (db as any)
    .select({ taskKey: projects.taskKey })
    .from(projects)
    .where(eq(projects.id, row.projectId));
  // Derive the latest run for this task (most recent by startedAt).
  const runRows = await (db as any)
    .select({ id: runs.id })
    .from(runs)
    // co-filter by projectId (defence-in-depth: a run can only belong to its
    // task's project, but never derive a cross-project run id from a task DTO).
    .where(and(eq(runs.taskId, row.id), eq(runs.projectId, row.projectId)))
    .orderBy(desc(runs.startedAt))
    .limit(1);

  return {
    qualification: summary,
    source: sources.get(row.id) ?? null,
    id: row.id,
    number: row.number,
    taskKey: keyRows[0]?.taskKey ?? "",
    title: row.title,
    prompt: row.prompt,
    revision: row.revision,
    status: row.status,
    stage: row.stage,
    flowId: row.flowId ?? null,
    triageStatus: row.triageStatus ?? null,
    triageFlagOrigin: row.triageFlagOrigin ?? null,
    runnerId: row.runnerId ?? null,
    baseBranch: row.baseBranch ?? null,
    targetBranch: row.targetBranch ?? null,
    promotionMode: row.promotionMode ?? null,
    latestRunId: runRows[0]?.id ?? null,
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

  return taskToDTO(rows[0], _db);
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
  const summaries = await getTaskQualificationSummaries(
    _db,
    rows.map((row: { id: string }) => row.id),
  );

  const sources = await loadTaskSources(
    _db,
    rows.map((row: { id: string }) => row.id),
  );

  return Promise.all(
    rows.map((r: any) => taskToDTO(r, _db, summaries.get(r.id), sources)),
  );
}

export type UpdateTaskInput = {
  expectedRevision?: number;
  title?: string;
  prompt?: string;
  flowId?: string | null;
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

function updateColumns(input: UpdateTaskInput): Record<string, unknown> {
  const patch: Record<string, unknown> = { updatedAt: new Date() };

  if (input.title !== undefined) patch.title = input.title;
  if (input.prompt !== undefined) patch.prompt = input.prompt;
  if (input.flowId !== undefined) patch.flowId = input.flowId;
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

function verdictPatch(input: UpdateTaskInput): TaskVerdictPatch {
  const patch: TaskVerdictPatch = {};

  if (input.flowId !== undefined) patch.flowId = input.flowId;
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

    // ADR-121 (INV-10): the pause valve works while a task is InFlight (to dequeue
    // a resume / stop an auto-relaunch); config fields stay Backlog-gated. Terminal
    // tasks accept neither.
    if (
      task.status !== "Backlog" &&
      !launches.queuedEditable &&
      hasBacklogGatedField(input)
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

    if (Object.keys(patch).length === 1) {
      throw new MaisterError("CONFIG", "at least one task field is required");
    }

    const resolvedVerdict = await validateVerdictRefs(
      projectId,
      verdictPatch(input),
      tx,
    );

    // `patch` was built before validation, so the resolved id has to be applied
    // onto it explicitly — otherwise a flowId given as a ref is written verbatim.
    if (resolvedVerdict.flowId !== undefined) {
      patch.flowId = resolvedVerdict.flowId;
    }

    patch.revision = sql`${tasks.revision} + 1`;

    await tx
      .update(tasks)
      .set(patch)
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));

    await holdChangedTaskLaunches(tx, projectId, taskId, launches);

    const updatedRows = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));

    log.debug(
      { taskId, from: task.revision, to: updatedRows[0].revision },
      "task revision advanced",
    );

    return taskToDTO(updatedRows[0], tx);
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
      ),
    )
    .returning({ id: tasks.id })) as { id: string }[];

  const abandonedIds = rows.map((row) => row.id);

  await cancelClarificationsForAbandonedTasks(db, abandonedIds);

  return abandonedIds;
}
