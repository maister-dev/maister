import "server-only";

import { prepareTaskAgentFiles, type TaskAgentFiles } from "./launch-agent-files";
import type { Db } from "@/lib/execution-host/db";
import type { C2ClaimGuard } from "@/lib/scheduler/c2-eligibility";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { TaskLaunchPlacementPolicy, TaskLaunchRequest, TaskLaunchV2Request } from "./launch-schema";
import type { TokenTaskLaunchPrincipal } from "./launch-token";
import type { TaskLaunchServerSource, TaskLaunchServerSourceSnapshot } from "./launch-server-source";
import type { TaskLaunchLifecycle, TaskLaunchV2Receipt } from "./launch-v2-receipt";
import type { TaskIsolationPreview } from "./launch-isolation";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { projects, taskLaunchHostReservations, taskLaunchIntents, taskLaunchRequests, taskLaunchSourceWaits, tasks } from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { resolvePolicy, placementToken, assertPinnedPolicyScope, pendingLaunchEnvelope } from "./launch-placement-policy";
import { getLatestAssignment } from "@/lib/execution-host/assignments";
import { probeHostCapacityWaitReason } from "@/lib/execution-host/host-capacity";
import { projectHostPageLimit, readProjectHostCursor, signProjectHostCursor } from "@/lib/execution-host/project-host-cursor";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { resolveAgentFlowTaskLaunchSource } from "@/lib/agents/flow-launch-authority";
import { requiresLaunchUnattended } from "@/lib/runs/execution-policy";
import { assertScheduledTaskLaunchClaim, scheduledTaskLaunchWitness } from "@/lib/scheduled-launches/launch-authority";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import { assertTaskLaunchReadAuthority, assertTaskLaunchUserAuthority } from "./launch-authority";
import { assertAutomaticRequestKey, assertPendingSourceAutomaticReadiness } from "./launch-automatic";
import { cancelInteractiveTaskLaunch, cancelLockedTaskLaunch, cancelTokenTaskLaunch } from "./launch-cancel";
import { assertAutomaticArmAvailable, interactiveTaskLaunchAuthority, schedulerTaskLaunchAuthority, tokenTaskLaunchAuthority } from "./launch-intent";
import {
  assertTaskLaunchTokenAuthentication, assertTaskLaunchTokenAuthority, assertTaskLaunchTokenReadAuthority,
} from "./launch-token";
import { assertNoPendingSourceReservation, lockTaskLaunchBoundRun, lockTaskLaunchProject, lockTaskLaunchReservation } from "./launch-locks";
import { assertNoReopenedPrimaryReviewRun } from "./primary-execution";
import { launchRefusal } from "./launch-refusal";
import { launchRequestRole } from "./launch-role";
import { lockTaskLaunchIsolationSettings, previewTaskIsolation } from "./launch-isolation";
import { lockedTaskIsolationWitness } from "./launch-isolation-capture";
import {
  taskLaunchPolicyNeutralPreview,
  taskLaunchPolicyRawMetadataToken,
} from "./launch-resolution";
import {
  buildTaskLaunchExecutionWitness,
  projectFlowLaunchTarget,
  resolveAssignedTaskLaunchSelection,
} from "./launch-target-assignment";
import { AGENT_TASK_CONTRACT_SHA256 } from "@/lib/run-results/agent-task-schema";
import {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
} from "./agent-attachment-digest";
import { agentProjectLinks } from "@/lib/db/schema";
import { interactiveTaskLaunchV2BodySchema, taskLaunchPlacementSchema } from "./launch-schema";
import {
  assertStoredTaskLaunchServerSource,
  assertTaskLaunchServerSource,
  isPrimaryFlowServerSourceKind,
} from "./launch-server-source";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForIntent,
} from "@/lib/scheduler/attachment-capacity";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE, TASK_LAUNCH_V2_MEDIA_TYPE, taskLaunchPlacementWaitReasonSchema, taskLaunchReadinessDetailSchema } from "./launch-v2-receipt";

const log = pino({
  name: "task-launch-v2",
  level: process.env.LOG_LEVEL ?? "info",
});

export const taskLaunchV2MediaType = TASK_LAUNCH_V2_MEDIA_TYPE;
type LaunchEnvelope = typeof taskLaunchRequests.$inferSelect;
type PlacementSelection = Pick<TaskLaunchV2Request, "placement" | "executionHostId">;
type PlacementProject = typeof projects.$inferSelect;
type Replacement = Readonly<{ requestId: string; expectedStateVersion: number }>;
type TokenAudit = (tx: Db) => Promise<void>;
type VersionedServerSourceKind = "delegated_child" | "execution_plan" | "agent_trigger";
type LaunchActor = Readonly<{
  kind: "session_user";
  principal: InteractiveTaskLaunchPrincipal;
  reservationLane?: "concurrent";
  helperAuxiliary?: true;
  serverSource?: TaskLaunchServerSource;
}> | Readonly<{
  kind: "project_token";
  principal: TokenTaskLaunchPrincipal;
  recordAudit: TokenAudit;
}> | Readonly<{
  kind: "system";
  principalId: "scheduler";
  schedulerClaim?: C2ClaimGuard;
}> | Readonly<{
  kind: "system";
  principalId: `scheduled_task:${string}`;
  source: TaskLaunchServerSource;
  claimId: string;
}> | Readonly<{
  kind: "system";
  principalId: `${VersionedServerSourceKind}:${string}`;
  serverSource: TaskLaunchServerSource;
  recordAudit?: TokenAudit;
}>;
const terminalWitnessSchema = z.strictObject({
  reason: z.string().min(1).max(128),
  requestKey: z.string().max(256).optional(),
  actorId: z.string().min(1).optional(),
  successorRequestId: z.string().min(1).max(128).optional(),
});

export function acceptsTaskLaunchV2(request: Request): boolean {
  return acceptsTaskLaunchMedia(request, taskLaunchV2MediaType);
}

export function acceptsTaskLaunchLifecycle(request: Request): boolean {
  return acceptsTaskLaunchMedia(request, TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE);
}

function acceptsTaskLaunchMedia(request: Request, expectedMedia: string): boolean {
  return (request.headers.get("accept") ?? "").split(",").some((option) => {
    const [media, ...parameters] = option.toLowerCase().split(";");
    return media.trim() === expectedMedia &&
      !parameters.some((parameter) => /^q\s*=\s*0(?:\.0*)?$/u.test(parameter.trim()));
  });
}

export function taskLaunchLifecycleResponse(body: unknown): NextResponse {
  return NextResponse.json(body, {
    headers: { "Content-Type": TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE, "Cache-Control": "private, no-store", Vary: "Accept" },
  });
}

export function hasTaskLaunchV2Body(request: Request): boolean {
  return request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === taskLaunchV2MediaType;
}

export function requiresTaskLaunchV2Receipt(): NextResponse {
  return NextResponse.json({
    code: "PRECONDITION",
    message: "This request requires versioned task launch receipts",
    details: { reason: "receipt_requires_v2" },
  }, { status: 406, headers: { "Cache-Control": "no-store", Vary: "Accept" } });
}

export function taskLaunchV2Response(body: unknown, status = 200, location?: string): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      "Content-Type": taskLaunchV2MediaType,
      "Cache-Control": "no-store",
      Vary: "Accept",
      ...(location ? { Location: location } : {}),
    },
  });
}

export function readTaskLaunchPlacementOptions(request: Request): PlacementSelection {
  const params = new URL(request.url).searchParams;
  if (params.getAll("placement").length > 1 || params.getAll("executionHostId").length > 1)
    throw launchRefusal("launch_options_invalid", "CONFIG");
  const placement = params.get("placement");
  const executionHostId = params.get("executionHostId") ?? undefined;
  if (placement === null) return { executionHostId };
  if (placement === "anyEligible" && executionHostId === undefined)
    return { placement: { kind: "anyEligible" } };
  const pinned = taskLaunchPlacementSchema.safeParse({ kind: placement, executionHostId });
  if (placement !== "pinned" || !pinned.success)
    throw launchRefusal("launch_options_invalid", "CONFIG");
  return { placement: pinned.data };
}

async function prepareTaskLaunchV2Preview(
  db: Db,
  taskId: string,
  input: Partial<TaskLaunchRequest> & PlacementSelection,
  serverSource?: TaskLaunchServerSourceSnapshot,
  options?: Readonly<{ helperAuxiliary?: boolean; agentFiles?: TaskAgentFiles }>,
) {
  const { project, metadataToken, rawMetadata, task, resolvedAgentId, resolvedAgentBase, resolvedFlowId, isolationSlots, isolationFlowRevisionId, isolationCapture } =
    await taskLaunchPolicyNeutralPreview(db, taskId, input, serverSource, options);
  const policy = await resolvePolicy(db, project, input);
  await assertPinnedPolicyScope(db, project, policy);
  return {
    taskId,
    taskRevision: task.revision,
    targetRevision: task.targetRevision,
    resolvedAgentId,
    resolvedAgentBase,
    resolvedFlowId,
    settingsToken: placementToken(metadataToken, project, policy),
    placement: policy,
    metadataToken,
    rawMetadata,
    projectId: project.id,
    isolationSlots,
    isolationFlowRevisionId,
    isolationCapture,
  };
}

/** A qualified host cannot grant a principal permission to launch protected work. */
export function taskIsolationForPrincipal(
  isolation: TaskIsolationPreview,
  principalKind: LaunchActor["kind"],
): TaskIsolationPreview {
  if (principalKind === "session_user") return isolation;
  return {
    ...isolation,
    slots: isolation.slots.map((slot) =>
      slot.class === "isolated" && slot.eligible
        ? { ...slot, eligible: false, reason: "launch_isolation_unavailable", action: null }
        : slot,
    ),
  };
}

async function manualHelperSource(
  db: Db,
  projectId: string,
  taskId: string,
  selection: Partial<TaskLaunchRequest>,
): Promise<TaskLaunchServerSourceSnapshot | undefined> {
  if (!selection.agentId) return undefined;
  const source = await resolveAgentFlowTaskLaunchSource(db, {
    agentId: selection.agentId,
    projectId,
    taskId,
    trigger: { source: "manual" },
    launchOverrideRunnerId: selection.runnerId,
    workspace: selection.workspace,
  });

  return source?.snapshot;
}

export async function taskLaunchV2Preview(
  db: Db,
  taskId: string,
  input: Partial<TaskLaunchRequest> & PlacementSelection,
  options?: Readonly<{ helperAuxiliary?: boolean }>,
) {
  let source: TaskLaunchServerSourceSnapshot | undefined;
  if (input.agentId && options?.helperAuxiliary) {
    const [scope] = await db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, taskId));
    if (!scope) throw launchRefusal("launch_not_found", "PRECONDITION");
    source = await manualHelperSource(db, scope.projectId, taskId, input);
  }
  const { metadataToken: _metadataToken, rawMetadata, projectId, resolvedAgentId, resolvedAgentBase: _agentBase, resolvedFlowId: _flowId, isolationSlots, isolationFlowRevisionId, isolationCapture: _capture, ...snapshot } =
    await prepareTaskLaunchV2Preview(db, taskId, input, source, options);
  const isolation = await previewTaskIsolation(db, {
    projectId, slots: isolationSlots, placement: snapshot.placement,
    flowRevisionId: isolationFlowRevisionId, agentId: resolvedAgentId ?? input.agentId,
  });
  if (isolation.slots.some(({ class: isolationClass }) => isolationClass === "isolated") &&
      await taskLaunchPolicyRawMetadataToken(db, taskId, input, source, options) !== rawMetadata)
    throw launchRefusal("launch_settings_changed");

  return { ...snapshot, isolation };
}

/** Project-authorized labels for a launch picker. No credential or connection facts are exposed. */
export async function projectEnrolledLaunchChoices(
  db: Db, project: Pick<PlacementProject, "id" | "executionHostSourceRevision">, actorId: string, url?: string,
) {
  const scope = { actorId, projectId: project.id, audience: "launch" as const };
  const after = url ? readProjectHostCursor(url, scope) : undefined;
  const { rows } = await db.execute<{ id: string; displayName: string }>(sql`
    SELECT host.id, host.display_name AS "displayName"
    FROM execution_host_project_grants scope
    JOIN projects project ON project.id = scope.project_id
    JOIN execution_host_enrollments enrollment ON enrollment.host_id = scope.host_id
    JOIN execution_hosts host ON host.id = scope.host_id
    LEFT JOIN users owner ON owner.id = enrollment.owner_user_id
    LEFT JOIN execution_host_project_offers offer ON offer.host_id = scope.host_id
      AND offer.project_id = scope.project_id AND offer.revision = scope.offer_revision
    WHERE scope.project_id = ${project.id}
      AND project.archived_at IS NULL
      AND scope.source_revision = project.execution_host_source_revision::text
      AND scope.source_revision = ${project.executionHostSourceRevision.toString()}
      AND scope.revoked_at IS NULL AND host.retired_at IS NULL
      AND host.kind = 'outbound'
      AND enrollment.credential_revoked_at IS NULL
      AND (enrollment.owner_user_id IS NULL OR (owner.account_status = 'active'
        AND offer.revision IS NOT NULL AND offer.withdrawn_at IS NULL))
      ${after ? sql`AND (host.display_name, host.id) > (${after.displayName}, ${after.id})` : sql``}
    ORDER BY host.display_name, host.id LIMIT ${projectHostPageLimit + 1}
  `);
  const hosts = rows.slice(0, projectHostPageLimit);
  const last = hosts.at(-1);
  return { hosts, nextCursor: last && rows.length > hosts.length ? signProjectHostCursor(scope, last) : null };
}

// A receipt reads the original placement and source witness across upgrades.
// Admission-only columns added later are not part of that read contract.
const receiptColumns = {
  id: taskLaunchRequests.id,
  projectId: taskLaunchRequests.projectId,
  taskId: taskLaunchRequests.taskId,
  state: taskLaunchRequests.state,
  stateVersion: taskLaunchRequests.stateVersion,
  policyKind: taskLaunchRequests.policyKind,
  policyHostId: taskLaunchRequests.policyHostId,
  requestedAt: taskLaunchRequests.requestedAt,
  sourceDeadline: taskLaunchRequests.sourceDeadline,
  requestWitness: taskLaunchRequests.requestWitness,
  terminalWitness: taskLaunchRequests.terminalWitness,
};
type ReceiptEnvelope = Pick<LaunchEnvelope, keyof typeof receiptColumns>;

function storedPlacement(row: ReceiptEnvelope): TaskLaunchPlacementPolicy {
  return taskLaunchPlacementSchema.parse(row.policyKind === "pinned"
    ? { kind: "pinned", executionHostId: row.policyHostId }
    : { kind: row.policyKind });
}

function initialRequestReceipt(row: ReceiptEnvelope): Extract<TaskLaunchV2Receipt, { kind: "pendingSource" }> {
  const requestedRef = row.requestWitness?.requestedRef;
  if (typeof requestedRef !== "string" || !row.sourceDeadline)
    throw new Error("A project launch has no original source request");
  return {
    schemaVersion: 2 as const, requestId: row.id, stateVersion: 1,
    kind: "pendingSource" as const, requestedAt: row.requestedAt.toISOString(),
    deadline: row.sourceDeadline.toISOString(), placement: storedPlacement(row),
    requestedRef, reason: "waiting_for_source_verification", readinessDetail: "waiting_for_source_verification",
  };
}

async function requestLifecycle(db: Db, row: ReceiptEnvelope): Promise<TaskLaunchLifecycle> {
  const { requestedRef, deadline } = initialRequestReceipt(row);
  const project = (
    receipt: TaskLaunchV2Receipt,
    settlement?: TaskLaunchLifecycle["settlement"],
  ): TaskLaunchLifecycle => ({
    schemaVersion: 1, receipt, source: { requestedRef, deadline }, ...(settlement ? { settlement } : {}),
  });
  const base = { schemaVersion: 2 as const, requestId: row.id, stateVersion: Number(row.stateVersion) };
  if (row.state === "cancelled" || row.state === "expired" || row.state === "held" || row.state === "replaced") {
    const terminal = terminalWitnessSchema.parse(row.terminalWitness);
    return project({
      ...base, kind: row.state, reason: terminal.reason,
      ...(terminal.successorRequestId ? { successorRequestId: terminal.successorRequestId } : {}),
    });
  }
  if (row.state === "pending_source") {
    const [wait] = await db.select({ detail: taskLaunchSourceWaits.detail }).from(taskLaunchSourceWaits)
      .where(eq(taskLaunchSourceWaits.requestId, row.id));
    const receipt = initialRequestReceipt(row);
    if (!wait) return project(receipt);
    const readinessDetail = taskLaunchReadinessDetailSchema.exclude(["ready"]).parse(wait.detail);
    return project({ ...receipt, readinessDetail });
  }
  const [accepted] = await db.select({
    id: taskLaunchIntents.id, state: taskLaunchIntents.state, reason: taskLaunchIntents.reason,
    projectId: taskLaunchIntents.projectId, agentLinkId: taskLaunchIntents.agentLinkId,
    executionWitness: taskLaunchIntents.executionWitness, settingsSnapshot: taskLaunchIntents.settingsSnapshot,
    effectiveExecutionHostId: taskLaunchIntents.effectiveExecutionHostId,
    dispatchCommittedAt: taskLaunchIntents.dispatchCommittedAt,
    stateVersion: taskLaunchIntents.stateVersion,
    acceptedAt: taskLaunchIntents.acceptedAt, settingsDigest: taskLaunchIntents.settingsDigest,
    runId: taskLaunchIntents.runId, hostId: taskLaunchHostReservations.hostId,
    originalRunId: taskLaunchIntents.originalRunId, terminalOutcome: taskLaunchIntents.terminalOutcome,
  }).from(taskLaunchIntents).leftJoin(taskLaunchHostReservations,
    eq(taskLaunchHostReservations.intentId, taskLaunchIntents.id),
  ).where(eq(taskLaunchIntents.id, row.id));
  if (!accepted) throw new Error("An accepted project launch has no immutable intent");
  const current = { ...base, stateVersion: base.stateVersion + accepted.stateVersion - 1 };
  if (accepted.state === "cancelled") {
    const [successor] = await db.select({ id: taskLaunchRequests.id }).from(taskLaunchRequests).where(and(
      eq(taskLaunchRequests.projectId, row.projectId), eq(taskLaunchRequests.taskId, row.taskId),
      eq(taskLaunchRequests.operation, "replace"), eq(taskLaunchRequests.policyVersion, 2),
      sql`${taskLaunchRequests.requestWitness}->'replacement'->>'requestId' = ${row.id}`,
    )).limit(1);
    if (successor) return project({ ...current, kind: "replaced", reason: "launch_replaced", successorRequestId: successor.id });
  }
  if (accepted.state === "cancelled" || accepted.state === "held" || accepted.state === "failed")
    return project({ ...current, kind: accepted.state, reason: accepted.reason ?? "launch_unavailable" });
  const placement = storedPlacement(row);
  const waitingForDispatch =
    accepted.state === "queued" ||
    (accepted.state === "run_bound" && !accepted.dispatchCommittedAt);
  let effectiveReason = accepted.reason;
  if (
    effectiveReason === null &&
    accepted.settingsSnapshot.kind === "agent" &&
    waitingForDispatch
  ) {
    const attachmentCap = await checkAttachmentCapacityForIntent(db, accepted);

    if (attachmentCap && !attachmentCap.available) {
      effectiveReason = ATTACHMENT_CAPACITY_WAIT_REASON;
    }
  }
  if (effectiveReason === null && waitingForDispatch && !accepted.hostId) {
    const targetHostId =
      placement.kind === "pinned"
        ? placement.executionHostId
        : accepted.effectiveExecutionHostId;

    if (targetHostId) {
      const owner = accepted.runId
        ? await getLatestAssignment(db, accepted.runId)
        : null;

      effectiveReason = await probeHostCapacityWaitReason(
        db,
        targetHostId,
        owner?.state === "active" ? owner.id : undefined,
      );
    }
  }
  const readinessDetail = taskLaunchReadinessDetailSchema.safeParse(effectiveReason);
  const queueReason = taskLaunchPlacementWaitReasonSchema.safeParse(effectiveReason);
  const readinessWait = readinessDetail.success && readinessDetail.data !== "ready"
    ? { readinessDetail: readinessDetail.data } : {};
  const placed = {
    ...current, intentId: accepted.id,
    acceptedAt: accepted.acceptedAt.toISOString(), settingsDigest: accepted.settingsDigest,
    placement, runId: accepted.runId,
    ...(queueReason.success ? { queueReason: queueReason.data } : readinessDetail.success
      ? { queueReason: "launch_runner_readiness_required" as const } : {}),
  };
  const receipt = accepted.hostId ? { ...placed, kind: "bound" as const, actualExecutionHostId: accepted.hostId }
    : { ...placed, ...readinessWait, kind: "accepted" as const, actualExecutionHostId: null };
  if (accepted.state !== "settled") return project(receipt);
  if (!accepted.originalRunId || !accepted.terminalOutcome)
    throw new Error("A settled versioned launch is missing its original Run or terminal outcome");
  return project(receipt, {
    originalRunId: accepted.originalRunId, runId: accepted.runId, terminalOutcome: accepted.terminalOutcome,
  });
}

async function requestReceipt(db: Db, row: LaunchEnvelope): Promise<TaskLaunchV2Receipt> {
  return (await requestLifecycle(db, row)).receipt;
}

/** Called only after the current project's launch authority has been checked. */
export async function activeVersionedTaskLaunch(
  db: Db,
  projectId: string,
  taskId: string,
  purpose: "primary" | "helper",
): Promise<{
  lifecycle: TaskLaunchLifecycle;
  placement: TaskLaunchPlacementPolicy;
} | "competing" | null> {
  const [row] = await db.select({
    ...receiptColumns, executionWitness: taskLaunchRequests.executionWitness,
  }).from(taskLaunchRequests)
    .leftJoin(taskLaunchIntents, eq(taskLaunchIntents.id, taskLaunchRequests.id))
    .where(and(
      eq(taskLaunchRequests.projectId, projectId), eq(taskLaunchRequests.taskId, taskId),
      eq(taskLaunchRequests.policyVersion, 2), eq(taskLaunchRequests.reservationLane, "ordinary"),
      sql`(${taskLaunchRequests.state} IN ('pending_source','held') OR ${taskLaunchRequests.state} = 'accepted'
        AND ${taskLaunchIntents.state} IN ('queued','preparing','run_bound','held'))`,
    )).limit(1);
  if (!row) return null;
  if ((launchRequestRole(row) === "auxiliary") !== (purpose === "helper")) return "competing";

  return { lifecycle: await requestLifecycle(db, row), placement: storedPlacement(row) };
}

export async function versionedTaskLaunchForUser(db: Db, requestId: string, userId: string) {
  return (await versionedTaskLaunchLifecycleForUser(db, requestId, userId))?.receipt ?? null;
}

export async function versionedTaskLaunchLifecycleForUser(db: Db, requestId: string, userId: string) {
  return db.transaction((tx) => readVersionedTaskLaunch(tx, requestId, (projectId) => assertTaskLaunchReadAuthority(tx, projectId, userId)));
}

export async function versionedTaskLaunchForToken(db: Db, requestId: string, token: TokenTaskLaunchPrincipal) {
  return (await db.transaction((tx) => readVersionedTaskLaunch(tx, requestId, (projectId) => assertTaskLaunchTokenReadAuthority(tx, token, projectId))))?.receipt ?? null;
}

export async function versionedTaskLaunchForTokenWrite(db: Db, requestId: string, token: TokenTaskLaunchPrincipal) {
  return (await db.transaction((tx) => readVersionedTaskLaunch(tx, requestId, (projectId) => assertTaskLaunchTokenAuthority(tx, token, projectId, ["launchRun"]))))?.receipt ?? null;
}

async function readVersionedTaskLaunch(db: Db, requestId: string, authorize: (projectId: string) => Promise<void>) {
  const [row] = await db.select(receiptColumns).from(taskLaunchRequests)
    .where(and(eq(taskLaunchRequests.id, requestId), eq(taskLaunchRequests.policyVersion, 2)));
  if (!row) return null;
  try {
    await authorize(row.projectId);
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED")
      throw launchRefusal("launch_not_found", "PRECONDITION");
    throw error;
  }
  return requestLifecycle(db, row);
}

export function acceptVersionedInteractiveTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  request: TaskLaunchV2Request,
  requestKey: string,
  replacement?: Replacement,
) {
  assertInteractiveTaskLaunchPrincipal(principal);
  return acceptVersionedTaskLaunch(db, { kind: "session_user", principal }, request, requestKey, replacement);
}

export function acceptVersionedConcurrentTaskLaunch(
  db: Db, principal: InteractiveTaskLaunchPrincipal, request: TaskLaunchV2Request, requestKey: string,
) {
  assertInteractiveTaskLaunchPrincipal(principal);
  return acceptVersionedTaskLaunch(db, { kind: "session_user", principal, reservationLane: "concurrent" }, request, requestKey);
}

export async function acceptVersionedInteractiveHelperTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  request: TaskLaunchV2Request,
  requestKey: string,
  replacement?: Replacement,
) {
  assertInteractiveTaskLaunchPrincipal(principal);
  return acceptVersionedTaskLaunch(
    db,
    { kind: "session_user", principal, helperAuxiliary: true },
    request,
    requestKey,
    replacement,
  );
}

export async function acceptVersionedTokenTaskLaunch(
  db: Db,
  principal: TokenTaskLaunchPrincipal,
  request: TaskLaunchV2Request,
  requestKey: string,
  recordAudit: TokenAudit,
  replacement?: Replacement,
) {
  await assertTaskLaunchTokenAuthentication(db, principal);
  return acceptVersionedTaskLaunch(db, { kind: "project_token", principal, recordAudit }, request, requestKey, replacement);
}

async function assertVersionedLaunchActor(db: Db, actor: LaunchActor, projectId: string): Promise<void> {
  if (actor.kind === "session_user") {
    await assertTaskLaunchUserAuthority(db, projectId, actor.principal.userId, ["launchRun"]);
    if (actor.serverSource) {
      if (actor.serverSource.snapshot.projectId !== projectId)
        throw launchRefusal("launch_source_unavailable", "PRECONDITION");
      await assertStoredTaskLaunchServerSource(db, actor.serverSource.snapshot);
    }
    return;
  }
  if (actor.kind === "project_token") return assertTaskLaunchTokenAuthority(db, actor.principal, projectId, ["launchRun"]);
  if ("source" in actor) {
    if (actor.source.snapshot.projectId !== projectId) throw launchRefusal("launch_source_unavailable", "PRECONDITION");
    return assertScheduledTaskLaunchClaim(db, actor.source, actor.claimId);
  }
  if ("serverSource" in actor) {
    if (actor.serverSource.snapshot.projectId !== projectId) throw launchRefusal("launch_source_unavailable", "PRECONDITION");
    return assertStoredTaskLaunchServerSource(db, actor.serverSource.snapshot);
  }
  return schedulerTaskLaunchAuthority().assert(db, projectId, ["launchRun"]);
}

/** Keep the verified source receipt immutable and cancel the accepted intent in the successor transaction. */
async function replaceVersionedRequest(
  tx: Db, actor: LaunchActor, task: typeof tasks.$inferSelect, replacement: Replacement, requestId: string,
  successorWitness: LaunchEnvelope["executionWitness"],
): Promise<void> {
  const [prior] = await tx.select().from(taskLaunchRequests).where(and(
    eq(taskLaunchRequests.id, replacement.requestId), eq(taskLaunchRequests.taskId, task.id),
    eq(taskLaunchRequests.projectId, task.projectId), eq(taskLaunchRequests.policyVersion, 2),
  )).for("update");
  if (!prior || launchRequestRole(prior) !== (successorWitness?.role ?? "primary"))
    throw launchRefusal("launch_state_changed");
  if (prior.state === "accepted") {
    if (actor.kind === "system") throw launchRefusal("launch_state_changed");
    const authority = actor.kind === "session_user"
      ? interactiveTaskLaunchAuthority(actor.principal) : tokenTaskLaunchAuthority(actor.principal);
    const [intent] = await tx.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, prior.id)).for("update");
    if (!intent) throw launchRefusal("launch_state_changed");
    if (requiresLaunchUnattended(intent.settingsSnapshot.executionPolicy))
      await authority.assert(tx, task.projectId, ["launchRun", "launchUnattended"]);
    const intentRevision = replacement.expectedStateVersion - Number(prior.stateVersion) + 1;
    await cancelLockedTaskLaunch(tx, intent, { expectedStateVersion: intentRevision, receipt: null, actor: authority.actor });
    return;
  }
  if (!["pending_source", "held"].includes(prior.state) || prior.stateVersion !== BigInt(replacement.expectedStateVersion))
    throw launchRefusal("launch_state_changed");

  await tx.update(taskLaunchRequests).set({
    state: "replaced", stateVersion: prior.stateVersion + 1n,
    terminalWitness: { reason: "launch_replaced", successorRequestId: requestId },
  }).where(eq(taskLaunchRequests.id, prior.id));
}

export async function acceptVersionedSchedulerTaskLaunch(
  db: Db, taskId: string, requestKey: string, schedulerClaim?: C2ClaimGuard,
) {
  const preview = await prepareTaskLaunchV2Preview(db, taskId, {});
  return acceptVersionedTaskLaunch(db, { kind: "system", principalId: "scheduler", schedulerClaim }, {
    taskId,
    expectedTaskRevision: preview.taskRevision,
    expectedTargetRevision: preview.targetRevision,
    expectedSettingsToken: preview.settingsToken,
  }, requestKey);
}

export async function acceptVersionedScheduledTaskLaunch(
  db: Db,
  source: TaskLaunchServerSource,
  claimId: string,
  selection: Omit<TaskLaunchRequest, "expectedTaskRevision" | "expectedSettingsToken">,
) {
  assertTaskLaunchServerSource(source);
  const witness = scheduledTaskLaunchWitness(source);
  if (selection.taskId !== source.snapshot.taskId) throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  const preview = await prepareTaskLaunchV2Preview(db, selection.taskId, selection, source.snapshot);
  const request = interactiveTaskLaunchV2BodySchema.parse({
    ...selection, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
  });
  return acceptVersionedTaskLaunch(db, {
    kind: "system", principalId: `scheduled_task:${source.snapshot.id}`, source, claimId,
  }, request, witness.reservationId);
}

/** Schedule recovery looks up its original envelope before any new settings or setup work. */
export async function findVersionedScheduledTaskLaunch(db: Db, scope: TaskLaunchServerSourceSnapshot, reservationId: string): Promise<TaskLaunchV2Receipt | null> {
  const [row] = await db.select().from(taskLaunchRequests).where(and(
    eq(taskLaunchRequests.taskId, scope.taskId), eq(taskLaunchRequests.projectId, scope.projectId),
    eq(taskLaunchRequests.principalKind, "system"), eq(taskLaunchRequests.principalId, `scheduled_task:${scope.id}`),
    eq(taskLaunchRequests.operation, "launch"), eq(taskLaunchRequests.policyVersion, 2),
    eq(taskLaunchRequests.requestKey, reservationId),
  ));
  return row ? requestReceipt(db, row) : null;
}

const VERSIONED_SERVER_SOURCE_KINDS = new Set<string>([
  "delegated_child",
  "execution_plan",
  "agent_trigger",
]);

export async function acceptVersionedServerTaskLaunch(
  db: Db,
  source: TaskLaunchServerSource,
  selection: Omit<TaskLaunchRequest, "expectedTaskRevision" | "expectedSettingsToken"> & PlacementSelection,
  requestKey: string,
  audit?: Readonly<{ recordSuccessAudit?: TokenAudit }>,
) {
  assertTaskLaunchServerSource(source);
  if (
    !VERSIONED_SERVER_SOURCE_KINDS.has(source.snapshot.kind) ||
    selection.taskId !== source.snapshot.taskId
  )
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  const kind = source.snapshot.kind as VersionedServerSourceKind;
  const preview = await prepareTaskLaunchV2Preview(db, selection.taskId, selection, source.snapshot);
  const request = interactiveTaskLaunchV2BodySchema.parse({
    ...selection,
    expectedTaskRevision: preview.taskRevision,
    expectedSettingsToken: preview.settingsToken,
  });
  return acceptVersionedTaskLaunch(
    db,
    {
      kind: "system",
      principalId: `${kind}:${source.snapshot.id}`,
      serverSource: source,
      ...(audit?.recordSuccessAudit ? { recordAudit: audit.recordSuccessAudit } : {}),
    },
    request,
    requestKey,
  );
}

export async function acceptVersionedInteractiveSourceTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  source: TaskLaunchServerSource,
  selection: Omit<TaskLaunchRequest, "expectedTaskRevision" | "expectedSettingsToken"> & PlacementSelection,
  requestKey: string,
) {
  assertInteractiveTaskLaunchPrincipal(principal);
  assertTaskLaunchServerSource(source);
  if (
    source.snapshot.kind !== "agent_trigger" ||
    selection.taskId !== source.snapshot.taskId
  )
    throw launchRefusal("launch_source_authority_required", "PRECONDITION");
  const preview = await prepareTaskLaunchV2Preview(db, selection.taskId, selection, source.snapshot);
  const request = interactiveTaskLaunchV2BodySchema.parse({
    ...selection,
    expectedTaskRevision: preview.taskRevision,
    expectedSettingsToken: preview.settingsToken,
  });
  return acceptVersionedTaskLaunch(
    db,
    { kind: "session_user", principal, serverSource: source },
    request,
    requestKey,
  );
}

export async function findVersionedServerTaskLaunch(
  db: Db,
  scope: Pick<TaskLaunchServerSourceSnapshot, "kind" | "id" | "projectId" | "taskId">,
  requestKey: string,
): Promise<TaskLaunchV2Receipt | null> {
  const [row] = await db.select().from(taskLaunchRequests).where(and(
    eq(taskLaunchRequests.taskId, scope.taskId),
    eq(taskLaunchRequests.projectId, scope.projectId),
    eq(taskLaunchRequests.principalKind, "system"),
    eq(taskLaunchRequests.principalId, `${scope.kind}:${scope.id}`),
    eq(taskLaunchRequests.operation, "launch"),
    eq(taskLaunchRequests.policyVersion, 2),
    eq(taskLaunchRequests.requestKey, requestKey),
  ));
  return row ? requestReceipt(db, row) : null;
}

async function acceptVersionedTaskLaunch(
  db: Db,
  actor: LaunchActor,
  request: TaskLaunchV2Request,
  requestKey: string,
  replacement?: Replacement,
) {
  const principalId = actor.kind === "session_user" ? actor.principal.userId
    : actor.kind === "project_token" ? actor.principal.origin.tokenId : actor.principalId;
  const [scope] = await db.select({ projectId: tasks.projectId }).from(tasks)
    .where(eq(tasks.id, request.taskId));
  if (!scope) throw launchRefusal("launch_not_found", "PRECONDITION");
  await db.transaction((tx) => assertVersionedLaunchActor(tx, actor, scope.projectId));
  const operation = replacement ? "replace" : "launch";
  const helperAuxiliary =
    actor.kind === "session_user" && actor.helperAuxiliary === true;
  let reservationLane: LaunchEnvelope["reservationLane"] =
    actor.kind === "session_user"
      ? actor.reservationLane ?? "ordinary"
      : "serverSource" in actor && actor.serverSource.snapshot.execution.allowConcurrent
        ? "concurrent"
        : "ordinary";
  if (replacement) {
    const [predecessor] = await db.select({
      lane: taskLaunchRequests.reservationLane,
    }).from(taskLaunchRequests)
      .where(and(eq(taskLaunchRequests.id, replacement.requestId), eq(taskLaunchRequests.taskId, request.taskId),
        eq(taskLaunchRequests.projectId, scope.projectId), eq(taskLaunchRequests.policyVersion, 2)));
    if (!predecessor || predecessor.lane === "concurrent" && actor.kind !== "session_user")
      throw launchRefusal("launch_state_changed");
    reservationLane = predecessor.lane;
  }
  const scheduledSource = "source" in actor ? scheduledTaskLaunchWitness(actor.source) : undefined;
  const explicitSource = "serverSource" in actor ? actor.serverSource?.snapshot : undefined;
  const digestForSource = (serverSource: unknown): string => {
    const original = scheduledSource
      ? { request, scheduledSource }
      : serverSource
        ? { request, serverSource }
        : replacement
          ? { request, replacement }
          : request;

    return versionedLaunchPayloadDigest(original, reservationLane, { helperAuxiliary });
  };
  const existing = (connection: Db) => connection.select().from(taskLaunchRequests).where(and(
    eq(taskLaunchRequests.projectId, scope.projectId),
    eq(taskLaunchRequests.principalKind, actor.kind),
    eq(taskLaunchRequests.principalId, principalId),
    eq(taskLaunchRequests.operation, operation),
    eq(taskLaunchRequests.requestKey, requestKey),
  ));
  const recordActorAudit = async (tx: Db) => {
    if (actor.kind === "project_token") await actor.recordAudit(tx);
    else if (actor.kind === "system" && "recordAudit" in actor && actor.recordAudit)
      await actor.recordAudit(tx);
  };
  const replay = async (tx: Db, row: LaunchEnvelope) => {
    // The helper's Flow source is derived at acceptance. Its retained bytes
    // participate in the digest even if the live attachment is now absent.
    const payloadDigest = digestForSource(helperAuxiliary ? row.requestWitness?.serverSource : explicitSource);
    // Source-backed envelopes predate replacement support. Keep their digest
    // stable and bind replay to the separate immutable replacement witness.
    if (row.policyVersion !== 2 || row.reservationLane !== reservationLane || row.payloadDigest !== payloadDigest ||
        workspaceEvidenceDigest(row.requestWitness?.replacement ?? null) !== workspaceEvidenceDigest(replacement ?? null))
      throw launchRefusal("launch_request_key_conflict");
    await recordActorAudit(tx);
    log.debug({ requestId: row.id, taskId: row.taskId, helperAuxiliary }, "versioned task launch replayed");
    return initialRequestReceipt(row);
  };
  const [prior] = await existing(db);
  if (prior) return db.transaction(async (tx) => {
    await assertVersionedLaunchActor(tx, actor, scope.projectId);
    return replay(tx, prior);
  });
  const serverSource = helperAuxiliary
    ? await manualHelperSource(db, scope.projectId, request.taskId, request)
    : explicitSource;
  const payloadDigest = digestForSource(serverSource);
  const previewServerSource =
    serverSource ?? ("source" in actor ? actor.source.snapshot : undefined);
  const agentFiles = prepareTaskAgentFiles();
  const prepared = await prepareTaskLaunchV2Preview(
    db,
    request.taskId,
    request,
    previewServerSource,
    { helperAuxiliary, agentFiles: agentFiles.prepare },
  );
  if (prepared.settingsToken !== request.expectedSettingsToken)
    throw launchRefusal("launch_settings_changed");
  const assertIsolationEligibility = async (reader: Db): Promise<void> => {
    const isolation = await previewTaskIsolation(reader, {
      projectId: scope.projectId,
      slots: prepared.isolationSlots,
      placement: prepared.placement,
      flowRevisionId: prepared.isolationFlowRevisionId,
      agentId: prepared.resolvedAgentId ?? request.agentId,
    });
    const refusal = taskIsolationForPrincipal(isolation, actor.kind).slots.find(({ eligible }) => !eligible);
    if (refusal) throw launchRefusal(refusal.reason ?? "launch_isolation_unavailable", "PRECONDITION");
  };
  await assertIsolationEligibility(db);
  const receipt = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await lockTaskLaunchProject(tx, scope.projectId);
    await lockTaskLaunchReservation(tx, request.taskId);
    await assertVersionedLaunchActor(tx, actor, scope.projectId);
    const [race] = await existing(tx);
    if (race) return replay(tx, race);
    assertUpgradeMaintenanceAllows("run_admission");
    if (reservationLane === "ordinary") {
      await assertNoPendingSourceReservation(tx, request.taskId, replacement?.requestId);
      await assertNoReopenedPrimaryReviewRun(tx, request.taskId, replacement?.requestId);
      const [legacy] = await tx.select({ id: taskLaunchIntents.id }).from(taskLaunchIntents)
        .where(and(
          eq(taskLaunchIntents.taskId, request.taskId),
          eq(taskLaunchIntents.reservationLane, "ordinary"),
          inArray(taskLaunchIntents.state, ["queued", "preparing", "run_bound", "held"]),
          replacement ? sql`${taskLaunchIntents.id} <> ${replacement.requestId}` : undefined,
        )).limit(1);
      if (legacy) throw launchRefusal("launch_already_reserved");
    }
    // Match V1 and project opt-out: project share before any Run or task row.
    const isolationSettings = await lockTaskLaunchIsolationSettings(tx, scope.projectId);
    if (replacement) {
      // Serialize in the same order as cancellation and launch edits.
      await lockTaskLaunchBoundRun(tx, replacement.requestId);
      await tx.select({ id: taskLaunchIntents.id }).from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, replacement.requestId)).for("update");
    }
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, request.taskId)).for("update");
    if (!task || task.revision !== request.expectedTaskRevision || task.projectId !== scope.projectId)
      throw launchRefusal("launch_input_changed");
    if (task.queuePaused) throw launchRefusal("queue_paused", "PRECONDITION");
    const [project] = await tx.select().from(projects).where(and(
      eq(projects.id, task.projectId),
      isNull(projects.archivedAt),
    ));
    if (!project) throw launchRefusal("launch_not_found", "PRECONDITION");
    const policy = await resolvePolicy(tx, project, request);
    const automaticRoot =
      actor.kind === "project_token" ||
      (actor.kind === "system" && actor.principalId === "scheduler");
    if (actor.kind === "system" && actor.principalId === "scheduler")
      assertAutomaticRequestKey(task, requestKey, actor.schedulerClaim);
    const targetResolution = await resolveAssignedTaskLaunchSelection(
      tx,
      task,
      request,
      {
        helperAuxiliary,
        agentFiles: agentFiles.recheck,
        serverSource: previewServerSource,
        reservationLane,
        basisKind: automaticRoot ? "automatic" : "manual",
        placementPolicy: policy,
      },
    );
    if (automaticRoot && !previewServerSource) {
      if (task.status === "Done" || task.status === "Abandoned")
        throw launchRefusal("target_terminal", "PRECONDITION");
      await assertPendingSourceAutomaticReadiness(tx, task, agentFiles.recheck, policy);
    }
    if (
      placementToken(prepared.metadataToken, project, policy) !== request.expectedSettingsToken ||
      (await taskLaunchPolicyRawMetadataToken(tx, task.id, request, previewServerSource, { helperAuxiliary, agentFiles: agentFiles.recheck })) !== prepared.rawMetadata
    )
      throw launchRefusal("launch_settings_changed");
    const executionWitness = await (async () => {
      const effectiveSelection = targetResolution.effectiveSelection;
      if (effectiveSelection.agentId && !previewServerSource?.execution.flowId) {
        const link =
          targetResolution.assignedLink ??
          (
            await tx
              .select()
              .from(agentProjectLinks)
              .where(
                and(
                  eq(agentProjectLinks.projectId, project.id),
                  eq(agentProjectLinks.agentId, effectiveSelection.agentId),
                ),
              )
          )[0];
        if (!link) return null;
        const additionalMcpRefs =
          await loadTaskAgentAttachmentAdditionalMcpRefs(tx, link.id);
        return buildTaskLaunchExecutionWitness({
          role: targetResolution.isAssignedPrimaryAgent ? "primary" : "auxiliary",
          task,
          targetKind: "agent",
          flowId: null,
          attachmentId: link.id,
          attachmentDigest: taskAgentAttachmentDigest(link, {
            additionalMcpRefs,
          }),
          resultContractSha256: targetResolution.isAssignedPrimaryAgent
            ? AGENT_TASK_CONTRACT_SHA256
            : null,
          predecessorRunId: request.relaunchOfRunId ?? null,
        });
      }
      const previewSourceKind = previewServerSource?.kind ?? null;
      const effectiveFlowId = prepared.resolvedFlowId;
      if ((helperAuxiliary || previewSourceKind === "agent_trigger") && effectiveFlowId !== null) {
        return buildTaskLaunchExecutionWitness({
          role: "auxiliary",
          task,
          targetKind: "flow",
          flowId: effectiveFlowId,
          attachmentId: null,
          attachmentDigest: null,
          resultContractSha256: null,
          predecessorRunId: request.relaunchOfRunId ?? null,
        });
      }
      const allowsPrimaryFlowStamp =
        previewSourceKind === null ||
        isPrimaryFlowServerSourceKind(previewSourceKind);
      if (allowsPrimaryFlowStamp && effectiveFlowId !== null) {
        return buildTaskLaunchExecutionWitness({
          role: "primary",
          task: previewServerSource
            ? task
            : projectFlowLaunchTarget(task, project.mainBranch, request, effectiveFlowId),
          targetKind: "flow",
          flowId: effectiveFlowId,
          attachmentId: null,
          attachmentDigest: null,
          resultContractSha256: null,
          predecessorRunId: request.relaunchOfRunId ?? null,
        });
      }
      return null;
    })();
    const witness = lockedTaskIsolationWitness(isolationSettings, prepared.isolationCapture);
    if (witness) {
      const isolationRequired =
        (prepared.isolationCapture?.slots.some(({ required }) => required) ??
          false) ||
        Boolean(prepared.isolationCapture?.workspace?.required);
      if (isolationRequired) {
        if (actor.kind !== "session_user" || actor.serverSource ||
            (!request.agentId && reservationLane !== "ordinary"))
          throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
        await assertIsolationEligibility(tx);
      }
      const { rows } = await tx.execute<{ bytes: number }>(
        sql`SELECT octet_length(${JSON.stringify(witness)}::jsonb::text) AS bytes`,
      );
      if (rows[0].bytes > 65_536) throw launchRefusal("launch_input_limit", "CONFIG");
    }
    await assertPinnedPolicyScope(tx, project, policy);
    await declareStageDPlacementWriter(tx);
    const requestId = randomUUID();
    if (replacement) await replaceVersionedRequest(tx, actor, task, replacement, requestId, executionWitness);
    if (automaticRoot && !previewServerSource)
      await assertAutomaticArmAvailable(tx, task.id, replacement?.requestId ?? null);
    const envelope = await pendingLaunchEnvelope(tx, policy, {
      id: requestId, taskId: task.id, projectId: task.projectId, principalKind: actor.kind,
      principalId, operation, requestKey, payloadDigest,
      reservationLane,
      isolationCaptureVersion: witness?.version ?? null,
      executionWitness,
      requestWitness: {
        request, requestedRef: prepared.resolvedAgentBase ?? request.baseBranch ?? task.baseBranch ?? project.mainBranch,
        sourceRevision: project.executionHostSourceRevision.toString(),
        preferenceRevision: project.executionHostPreferenceRevision,
        metadataToken: prepared.metadataToken,
        ...(automaticRoot && !previewServerSource && task.currentQualificationId
          ? { qualificationId: task.currentQualificationId, attemptNumber: task.attemptNumber }
          : {}),
        ...(helperAuxiliary ? { helperAuxiliary: true } : {}),
        ...(witness ? { isolation: witness } : {}),
        ...(replacement ? { replacement } : {}),
        ...(scheduledSource ? { scheduledSource } : {}),
        ...(serverSource ? { serverSource } : {}),
        ...(actor.kind === "project_token" ? { tokenOrigin: actor.principal.origin } : {}),
      },
    }, automaticRoot && !previewServerSource ? task.launchArmedAt : null);
    const [created] = await tx.insert(taskLaunchRequests).values(envelope).returning();
    await recordActorAudit(tx);
    log.info(
      {
        requestId: created.id,
        taskId: task.id,
        projectId: task.projectId,
        principalKind: actor.kind,
        targetKind: executionWitness?.targetKind ?? "auxiliary",
        targetRevision: executionWitness?.targetRevision ?? task.targetRevision,
      },
      "versioned-task-launch-accepted",
    );
    return initialRequestReceipt(created);
  });
  if (replacement) runEventWakeBus.wakeProjection();
  else runEventWakeBus.wakeLaunchSource();
  return receipt;
}

export function versionedLaunchPayloadDigest(
  original: unknown,
  reservationLane: LaunchEnvelope["reservationLane"],
  purpose?: Readonly<{ helperAuxiliary?: boolean }>,
): string {
  const payload = reservationLane === "concurrent" ? { original, reservationLane } : original;
  return workspaceEvidenceDigest(purpose?.helperAuxiliary ? { payload, helperAuxiliary: true } : payload);
}

export function cancelVersionedInteractiveTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  requestId: string,
  expectedStateVersion: number,
  requestKey: string,
) {
  assertInteractiveTaskLaunchPrincipal(principal);
  return cancelVersionedTaskLaunch(db, { kind: "session_user", principal }, requestId, expectedStateVersion, requestKey);
}

export function cancelVersionedTokenTaskLaunch(
  db: Db, principal: TokenTaskLaunchPrincipal, requestId: string, expectedStateVersion: number,
  requestKey: string, recordAudit: TokenAudit,
) {
  return cancelVersionedTaskLaunch(db, { kind: "project_token", principal, recordAudit }, requestId, expectedStateVersion, requestKey);
}

async function cancelVersionedTaskLaunch(
  db: Db, actor: Exclude<LaunchActor, { kind: "system" }>, requestId: string, expectedStateVersion: number, requestKey: string,
) {
  const actorId = actor.kind === "session_user" ? actor.principal.userId : actor.principal.origin.tokenId;
  const [scope] = await db.select().from(taskLaunchRequests).where(and(
    eq(taskLaunchRequests.id, requestId), eq(taskLaunchRequests.policyVersion, 2),
  ));
  if (!scope) return null;
  if (scope.state === "accepted") {
    const request = { expectedStateVersion: expectedStateVersion - Number(scope.stateVersion) + 1 };
    if (actor.kind === "session_user") await cancelInteractiveTaskLaunch(db, actor.principal, requestId, request, requestKey);
    else await cancelTokenTaskLaunch(db, actor.principal, requestId, request, requestKey, { recordSuccessAudit: actor.recordAudit });
    return requestReceipt(db, scope);
  }
  return db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await lockTaskLaunchProject(tx, scope.projectId);
    await lockTaskLaunchReservation(tx, scope.taskId);
    await assertVersionedLaunchActor(tx, actor, scope.projectId);
    const [current] = await tx.select().from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.id, requestId)).for("update");
    if (current.state === "cancelled") {
      const prior = terminalWitnessSchema.parse(current.terminalWitness);
      if (prior.requestKey === requestKey && prior.actorId === actorId &&
        current.stateVersion === BigInt(expectedStateVersion) + 1n) {
        if (actor.kind === "project_token") await actor.recordAudit(tx);
        return requestReceipt(tx, current);
      }
    }
    if (!["pending_source", "held"].includes(current.state) || current.stateVersion !== BigInt(expectedStateVersion))
      throw new MaisterError("CONFLICT", "The task launch changed before cancellation", {
        details: { reason: "launch_settings_changed" },
      });
    await declareStageDPlacementWriter(tx);
    const [cancelled] = await tx.update(taskLaunchRequests).set({
      state: "cancelled", stateVersion: current.stateVersion + 1n,
      terminalWitness: { reason: "launch_cancelled", requestKey, actorId },
    }).where(eq(taskLaunchRequests.id, current.id)).returning();
    if (actor.kind === "project_token") await actor.recordAudit(tx);
    return requestReceipt(tx, cancelled);
  });
}
