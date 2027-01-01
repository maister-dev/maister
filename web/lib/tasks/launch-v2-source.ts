import "server-only";

import type { MaisterError } from "@/lib/errors";
import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchServerSourceSnapshot } from "./launch-server-source";

import { and, asc, DrizzleQueryError, eq, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { projects, taskLaunchRequests, taskLaunchSourceWaits, taskQualifications, tasks } from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { isMaisterError } from "@/lib/errors";
import { restoreScheduledTaskLaunchSource, scheduledTaskLaunchWitnessSchema } from "@/lib/scheduled-launches/launch-authority";
import { assertTaskLaunchUserAuthority } from "./launch-authority";
import { promoteStoredTaskLaunch, schedulerTaskLaunchAuthority } from "./launch-intent";
import { taskIsolationWitness, taskIsolationWitnessSchema } from "./launch-isolation-capture";
import { qualifiesTaskLaunchIsolationHost } from "./launch-isolation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  lockTaskLaunchProject,
  lockTaskLaunchReservation,
} from "./launch-locks";
import { taskLaunchPolicyNeutralPreview } from "./launch-resolution";
import { launchRequestRole } from "./launch-role";
import { projectFlowLaunchTarget } from "./launch-target-assignment";
import { interactiveTaskLaunchV2BodySchema, storedTaskLaunchTokenOriginSchema, taskLaunchPlacementSchema } from "./launch-schema";
import {
  assertStoredTaskLaunchServerSource,
  createTaskLaunchServerSource,
} from "./launch-server-source";
import { assertTaskLaunchTokenAuthority, storedTaskLaunchTokenPrincipal } from "./launch-token";
import { launchRequiresRepositorySource, launchSourceHostIds, readLaunchSourceHost } from "./launch-source-authority";
import { taskLaunchReadinessDetailSchema } from "./launch-v2-receipt";
import { versionedLaunchPayloadDigest } from "./launch-v2";
import { requestTaskRequalificationIfCurrent } from "./qualification-requalification";

const log = pino({ name: "task-launch-source", level: process.env.LOG_LEVEL ?? "info" });
const readBatchSize = 12;
const versionedServerSourceSchema = z.strictObject({
  version: z.literal(1),
  kind: z.enum(["delegated_child", "execution_plan", "agent_trigger"]),
  id: z.string().min(1).max(180),
  projectId: z.string().min(1).max(256),
  taskId: z.string().min(1).max(256),
  revisionDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  branchBase: z.string().min(1).max(256).optional(),
  agentWorkspace: z.enum(["none", "repo_read", "worktree"]).optional(),
  execution: z.record(z.string(), z.unknown()),
  fixedAllocation: z.strictObject({
    runId: z.string().min(1).max(256),
    taskAttemptNumber: z.number().int().positive(),
    branch: z.string().min(1).max(256),
    worktreePath: z.string().min(1).max(1024),
  }).optional(),
});

const pendingSourceSchema = z.strictObject({
  request: interactiveTaskLaunchV2BodySchema,
  requestedRef: z.string().min(1).max(256),
  sourceRevision: z.string().regex(/^\d+$/u),
  preferenceRevision: z.number().int().nonnegative(),
  metadataToken: z.string().regex(/^[a-f0-9]{64}$/u),
  helperAuxiliary: z.literal(true).optional(),
  qualificationId: z.string().min(1).optional(),
  attemptNumber: z.number().int().nonnegative().optional(),
  isolation: taskIsolationWitnessSchema.optional(),
  replacement: z.strictObject({ requestId: z.string().min(1), expectedStateVersion: z.number().int().positive() }).optional(),
  tokenOrigin: storedTaskLaunchTokenOriginSchema.optional(),
  scheduledSource: scheduledTaskLaunchWitnessSchema.optional(),
  serverSource: versionedServerSourceSchema.optional(),
});

type PendingRequest = typeof taskLaunchRequests.$inferSelect;
type SourceCursor = Readonly<{ deadline: Date; requestId: string }>;

async function finishPendingSource(
  db: Db,
  row: PendingRequest,
  reason: string,
): Promise<boolean> {
  const changed = await db.transaction(async (tx) => {
    await lockTaskLaunchProject(tx, row.projectId);
    await lockTaskLaunchReservation(tx, row.taskId);
    await declareStageDPlacementWriter(tx);
    const [updated] = await tx.update(taskLaunchRequests).set({
      state: sql`case when ${taskLaunchRequests.sourceDeadline} <= statement_timestamp() then 'expired' else 'held' end`,
      stateVersion: row.stateVersion + 1n,
      terminalWitness: sql`jsonb_build_object('reason', case when ${taskLaunchRequests.sourceDeadline} <= statement_timestamp()
        then 'launch_source_deadline_expired' else ${reason} end)`,
    }).where(and(
      eq(taskLaunchRequests.id, row.id), eq(taskLaunchRequests.state, "pending_source"),
      eq(taskLaunchRequests.stateVersion, row.stateVersion),
    )).returning({ id: taskLaunchRequests.id });
    return Boolean(updated);
  });
  if (changed) runEventWakeBus.wakeProjection();
  return changed;
}

type WaitDetail = Exclude<z.infer<typeof taskLaunchReadinessDetailSchema>, "ready">;

function sourceWaitDetail(error: MaisterError): WaitDetail {
  const reason = error.details?.reason;
  if (reason === "source_commit_unavailable") return "git_source_unavailable";
  if (reason === "launch_source_host_unavailable")
    return isMaisterError(error.cause) && error.cause.details?.reason === "project_binding_required"
      ? "binding_pending" : "host_disconnected";
  const parsed = taskLaunchReadinessDetailSchema.safeParse(reason);
  return parsed.success && parsed.data !== "ready" ? parsed.data : "waiting_for_source_verification";
}

async function recordSourceWait(db: Db, row: PendingRequest, started: string, detail: WaitDetail): Promise<void> {
  const waits = taskLaunchSourceWaits;
  const changed = await db.transaction(async (tx) => {
    const [pending] = await tx.select({ id: taskLaunchRequests.id }).from(taskLaunchRequests).where(and(
      eq(taskLaunchRequests.id, row.id), eq(taskLaunchRequests.state, "pending_source"),
      eq(taskLaunchRequests.stateVersion, row.stateVersion),
    )).for("update");
    if (!pending) return false;
    const [prior] = await tx.select({ detail: waits.detail }).from(waits).where(eq(waits.requestId, row.id));
    const values = { requestId: row.id, detail, observedAt: sql`${started}::timestamptz` };
    const updated = await tx.insert(waits).values(values).onConflictDoUpdate({
      target: waits.requestId, set: values, setWhere: sql`${waits.observedAt} < excluded.observed_at`,
    }).returning({ id: waits.requestId });
    return updated.length > 0 && (prior?.detail ?? "waiting_for_source_verification") !== detail;
  });
  if (changed) runEventWakeBus.wakeProjection();
}

async function resolvePendingSource(db: Db, row: PendingRequest, expired: boolean, started: string): Promise<void> {
  if (expired) {
    await finishPendingSource(db, row, "launch_source_deadline_expired");
    return;
  }
  const input = pendingSourceSchema.parse(row.requestWitness);
  const original = input.scheduledSource
    ? { request: input.request, scheduledSource: input.scheduledSource }
    : input.serverSource
      ? { request: input.request, serverSource: input.serverSource }
      : input.replacement
        ? { request: input.request, replacement: input.replacement }
        : input.request;
  // Before 0553 the original selection or agent trigger is the role evidence.
  const helperAuxiliary =
    row.principalKind === "session_user" &&
    launchRequestRole(row) === "auxiliary" &&
    (!input.serverSource || input.serverSource.kind === "agent_trigger");
  if (input.request.taskId !== row.taskId || (input.helperAuxiliary && (!helperAuxiliary || !row.executionWitness)) ||
      versionedLaunchPayloadDigest(original, row.reservationLane, input) !== row.payloadDigest)
    throw new Error(`Stored Stage D launch request ${row.id} has invalid input evidence`);
  const interactiveAgentTriggerSource =
    input.serverSource?.kind === "agent_trigger" && row.principalKind === "session_user";
  const principalKind = input.tokenOrigin
    ? "project_token"
    : input.scheduledSource ||
        (input.serverSource && !interactiveAgentTriggerSource) ||
        (row.principalId === "scheduler" && row.principalKind === "system")
      ? "system"
      : "session_user";
  const serverSourceAllowsConcurrent = Boolean(input.serverSource?.execution?.allowConcurrent);
  if (
    row.principalKind !== principalKind ||
    (row.reservationLane === "concurrent" && principalKind !== "session_user" && !serverSourceAllowsConcurrent) ||
    (input.scheduledSource && (input.replacement || input.tokenOrigin || input.serverSource || input.scheduledSource.reservationId !== row.requestKey)) ||
    (input.serverSource && ((input.replacement && !(interactiveAgentTriggerSource && helperAuxiliary)) ||
      input.tokenOrigin || input.scheduledSource)) ||
    row.operation !== (input.replacement ? "replace" : "launch")
  )
    throw new Error(`Stored Stage D launch request ${row.id} has an unsupported authority`);
  try {
    const scheduledSource = input.scheduledSource ? await restoreScheduledTaskLaunchSource(db, input.scheduledSource) : undefined;
    const restoredServerSource = input.serverSource
      ? await createTaskLaunchServerSource(
          db,
          input.serverSource as TaskLaunchServerSourceSnapshot,
          assertStoredTaskLaunchServerSource,
        )
      : undefined;
    if (scheduledSource) {
      if (row.principalId !== `scheduled_task:${scheduledSource.snapshot.id}` ||
        row.projectId !== scheduledSource.snapshot.projectId || row.taskId !== scheduledSource.snapshot.taskId)
        throw new Error(`Stored Stage D launch request ${row.id} has a mismatched schedule source`);
    } else if (restoredServerSource) {
      if (
        row.projectId !== restoredServerSource.snapshot.projectId ||
        row.taskId !== restoredServerSource.snapshot.taskId
      )
        throw new Error(`Stored Stage D launch request ${row.id} has a mismatched server source`);
      if (interactiveAgentTriggerSource) {
        await assertTaskLaunchUserAuthority(db, row.projectId, row.principalId, ["launchRun"]);
      } else if (row.principalId !== `${restoredServerSource.snapshot.kind}:${restoredServerSource.snapshot.id}`) {
        throw new Error(`Stored Stage D launch request ${row.id} has a mismatched server principal`);
      }
    } else if (input.tokenOrigin) {
      const principal = await storedTaskLaunchTokenPrincipal(db, row.id);
      await assertTaskLaunchTokenAuthority(db, principal, row.projectId, ["launchRun"]);
    } else if (principalKind === "session_user") {
      await assertTaskLaunchUserAuthority(db, row.projectId, row.principalId, ["launchRun"]);
    } else {
      await schedulerTaskLaunchAuthority().assert(db, row.projectId, ["launchRun"]);
    }
    const [current] = await db.select({
      revision: tasks.revision,
      targetRevision: tasks.targetRevision,
      queuePaused: tasks.queuePaused,
      sourceRevision: projects.executionHostSourceRevision,
    })
      .from(tasks).innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.id, row.taskId), eq(tasks.projectId, row.projectId), sql`${projects.archivedAt} IS NULL`));
    if (!current || current.revision !== input.request.expectedTaskRevision) {
      await finishPendingSource(db, row, "launch_input_changed");
      return;
    }
    if (current.queuePaused) {
      await finishPendingSource(db, row, "queue_paused");
      return;
    }
    if (input.request.expectedTargetRevision !== undefined &&
        current.targetRevision !== input.request.expectedTargetRevision) {
      await finishPendingSource(db, row, "assignment_changed");
      return;
    }
    const { placement: _placement, ...request } = input.request;
    if (current.sourceRevision.toString() !== input.sourceRevision) {
      await finishPendingSource(db, row, "launch_workspace_changed");
      return;
    }
    const restoredSource = scheduledSource ?? restoredServerSource;
    const preview = await taskLaunchPolicyNeutralPreview(
      db,
      row.taskId,
      input.request,
      restoredSource?.snapshot,
      { helperAuxiliary, attachmentFormat: row.executionWitness === null ? "legacy" : "current" },
    );
    if (
      (input.qualificationId && input.qualificationId !== preview.task.currentQualificationId) ||
      (input.attemptNumber !== undefined && input.attemptNumber !== preview.task.attemptNumber)
    ) {
      await finishPendingSource(db, row, "qualification_stale");
      return;
    }
    if (row.executionWitness?.role === "primary") {
      const target = row.executionWitness.targetKind === "flow" && !restoredSource
        ? projectFlowLaunchTarget(preview.task, preview.project.mainBranch, request, preview.resolvedFlowId)
        : preview.task;

      if (target.targetRevision !== row.executionWitness.targetRevision ||
          target.qualificationInputRevision !== row.executionWitness.inputRevision ||
          preview.resolvedFlowId !== row.executionWitness.flowId) {
        await finishPendingSource(db, row, "assignment_changed");
        return;
      }
    }
    const currentWitness = preview.isolationCapture ? taskIsolationWitness(preview.isolationCapture) : null;
    if (input.metadataToken !== preview.metadataToken ||
        row.isolationCaptureVersion !== (input.isolation?.version ?? null) ||
        workspaceEvidenceDigest(input.isolation ?? null) !== workspaceEvidenceDigest(currentWitness)) {
      await finishPendingSource(db, row, "launch_settings_changed");
      return;
    }
    const policy = taskLaunchPlacementSchema.parse(row.policyKind === "pinned"
      ? { kind: "pinned", executionHostId: row.policyHostId }
      : { kind: row.policyKind });
    const protectedFlowSlots =
      policy.kind === "anyEligible" && preview.isolationFlowRevisionId
        ? (preview.isolationCapture?.slots.filter(({ required }) => required) ?? [])
        : [];
    const protectedFlowDemand = protectedFlowSlots.length
      ? {
          projectId: row.projectId,
          flowRevisionId: preview.isolationFlowRevisionId,
          slots: protectedFlowSlots,
          workspace: preview.isolationCapture?.workspace,
          sessionRunners: Object.fromEntries(
            preview.isolationSlots.flatMap(({ slotKey, runner }) =>
              runner ? [[slotKey, runner.id] as const] : [],
            ),
          ),
        }
      : null;
    const reasons = new Set<WaitDetail>();
    let qualifiedSource = false;
    const sourceOptions = {
      requiresRepositorySource: launchRequiresRepositorySource(
        preview.resolvedWorkspace,
        row.principalKind === "session_user" ? "manual" : "automatic",
        preview.task.qualificationMode,
      ),
    };
    for (const hostId of await launchSourceHostIds(db, row.projectId, policy, sourceOptions)) {
      try {
        const sourceHost = await readLaunchSourceHost(db, row.projectId, hostId, sourceOptions);
        if (
          protectedFlowDemand &&
          !(await qualifiesTaskLaunchIsolationHost(db, hostId, protectedFlowDemand))
        )
          continue;
        qualifiedSource = true;
        const accepted = await promoteStoredTaskLaunch(db, request, {
          requestId: row.id, stateVersion: row.stateVersion, payloadDigest: row.payloadDigest,
          sourceRevision: input.sourceRevision, metadataToken: input.metadataToken, sourceHost,
          placement: policy,
          qualificationId: input.qualificationId,
          attemptNumber: input.attemptNumber,
          ...(input.request.placement ? { requestPlacement: input.request.placement } : {}),
          isolation: input.isolation,
          flowAssets: preview.isolationFlowAssets ?? undefined,
        }, restoredSource);
        if (accepted) {
          log.info(
            {
              requestId: row.id,
              taskId: row.taskId,
              projectId: row.projectId,
              intentId: accepted.intentId,
              hostId,
            },
            "pending-source-task-launch-promoted",
          );
          runEventWakeBus.wakeProjection();
        }
        return;
      } catch (error) {
        if (!isMaisterError(error)) throw error;
        if (error.details?.reason === "launch_request_state_changed") return;
        if (error.code !== "EXECUTOR_UNAVAILABLE" && error.details?.reason !== "project_binding_required" &&
          error.details?.reason !== "shared_root_host_conflict") throw error;
        reasons.add(sourceWaitDetail(error));
        log.debug({ requestId: row.id, hostId, reason: error.details?.reason, code: error.code }, "source host skipped");
      }
    }
    if (protectedFlowDemand && !qualifiedSource) {
      await finishPendingSource(db, row, "launch_isolation_unavailable");
      return;
    }
    const [only] = reasons;
    await recordSourceWait(db, row, started, reasons.size === 1 ? only : "waiting_for_source_verification");
  } catch (error) {
    if (!isMaisterError(error) || !["UNAUTHORIZED", "CONFLICT", "CONFIG", "PRECONDITION"].includes(error.code)) throw error;
    const reason = String(error.details?.reason ?? "launch_source_requires_review");
    const changed = await finishPendingSource(db, row, reason);
    // Historical envelopes lacking an attempt cannot authorize invalidation.
    if (changed && reason === "qualification_evidence_stale" && input.qualificationId &&
        input.attemptNumber !== undefined && row.executionWitness) {
      const [qual] = await db.select({ author: taskQualifications.authorKind })
        .from(taskQualifications).where(and(
          eq(taskQualifications.id, input.qualificationId),
          eq(taskQualifications.taskId, row.taskId),
          eq(taskQualifications.projectId, row.projectId),
        ));
      if (qual && qual.author !== "user") {
        const requested = await requestTaskRequalificationIfCurrent(db, {
          projectId: row.projectId,
          taskId: row.taskId,
          qualificationId: input.qualificationId,
          inputRevision: row.executionWitness.inputRevision,
          targetRevision: row.executionWitness.targetRevision,
          attemptNumber: input.attemptNumber,
        });
        log.warn({ requestId: row.id, taskId: row.taskId, requested },
          "pending-source-qualification-evidence-stale");
      }
    }
  }
}

const sourceConstraints = new Set([
  "task_launch_request_identity", "task_launch_request_revision", "task_launch_request_state",
  "task_launch_request_project", "task_launch_shared_reservation", "task_launch_intents_shape_check",
  "stage_d_placement_writer", "direct_task_assignment_writer_required",
]);

/** Drizzle errors carry the full input snapshot in both the query and nested causes. */
function logSourceFailure(requestId: string, error: unknown): void {
  const pg = pgErrorOf(error);
  const errorType = error instanceof DrizzleQueryError ? "DrizzleQueryError"
    : isMaisterError(error) ? "MaisterError"
      : error instanceof z.ZodError ? "ZodError" : pg ? "PostgresError" : "UnknownError";

  log.error({
    requestId: z.uuid().safeParse(requestId).data,
    phase: "pending_source",
    errorType,
    sqlState: pg?.code,
    constraint: pg?.constraint && sourceConstraints.has(pg.constraint) ? pg.constraint : undefined,
  }, "task launch source reconciliation failed");
}

/** Read-only source probes may race. Promotion and terminal outcomes compare the original request revision. */
export async function reconcilePendingTaskLaunchSources(db: Db, cursor?: SourceCursor): Promise<SourceCursor | undefined> {
  const rows = await db.select({
    row: taskLaunchRequests, started: sql<string>`statement_timestamp()::text`, expired: sql<boolean>`${taskLaunchRequests.sourceDeadline} <= statement_timestamp()`,
  }).from(taskLaunchRequests).where(and(
    eq(taskLaunchRequests.state, "pending_source"),
    cursor ? sql`(${taskLaunchRequests.sourceDeadline}, ${taskLaunchRequests.id}) >
      (${cursor.deadline.toISOString()}::timestamptz, ${cursor.requestId})` : undefined,
  )).orderBy(asc(taskLaunchRequests.sourceDeadline), asc(taskLaunchRequests.id)).limit(readBatchSize);
  for (let offset = 0; offset < rows.length; offset += 4) {
    const batch = rows.slice(offset, offset + 4);
    const outcomes = await Promise.allSettled(batch.map(({ row, expired, started }) => resolvePendingSource(db, row, expired, started)));
    outcomes.forEach((outcome, index) => {
      if (outcome.status === "rejected")
        logSourceFailure(batch[index].row.id, outcome.reason);
    });
  }
  const last = rows.at(-1)?.row;
  return rows.length === readBatchSize && last?.sourceDeadline
    ? { deadline: last.sourceDeadline, requestId: last.id } : undefined;
}
