import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { LaunchRunContext, LaunchRunInput } from "@/lib/services/runs";
import type {
  ScheduledLaunchReservation,
  ScheduledLaunchRequest,
  ScheduledLaunchState,
} from "@/lib/scheduled-launches/types";
import type * as schema from "@/lib/db/schema";

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  loadScheduledTaskLaunchScope,
  scheduledTaskLaunchSource,
} from "./launch-authority";

import { getDb } from "@/lib/db/client";
import {
  projects,
  runs,
  scheduledTaskLaunchAttempts,
  scheduledTaskLaunchEvents,
  scheduledTaskLaunches,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { pgErrorOf } from "@/lib/db/pg-error";
import { worktreesRoot } from "@/lib/instance-config";
import { storedDeliveryPolicySchema } from "@/lib/runs/delivery-policy";
import { executionPolicySchema } from "@/lib/runs/execution-policy";
import { resolveScheduledLaunchTime } from "@/lib/scheduled-launches/time";
import {
  acceptServerTaskLaunch,
  requiresVersionedTaskLaunchPlacement,
  serverTaskLaunchRequest,
} from "@/lib/tasks/launch-intent";
import { acceptVersionedScheduledTaskLaunch, findVersionedScheduledTaskLaunch } from "@/lib/tasks/launch-v2";
import { scheduleLaunchReason } from "@/lib/tasks/launch-reason";
import { findServerTaskLaunch } from "@/lib/tasks/launch-server-source";
import { dispatchTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { prepareTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import { applyPackageVersionChoices } from "@/lib/local-packages/versions";

const scheduledLaunchRequestSchema = z
  .object({
    flowId: z.string().min(1).max(255).optional(),
    runnerId: z.string().min(1).max(255).optional(),
    baseBranch: z.string().min(1).max(255).optional(),
    baseCommit: z.string().min(7).max(255).optional(),
    targetBranch: z.string().min(1).max(255).optional(),
    deliveryPolicy: storedDeliveryPolicySchema.optional(),
    executionPolicy: executionPolicySchema.optional(),
    packageVersions: z
      .record(
        z.string(),
        z.enum(["keep", "adopt", "cut_and_adopt", "try_once"]),
      )
      .optional(),
    brainContext: z.boolean().nullable().optional(),
    autoPromote: z.boolean().optional(),
  })
  .strict();

export const SCHEDULED_LAUNCH_CLAIM_LEASE_MS = 5 * 60_000;
export const SCHEDULED_LAUNCH_CLAIM_HEARTBEAT_MS = 60_000;

const log = pino({
  name: "scheduled-launch-service",
  level: process.env.LOG_LEVEL ?? "info",
});

const stateTransitions: Readonly<
  Record<ScheduledLaunchState, readonly ScheduledLaunchState[]>
> = {
  Scheduled: ["Scheduled", "Dispatching", "Cancelled"],
  Dispatching: ["RetryWaiting", "Launched", "Failed"],
  RetryWaiting: ["Scheduled", "Dispatching", "Cancelled"],
  Launched: [],
  Failed: [],
  Cancelled: [],
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`);

    return `{${entries.join(",")}}`;
  }

  return JSON.stringify(value);
}

function sortPackageVersions(
  packageVersions: ScheduledLaunchRequest["packageVersions"],
): ScheduledLaunchRequest["packageVersions"] {
  if (!packageVersions) return undefined;

  return Object.fromEntries(
    Object.entries(packageVersions).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
}

export function normalizeScheduledLaunchRequest(
  input: unknown,
): ScheduledLaunchRequest {
  const parsed = scheduledLaunchRequestSchema.safeParse(input);

  if (!parsed.success) {
    throw new MaisterError("CONFIG", "scheduled launch request is invalid");
  }

  return {
    ...parsed.data,
    ...(parsed.data.packageVersions
      ? { packageVersions: sortPackageVersions(parsed.data.packageVersions) }
      : {}),
  };
}

export function hashScheduledLaunchRequest(
  request: ScheduledLaunchRequest,
): string {
  return createHash("sha256").update(stableJson(request)).digest("hex");
}

export function hashScheduledLaunchCreateRequest(input: {
  taskId: string;
  scheduledLocalTime: string;
  timezone: string;
  disambiguation?: "earlier" | "later";
  launchRequest: ScheduledLaunchRequest;
}): string {
  return createHash("sha256")
    .update(
      stableJson({
        taskId: input.taskId,
        scheduledLocalTime: input.scheduledLocalTime,
        timezone: input.timezone,
        disambiguation: input.disambiguation ?? null,
        launchRequest: input.launchRequest,
      }),
    )
    .digest("hex");
}

export function assertScheduledLaunchTransition(
  from: ScheduledLaunchState,
  to: ScheduledLaunchState,
): void {
  if (stateTransitions[from].includes(to)) return;

  throw new MaisterError(
    "PRECONDITION",
    `scheduled launch cannot transition from ${from} to ${to}`,
  );
}

type ScheduledLaunchDb = NodePgDatabase<typeof schema>;

type ClaimSource = "tick" | "run_now";

type ClaimableScheduledLaunchRow = {
  attemptCount: number;
  claimFence: number | null;
  id: string;
  maxAttempts: number;
  projectArchivedAt: Date | string | null;
  projectBranchPrefix: string;
  projectSlug: string;
  projectTaskKey: string;
  requestHash: string;
  revision: number;
  scheduledForAt: Date | string;
  taskAssignedAgentLinkId: string | null;
  taskId: string | null;
};

function rowsOf<T>(result: { rows: unknown[] }): T[] {
  return result.rows as T[];
}

function parseScheduledTimestamp(value: Date | string): Date {
  const parsed = value instanceof Date ? value : new Date(value);

  if (!Number.isNaN(parsed.getTime())) return parsed;

  throw new MaisterError(
    "PRECONDITION",
    "scheduled launch contains an invalid timestamp",
  );
}

async function recordScheduledLaunchEvent(
  db: ScheduledLaunchDb,
  input: {
    scheduledLaunchId: string;
    kind: "claimed" | "failed";
    actorType: "system";
    actorId?: string;
    claimFence?: number;
    errorCode?: string;
    message?: string;
    now: Date;
  },
): Promise<void> {
  await db.insert(scheduledTaskLaunchEvents).values({
    id: randomUUID(),
    scheduledLaunchId: input.scheduledLaunchId,
    kind: input.kind,
    actorType: input.actorType,
    actorId: input.actorId ?? null,
    claimFence: input.claimFence ?? null,
    errorCode: input.errorCode ?? null,
    message: input.message ?? null,
    createdAt: input.now,
  });
}

function agentAssignedScheduleRefusal(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "Scheduled task launches are only supported for Flow-targeted tasks",
    { details: { reason: "assignment_changed" } },
  );
}

async function failUnavailableClaim(
  db: ScheduledLaunchDb,
  input: {
    scheduledLaunchId: string;
    errorCode: "PRECONDITION";
    eventErrorCode?: string;
    errorMessage?: string;
    now: Date;
  },
): Promise<void> {
  const message =
    input.errorMessage ?? "Scheduled target is no longer available";

  await db
    .update(scheduledTaskLaunches)
    .set({
      state: "Failed",
      nextAttemptAt: null,
      latestOutcome: "failed",
      errorCode: input.errorCode,
      errorMessage: message,
      updatedAt: input.now,
    })
    .where(eq(scheduledTaskLaunches.id, input.scheduledLaunchId));
  await recordScheduledLaunchEvent(db, {
    scheduledLaunchId: input.scheduledLaunchId,
    kind: "failed",
    actorType: "system",
    errorCode: input.eventErrorCode ?? input.errorCode,
    message,
    now: input.now,
  });
}

export async function createScheduledLaunch(input: {
  projectId: string;
  taskId: string;
  actorUserId: string;
  idempotencyKey: string;
  scheduledLocalTime: string;
  timezone: string;
  disambiguation?: "earlier" | "later";
  launchRequest: unknown;
  now?: Date;
  db?: ScheduledLaunchDb;
}): Promise<{
  replayed: boolean;
  intent: typeof scheduledTaskLaunches.$inferSelect;
}> {
  const db = input.db ?? (getDb() as ScheduledLaunchDb);
  const now = input.now ?? new Date();
  const request = normalizeScheduledLaunchRequest(input.launchRequest);
  const requestHash = hashScheduledLaunchCreateRequest({
    taskId: input.taskId,
    scheduledLocalTime: input.scheduledLocalTime,
    timezone: input.timezone,
    disambiguation: input.disambiguation,
    launchRequest: request,
  });
  const scheduledForAt = resolveScheduledLaunchTime({
    scheduledLocalTime: input.scheduledLocalTime,
    timezone: input.timezone,
    disambiguation: input.disambiguation,
  });

  if (input.idempotencyKey.length === 0 || input.idempotencyKey.length > 128) {
    throw new MaisterError(
      "CONFIG",
      "Idempotency-Key must be 1 to 128 characters",
    );
  }
  if (scheduledForAt.getTime() <= now.getTime()) {
    throw new MaisterError("CONFIG", "scheduled time must be in the future");
  }

  return db.transaction(async (tx) => {
    const taskRows = await tx
      .select({
        id: tasks.id,
        key: projects.taskKey,
        number: tasks.number,
        projectArchivedAt: projects.archivedAt,
        title: tasks.title,
        assignedAgentLinkId: tasks.assignedAgentLinkId,
      })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
      );
    const task = taskRows[0];

    if (!task || task.projectArchivedAt !== null) {
      throw new MaisterError(
        "PRECONDITION",
        "scheduled launch task is not available in an active project",
      );
    }
    if (task.assignedAgentLinkId !== null) {
      throw agentAssignedScheduleRefusal();
    }

    const [inserted] = await tx
      .insert(scheduledTaskLaunches)
      .values({
        id: randomUUID(),
        projectId: input.projectId,
        taskId: task.id,
        taskKey: task.key,
        taskNumber: task.number,
        taskTitle: task.title,
        createdByUserId: input.actorUserId,
        lastActorUserId: input.actorUserId,
        scheduledLocalTime: input.scheduledLocalTime,
        timezone: input.timezone,
        disambiguation: input.disambiguation ?? null,
        scheduledForAt,
        armedAt: now,
        launchRequest: request,
        requestHash,
        idempotencyKey: input.idempotencyKey,
        state: "Scheduled",
        revision: 1,
        nextAttemptAt: scheduledForAt,
        attemptCount: 0,
        maxAttempts: 3,
        latestOutcome: "created",
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted) {
      await tx.insert(scheduledTaskLaunchEvents).values({
        id: randomUUID(),
        scheduledLaunchId: inserted.id,
        kind: "created",
        actorType: "user",
        actorId: input.actorUserId,
        createdAt: now,
      });

      return { replayed: false, intent: inserted };
    }

    const existing = await tx
      .select()
      .from(scheduledTaskLaunches)
      .where(
        and(
          eq(scheduledTaskLaunches.projectId, input.projectId),
          eq(scheduledTaskLaunches.createdByUserId, input.actorUserId),
          eq(scheduledTaskLaunches.idempotencyKey, input.idempotencyKey),
        ),
      );
    const existingIntent = existing[0];

    if (!existingIntent) {
      throw new MaisterError("CONFLICT", "scheduled launch was not created");
    }
    if (existingIntent.requestHash !== requestHash) {
      throw new MaisterError(
        "CONFLICT",
        "Idempotency-Key was already used for a different scheduled launch",
      );
    }

    return { replayed: true, intent: existingIntent };
  });
}

export async function rearmScheduledLaunch(input: {
  projectId: string;
  scheduledLaunchId: string;
  actorUserId: string;
  expectedRevision: number;
  scheduledLocalTime: string;
  timezone: string;
  disambiguation?: "earlier" | "later";
  launchRequest: unknown;
  now?: Date;
  db?: ScheduledLaunchDb;
}): Promise<typeof scheduledTaskLaunches.$inferSelect> {
  const db = input.db ?? (getDb() as ScheduledLaunchDb);
  const now = input.now ?? new Date();
  const launchRequest = normalizeScheduledLaunchRequest(input.launchRequest);
  const scheduledForAt = resolveScheduledLaunchTime({
    scheduledLocalTime: input.scheduledLocalTime,
    timezone: input.timezone,
    disambiguation: input.disambiguation,
  });

  if (scheduledForAt.getTime() <= now.getTime()) {
    throw new MaisterError("CONFIG", "scheduled time must be in the future");
  }

  const currentRows = await db
    .select({ taskId: scheduledTaskLaunches.taskId })
    .from(scheduledTaskLaunches)
    .where(
      and(
        eq(scheduledTaskLaunches.id, input.scheduledLaunchId),
        eq(scheduledTaskLaunches.projectId, input.projectId),
      ),
    );
  const taskId = currentRows[0]?.taskId;

  if (!taskId) {
    throw new MaisterError(
      "PRECONDITION",
      "scheduled launch target is no longer available",
    );
  }
  const requestHash = hashScheduledLaunchCreateRequest({
    taskId,
    scheduledLocalTime: input.scheduledLocalTime,
    timezone: input.timezone,
    disambiguation: input.disambiguation,
    launchRequest,
  });

  return db.transaction(async (tx) => {
    const [task] = await tx
      .select({
        id: tasks.id,
        assignedAgentLinkId: tasks.assignedAgentLinkId,
        projectArchivedAt: projects.archivedAt,
      })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.id, taskId), eq(tasks.projectId, input.projectId)));

    if (!task || task.projectArchivedAt !== null) {
      throw new MaisterError(
        "PRECONDITION",
        "scheduled launch target is no longer available",
      );
    }
    if (task.assignedAgentLinkId !== null) {
      throw agentAssignedScheduleRefusal();
    }

    const updated = await tx
      .update(scheduledTaskLaunches)
      .set({
        scheduledLocalTime: input.scheduledLocalTime,
        timezone: input.timezone,
        disambiguation: input.disambiguation ?? null,
        scheduledForAt,
        armedAt: now,
        launchRequest,
        requestHash,
        state: "Scheduled",
        revision: sql`${scheduledTaskLaunches.revision} + 1`,
        nextAttemptAt: scheduledForAt,
        attemptCount: 0,
        claimId: null,
        claimFence: null,
        claimExpiresAt: null,
        claimOrigin: null,
        latestOutcome: "rearmed",
        errorCode: null,
        errorMessage: null,
        lateByMs: null,
        lastActorUserId: input.actorUserId,
        updatedAt: now,
      })
      .where(
        and(
          eq(scheduledTaskLaunches.id, input.scheduledLaunchId),
          eq(scheduledTaskLaunches.projectId, input.projectId),
          eq(scheduledTaskLaunches.revision, input.expectedRevision),
          sql`${scheduledTaskLaunches.state} IN ('Scheduled', 'RetryWaiting')`,
        ),
      )
      .returning();
    const intent = updated[0];

    if (!intent) {
      throw new MaisterError(
        "CONFLICT",
        "scheduled launch is no longer editable at this revision",
      );
    }

    await tx.insert(scheduledTaskLaunchEvents).values({
      id: randomUUID(),
      scheduledLaunchId: intent.id,
      kind: "edited_rearmed",
      actorType: "user",
      actorId: input.actorUserId,
      createdAt: now,
    });

    return intent;
  });
}

export async function cancelScheduledLaunch(input: {
  projectId: string;
  scheduledLaunchId: string;
  actorUserId: string;
  expectedRevision: number;
  now?: Date;
  db?: ScheduledLaunchDb;
}): Promise<typeof scheduledTaskLaunches.$inferSelect> {
  const db = input.db ?? (getDb() as ScheduledLaunchDb);
  const now = input.now ?? new Date();

  return db.transaction(async (tx) => {
    const updated = await tx
      .update(scheduledTaskLaunches)
      .set({
        state: "Cancelled",
        revision: sql`${scheduledTaskLaunches.revision} + 1`,
        nextAttemptAt: null,
        latestOutcome: "cancelled",
        lastActorUserId: input.actorUserId,
        updatedAt: now,
      })
      .where(
        and(
          eq(scheduledTaskLaunches.id, input.scheduledLaunchId),
          eq(scheduledTaskLaunches.projectId, input.projectId),
          eq(scheduledTaskLaunches.revision, input.expectedRevision),
          sql`${scheduledTaskLaunches.state} IN ('Scheduled', 'RetryWaiting')`,
        ),
      )
      .returning();
    const intent = updated[0];

    if (!intent) {
      throw new MaisterError(
        "CONFLICT",
        "scheduled launch is no longer cancellable at this revision",
      );
    }

    await tx.insert(scheduledTaskLaunchEvents).values({
      id: randomUUID(),
      scheduledLaunchId: intent.id,
      kind: "cancelled",
      actorType: "user",
      actorId: input.actorUserId,
      createdAt: now,
    });

    return intent;
  });
}

export async function claimScheduledLaunch(input: {
  scheduledLaunchId: string;
  projectId: string;
  source: ClaimSource;
  expectedRevision?: number;
  now?: Date;
  db?: ScheduledLaunchDb;
}): Promise<{
  claimId: string;
  claimFence: number;
  reservation: ScheduledLaunchReservation;
  scheduledForAt: Date;
}> {
  const db = input.db ?? (getDb() as ScheduledLaunchDb);
  const now = input.now ?? new Date();
  const claimId = randomUUID();

  type ClaimOutcome =
    | {
        kind: "claimed";
        value: {
          claimId: string;
          claimFence: number;
          reservation: ScheduledLaunchReservation;
          scheduledForAt: Date;
        };
      }
    | { kind: "failed"; error: MaisterError };

  const outcome = await db.transaction(async (tx): Promise<ClaimOutcome> => {
    const duePredicate =
      input.source === "tick" ? sql`l.next_attempt_at <= ${now}` : sql`true`;
    const revisionPredicate =
      input.expectedRevision === undefined
        ? sql`true`
        : sql`l.revision = ${input.expectedRevision}`;
    const result = await tx.execute<ClaimableScheduledLaunchRow>(sql`
      SELECT
        l.id,
        l.task_id AS "taskId",
        l.attempt_count AS "attemptCount",
        l.max_attempts AS "maxAttempts",
        l.claim_fence AS "claimFence",
        l.request_hash AS "requestHash",
        l.revision,
        l.scheduled_for_at AS "scheduledForAt",
        p.slug AS "projectSlug",
        p.branch_prefix AS "projectBranchPrefix",
        p.task_key AS "projectTaskKey",
        p.archived_at AS "projectArchivedAt",
        t.assigned_agent_link_id AS "taskAssignedAgentLinkId"
      FROM scheduled_task_launches l
      INNER JOIN projects p ON p.id = l.project_id
      LEFT JOIN tasks t ON t.id = l.task_id AND t.project_id = l.project_id
      WHERE l.id = ${input.scheduledLaunchId}
        AND l.project_id = ${input.projectId}
        AND l.state IN ('Scheduled', 'RetryWaiting')
        AND ${duePredicate}
        AND ${revisionPredicate}
      FOR UPDATE OF l SKIP LOCKED
    `);
    const launch = rowsOf<ClaimableScheduledLaunchRow>(result)[0];

    if (!launch) {
      throw new MaisterError(
        "CONFLICT",
        "scheduled launch is no longer claimable",
      );
    }
    if (launch.projectArchivedAt !== null || launch.taskId === null) {
      await failUnavailableClaim(tx, {
        scheduledLaunchId: launch.id,
        errorCode: "PRECONDITION",
        now,
      });

      return {
        kind: "failed",
        error: new MaisterError(
          "PRECONDITION",
          "scheduled launch target is no longer available",
        ),
      };
    }
    if (launch.taskAssignedAgentLinkId !== null) {
      await failUnavailableClaim(tx, {
        scheduledLaunchId: launch.id,
        errorCode: "PRECONDITION",
        eventErrorCode: "assignment_changed",
        errorMessage:
          "Scheduled task launch failed because the task is assigned to an agent",
        now,
      });

      return {
        kind: "failed",
        error: agentAssignedScheduleRefusal(),
      };
    }
    if (launch.attemptCount >= launch.maxAttempts) {
      await failUnavailableClaim(tx, {
        scheduledLaunchId: launch.id,
        errorCode: "PRECONDITION",
        now,
      });

      return {
        kind: "failed",
        error: new MaisterError(
          "PRECONDITION",
          "scheduled launch retry budget is exhausted",
        ),
      };
    }

    const reservations = await tx
      .select()
      .from(scheduledTaskLaunchAttempts)
      .where(
        and(
          eq(scheduledTaskLaunchAttempts.scheduledLaunchId, launch.id),
          eq(scheduledTaskLaunchAttempts.requestHash, launch.requestHash),
        ),
      );
    const previousReservation = reservations[0];
    const claimFence =
      Math.max(launch.claimFence ?? 0, previousReservation?.claimFence ?? 0) +
      1;
    const reservation = previousReservation
      ? {
          id: previousReservation.id,
          scheduledLaunchId: previousReservation.scheduledLaunchId,
          runId: previousReservation.runId,
          taskId: launch.taskId,
          taskAttemptNumber: previousReservation.taskAttemptNumber,
          branch: previousReservation.branch,
          worktreePath: previousReservation.worktreePath,
          requestHash: previousReservation.requestHash,
          claimFence,
        }
      : await allocateScheduledLaunchReservation({
          db: tx,
          scheduledLaunchId: launch.id,
          taskId: launch.taskId,
          projectSlug: launch.projectSlug,
          projectBranchPrefix: launch.projectBranchPrefix,
          requestHash: launch.requestHash,
          claimFence,
          now,
        });

    if (previousReservation) {
      await tx
        .update(scheduledTaskLaunchAttempts)
        .set({ state: "Reserved", claimFence, updatedAt: now })
        .where(eq(scheduledTaskLaunchAttempts.id, previousReservation.id));
    }

    await tx
      .update(scheduledTaskLaunches)
      .set({
        state: "Dispatching",
        nextAttemptAt: null,
        attemptCount: launch.attemptCount + 1,
        claimId,
        claimFence,
        claimExpiresAt: new Date(
          now.getTime() + SCHEDULED_LAUNCH_CLAIM_LEASE_MS,
        ),
        claimOrigin: input.source,
        latestOutcome: "claimed",
        errorCode: null,
        errorMessage: null,
        lastActorUserId: null,
        updatedAt: now,
      })
      .where(eq(scheduledTaskLaunches.id, launch.id));
    await recordScheduledLaunchEvent(tx, {
      scheduledLaunchId: launch.id,
      kind: "claimed",
      actorType: "system",
      claimFence,
      now,
    });

    return {
      kind: "claimed",
      value: {
        claimId,
        claimFence,
        reservation,
        scheduledForAt: parseScheduledTimestamp(launch.scheduledForAt),
      },
    };
  });

  if (outcome.kind === "failed") throw outcome.error;

  return outcome.value;
}

async function allocateScheduledLaunchReservation(input: {
  db: ScheduledLaunchDb;
  scheduledLaunchId: string;
  taskId: string;
  projectSlug: string;
  projectBranchPrefix: string;
  requestHash: string;
  claimFence: number;
  now: Date;
}): Promise<ScheduledLaunchReservation> {
  const allocated = await input.db
    .update(tasks)
    .set({ attemptNumber: sql`${tasks.attemptNumber} + 1` })
    .where(eq(tasks.id, input.taskId))
    .returning({ attemptNumber: tasks.attemptNumber });
  const taskAttemptNumber = allocated[0]?.attemptNumber;

  if (taskAttemptNumber === undefined) {
    throw new MaisterError(
      "PRECONDITION",
      "scheduled launch task no longer exists",
    );
  }

  const runId = randomUUID();
  const id = randomUUID();
  const reservation: ScheduledLaunchReservation = {
    id,
    scheduledLaunchId: input.scheduledLaunchId,
    runId,
    taskId: input.taskId,
    taskAttemptNumber,
    branch: `${input.projectBranchPrefix}task-${input.taskId}/attempt-${taskAttemptNumber}`,
    worktreePath: path.join(worktreesRoot(), input.projectSlug, runId),
    requestHash: input.requestHash,
    claimFence: input.claimFence,
  };

  await input.db.insert(scheduledTaskLaunchAttempts).values({
    ...reservation,
    state: "Reserved",
    createdAt: input.now,
    updatedAt: input.now,
  });

  return reservation;
}

type ScheduledLaunchRunner = (
  input: LaunchRunInput,
  ctx: LaunchRunContext,
  db?: ScheduledLaunchDb,
) => Promise<{ runId: string; status: string; queuePosition?: number }>;

function isRetryableScheduledLaunchError(error: unknown): boolean {
  return (
    error instanceof MaisterError &&
    (error.code === "EXECUTOR_UNAVAILABLE" || error.code === "SPAWN")
  );
}

function retryAt(attemptCount: number, now: Date): Date {
  // An armed intent has three total claims, so only the first two failures
  // schedule a later claim. The third failure is terminal.
  const delaysMs = [60_000, 5 * 60_000] as const;
  const delayMs = delaysMs[attemptCount - 1] ?? delaysMs.at(-1)!;

  return new Date(now.getTime() + delayMs);
}

async function assertScheduledClaimOwner(input: {
  db: ScheduledLaunchDb;
  scheduledLaunchId: string;
  claimId: string;
  claimFence: number;
}): Promise<void> {
  const result = await input.db.execute<{ id: string }>(sql`
    SELECT l.id
    FROM scheduled_task_launches l
    WHERE l.id = ${input.scheduledLaunchId}
      AND l.state = 'Dispatching'
      AND l.claim_id = ${input.claimId}
      AND l.claim_fence = ${input.claimFence}
    FOR UPDATE
  `);

  if (result.rows.length > 0) return;

  throw new MaisterError(
    "CONFLICT",
    "scheduled launch claim is no longer owned by this dispatcher",
  );
}

export async function renewScheduledLaunchClaim(input: {
  scheduledLaunchId: string;
  claimId: string;
  claimFence: number;
  now?: Date;
  db?: ScheduledLaunchDb;
}): Promise<boolean> {
  const db = input.db ?? (getDb() as ScheduledLaunchDb);
  const now = input.now ?? new Date();
  const renewed = await db
    .update(scheduledTaskLaunches)
    .set({
      claimExpiresAt: new Date(now.getTime() + SCHEDULED_LAUNCH_CLAIM_LEASE_MS),
      updatedAt: now,
    })
    .where(
      and(
        eq(scheduledTaskLaunches.id, input.scheduledLaunchId),
        eq(scheduledTaskLaunches.state, "Dispatching"),
        eq(scheduledTaskLaunches.claimId, input.claimId),
        eq(scheduledTaskLaunches.claimFence, input.claimFence),
      ),
    )
    .returning({ id: scheduledTaskLaunches.id });

  return renewed.length > 0;
}

function startScheduledLaunchClaimHeartbeat(input: {
  scheduledLaunchId: string;
  claimId: string;
  claimFence: number;
  db: ScheduledLaunchDb;
}): () => void {
  let stopped = false;
  let renewalInFlight = false;

  const renew = async (): Promise<void> => {
    if (stopped || renewalInFlight) return;

    renewalInFlight = true;
    try {
      const renewed = await renewScheduledLaunchClaim({
        ...input,
        now: new Date(),
      });

      if (!renewed && !stopped) {
        log.warn(
          {
            claimFence: input.claimFence,
            scheduledLaunchId: input.scheduledLaunchId,
          },
          "scheduled launch claim lease was no longer owned during renewal",
        );
      }
    } catch (error) {
      if (!stopped) {
        log.warn(
          {
            claimFence: input.claimFence,
            err: error,
            scheduledLaunchId: input.scheduledLaunchId,
          },
          "scheduled launch claim lease renewal failed",
        );
      }
    } finally {
      renewalInFlight = false;
    }
  };
  const timer = setInterval(() => {
    void renew();
  }, SCHEDULED_LAUNCH_CLAIM_HEARTBEAT_MS);

  timer.unref();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function loadClaimedLaunch(input: {
  db: ScheduledLaunchDb;
  projectId: string;
  scheduledLaunchId: string;
  claimId: string;
  claimFence: number;
}): Promise<{
  attemptCount: number;
  launchRequest: ScheduledLaunchRequest;
  maxAttempts: number;
  scheduledForAt: Date;
  taskId: string;
}> {
  const rows = await input.db
    .select({
      attemptCount: scheduledTaskLaunches.attemptCount,
      launchRequest: scheduledTaskLaunches.launchRequest,
      maxAttempts: scheduledTaskLaunches.maxAttempts,
      scheduledForAt: scheduledTaskLaunches.scheduledForAt,
      taskId: scheduledTaskLaunches.taskId,
    })
    .from(scheduledTaskLaunches)
    .where(
      and(
        eq(scheduledTaskLaunches.id, input.scheduledLaunchId),
        eq(scheduledTaskLaunches.projectId, input.projectId),
        eq(scheduledTaskLaunches.state, "Dispatching"),
        eq(scheduledTaskLaunches.claimId, input.claimId),
        eq(scheduledTaskLaunches.claimFence, input.claimFence),
      ),
    );
  const launch = rows[0];

  if (!launch || launch.taskId === null) {
    throw new MaisterError(
      "PRECONDITION",
      "scheduled launch target is no longer available",
    );
  }

  return {
    ...launch,
    taskId: launch.taskId,
  };
}

async function loadReservation(input: {
  db: ScheduledLaunchDb;
  reservationId: string;
  scheduledLaunchId: string;
  taskId: string;
  claimFence: number;
}): Promise<ScheduledLaunchReservation> {
  const rows = await input.db
    .select()
    .from(scheduledTaskLaunchAttempts)
    .where(
      and(
        eq(scheduledTaskLaunchAttempts.id, input.reservationId),
        eq(
          scheduledTaskLaunchAttempts.scheduledLaunchId,
          input.scheduledLaunchId,
        ),
      ),
    );
  const reservation = rows[0];

  if (!reservation) {
    throw new MaisterError(
      "PRECONDITION",
      "scheduled launch reservation is missing",
    );
  }

  return {
    id: reservation.id,
    scheduledLaunchId: reservation.scheduledLaunchId,
    runId: reservation.runId,
    taskId: input.taskId,
    taskAttemptNumber: reservation.taskAttemptNumber,
    branch: reservation.branch,
    worktreePath: reservation.worktreePath,
    requestHash: reservation.requestHash,
    claimFence: input.claimFence,
  };
}

async function findLinkedScheduledRunId(input: {
  db: ScheduledLaunchDb;
  scheduledLaunchId: string;
}): Promise<string | null> {
  const rows = await input.db
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.scheduledLaunchId, input.scheduledLaunchId));

  return rows[0]?.id ?? null;
}

async function finalizeScheduledLaunchRun(input: {
  db: ScheduledLaunchDb;
  scheduledLaunchId: string;
  reservationId: string;
  claimId: string;
  claimFence: number;
  runId: string;
  scheduledForAt: Date;
  now: Date;
}): Promise<void> {
  await input.db.transaction(async (tx) => {
    const updated = await tx
      .update(scheduledTaskLaunches)
      .set({
        state: "Launched",
        nextAttemptAt: null,
        claimId: null,
        claimFence: null,
        claimExpiresAt: null,
        claimOrigin: null,
        latestOutcome: "launched",
        errorCode: null,
        errorMessage: null,
        lateByMs: Math.max(
          0,
          input.now.getTime() - input.scheduledForAt.getTime(),
        ),
        updatedAt: input.now,
      })
      .where(
        and(
          eq(scheduledTaskLaunches.id, input.scheduledLaunchId),
          eq(scheduledTaskLaunches.state, "Dispatching"),
          eq(scheduledTaskLaunches.claimId, input.claimId),
          eq(scheduledTaskLaunches.claimFence, input.claimFence),
        ),
      )
      .returning({ id: scheduledTaskLaunches.id });

    if (updated.length === 0) {
      const current = await tx
        .select({ state: scheduledTaskLaunches.state })
        .from(scheduledTaskLaunches)
        .where(eq(scheduledTaskLaunches.id, input.scheduledLaunchId));

      if (current[0]?.state === "Launched") return;

      throw new MaisterError(
        "CONFLICT",
        "scheduled launch changed before its Run could be finalized",
      );
    }

    await tx
      .update(scheduledTaskLaunchAttempts)
      .set({ state: "RunLinked", updatedAt: input.now })
      .where(eq(scheduledTaskLaunchAttempts.id, input.reservationId));
    await tx.insert(scheduledTaskLaunchEvents).values({
      id: randomUUID(),
      scheduledLaunchId: input.scheduledLaunchId,
      kind: "launched",
      actorType: "system",
      claimFence: input.claimFence,
      metadata: { runId: input.runId },
      createdAt: input.now,
    });
  });
}

async function dispatchAcceptedScheduledLaunch(
  db: ScheduledLaunchDb,
  input: {
    projectId: string;
    claimId: string;
    claimFence: number;
    reservation: ScheduledLaunchReservation;
  },
  claimed: Awaited<ReturnType<typeof loadClaimedLaunch>>,
): Promise<{ runId: string; status: string } | null> {
  const scope = await loadScheduledTaskLaunchScope(
    db,
    input.reservation.scheduledLaunchId,
    input.reservation.id,
  );
  const key = input.reservation.id;
  let receipt = await findServerTaskLaunch(db, scope.snapshot, key);

  if (!receipt) {
    const versioned = await findVersionedScheduledTaskLaunch(db, scope.snapshot, key);
    if (versioned) {
      if (versioned.kind === "pendingSource") return null;
      if ("reason" in versioned) throw new MaisterError("PRECONDITION", "Scheduled launch requires attention", {
        details: { reason: versioned.reason },
      });
      // Promotion may have committed between the first intent and envelope reads.
      return null;
    }
    const source = await scheduledTaskLaunchSource(db, {
      scheduledLaunchId: input.reservation.scheduledLaunchId,
      reservationId: input.reservation.id,
      claimId: input.claimId,
      claimFence: input.claimFence,
    });
    const [project] = await db.select().from(projects).where(eq(projects.id, input.projectId));
    if (!project) throw new MaisterError("PRECONDITION", "Scheduled project is unavailable");
    const [taskTarget] = await db
      .select({ assignedAgentLinkId: tasks.assignedAgentLinkId })
      .from(tasks)
      .where(
        and(eq(tasks.id, claimed.taskId), eq(tasks.projectId, input.projectId)),
      );
    if (!taskTarget) {
      throw new MaisterError(
        "PRECONDITION",
        "scheduled launch target is no longer available",
      );
    }
    if (taskTarget.assignedAgentLinkId !== null) {
      throw agentAssignedScheduleRefusal();
    }
    const setupChoices = Object.fromEntries(
      Object.entries(claimed.launchRequest.packageVersions ?? {}).filter(
        ([, choice]) => choice === "adopt" || choice === "cut_and_adopt",
      ),
    );

    if (Object.keys(setupChoices).length) {
      await prepareTaskDeliveryAdmission(db, {
        projectId: input.projectId,
        taskId: claimed.taskId,
        baseBranch: claimed.launchRequest.baseBranch,
        baseCommit: claimed.launchRequest.baseCommit,
        targetBranch: claimed.launchRequest.targetBranch,
      });
      await assertScheduledClaimOwner({
        db,
        scheduledLaunchId: input.reservation.scheduledLaunchId,
        claimId: input.claimId,
        claimFence: input.claimFence,
      });
      // Shared setup effects are retained if later admission refuses; a completed cut is never rolled back.
      await applyPackageVersionChoices({
        projectId: project.id,
        projectSlug: project.slug,
        workspaceRoot: project.repoPath,
        choices: setupChoices,
        db,
      });
    }
    const packageVersions: Record<string, "keep" | "try_once"> = {};

    for (const [id, choice] of Object.entries(
      claimed.launchRequest.packageVersions ?? {},
    ))
      if (choice === "keep" || choice === "try_once")
        packageVersions[id] = choice;
    const selection = {
      ...claimed.launchRequest,
      taskId: claimed.taskId,
      packageVersions,
    };
    if (await requiresVersionedTaskLaunchPlacement(db, project)) {
      await acceptVersionedScheduledTaskLaunch(db, source, input.claimId, selection);
      return null;
    }
    const request = await serverTaskLaunchRequest(db, source, selection);

    receipt = await acceptServerTaskLaunch(db, source, request, key);
  }
  await dispatchTaskLaunchIntent(db, receipt.intentId);
  receipt = (await findServerTaskLaunch(db, scope.snapshot, key)) ?? receipt;
  if (!receipt.runId) {
    if (["held", "failed", "cancelled", "settled"].includes(receipt.state))
      throw new MaisterError(
        "PRECONDITION",
        "Scheduled launch requires attention",
        { details: { reason: receipt.reason ?? "launch_state_changed" } },
      );

    return null;
  }
  const [run] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, receipt.runId));

  if (!run) throw new MaisterError("CONFLICT", "Scheduled Run is unavailable");

  return { runId: receipt.runId, status: run.status };
}

export async function dispatchClaimedScheduledLaunch(input: {
  projectId: string;
  claimId: string;
  claimFence: number;
  reservation: ScheduledLaunchReservation;
  now?: Date;
  db?: ScheduledLaunchDb;
  launch?: ScheduledLaunchRunner;
}): Promise<{
  state: "Launched" | "RetryWaiting" | "Failed" | "Dispatching";
  runId?: string;
}> {
  const db = input.db ?? (getDb() as ScheduledLaunchDb);
  const now = input.now ?? new Date();
  const launch = input.launch;

  let claimed: Awaited<ReturnType<typeof loadClaimedLaunch>> | null = null;
  let scheduledReservation: ScheduledLaunchReservation | null = null;
  const stopClaimHeartbeat = startScheduledLaunchClaimHeartbeat({
    db,
    claimFence: input.claimFence,
    claimId: input.claimId,
    scheduledLaunchId: input.reservation.scheduledLaunchId,
  });

  try {
    claimed = await loadClaimedLaunch({
      db,
      projectId: input.projectId,
      scheduledLaunchId: input.reservation.scheduledLaunchId,
      claimId: input.claimId,
      claimFence: input.claimFence,
    });
    const reservation = await loadReservation({
      db,
      reservationId: input.reservation.id,
      scheduledLaunchId: input.reservation.scheduledLaunchId,
      taskId: claimed.taskId,
      claimFence: input.claimFence,
    });

    scheduledReservation = reservation;
    const existingRunId = await findLinkedScheduledRunId({
      db,
      scheduledLaunchId: scheduledReservation.scheduledLaunchId,
    });

    if (existingRunId) {
      await finalizeScheduledLaunchRun({
        db,
        scheduledLaunchId: scheduledReservation.scheduledLaunchId,
        reservationId: scheduledReservation.id,
        claimId: input.claimId,
        claimFence: input.claimFence,
        runId: existingRunId,
        scheduledForAt: claimed.scheduledForAt,
        now,
      });

      return { state: "Launched", runId: existingRunId };
    }

    const [taskTarget] = await db
      .select({ assignedAgentLinkId: tasks.assignedAgentLinkId })
      .from(tasks)
      .where(
        and(eq(tasks.id, claimed.taskId), eq(tasks.projectId, input.projectId)),
      );

    if (!taskTarget) {
      throw new MaisterError(
        "PRECONDITION",
        "scheduled launch target is no longer available",
      );
    }
    if (taskTarget.assignedAgentLinkId !== null) {
      throw agentAssignedScheduleRefusal();
    }

    if (launch) {
      const owned = await db
        .update(scheduledTaskLaunchAttempts)
        .set({ state: "Materialized", updatedAt: now })
        .where(
          and(
            eq(scheduledTaskLaunchAttempts.id, scheduledReservation.id),
            eq(scheduledTaskLaunchAttempts.claimFence, input.claimFence),
            eq(scheduledTaskLaunchAttempts.state, "Reserved"),
          ),
        )
        .returning({ id: scheduledTaskLaunchAttempts.id });

      if (!owned.length)
        throw new MaisterError(
          "CONFLICT",
          "Scheduled reservation changed before materialization",
        );
    }

    const result = launch
      ? await launch(
          {
            ...claimed.launchRequest,
            taskId: claimed.taskId,
            allowConcurrent: false,
            scheduledReservation,
          },
          {
            actorUserId: null,
            authorize: async () =>
              assertScheduledClaimOwner({
                db,
                scheduledLaunchId: input.reservation.scheduledLaunchId,
                claimId: input.claimId,
                claimFence: input.claimFence,
              }),
            assertLaunchOwnership: async (transactionDb) =>
              assertScheduledClaimOwner({
                db: transactionDb as ScheduledLaunchDb,
                scheduledLaunchId: input.reservation.scheduledLaunchId,
                claimId: input.claimId,
                claimFence: input.claimFence,
              }),
          },
          db,
        )
      : await dispatchAcceptedScheduledLaunch(
          db,
          {
            projectId: input.projectId,
            claimId: input.claimId,
            claimFence: input.claimFence,
            reservation: scheduledReservation,
          },
          claimed,
        );

    if (!result) return { state: "Dispatching" };
    if (result.runId !== scheduledReservation.runId) {
      throw new MaisterError(
        "PRECONDITION",
        "scheduled launch did not retain its reserved Run identity",
      );
    }

    await finalizeScheduledLaunchRun({
      db,
      scheduledLaunchId: scheduledReservation.scheduledLaunchId,
      reservationId: scheduledReservation.id,
      claimId: input.claimId,
      claimFence: input.claimFence,
      runId: result.runId,
      scheduledForAt: claimed.scheduledForAt,
      now,
    });

    return { state: "Launched", runId: result.runId };
  } catch (error) {
    const storageFailure = pgErrorOf(error);

    if (
      !input.launch &&
      storageFailure &&
      (storageFailure.code.startsWith("08") ||
        [
          "40001",
          "40P01",
          "55P03",
          "57P01",
          "57P02",
          "57P03",
          "53300",
          "53400",
        ].includes(storageFailure.code))
    )
      throw error;
    const linkedRunId = await findLinkedScheduledRunId({
      db,
      scheduledLaunchId: input.reservation.scheduledLaunchId,
    });

    if (linkedRunId && claimed && scheduledReservation) {
      await finalizeScheduledLaunchRun({
        db,
        scheduledLaunchId: scheduledReservation.scheduledLaunchId,
        reservationId: scheduledReservation.id,
        claimId: input.claimId,
        claimFence: input.claimFence,
        runId: linkedRunId,
        scheduledForAt: claimed.scheduledForAt,
        now,
      });

      return { state: "Launched", runId: linkedRunId };
    }

    const latest = await loadClaimedLaunch({
      db,
      projectId: input.projectId,
      scheduledLaunchId: input.reservation.scheduledLaunchId,
      claimId: input.claimId,
      claimFence: input.claimFence,
    }).catch(() => null);

    if (!latest) throw error;

    const retry =
      isRetryableScheduledLaunchError(error) &&
      latest.attemptCount < latest.maxAttempts;
    const errorCode = error instanceof MaisterError ? error.code : "SPAWN";
    const reason =
      error instanceof MaisterError
        ? scheduleLaunchReason(error.details?.reason)
        : undefined;

    log.warn(
      {
        scheduledLaunchId: input.reservation.scheduledLaunchId,
        errorCode,
        reason,
        retry,
      },
      "scheduled launch dispatch refused",
    );
    const state = retry ? "RetryWaiting" : "Failed";
    const nextAttemptAt = retry ? retryAt(latest.attemptCount, now) : null;

    await db.transaction(async (tx) => {
      const won = await tx
        .update(scheduledTaskLaunches)
        .set({
          state,
          nextAttemptAt,
          claimId: null,
          claimFence: null,
          claimExpiresAt: null,
          claimOrigin: null,
          latestOutcome: retry ? "retry_scheduled" : "failed",
          errorCode,
          errorMessage: retry
            ? "Scheduled launch will retry after a temporary executor failure"
            : "Scheduled launch failed and requires attention",
          updatedAt: now,
        })
        .where(
          and(
            eq(scheduledTaskLaunches.id, input.reservation.scheduledLaunchId),
            eq(scheduledTaskLaunches.state, "Dispatching"),
            eq(scheduledTaskLaunches.claimId, input.claimId),
            eq(scheduledTaskLaunches.claimFence, input.claimFence),
          ),
        )
        .returning({ id: scheduledTaskLaunches.id });

      if (!won.length)
        throw new MaisterError(
          "CONFLICT",
          "Schedule claim changed before failure settlement",
        );
      await tx
        .update(scheduledTaskLaunchAttempts)
        .set({ state: "Failed", updatedAt: now })
        .where(eq(scheduledTaskLaunchAttempts.id, input.reservation.id));
      await tx.insert(scheduledTaskLaunchEvents).values({
        id: randomUUID(),
        scheduledLaunchId: input.reservation.scheduledLaunchId,
        kind: retry ? "retry_scheduled" : "failed",
        actorType: "system",
        claimFence: input.claimFence,
        errorCode: reason ?? errorCode,
        message: retry
          ? "Scheduled launch will retry after a temporary executor failure"
          : "Scheduled launch failed and requires attention",
        createdAt: now,
      });
    });

    return { state };
  } finally {
    stopClaimHeartbeat();
  }
}

export async function runScheduledLaunchNow(input: {
  projectId: string;
  scheduledLaunchId: string;
  expectedRevision: number;
  now?: Date;
  db?: ScheduledLaunchDb;
  launch?: ScheduledLaunchRunner;
}): Promise<{
  state: "Launched" | "RetryWaiting" | "Failed" | "Dispatching";
  runId?: string;
}> {
  const db = input.db ?? (getDb() as ScheduledLaunchDb);
  const claim = await claimScheduledLaunch({
    scheduledLaunchId: input.scheduledLaunchId,
    projectId: input.projectId,
    source: "run_now",
    expectedRevision: input.expectedRevision,
    now: input.now,
    db,
  });

  return dispatchClaimedScheduledLaunch({
    projectId: input.projectId,
    claimId: claim.claimId,
    claimFence: claim.claimFence,
    reservation: claim.reservation,
    now: input.now,
    db,
    launch: input.launch,
  });
}
