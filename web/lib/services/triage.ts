import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskQualificationLaunchSnapshot, TaskReassignmentConsent } from "@/lib/tasks/qualification-types";

import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { tryLockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { holdChangedTaskLaunches, lockTaskLaunchesForEdit } from "@/lib/tasks/launch-edit";
import { manualTriageHoldPredicate } from "@/lib/tasks/triage-flag-origin";
import { taskTriageAutoEnqueuePredicate } from "@/lib/tasks/qualification-predicates";
import { LAUNCHABLE_FLOW_ENABLEMENT_STATES } from "@/lib/flows/enablement-states";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError } from "@/lib/errors";
import {
  formatFlowRefError,
  resolveFlowRef,
} from "@/lib/flows/resolve-flow-ref";
import { recordTaskActivity, type SocialActor } from "@/lib/social/activity";
import { assertLegacyTriageOrCurrentQualification } from "@/lib/tasks/qualification-admission";
import {
  applyQueueWriteFields,
  hasQueueWriteFields,
  type QueueWriteFields,
} from "@/lib/tasks/queue-fields";

const { tasks, taskActivity, flows, platformAcpRunners } = schemaModule;

const log = pino({
  name: "service-triage",
  level: process.env.LOG_LEVEL ?? "info",
});

export type PromotionMode = "local_merge" | "pull_request";
export type TaskLaunchIntent = "none" | "triage_only" | "triage_then_launch";

// M34 (ADR-089) launch-verdict patch. The ext triage op uses the set-only
// shape (no nulls); the web card PATCH is SET/CLEAR symmetric (null clears).
export type TaskVerdictPatch = {
  flowId?: string | null;
  runnerId?: string | null;
  baseBranch?: string | null;
  targetBranch?: string | null;
  promotionMode?: PromotionMode | null;
};

// Conservative git-check-ref-format subset for a branch name. The verdict
// branch only pre-fills the launch dialog — the launch path re-validates
// against the live repo — so shape validation is the contract here.
export function isValidGitBranchName(name: string): boolean {
  if (name.length === 0 || name.length > 255) return false;
  if (name === "@" || name.startsWith("-") || name.endsWith(".")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//")) {
    return false;
  }
  if (name.includes("..") || name.includes("@{") || name.includes("\\")) {
    return false;
  }

  if (/[\s~^:?*[\x00-\x1f\x7f]/.test(name)) return false;

  return name
    .split("/")
    .every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

// Allow-list validation of body-controlled verdict ids against server state:
// flowId ∈ project flows, runnerId ∈ enabled runner catalog, branch names =
// git ref-name shape. promotionMode is schema-validated by the caller.
//
// Returns the patch with `flowId` normalized to the resolved `flows.id`. The
// caller MUST write the RETURNED patch: every verdict writer snapshots its
// column set before validating, so mutating the input in place would never
// reach the UPDATE and a ref would be persisted verbatim.
export async function validateVerdictRefs(
  projectId: string,
  patch: TaskVerdictPatch,
  db?: Db,
): Promise<TaskVerdictPatch> {
  const _db = db ?? getDb();
  let resolvedFlowId = patch.flowId;

  if (patch.flowId != null) {
    const resolution = await resolveFlowRef(projectId, patch.flowId, _db);

    if (!resolution.ok) {
      throw new MaisterError("CONFIG", formatFlowRefError(resolution.detail));
    }

    resolvedFlowId = resolution.flowId;

    const rows = await _db
      .select({
        id: flows.id,
        enablementState: flows.enablementState,
        trustStatus: flows.trustStatus,
      })
      .from(flows)
      .where(and(eq(flows.id, resolvedFlowId), eq(flows.projectId, projectId)));

    // Reachable only if the flow is deleted between the resolve above and this
    // read — both run outside the caller's transaction. Names the resolved id,
    // matching the launchability refusal below.
    if (rows.length === 0) {
      throw new MaisterError(
        "CONFIG",
        `flow ${resolvedFlowId} is not configured for project`,
      );
    }

    // ADR-112 (D9 write side): a verdict flow must be launchable NOW — same
    // allow-list the launch path enforces (LAUNCHABLE_FLOW_ENABLEMENT_STATES)
    // plus the trust gate. Stamping `triaged`+`enqueue` on a disabled/untrusted
    // flow would otherwise hang the auto_launch_triaged tick forever (the tick's
    // launchRun refuses, WARN-spamming every 60s). Refuse at triage time (no
    // silent stall) — mirrors lib/queries/project.ts flow_list read side.
    const flow = rows[0];

    if (
      !LAUNCHABLE_FLOW_ENABLEMENT_STATES.has(flow.enablementState) ||
      flow.trustStatus === "untrusted"
    ) {
      throw new MaisterError(
        "CONFIG",
        `flow ${resolvedFlowId} is not launchable (enablement: ${flow.enablementState}, trust: ${flow.trustStatus})`,
      );
    }
  }

  if (patch.runnerId != null) {
    const rows = await _db
      .select({ id: platformAcpRunners.id })
      .from(platformAcpRunners)
      .where(
        and(
          eq(platformAcpRunners.id, patch.runnerId),
          eq(platformAcpRunners.enabled, true),
        ),
      );

    if (rows.length === 0) {
      throw new MaisterError(
        "CONFIG",
        `runner ${patch.runnerId} is not an enabled catalog runner`,
      );
    }
  }

  if (patch.baseBranch != null && !isValidGitBranchName(patch.baseBranch)) {
    throw new MaisterError(
      "CONFIG",
      `baseBranch is not a valid git branch name`,
    );
  }

  if (patch.targetBranch != null && !isValidGitBranchName(patch.targetBranch)) {
    throw new MaisterError(
      "CONFIG",
      `targetBranch is not a valid git branch name`,
    );
  }

  return { ...patch, flowId: resolvedFlowId };
}

function verdictColumns(patch: TaskVerdictPatch): Record<string, unknown> {
  const set: Record<string, unknown> = {};

  if (patch.flowId !== undefined) set.flowId = patch.flowId;
  if (patch.runnerId !== undefined) set.runnerId = patch.runnerId;
  if (patch.baseBranch !== undefined) set.baseBranch = patch.baseBranch;
  if (patch.targetBranch !== undefined) set.targetBranch = patch.targetBranch;
  if (patch.promotionMode !== undefined) {
    set.promotionMode = patch.promotionMode;
  }

  return set;
}

/** Token writers can already hold the project lock. Never wait for a reservation in reverse order. */
async function lockTriageEdit(tx: Db, projectId: string, taskId: string) {
  if (!(await tryLockTaskLaunchReservation(tx, taskId))) {
    throw new MaisterError("CONFLICT", "Task launch ownership is changing", {
      details: { reason: "launch_already_reserved" },
    });
  }
  const [project] = await tx
    .select({ archivedAt: schemaModule.projects.archivedAt })
    .from(schemaModule.projects)
    .where(eq(schemaModule.projects.id, projectId))
    .for("share");

  if (!project || project.archivedAt) {
    throw new MaisterError("PRECONDITION", "Triage requires an active project", {
      details: { reason: "project_archived" },
    });
  }

  return lockTaskLaunchesForEdit(tx, projectId, taskId);
}

function assertTriageEditable(status: string | undefined): void {
  if (!status || status === "Done" || status === "Abandoned") {
    throw new MaisterError("PRECONDITION", "Triage requires an open task", {
      details: { reason: status ? "task_terminal" : "task_not_found" },
    });
  }
}

function assertNoTriageOwner(active: boolean): void {
  if (active) {
    throw new MaisterError("CONFLICT", "The current primary Run owns the task target", {
      details: { reason: "primary_owner_active" },
    });
  }
}

async function lockEditableTriageTask(tx: Db, input: { projectId: string; taskId: string }) {
  const launches = await lockTriageEdit(tx, input.projectId, input.taskId);
  const [qualificationTask] = await tx
    .select({
      mode: tasks.qualificationMode,
      status: tasks.status,
      id: tasks.id,
      flowId: tasks.flowId,
      assignedAgentLinkId: tasks.assignedAgentLinkId,
      targetRevision: tasks.targetRevision,
      targetSource: tasks.targetSource,
    })
    .from(tasks)
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
    )
    .for("update");

  assertTriageEditable(qualificationTask?.status);
  assertNoTriageOwner(launches.hasActivePrimaryOwner);

  return { launches, qualificationTask };
}

// Ext triage op (ADR-089 D8): set-only verdict fields + the 'triaged' stamp +
// a `triage_set` activity entry — caller supplies the transaction so the
// token audit row commits or rolls back with the verdict. ADR-112: `enqueue`
// additionally sets launch_mode='auto' (the auto_launch_triaged tick fires the
// run) IN THE SAME transaction — only valid alongside a verdict yielding a flow
// (checked under the task lock to account for concurrent Flow edits).
export async function applyTriageVerdict(
  tx: Db,
  input: {
    taskId: string;
    projectId: string;
    verdict: TaskVerdictPatch;
    actor: SocialActor;
    enqueue?: boolean;
    // ADR-121 (F6): priority + advisory confidence are INDEPENDENT of the verdict
    // (and of the `flag` set) — set alongside a verdict in the same transaction.
    queueFields?: QueueWriteFields;
  },
): Promise<void> {
  const { launches, qualificationTask } = await lockEditableTriageTask(tx, input);
  if (qualificationTask.assignedAgentLinkId != null && input.verdict.runnerId != null) {
    throw new MaisterError("CONFLICT", "An agent target owns its runner", {
      details: { reason: "assignment_changed" },
    });
  }
  if (qualificationTask.mode !== "legacy") {
    await assertLegacyTriageOrCurrentQualification(
      tx,
      input.projectId,
      input.taskId,
    );
  }
  // Qualification is the first prerequisite on governed tasks. For eligible
  // writes, resolve the effective Flow from the locked row before arming it.
  if (input.enqueue && !input.verdict.flowId && !qualificationTask.flowId) {
    throw new MaisterError(
      "CONFIG",
      "enqueue requires a verdict that yields a flowId (in the body or the task's existing flow)",
    );
  }
  const set = verdictColumns(input.verdict);

  set.revision = sql`${tasks.revision}+1`;

  if (input.verdict.flowId != null && qualificationTask) {
    if (
      qualificationTask.assignedAgentLinkId !== null ||
      (qualificationTask.targetSource === "explicit" &&
        qualificationTask.flowId !== input.verdict.flowId)
    ) {
      log.warn(
        {
          projectId: input.projectId,
          taskId: input.taskId,
          actorType: input.actor.type,
          targetSource: qualificationTask.targetSource,
        },
        "triage verdict refused because task execution target is explicitly protected",
      );
      throw new MaisterError(
        "CONFLICT",
        "Task execution target is explicitly assigned or cleared and cannot be overwritten by triage",
        { details: { reason: "assignment_changed" } },
      );
    }
    if (qualificationTask.flowId !== input.verdict.flowId) {
      set.targetRevision = sql`${tasks.targetRevision} + 1`;
      set.targetSource = "triage";
    }
  }

  if (input.queueFields) applyQueueWriteFields(input.queueFields, set);
  const now = new Date();
  const arm = input.enqueue === true;
  const armWhenAllowed = sql`CASE WHEN NOT (${manualTriageHoldPredicate()}) AND ${taskTriageAutoEnqueuePredicate()} THEN ${arm} ELSE false END`;

  await tx
    .update(tasks)
    .set({
      ...set,
      triageStatus: sql`CASE WHEN ${manualTriageHoldPredicate()} THEN 'flagged' ELSE 'triaged' END`,
      triageFlagOrigin: sql`CASE WHEN ${manualTriageHoldPredicate()} THEN ${tasks.triageFlagOrigin} ELSE NULL END`,
      // ADR-112: triage_set is AUTHORITATIVE for the enqueue intent — arm the
      // auto_launch_triaged tick when enqueue, else CLEAR any stale 'auto' left
      // by a prior pass (mirrors sendTaskToTriage). A verdict that does not
      // request enqueue must never inherit an earlier auto-launch arm. The arm
      // also stamps launch_armed_at so the tick's retry cap counts only failures
      // from THIS enqueue intent — a re-arm earns a fresh attempt budget.
      launchMode: sql`CASE WHEN ${armWhenAllowed} THEN 'auto' ELSE NULL END`,
      // The scheduler carries this generation through JS Date. Advance past
      // both the previous arm and all receipts in the current millisecond.
      launchArmedAt: sql`CASE WHEN ${armWhenAllowed} THEN
        date_trunc('milliseconds', greatest(clock_timestamp(), ${tasks.launchArmedAt}))
          + interval '1 millisecond' ELSE NULL END`,
      // The outstanding scheduler claim belongs to the previous arm.
      queueClaimedAt: null,
      updatedAt: now,
    })
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
    );

  await holdChangedTaskLaunches(tx, input.projectId, input.taskId, launches, {
    targetChanged: set.targetRevision !== undefined,
    settingsChanged: true,
  });
  await recordTaskActivity(tx, {
    taskId: input.taskId,
    projectId: input.projectId,
    actor: input.actor,
    eventKind: "triage_set",
    payload: { ...input.verdict, ...(input.enqueue ? { enqueue: true } : {}) },
  });

  log.info(
    {
      taskId: input.taskId,
      actorType: input.actor.type,
      fields: Object.keys(set),
      enqueue: input.enqueue === true,
    },
    "triage verdict applied",
  );
}

// Web card PATCH (one aggregating endpoint): SET/CLEAR symmetric — an
// explicit null clears the column. Never touches `triage_status` (that mark
// belongs to the triager / send-to-triage).
export async function updateTaskVerdict(
  input: { taskId: string; projectId: string; patch: TaskVerdictPatch },
  db?: Db,
): Promise<void> {
  const _db = db ?? getDb();

  if (Object.keys(verdictColumns(input.patch)).length === 0) {
    throw new MaisterError("CONFIG", "at least one verdict field is required");
  }

  const resolved = await validateVerdictRefs(input.projectId, input.patch, _db);
  // Build the column set from the RESOLVED patch — a flowId given as a ref must
  // reach the UPDATE as its `flows.id`.
  const set = verdictColumns(resolved);

  await _db.transaction(async (tx: Db) => {
    const launches = await lockTriageEdit(tx, input.projectId, input.taskId);
    const [current] = await tx
      .select({
        id: tasks.id,
        status: tasks.status,
        flowId: tasks.flowId,
        assignedAgentLinkId: tasks.assignedAgentLinkId,
      })
      .from(tasks)
      .where(
        and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
      )
      .for("update");

    assertTriageEditable(current?.status);
    assertNoTriageOwner(launches.hasActivePrimaryOwner);
    if (
      current?.assignedAgentLinkId != null &&
      (resolved.flowId != null || resolved.runnerId != null)
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Task targets a project agent; use executionTarget to reassign",
        { details: { reason: "assignment_changed" } },
      );
    }

    if (
      current &&
      resolved.flowId !== undefined &&
      resolved.flowId !== current.flowId
    ) {
      set.targetRevision = sql`${tasks.targetRevision} + 1`;
      set.targetSource = "explicit";
    }

    await tx
      .update(tasks)
      .set({ ...set, updatedAt: new Date(), revision: sql`${tasks.revision}+1` })
      .where(
        and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
      );
    await holdChangedTaskLaunches(tx, input.projectId, input.taskId, launches, {
      targetChanged: set.targetRevision !== undefined,
      settingsChanged: true,
    });
  });

  log.info(
    { taskId: input.taskId, fields: Object.keys(set) },
    "task verdict updated",
  );
}

// Triage flag op (ADR-112): mark the task `flagged` (held — non-launchable;
// the board shows a "needs review" chip). Writes NO verdict columns, but DOES
// clear any stale launch_mode='auto' from a prior pass — a held task carries no
// enqueue intent (mirrors sendTaskToTriage / applyTriageVerdict). Records a
// `triage_set` activity carrying the `{ flag: true }` marker (reuses the
// existing event kind — no new task_activity enum value / CHECK migration).
// Caller supplies the transaction so the token audit row commits or rolls back
// with the flag. Mutually exclusive with a verdict (the route enforces 422
// `CONFIG` before calling this).
export async function applyTriageFlag(
  tx: Db,
  input: {
    taskId: string;
    projectId: string;
    actor: SocialActor;
    // ADR-121 (F6): priority + advisory confidence ARE settable alongside a flag.
    queueFields?: QueueWriteFields;
  },
): Promise<void> {
  const { launches } = await lockEditableTriageTask(tx, input);
  const set: Record<string, unknown> = {
    triageStatus: "flagged",
    triageFlagOrigin: "explicit",
    revision: sql`${tasks.revision}+1`,
    launchMode: null,
    launchArmedAt: null,
    queueClaimedAt: null,
    updatedAt: new Date(),
  };

  if (input.queueFields) applyQueueWriteFields(input.queueFields, set);

  await tx
    .update(tasks)
    .set(set)
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
    );

  await holdChangedTaskLaunches(tx, input.projectId, input.taskId, launches);
  await recordTaskActivity(tx, {
    taskId: input.taskId,
    projectId: input.projectId,
    actor: input.actor,
    eventKind: "triage_set",
    payload: { flag: true },
  });

  log.info(
    { taskId: input.taskId, actorType: input.actor.type },
    "triage flagged",
  );
}

// ADR-121 (F6): apply ONLY the advisory queue fields (priority / confidence) with
// NO triage stamp and NO launch-mode change — used when an agent triage call carries
// priority/confidence but neither a flag nor a verdict. Records a `triage_set`
// activity carrying the fields (reuses the event kind — no new enum/CHECK).
export async function setTaskQueueFields(
  tx: Db,
  input: {
    taskId: string;
    projectId: string;
    actor: SocialActor;
    queueFields: QueueWriteFields;
  },
): Promise<void> {
  if (!hasQueueWriteFields(input.queueFields)) {
    throw new MaisterError("CONFIG", "at least one queue field is required");
  }

  const set: Record<string, unknown> = { updatedAt: new Date() };

  applyQueueWriteFields(input.queueFields, set);

  await tx
    .update(tasks)
    .set(set)
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
    );

  await recordTaskActivity(tx, {
    taskId: input.taskId,
    projectId: input.projectId,
    actor: input.actor,
    eventKind: "triage_set",
    payload: { ...input.queueFields },
  });

  log.info(
    { taskId: input.taskId, actorType: input.actor.type },
    "task queue fields set",
  );
}

export type SendTaskToTriageInput = {
  taskId: string;
  projectId: string;
  taskRef: string;
  title: string;
  actor: SocialActor;
  launchIntent?: TaskLaunchIntent;
  clarificationSource?: { runId: string; hitlRequestId: string };
  continuingQualifier?: { runId: string; snapshot: TaskQualificationLaunchSnapshot };
  /**
   * ADR-255 (DAR-03, EDGE-DAR-02): session-only opt-in allowing the next
   * qualification round to reassign an explicitly chosen execution target once.
   */
  allowReassignment?: boolean;
  /** Observed `tasks.qualification_input_revision` (required when `allowReassignment` is true). */
  expectedInputRevision?: number;
  /** Observed `tasks.target_revision` (required when `allowReassignment` is true). */
  expectedTargetRevision?: number;
  /** Caller-supplied idempotency key (required when `allowReassignment` is true). */
  idempotencyKey?: string;
};

// Shared transaction-level primitive: callers that have already locked and
// mutated a task (for example, an answered Human-ask) retain one atomic event
// boundary instead of nesting an unrelated public service transaction.
export async function sendTaskToTriageInTransaction(
  tx: Db,
  input: SendTaskToTriageInput,
): Promise<void> {
  if (input.actor.type === "user" && !input.continuingQualifier && !input.clarificationSource &&
      (!input.actor.id || !(await lockProjectWriteGrant(tx, input.projectId, input.actor.id, ["editTask"])))) {
    log.warn({ taskId: input.taskId, projectId: input.projectId }, "[FIX:B12] triage write grant revoked");
    throw new MaisterError("UNAUTHORIZED", "Task editing authority is no longer available");
  }
  // The HITL transaction already owns the Run and task and uses the answer grant.
  const launches = input.continuingQualifier || input.clarificationSource
    ? null
    : await lockTriageEdit(tx, input.projectId, input.taskId);
  const [current] = await tx
    .select({
      id: tasks.id,
      status: tasks.status,
      qualificationInputRevision: tasks.qualificationInputRevision,
      targetRevision: tasks.targetRevision,
      reassignmentConsent: tasks.reassignmentConsent,
      launchIntent: tasks.launchIntent,
    })
    .from(tasks)
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
    )
    .for("update");

  if (!current) {
    throw new MaisterError("PRECONDITION", "Task not found for triage");
  }

  let reassignmentConsent: TaskReassignmentConsent | null = null;
  const prior: TaskReassignmentConsent | null = current.reassignmentConsent;
  const continuation = input.continuingQualifier;
  const frozen = continuation?.snapshot;

  if (
    prior && continuation && frozen?.role === "qualifier" &&
    frozen.taskId === input.taskId &&
    frozen.triageRound === prior.triageRound &&
    frozen.inputDigest && prior.sourceInputRevision != null &&
    frozen.inputRevision === prior.sourceInputRevision + 1 &&
    prior.targetRevision === current.targetRevision &&
    prior.inputRevision === current.qualificationInputRevision &&
    (prior.continuedByRunId === undefined
      ? frozen.inputRevision === prior.inputRevision
      : prior.continuedByRunId === continuation.runId)
  ) {
    reassignmentConsent = {
      ...prior,
      inputRevision: prior.inputRevision + 1,
      continuedByRunId: continuation.runId,
    };
    log.debug(
      { runId: continuation.runId, taskId: input.taskId, inputRevision: reassignmentConsent.inputRevision },
      "[FIX:P12] advanced the same qualifier's consent through a nonblocking answer",
    );
  }

  if (input.allowReassignment === true) {
    if (input.actor.type !== "user" || !input.actor.id) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Reassignment consent requires an authenticated user session",
        { details: { reason: "reassignment_consent_user_required" } },
      );
    }
    if (
      typeof input.expectedTargetRevision !== "number" ||
      !Number.isInteger(input.expectedTargetRevision) ||
      input.expectedTargetRevision < 0 ||
      typeof input.expectedInputRevision !== "number" ||
      !Number.isInteger(input.expectedInputRevision) ||
      input.expectedInputRevision < 1
    ) {
      throw new MaisterError(
        "CONFIG",
        "Reassignment consent requires observed expectedInputRevision and expectedTargetRevision",
        { details: { reason: "reassignment_consent_revision_required" } },
      );
    }
    const idempotencyKey =
      typeof input.idempotencyKey === "string"
        ? input.idempotencyKey.trim()
        : "";

    if (idempotencyKey.length === 0 || idempotencyKey.length > 128) {
      throw new MaisterError(
        "CONFIG",
        "Reassignment consent requires a non-empty idempotencyKey",
        { details: { reason: "reassignment_consent_idempotency_required" } },
      );
    }

    const requestedLaunchIntent = input.launchIntent ?? null;
    const [recordedActivity] = await tx
      .select({
        actorId: taskActivity.actorId,
        payload: taskActivity.payload,
      })
      .from(taskActivity)
      .where(
        and(
          eq(taskActivity.taskId, input.taskId),
          eq(taskActivity.projectId, input.projectId),
          eq(taskActivity.eventKind, "triage_requeued"),
          eq(taskActivity.actorId, input.actor.id),
          sql`${taskActivity.payload}->>'idempotencyKey' = ${idempotencyKey}`,
        ),
      )
      .limit(1);

    const existingConsent = current.reassignmentConsent as {
      actorUserId?: string;
      targetRevision?: number;
      inputRevision?: number;
      sourceInputRevision?: number | null;
      idempotencyKey?: string | null;
    } | null;

    if (
      existingConsent?.idempotencyKey === idempotencyKey &&
      existingConsent.actorUserId === input.actor.id
    ) {
      const sameTargetRev =
        existingConsent.targetRevision === input.expectedTargetRevision;
      const sameInputRev =
        existingConsent.sourceInputRevision != null
          ? existingConsent.sourceInputRevision === input.expectedInputRevision
          : existingConsent.inputRevision === input.expectedInputRevision + 1;
      const recordedPayload = (recordedActivity?.payload ?? null) as Record<
        string,
        unknown
      > | null;
      const sameLaunchIntent =
        recordedPayload && "launchIntent" in recordedPayload
          ? (recordedPayload.launchIntent ?? null) === requestedLaunchIntent
          : input.launchIntent === undefined ||
            current.launchIntent === input.launchIntent;

      if (sameTargetRev && sameInputRev && sameLaunchIntent) {
        log.info(
          {
            taskId: input.taskId,
            projectId: input.projectId,
            idempotencyKey,
          },
          "send-to-triage reassignment consent replay honored idempotently",
        );

        return;
      }
      throw new MaisterError(
        "CONFLICT",
        "Reassignment consent idempotencyKey was reused with different parameters",
        { details: { reason: "reassignment_idempotency_conflict" } },
      );
    }

    if (recordedActivity) {
      const payload = (recordedActivity.payload ?? {}) as Record<
        string,
        unknown
      >;
      const sameTargetRev =
        payload.targetRevision === input.expectedTargetRevision;
      const sameInputRev =
        payload.sourceInputRevision === input.expectedInputRevision;
      const sameLaunchIntent =
        "launchIntent" in payload
          ? (payload.launchIntent ?? null) === requestedLaunchIntent
          : input.launchIntent === undefined ||
            current.launchIntent === input.launchIntent;

      if (sameTargetRev && sameInputRev && sameLaunchIntent) {
        log.info(
          {
            taskId: input.taskId,
            projectId: input.projectId,
            idempotencyKey,
          },
          "send-to-triage reassignment consent replay already applied",
        );

        return;
      }
      throw new MaisterError(
        "CONFLICT",
        "Reassignment consent idempotencyKey was reused with different parameters",
        { details: { reason: "reassignment_idempotency_conflict" } },
      );
    }

    // An exact, authorized replay only reads the prior consent. Fresh writes still require an open task.
    assertTriageEditable(current.status);
    if (input.expectedTargetRevision !== Number(current.targetRevision ?? 0)) {
      throw new MaisterError(
        "CONFLICT",
        "Task execution target changed; reload before allowing reassignment",
        { details: { reason: "assignment_changed" } },
      );
    }
    if (
      input.expectedInputRevision !==
      Number(current.qualificationInputRevision ?? 1)
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Task input changed; reload before allowing reassignment",
        { details: { reason: "qualification_stale" } },
      );
    }

    const sourceInputRevision = Number(current.qualificationInputRevision ?? 1);

    reassignmentConsent = {
      version: 1,
      actorUserId: input.actor.id,
      targetRevision: Number(current.targetRevision ?? 0),
      inputRevision: sourceInputRevision + 1,
      triageRound: randomUUID(),
      grantedAt: new Date().toISOString(),
      idempotencyKey,
      sourceInputRevision,
    };
  } else {
    assertTriageEditable(current.status);
  }

  if (launches) assertNoTriageOwner(launches.hasActivePrimaryOwner);

  // Clearing the verdict also drops any stale enqueue intent (ADR-112): a
  // re-triaged task must not carry a `launch_mode='auto'` from a prior pass
  // and auto-launch the moment it is re-stamped `triaged`.
  await tx
    .update(tasks)
    .set({
      revision: sql`${tasks.revision}+1`,
      qualificationMode: "required",
      qualificationChildProof: null,
      qualificationInputRevision: sql`${tasks.qualificationInputRevision}+1`,
      reassignmentConsent,
      triageStatus: sql`CASE WHEN ${manualTriageHoldPredicate()} THEN 'flagged' ELSE NULL END`,
      triageFlagOrigin: sql`CASE WHEN ${manualTriageHoldPredicate()} THEN ${tasks.triageFlagOrigin} ELSE NULL END`,
      launchMode: null,
      launchArmedAt: null,
      queueClaimedAt: null,
      ...(input.launchIntent === undefined
        ? {}
        : { launchIntent: input.launchIntent }),
      updatedAt: new Date(),
    })
    .where(
      and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
    );

  if (launches) {
    await holdChangedTaskLaunches(tx, input.projectId, input.taskId, launches, { inputChanged: true });
  }
  await emitDomainEvent({
    db: tx,
    kind: "task.triage_requeued",
    projectId: input.projectId,
    taskId: input.taskId,
    ...(input.clarificationSource && { runId: input.clarificationSource.runId }),
    actor: input.actor,
    payload: {
      taskKey: input.taskRef,
      title: input.title,
      ...(reassignmentConsent && !continuation
        ? {
            allowReassignment: true,
            triageRound: reassignmentConsent.triageRound,
            targetRevision: reassignmentConsent.targetRevision,
            sourceInputRevision: reassignmentConsent.sourceInputRevision,
            idempotencyKey: reassignmentConsent.idempotencyKey,
          }
        : {}),
      ...(input.clarificationSource && { hitlRequestId: input.clarificationSource.hitlRequestId }),
    },
  });

  await recordTaskActivity(tx, {
    taskId: input.taskId,
    projectId: input.projectId,
    actor: input.actor,
    eventKind: "triage_requeued",
    payload: reassignmentConsent && !continuation
      ? {
          allowReassignment: true,
          triageRound: reassignmentConsent.triageRound,
          targetRevision: reassignmentConsent.targetRevision,
          sourceInputRevision: reassignmentConsent.sourceInputRevision,
          idempotencyKey: reassignmentConsent.idempotencyKey,
          launchIntent: input.launchIntent ?? null,
        }
      : {},
  });
}

// "Send to triage" (ADR-089 D13): the task.triage_requeued emitter that
// ADR-086 registered emitter-less. ONE transaction: clear the stamp, emit
// the domain event, record the activity entry.
export async function sendTaskToTriage(
  input: SendTaskToTriageInput,
  db?: Db,
): Promise<void> {
  await (db ?? getDb()).transaction(async (tx) => {
    await sendTaskToTriageInTransaction(tx, input);
  });

  log.info(
    { taskId: input.taskId, actorType: input.actor.type },
    "task sent to triage",
  );
}
