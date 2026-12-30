import "server-only";

import type { Db } from "../db";
import type { ExecutionCommand, ExecutionEvent } from "@/lib/db/schema";

import { dirtyRecoverySchema } from "../../../../runtime/workspace-recovery";
import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import pino from "pino";

import {
  isWorkspaceTerminalPayload,
  WORKSPACE_TERMINAL_EVENT,
  workspaceEvidenceDigest,
  workspaceTerminalOutcome,
  type WorkspacePublishReceipt,
  type WorkspaceSyncReceipt,
  type WorkspacePreserveReceipt,
  type WorkspaceReleaseReceipt,
} from "../../../../runtime/workspace-prepare";

import {
  releaseAssignmentForRun,
  setAssignmentWorkspace,
} from "../assignments";
import {
  casTransition,
  getCommand,
  markFailed,
  markSucceeded,
} from "../commands";
import { retainedClaimPredicate } from "../command-authority";
import { defaultTransport } from "../default-transport";
import {
  assertWorkspaceIsolationReceiptPeer,
  assertWorkspaceReceipt,
  matchingCommandKind,
  resolveWorkspaceReceiptPeer,
  retainedWorkspacePrepareRequest,
  retainedWorkspaceMaterializeRequest,
  retainedWorkspaceOperationRequest,
} from "../workspace-prepare-delivery";
import {
  enqueueWorkspaceIntegrityAdvance,
  enqueueWorkspaceIntegrityCapture,
  loadFreshIntegrityLimitsSnapshot,
  projectWorkspaceIntegrityObservation,
} from "../operational-integrity";
import { deterministicRuntimeObjectId } from "../runtime-objects";
import {
  foldWorkspaceIsolationRetirement,
  holdWorkspaceIsolationBindingInTx,
} from "../workspace-isolation-retirement";
import { WorkspaceCommandReceiptSchema } from "../workspace-prepare-schema";
import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import {
  isOperationalOrCompanyFlowRun,
  operationalResourceKindForWorkspace,
  settlePendingOperationalFailureInTx,
} from "@/lib/agents/operational-remote-launch";
import { isSettledRunStatus } from "@/lib/runs/run-status-sets";
import {
  buildIntegrityContextMounts,
  decodeWorkspaceContextInputFromCapturedFiles,
} from "@/lib/context-mounts/addressed-capture";

import { ExecutionEventProjectionError } from "./projector";
import { abandonActiveScratchCapturesInTx } from "@/lib/scratch-runs/pending-settlement";
import { closeOpenScratchPermissions } from "@/lib/scratch-runs/open-permissions";
import { RELEASED_LIFECYCLE_CLAIM } from "@/lib/runs/lifecycle-claim";

import {
  emitDomainEvent,
  runDomainEventScope,
} from "@/lib/domain-events/outbox";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

import {
  executionAssignments,
  executionCommands,
  executionEventStreams,
  executionHosts,
  hitlRequests,
  operationalWorkspaceResources,
  runSyncAttempts,
  runs,
  scratchRuns,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";

const gitLog = pino({ name: "workspace-git-projection" });

async function canSettlePendingScratchInline(
  tx: Db,
  runId: string,
  assignmentId: string,
): Promise<boolean> {
  const [activePublisher] = await tx
    .select({ id: scratchTurnInputCaptures.id })
    .from(scratchTurnInputCaptures)
    .where(
      and(
        eq(scratchTurnInputCaptures.runId, runId),
        eq(scratchTurnInputCaptures.state, "publishing"),
        sql`${scratchTurnInputCaptures.leaseExpiresAt} > clock_timestamp()`,
      ),
    )
    .limit(1);
  if (activePublisher) return false;

  const [reservedItem] = await tx
    .select({ id: scratchTurnInputItems.id })
    .from(scratchTurnInputItems)
    .where(
      and(
        eq(scratchTurnInputItems.runId, runId),
        sql`${scratchTurnInputItems.runtimeObjectId} IS NOT NULL`,
      ),
    )
    .limit(1);
  if (reservedItem) return false;

  const [inflightUpload] = await tx
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.executionAssignmentId, assignmentId),
        inArray(executionCommands.kind, [
          "runtime_object.reserve",
          "runtime_object.upload",
        ]),
        sql`(${executionCommands.state} IN ('queued','delivering','accepted') OR ${executionCommands.transportState} IN ('unknown','reconciliation_required'))`,
      ),
    )
    .limit(1);
  return !inflightUpload;
}

function inconsistent(): ExecutionEventProjectionError {
  return new ExecutionEventProjectionError(
    "Workspace event and retained receipt evidence disagree",
    true,
  );
}

function matchesWorkspaceEvent(event: ExecutionEvent): boolean {
  return (
    event.eventType === WORKSPACE_TERMINAL_EVENT &&
    event.source === "host" &&
    event.ingestDisposition === "accepted"
  );
}

/** Read the receipt outside the projection transaction. Event commit and ACK
 * can finish while the supervisor is unavailable or this application retries. */
export async function prepareWorkspaceEvidence(
  db: Db,
  event: ExecutionEvent,
  signal: AbortSignal,
): Promise<ExecutionEvent> {
  if (!matchesWorkspaceEvent(event)) return event;
  const payload = event.payload;
  if (!isWorkspaceTerminalPayload(payload)) throw inconsistent();
  const command = await getCommand(db, payload.commandId);
  if (
    !command ||
    command.kind !== matchingCommandKind[payload.operationId] ||
    command.executionHostId !== event.executionHostId ||
    command.executionAssignmentId !== event.executionAssignmentId ||
    command.assignmentEpoch !== event.assignmentEpoch
  )
    throw inconsistent();
  const { host, transport } = await resolveWorkspaceReceiptPeer(
    db,
    command,
    defaultTransport(),
  );
  signal.throwIfAborted();
  const receipt = await transport.getWorkspaceCommandReceipt?.(command.id, event.id);
  if (!receipt || receipt.phase === "accepted")
    throw new ExecutionEventProjectionError(
      "Workspace terminal receipt is temporarily unavailable",
      false,
    );
  assertWorkspaceReceipt(command, host.hostKey, receipt);
  const [stream] =
    event.eventStreamId === null
      ? []
      : await db
          .select({ streamId: executionEventStreams.streamId })
          .from(executionEventStreams)
          .where(and(eq(executionEventStreams.id, event.eventStreamId),
            eq(executionEventStreams.executionHostId, command.executionHostId)));
  if (
    receipt.eventId !== event.id ||
    receipt.streamId !== stream?.streamId ||
    receipt.phase !== payload.phase ||
    receipt.operationId !== payload.operationId ||
    workspaceEvidenceDigest(receipt.target) !==
      workspaceEvidenceDigest(payload.target) ||
    receipt.requestSha256 !== payload.requestSha256 ||
    receipt.outcomeSha256 !== payload.outcomeSha256 ||
    receipt.outcomeSha256 !==
      workspaceEvidenceDigest(workspaceTerminalOutcome(receipt)) ||
    workspaceEvidenceDigest(receipt.owner) !==
      workspaceEvidenceDigest(payload.owner)
  )
    throw inconsistent();
  signal.throwIfAborted();

  return {
    ...event,
    payload: { ...payload, workspaceReceipt: receipt },
    payloadBytes: Buffer.byteLength(
      JSON.stringify({ ...payload, workspaceReceipt: receipt }),
    ),
  };
}

export function validateStageCPublishReceipt(args: {
  payload: Extract<
    ReturnType<typeof retainedWorkspaceOperationRequest>,
    { command: { kind: "workspace.publish" } }
  >["payload"];
  receipt: Extract<WorkspacePublishReceipt, { phase: "completed" }>;
}): boolean {
  const { expected, publication, integration, updateExisting } = args.payload;
  const { target, result: observed } = args.receipt;
  const expectedPr =
    publication === "push" ? updateExisting?.pullRequest : undefined;
  const expectsPullRequest =
    publication === "openPullRequest" || expectedPr !== undefined;
  const reusedPrMatches =
    expectedPr === undefined ||
    (observed.pullRequest !== undefined &&
      observed.pullRequest.reused === true &&
      observed.pullRequest.number === expectedPr.number &&
      observed.pullRequest.url === expectedPr.url);

  return !(
    observed.publication !== publication ||
    observed.git.generation !== target.generation ||
    observed.git.head !== expected.head ||
    observed.git.priorTarget !== expected.priorTarget ||
    expectsPullRequest !== Boolean(observed.pullRequest) ||
    !reusedPrMatches ||
    (!integration && observed.git.observedTarget !== expected.head)
  );
}

async function applyRetainedWorkspaceReceipt(
  tx: Db,
  event: ExecutionEvent,
  command: ExecutionCommand,
  receipt: Exclude<WorkspaceSyncReceipt | WorkspacePublishReceipt | WorkspacePreserveReceipt | WorkspaceReleaseReceipt, { phase: "accepted" }>,
): Promise<void> {
  const { owner, target } = receipt;
  const request = retainedWorkspaceOperationRequest(command, owner.hostKey);
  const [workspace] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(retainedClaimPredicate(command));
  if (!workspace || command.executionHostId !== event.executionHostId ||
    workspaceEvidenceDigest(request.owner) !== workspaceEvidenceDigest(owner))
    throw inconsistent();

  if (receipt.phase === "rejected") {
    await markFailed(
      tx,
      command.id,
      null,
      { ...receipt.refusal, eventId: event.id },
      { transportState: "acknowledged" },
    );
    if (receipt.operationId === "stageCSync" && !command.payload.resolver)
      await settleAddressedSyncAttempt(tx, workspace.id, receipt);

    return;
  }
  if (receipt.phase === "indeterminate") {
    await casTransition(tx, command.id, [command.state], command.attempts, {
      transportState: "reconciliation_required",
      lastError: { reason: receipt.condition, eventId: event.id },
    });

    return;
  }
  const { result } = receipt;
  if (receipt.operationId === "stageCPublish") {
    if (
      !("publication" in request.payload) ||
      !validateStageCPublishReceipt({ payload: request.payload, receipt })
    )
      throw inconsistent();
  } else if (receipt.operationId === "stageCSync") {
    if (!("strategy" in request.payload) || !request.payload.expected.priorTarget ||
      receipt.result.generation !== target.generation ||
      receipt.result.priorTarget !== request.payload.expected.priorTarget ||
      receipt.result.observedTarget !== request.payload.expected.priorTarget)
      throw inconsistent();
    const { publish } = request.payload;
    const { behind, head, publication, conflictedFiles, resolverPrepared, resolverSettlement } = receipt.result;
    if (conflictedFiles && (!request.payload.onConflict ||
      head !== request.payload.expected.head || behind === 0 || publication || resolverSettlement))
      throw inconsistent();
    if (resolverPrepared && (!conflictedFiles || request.payload.onConflict !== "prepareResolver" ||
      resolverPrepared.strategy !== request.payload.strategy ||
      resolverPrepared.targetRef !== request.payload.expected.targetRef ||
      workspaceEvidenceDigest(resolverPrepared.publish ?? null) !== workspaceEvidenceDigest(publish ?? null)))
      throw inconsistent();
    const action = request.payload.resolver?.action;
    const expectedSettlement = action === "abort" ? "aborted" : action === "verify" ? "verified" : undefined;
    if (resolverSettlement !== expectedSettlement ||
      (resolverSettlement === "aborted" && head !== request.payload.expected.head))
      throw inconsistent();
    if ((!conflictedFiles && resolverSettlement !== "aborted" && Boolean(publish) && behind > 0) !== Boolean(publication) ||
      (publication && (publication.targetRef !== publish?.targetRef ||
        publication.priorTarget !== publish.priorTarget ||
        publication.observedTarget !== head)))
      throw inconsistent();
  } else {
    if (!("quiescenceId" in request.payload) || receipt.result.generation !== target.generation ||
        receipt.result.handle !== target.handle || receipt.result.fence !== owner.fence || receipt.result.claimId !== owner.claimId ||
        receipt.result.disposition !== request.payload.disposition || receipt.result.quiescenceId !== request.payload.quiescenceId)
      throw inconsistent();
    if (receipt.operationId === "stageCPreserve") {
      if (receipt.result.dispositionId !== command.id) throw inconsistent();
    } else if (!("dispositionId" in request.payload) || receipt.result.dispositionId !== request.payload.dispositionId ||
        receipt.result.proof !== request.payload.proof) throw inconsistent();
  }
  const transition = await markSucceeded(tx, command.id, null, {
    ...result, eventId: event.id, outcomeSha256: receipt.outcomeSha256,
  });
  if (!transition.changed) throw inconsistent();
  if (receipt.operationId === "stageCSync") {
    if (receipt.result.conflictedFiles && (command.payload.resolverIntent || receipt.result.resolverPrepared)) {
      const [attempt] = await tx.update(runSyncAttempts).set({
        conflictedFiles: [...receipt.result.conflictedFiles], updatedAt: new Date(),
      }).where(and(eq(runSyncAttempts.id, owner.claimId), eq(runSyncAttempts.workspaceId, workspace.id),
        eq(runSyncAttempts.phase, "starting"))).returning({ id: runSyncAttempts.id });
      if (!attempt) throw inconsistent();
      return;
    }
    await settleAddressedSyncAttempt(tx, workspace.id, receipt);
  }
}

async function settleAddressedSyncAttempt(
  tx: Db,
  workspaceId: string,
  receipt: Extract<WorkspaceSyncReceipt, { phase: "rejected" | "completed" }>,
): Promise<void> {
  const { claimId } = receipt.owner;
  const publication = receipt.phase === "completed" ? receipt.result.publication : undefined;
  const conflictedFiles = receipt.phase === "completed" ? receipt.result.conflictedFiles : undefined;
  const resolverSettlement = receipt.phase === "completed" ? receipt.result.resolverSettlement : undefined;
  const [attempt] = await tx
    .update(runSyncAttempts)
    .set(receipt.phase === "completed"
      ? { phase: conflictedFiles || resolverSettlement === "aborted" ? "aborted" : "succeeded", headShaAfter: receipt.result.head,
          ...(conflictedFiles ? { conflictedFiles: [...conflictedFiles] } : {}), pushed: !!publication, updatedAt: new Date() }
      : { phase: "failed", errorCode: receipt.refusal.code, errorMessage: receipt.refusal.message, updatedAt: new Date() })
    .where(and(eq(runSyncAttempts.id, claimId), eq(runSyncAttempts.workspaceId, workspaceId),
      resolverSettlement ? inArray(runSyncAttempts.phase, ["starting", "agent_running", "verifying"]) : eq(runSyncAttempts.phase, "starting")))
    .returning({ id: runSyncAttempts.id });
  const [released] = await tx
    .update(workspaces)
    .set({
      ...RELEASED_LIFECYCLE_CLAIM,
      ...(publication ? {
        publishedRemote: "origin",
        publishedBranch: publication.targetRef.slice("refs/heads/".length),
        publishedAt: new Date(),
      } : {}),
    })
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.lifecycleOperationName, "sync"),
      eq(workspaces.lifecycleOperationState, "claiming"), eq(workspaces.lifecycleOperationAttemptId, claimId)))
    .returning({ id: workspaces.id });
  if (!attempt || !released) throw inconsistent();
}

export async function applyWorkspaceEvidence(
  tx: Db,
  event: ExecutionEvent,
): Promise<void> {
  if (!matchesWorkspaceEvent(event)) return;
  const parsed = WorkspaceCommandReceiptSchema.safeParse(
    event.payload?.workspaceReceipt,
  );
  if (!parsed.success || parsed.data.phase === "accepted") throw inconsistent();
  const receipt = parsed.data;
  const isPreparation =
    receipt.operationId === "stageCPrepare" ||
    receipt.operationId === "stageCMaterialize";
  const isIntegrity =
    receipt.operationId === "stageCIntegrityCapture" ||
    receipt.operationId === "stageCIntegrityAdvance" ||
    receipt.operationId === "stageCIntegrityVerify";
  // Workspace receipts also settle while upgrading older isolation bindings.
  // Read only the Run fields these receipts need, preserving the row lock.
  const [run] = await tx
    .select({
      id: runs.id,
      executionAssignmentId: runs.executionAssignmentId,
      status: runs.status,
      runKind: runs.runKind,
      agentKind: runs.agentKind,
      agentWorkspace: runs.agentWorkspace,
      projectId: runs.projectId,
      companyId: runs.companyId,
      taskId: runs.taskId,
      parentRunId: runs.parentRunId,
      flowId: runs.flowId,
      operationalIntegrityBaseline: runs.operationalIntegrityBaseline,
      operationalCleanup: runs.operationalCleanup,
    })
    .from(runs)
    .where(eq(runs.id, event.runId))
    .for("update");
  if (
    !run ||
    (!isPreparation &&
      !isIntegrity &&
      receipt.owner.kind === "assignment" &&
      run.executionAssignmentId !== receipt.owner.assignmentId)
  )
    return;
  const [command] = await tx
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.id, receipt.commandId))
    .for("update");
  if (
    !command ||
    command.kind !== matchingCommandKind[receipt.operationId] ||
    !command.targetSessionId
  )
    throw inconsistent();
  if (receipt.operationId === "stageCRunWorkload" || receipt.operationId === "stageCCancelWorkload") {
    if (!event.executionHostId || command.executionHostId !== event.executionHostId) throw inconsistent();
    const [host] = await tx.select().from(executionHosts)
      .where(eq(executionHosts.id, event.executionHostId));
    if (!host) throw inconsistent();
    await assertWorkspaceIsolationReceiptPeer(tx, command, host);
    assertWorkspaceReceipt(command, host.hostKey, receipt);
  }
  if (command.state === "succeeded" || command.state === "failed") {
    if (
      !command.retiredAt &&
      command.payload.isolationIntent !== undefined &&
      receipt.operationId === "stageCRunWorkload" &&
      receipt.phase !== "indeterminate"
    ) {
      const terminal = command.state === "succeeded" ? command.result : command.lastError;
      if (
        receipt.phase !== (command.state === "succeeded" ? "completed" : "rejected") ||
        terminal?.eventId !== event.id ||
        receipt.eventId !== event.id
      ) throw inconsistent();

      // Older failed commands have the original refusal fields without the outcome digest.
      const storedOutcome = terminal.outcomeSha256 ??
        (receipt.phase === "rejected"
          ? workspaceEvidenceDigest({ refusal: {
              code: terminal.code,
              message: terminal.message,
              ...(terminal.details !== undefined && { details: terminal.details }),
            } })
          : undefined);
      if (storedOutcome !== receipt.outcomeSha256) throw inconsistent();
      await foldWorkspaceIsolationRetirement(tx, command, receipt.owner.hostKey, receipt);
    }
    return;
  }
  if (receipt.operationId === "stageCPublish" || receipt.operationId === "stageCSync" || receipt.operationId === "stageCPreserve" || receipt.operationId === "stageCRelease") {
    await applyRetainedWorkspaceReceipt(tx, event, command, receipt);

    return;
  }
  if (
    receipt.operationId === "stageCIntegrityCapture" ||
    receipt.operationId === "stageCIntegrityAdvance" ||
    receipt.operationId === "stageCIntegrityVerify"
  ) {
    await projectWorkspaceIntegrityObservation(tx, {
      run,
      command,
      event,
      receipt,
    });
    return;
  }
  const [assignment] = await tx
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.id, receipt.owner.assignmentId))
    .for("update");
  if (
    !assignment ||
    (!isPreparation &&
      assignment.state !== "active" &&
      (assignment.state !== "released" ||
        (receipt.operationId !== "stageCRunWorkload" &&
          receipt.operationId !== "stageCCancelWorkload" &&
          !(
            (receipt.operationId === "stageCRestore" ||
              receipt.operationId === "stageCCheckpoint") &&
            command.payload.recovery
          )))) ||
    assignment.runId !== run.id ||
    assignment.id !== command.executionAssignmentId ||
    assignment.epoch !== receipt.owner.assignmentEpoch ||
    assignment.epoch !== command.assignmentEpoch ||
    assignment.executionHostId !== event.executionHostId ||
    assignment.executionHostId !== command.executionHostId
  )
    return;

  if (
    (receipt.operationId === "stageCRestore" ||
      receipt.operationId === "stageCCheckpoint") &&
    command.payload.recovery !== undefined
  ) {
    if (!run.projectId) throw inconsistent();
    const [workspace] = await tx
      .select({
        claim: workspaces.gitRecoveryClaim,
        fence: workspaces.retainedFence,
        generation: workspaces.workspaceGeneration,
      })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.runId, run.id),
          eq(workspaces.projectId, run.projectId),
          eq(workspaces.ownershipKind, "host_owned"),
          eq(workspaces.executionHostId, assignment.executionHostId),
          eq(workspaces.executionWorkspaceId, command.targetSessionId),
          isNull(workspaces.removedAt),
          isNull(workspaces.archivedAt),
        ),
      )
      .for("update");
    const claim = workspace?.claim;
    if (
      !claim ||
      claim.commandId !== command.id ||
      claim.recovery.fence !== workspace.fence ||
      workspace.generation !== command.payload.generation ||
      command.targetSessionId !== assignment.executionWorkspaceId ||
      workspaceEvidenceDigest(claim.recovery) !==
        workspaceEvidenceDigest(command.payload.recovery)
    )
      return;
    const recovery = claim.recovery;
    if (
      (recovery.action === "gate_chat_baseline" ||
        recovery.action === "gate_chat_rollback") &&
      (receipt.operationId !==
        (recovery.action === "gate_chat_baseline"
          ? "stageCCheckpoint"
          : "stageCRestore") ||
        (receipt.phase === "completed" &&
          (receipt.result.checkpointId !== recovery.checkpointId ||
            receipt.result.tree !== recovery.expectedTree)))
    )
      throw inconsistent();
    if (
      recovery.action === "dirty_resolution" &&
      receipt.phase !== "indeterminate"
    ) {
      if (
        receipt.operationId !== "stageCCheckpoint" ||
        command.id !== recovery.checkpointId
      )
        throw inconsistent();
      if (receipt.phase === "completed") {
        const { result } = receipt;
        if (
          !result.baseTree ||
          result.tree !== recovery.expectedTree ||
          result.resultingTree !==
            (recovery.choice === "discard" ? result.baseTree : result.tree)
        )
          throw inconsistent();
        const [saved] = await tx
          .update(hitlRequests)
          .set({ dirtyResolution: recovery.choice })
          .where(
            and(
              eq(hitlRequests.id, recovery.claimId),
              eq(hitlRequests.runId, run.id),
              eq(hitlRequests.kind, "human"),
              isNull(hitlRequests.respondedAt),
              isNull(hitlRequests.response),
              isNull(hitlRequests.dirtyResolution),
            ),
          )
          .returning({ id: hitlRequests.id });
        if (!saved) throw inconsistent();
      }
      await tx
        .update(workspaces)
        .set({ gitRecoveryClaim: null })
        .where(eq(workspaces.runId, run.id));
    }
    if (
      recovery.action === "restart" &&
      receipt.operationId === "stageCRestore" &&
      receipt.phase === "rejected"
    ) {
      await tx
        .update(workspaces)
        .set({ gitRecoveryClaim: null })
        .where(eq(workspaces.runId, run.id));
    }
    // This records the host fact. New attempts must independently reauthorize.
  }

  // A verified terminal receipt resolves even a lost delivery ACK. Leaving
  // reconciliation_required here would hold the original slot indefinitely.
  if (isPreparation && (receipt.phase === "completed" || receipt.phase === "rejected")) {
    if (command.attempts < 1 || (command.state !== "accepted" && command.state !== "delivering"))
      throw inconsistent();
    if (command.transportState !== "acknowledged")
      await casTransition(tx, command.id, [command.state], command.attempts, {
        transportState: "acknowledged", nextAttemptAt: null,
      });
  }
  const historical = run.executionAssignmentId !== assignment.id || assignment.state !== "active";
  const cleanupOnly = isPreparation && (historical || !!assignment.addressedStopRequestedAt || run.status !== "Pending");
  if (receipt.phase === "rejected") {
    if (receipt.operationId === "stageCRunWorkload")
      await foldWorkspaceIsolationRetirement(tx, command, receipt.owner.hostKey, receipt);
    const transition = await markFailed(
      tx,
      command.id,
      null,
      {
        ...receipt.refusal,
        eventId: event.id,
        ...(receipt.operationId === "stageCRunWorkload" && receipt.isolationRetirement &&
          {
            isolationRetirement: receipt.isolationRetirement,
            outcomeSha256: receipt.outcomeSha256,
          }),
      },
      { transportState: "acknowledged" },
    );
    if (receipt.operationId === "stageCRunWorkload" && !transition.changed) throw inconsistent();
    if (cleanupOnly || assignment.addressedStopRequestedAt) return;
    const isPendingScratchPrepFailure =
      assignment.addressedStopRequestedAt === null &&
      run.runKind === "scratch" &&
      run.status === "Pending" &&
      (isPreparation ||
        (receipt.operationId === "stageCRunWorkload" &&
          (command.payload.workload === "setup" ||
            command.payload.workload === "requirementProbe")));
    if (isPendingScratchPrepFailure) {
      const occurredAt = new Date(event.occurredAt);
      const reason = "workspace_preparation_refused";
      if (await canSettlePendingScratchInline(tx, run.id, assignment.id)) {
        await tx
          .update(runs)
          .set({ status: "Failed", endedAt: occurredAt })
          .where(eq(runs.id, run.id));
        await tx
          .update(scratchRuns)
          .set({
            dialogStatus: "Crashed",
            preCreateStage: "blocked",
            preCreateLeaseToken: null,
            preCreateLeaseExpiresAt: null,
            preCreateNextAttemptAt: null,
            errorCode: "PRECONDITION",
            errorMessage: reason,
            errorMetadata: { reason, stage: "pending_workspace" },
            updatedAt: occurredAt,
          })
          .where(eq(scratchRuns.runId, run.id));
        await closeOpenScratchPermissions(tx, run.id, occurredAt);
        await abandonActiveScratchCapturesInTx(tx, run.id, reason, occurredAt);
        await releaseAssignmentForRun(tx, run.id, reason);
        if (run.projectId) {
          await emitWebhookEvent({
            db: tx,
            type: "run.failed",
            projectId: run.projectId,
            runId: run.id,
            data: { errorCode: "PRECONDITION" },
          });
          await emitDomainEvent({
            db: tx,
            kind: "run.failed",
            ...runDomainEventScope(run),
            runId: run.id,
            taskId: run.taskId,
            actor: { type: "system", id: null },
            parentRunId: run.parentRunId,
            cause: {
              code: "PRECONDITION",
              reason,
              source: "reconcile",
            },
            payload: {
              runId: run.id,
              taskId: run.taskId,
              flowId: run.flowId,
              runKind: run.runKind,
              reason: "PRECONDITION",
            },
          });
        }
      } else {
        await tx
          .update(scratchRuns)
          .set({
            preCreateNextAttemptAt: sql`clock_timestamp()`,
            updatedAt: occurredAt,
          })
          .where(eq(scratchRuns.runId, run.id));
      }
    }
    const isPendingOperationalPrepFailure =
      assignment.addressedStopRequestedAt === null &&
      ((run.runKind === "agent" && run.agentKind === "operational") ||
        (run.runKind === "flow" && run.companyId !== null)) &&
      run.status === "Pending" &&
      isPreparation;
    if (isPendingOperationalPrepFailure) {
      const refusalReason =
        typeof receipt.refusal.details?.reason === "string"
          ? receipt.refusal.details.reason
          : "workspace_preparation_refused";
      const settled = await settlePendingOperationalFailureInTx(tx, {
        runId: run.id,
        status: "Failed",
        reason: refusalReason,
        occurredAt: new Date(event.occurredAt),
      });
      gitLog.info(
        {
          runId: run.id,
          fromStage: receipt.operationId,
          toStage: "failed",
          cleanupArmed: settled.cleanupArmed,
          reason: refusalReason,
        },
        "pending operational workspace preparation rejected and settled",
      );
    }
    return;
  }
  if (receipt.phase === "indeterminate") {
    await casTransition(tx, command.id, [command.state], command.attempts, {
      transportState: "reconciliation_required",
      lastError: { reason: receipt.condition, eventId: event.id },
    });
    if (
      receipt.operationId === "stageCRunWorkload" &&
      command.payload.isolationIntent !== undefined
    ) {
      await holdWorkspaceIsolationBindingInTx(tx, {
        commandId: command.id,
        holdReason: "scope_unverified",
        now: new Date(event.occurredAt),
        runLocked: true,
      });
    }
    return;
  }

  if (receipt.operationId === "stageCCheckpoint" || receipt.operationId === "stageCRestore") {
    const { target, result } = receipt;
    const [workspace] = await tx.select({ id: workspaces.id }).from(workspaces).where(and(
      eq(workspaces.runId, run.id), eq(workspaces.ownershipKind, "host_owned"),
      eq(workspaces.executionHostId, assignment.executionHostId),
      eq(workspaces.executionWorkspaceId, target.handle),
      eq(workspaces.workspaceGeneration, target.generation),
      isNull(workspaces.removedAt),
    ));
    if (!workspace || target.handle !== assignment.executionWorkspaceId || result.generation !== target.generation ||
        result.checkpointId !== (receipt.operationId === "stageCCheckpoint" ? command.id : command.payload.checkpointId))
      throw inconsistent();
    if (
      receipt.operationId === "stageCCheckpoint" &&
      result.resultingTree !== undefined &&
      !dirtyRecoverySchema.safeParse(command.payload.recovery).success
    )
      throw inconsistent();
    if (receipt.operationId === "stageCRestore") {
      const [original] = await tx.select({ result: executionCommands.result }).from(executionCommands)
        .where(and(eq(executionCommands.id, result.checkpointId), eq(executionCommands.kind, "workspace.checkpoint"),
          eq(executionCommands.runId, run.id), eq(executionCommands.executionHostId, assignment.executionHostId),
          lte(executionCommands.assignmentEpoch, assignment.epoch),
          eq(executionCommands.targetSessionId, target.handle), eq(executionCommands.state, "succeeded")));
      const fresh = command.payload.policy === "fresh-attempt";
      if (original?.result?.tree !== result.tree || original.result.generation !== target.generation ||
          original.result.baseTree !== result.baseTree ||
          (fresh !== (result.resultingTree !== undefined)) ||
          (fresh && result.resultingTree !== result.baseTree))
        throw inconsistent();
    }
    const transition = await markSucceeded(tx, command.id, null, { ...result, eventId: event.id, outcomeSha256: receipt.outcomeSha256 });
    if (!transition.changed) throw inconsistent();
    gitLog.debug({
      runId: run.id, commandId: command.id, operation: receipt.operationId, generation: target.generation,
      checkpointId: result.checkpointId, treeVerified: true,
    }, "verified Git receipt against the workspace owner");

    return;
  }

  if (
    receipt.operationId === "stageCRunWorkload" ||
    receipt.operationId === "stageCCancelWorkload"
  ) {
    if (
      receipt.target.handle !== assignment.executionWorkspaceId ||
      (receipt.operationId === "stageCRunWorkload"
        ? receipt.result.generation !== receipt.target.generation ||
          (receipt.result.setupReused && command.payload.workload !== "setup")
        : receipt.result.targetCommandId !== receipt.target.commandId)
    )
      throw inconsistent();
    if (receipt.result.quiescence !== "proved") {
      await casTransition(tx, command.id, [command.state], command.attempts, {
        transportState: "reconciliation_required",
        lastError: { reason: "quiescence_unconfirmed", eventId: event.id },
      });
      if (
        receipt.operationId === "stageCRunWorkload" &&
        command.payload.isolationIntent !== undefined
      ) {
        await holdWorkspaceIsolationBindingInTx(tx, {
          commandId: command.id,
          holdReason: "scope_unverified",
          now: new Date(event.occurredAt),
          runLocked: true,
        });
      }

      return;
    }
    if (receipt.operationId === "stageCRunWorkload")
      await foldWorkspaceIsolationRetirement(tx, command, receipt.owner.hostKey, receipt);
    const isolationRetirement = receipt.operationId === "stageCRunWorkload" ? receipt.isolationRetirement : undefined;
    const transition = await markSucceeded(tx, command.id, null, {
      ...receipt.result,
      eventId: event.id,
      outcomeSha256: receipt.outcomeSha256,
      ...(isolationRetirement && { isolationRetirement }),
    }, isolationRetirement ? { transportState: "acknowledged" } : undefined);
    if (!transition.changed) throw inconsistent();
    if (
      assignment.addressedStopRequestedAt === null &&
      receipt.operationId === "stageCRunWorkload" &&
      (command.payload.workload === "requirementProbe" || command.payload.workload === "setup") &&
      run.status === "Pending" &&
      (receipt.result.processOutcome !== "exited" ||
        receipt.result.exitCode !== 0)
    ) {
      if (!run.projectId && !run.companyId) throw inconsistent();
      const reason = command.payload.workload === "setup"
        ? "workspace_setup_failed"
        : "workspace_requirement_failed";
      const occurredAt = new Date(event.occurredAt);
      if (
        run.runKind === "scratch" &&
        !(await canSettlePendingScratchInline(tx, run.id, assignment.id))
      ) {
        await tx
          .update(scratchRuns)
          .set({
            preCreateNextAttemptAt: sql`clock_timestamp()`,
            updatedAt: occurredAt,
          })
          .where(eq(scratchRuns.runId, run.id));
        return;
      }
      await tx
        .update(runs)
        .set({ status: "Failed", endedAt: occurredAt })
        .where(eq(runs.id, run.id));
      if (run.runKind === "scratch") {
        await tx
          .update(scratchRuns)
          .set({
            dialogStatus: "Crashed",
            preCreateStage: "blocked",
            preCreateLeaseToken: null,
            preCreateLeaseExpiresAt: null,
            preCreateNextAttemptAt: null,
            errorCode: "PRECONDITION",
            errorMessage: reason,
            errorMetadata: { reason, stage: "pending_workspace" },
            updatedAt: occurredAt,
          })
          .where(eq(scratchRuns.runId, run.id));
        await closeOpenScratchPermissions(tx, run.id, occurredAt);
        await abandonActiveScratchCapturesInTx(tx, run.id, reason, occurredAt);
      }
      await releaseAssignmentForRun(tx, run.id, reason);
      if (run.projectId) {
        await emitWebhookEvent({
          db: tx,
          type: "run.failed",
          projectId: run.projectId,
          runId: run.id,
          data: { errorCode: "PRECONDITION" },
        });
      }
      await emitDomainEvent({
        db: tx,
        kind: "run.failed",
        ...runDomainEventScope(run),
        runId: run.id,
        taskId: run.taskId,
        actor: { type: "system", id: null },
        parentRunId: run.parentRunId,
        cause: {
          code: "PRECONDITION",
          reason,
          source: "reconcile",
        },
        payload: {
          runId: run.id,
          taskId: run.taskId,
          flowId: run.flowId,
          runKind: run.runKind,
          reason: "PRECONDITION",
        },
      });
    }

    return;
  }

  if (receipt.operationId === "stageCMaterialize") {
    const request = retainedWorkspaceMaterializeRequest(
      command,
      receipt.owner.hostKey,
    );
    const result = receipt.result;
    if (
      receipt.target.handle !== assignment.executionWorkspaceId ||
      result.generation !== request.payload.generation ||
      result.manifestDigest !== request.payload.manifestDigest
    )
      throw inconsistent();
    if (cleanupOnly) {
      const [owner] = await tx.select({ id: workspaces.id }).from(workspaces).where(and(
        eq(workspaces.runId, run.id), eq(workspaces.executionHostId, assignment.executionHostId),
        eq(workspaces.preparationAssignmentId, assignment.id), eq(workspaces.workspaceGeneration, result.generation),
        isNull(workspaces.removedAt),
      )).for("update");
      if (!owner || receipt.target.generation !== result.generation || command.targetSessionId !== receipt.target.handle)
        throw inconsistent();
      await markSucceeded(tx, command.id, null, {
        ...result, cleanupOnly: true, eventId: event.id, outcomeSha256: receipt.outcomeSha256,
      });
      gitLog.info({ runId: run.id, assignmentId: assignment.id, commandId: command.id, generation: result.generation },
        "stopped-materialization-settled");
      return;
    }
    const [applied] = await tx
      .update(workspaces)
      .set({ workspaceMaterializationGeneration: result.inputGeneration })
      .where(
        and(
          eq(workspaces.runId, run.id),
          eq(workspaces.ownershipKind, "host_owned"),
          eq(workspaces.executionHostId, assignment.executionHostId),
          eq(workspaces.preparationAssignmentId, assignment.id),
          eq(workspaces.workspaceGeneration, result.generation),
          isNull(workspaces.workspaceMaterializationGeneration),
          isNull(workspaces.removedAt),
        ),
      )
      .returning({ id: workspaces.id });
    if (!applied) throw inconsistent();
    const transition = await markSucceeded(tx, command.id, null, {
      ...result,
      eventId: event.id,
      outcomeSha256: receipt.outcomeSha256,
    });
    if (!transition.changed) throw inconsistent();
    if (
      assignment.addressedStopRequestedAt === null &&
      run.runKind === "scratch" &&
      run.status === "Pending"
    ) {
      const [pendingCapture] = await tx
        .select({ id: scratchTurnInputCaptures.id })
        .from(scratchTurnInputCaptures)
        .where(
          and(
            eq(scratchTurnInputCaptures.runId, run.id),
            eq(scratchTurnInputCaptures.turnScopeKey, "launch"),
            inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
          ),
        )
        .limit(1);
      const nextStage = pendingCapture ? "pending_inputs" : "ready_for_create";
      await tx
        .update(scratchRuns)
        .set({
          preCreateStage: nextStage,
          preCreateNextAttemptAt: sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(scratchRuns.runId, run.id),
            eq(scratchRuns.preCreateStage, "pending_workspace"),
          ),
        );
    }
    if (
      assignment.addressedStopRequestedAt === null &&
      run.status === "Pending" &&
      (run.agentKind === "operational" ||
        (run.runKind === "flow" && run.companyId !== null))
    ) {
      if (!isOperationalHostBaselineV3(run.operationalIntegrityBaseline)) {
        throw inconsistent();
      }
      const [existingAdvance] = await tx
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.executionAssignmentId, assignment.id),
            eq(executionCommands.kind, "workspace.integrity.advance"),
          ),
        )
        .limit(1);
      if (!existingAdvance) {
        const [captureRow] = await tx
          .select({ files: workspaceInputCaptures.files })
          .from(workspaceInputCaptures)
          .where(eq(workspaceInputCaptures.workspaceId, applied.id));
        const capturedContexts = decodeWorkspaceContextInputFromCapturedFiles(
          captureRow?.files,
        );
        const contextMounts = buildIntegrityContextMounts(
          result.manifestDigest,
          capturedContexts,
        );
        if (capturedContexts.length > 0) {
          const contextResourceRows = await tx
            .select({
              ordinal: operationalWorkspaceResources.ordinal,
              contextProjectId: operationalWorkspaceResources.contextProjectId,
              contextSlug: operationalWorkspaceResources.contextSlug,
              pinnedCommit: operationalWorkspaceResources.pinnedCommit,
            })
            .from(operationalWorkspaceResources)
            .where(
              and(
                eq(operationalWorkspaceResources.runId, run.id),
                eq(operationalWorkspaceResources.role, "context"),
              ),
            )
            .orderBy(asc(operationalWorkspaceResources.ordinal));
          if (
            contextResourceRows.length !== capturedContexts.length ||
            capturedContexts.some(
              (ctx, idx) =>
                contextResourceRows[idx]?.ordinal !== idx ||
                contextResourceRows[idx]?.contextProjectId !== ctx.repositoryId ||
                contextResourceRows[idx]?.contextSlug !== ctx.slug ||
                contextResourceRows[idx]?.pinnedCommit !== ctx.commit,
            )
          ) {
            throw inconsistent();
          }
        }
        const limits = await loadFreshIntegrityLimitsSnapshot(tx);
        const advanceCommandId = deterministicRuntimeObjectId({
          runId: run.id,
          sourceKey: `workspace-integrity-advance:${assignment.id}:1`,
          sha256: result.manifestDigest,
        });
        await enqueueWorkspaceIntegrityAdvance(tx, {
          commandId: advanceCommandId,
          runId: run.id,
          executionHostId: assignment.executionHostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          workspaceHandle: receipt.target.handle,
          workspaceGeneration: result.generation,
          attempt: 1,
          expectedBaselineGeneration:
            run.operationalIntegrityBaseline.generation,
          expectedBaselineDigest:
            run.operationalIntegrityBaseline.baselineDigest,
          materializationDigest: result.manifestDigest,
          ...(contextMounts.length > 0 ? { contextMounts } : {}),
          limits,
        });
        gitLog.info(
          {
            runId: run.id,
            commandId: advanceCommandId,
            fromStage: "materialize",
            toStage: "advance",
            contextCount: contextMounts.length,
            cleanupArmed: false,
          },
          "chained operational integrity advance after materialization",
        );
      }
    }
    return;
  }

  const request = retainedWorkspacePrepareRequest(
    command,
    receipt.owner.hostKey,
  );
  const { result } = receipt;
  const payload = request.payload;
  if (
    result.inputDigest !== payload.inputDigest ||
    result.workspace.mode !== payload.mode ||
    ("commit" in payload && result.workspace.observedCommit !== payload.commit)
  )
    throw inconsistent();
  const workspaceOwner = and(
    eq(workspaces.id, command.targetSessionId),
    eq(workspaces.runId, run.id),
    eq(workspaces.ownershipKind, "host_owned"),
    eq(workspaces.executionHostId, assignment.executionHostId),
    eq(workspaces.preparationAssignmentId, assignment.id),
    eq(workspaces.workspaceGeneration, result.workspace.generation),
    eq(workspaces.workspaceInputDigest, result.inputDigest),
    isNull(workspaces.executionWorkspaceId),
    isNull(workspaces.removedAt),
  );
  const [candidate] = await tx
    .select()
    .from(workspaces)
    .where(workspaceOwner)
    .for("update");
  if (
    !candidate ||
    (candidate.rootWorkspaceId !== null) !== (payload.mode === "sharedWorktree")
  )
    throw inconsistent();
  const originalOwner = run.executionAssignmentId === assignment.id && assignment.state !== "superseded";
  if (cleanupOnly)
    gitLog.info({
      runId: run.id, assignmentId: assignment.id, commandId: command.id, generation: result.workspace.generation,
      originalOwner, shared: candidate.rootWorkspaceId !== null,
    }, "late-workspace-preparation-retained-for-cleanup");
  if (originalOwner && candidate.rootWorkspaceId === null) {
    await tx
      .update(workspaces)
      .set({ executionWorkspaceId: result.workspace.handle })
      .where(eq(workspaces.id, candidate.id));
    await tx
      .update(operationalWorkspaceResources)
      .set({
        executionWorkspaceId: result.workspace.handle,
        updatedAt: new Date(),
      })
      .where(eq(operationalWorkspaceResources.workspaceId, candidate.id));
    if (
      cleanupOnly &&
      isOperationalOrCompanyFlowRun(run) &&
      isSettledRunStatus(run.status) &&
      run.operationalCleanup === null
    ) {
      const armedAt = new Date(event.occurredAt);
      const agentWorkspace = (run.agentWorkspace ?? "none") as
        | "none"
        | "repo_read"
        | "worktree";
      await tx
        .update(runs)
        .set({
          operationalCleanup: {
            version: 1,
            resourceKind: operationalResourceKindForWorkspace(agentWorkspace),
            workspace: agentWorkspace,
            state: "armed",
            revision: 1,
            armedAt: armedAt.toISOString(),
            attempts: 0,
            dueAt: armedAt.toISOString(),
            errorCode: null,
            evidenceIds: [],
            removedAt: null,
            releasedAt: null,
            lease: null,
            rearmReceipt: null,
          },
        })
        .where(and(eq(runs.id, run.id), isNull(runs.operationalCleanup)));
      gitLog.info(
        {
          runId: run.id,
          assignmentId: assignment.id,
          workspaceHandle: result.workspace.handle,
        },
        "armed operational cleanup for late workspace.prepare completion on settled run",
      );
    }
  }
  if (assignment.executionWorkspaceId && assignment.executionWorkspaceId !== result.workspace.handle) throw inconsistent();
  await setAssignmentWorkspace(tx, assignment.id, result.workspace.handle);
  const transition = await markSucceeded(tx, command.id, null, {
    ...result,
    ...(cleanupOnly ? { cleanupOnly: true } : {}),
    eventId: event.id,
    outcomeSha256: receipt.outcomeSha256,
  });
  if (!transition.changed) throw inconsistent();
  if (
    !cleanupOnly &&
    assignment.addressedStopRequestedAt === null &&
    run.status === "Pending" &&
    isOperationalOrCompanyFlowRun(run)
  ) {
    const [primaryResource] = await tx
      .select({
        id: operationalWorkspaceResources.id,
        pinnedCommit: operationalWorkspaceResources.pinnedCommit,
        ownedBranchRef: operationalWorkspaceResources.ownedBranchRef,
      })
      .from(operationalWorkspaceResources)
      .where(
        and(
          eq(operationalWorkspaceResources.workspaceId, candidate.id),
          eq(operationalWorkspaceResources.role, "primary"),
          eq(operationalWorkspaceResources.ordinal, 0),
        ),
      );
    const [existingCapture] = await tx
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.executionAssignmentId, assignment.id),
          eq(executionCommands.kind, "workspace.integrity.capture"),
        ),
      )
      .limit(1);
    if (primaryResource && !existingCapture) {
      const limits = await loadFreshIntegrityLimitsSnapshot(tx);
      const captureCommandId = deterministicRuntimeObjectId({
        runId: run.id,
        sourceKey: `workspace-integrity-capture:${assignment.id}:1`,
        sha256: result.inputDigest,
      });
      await enqueueWorkspaceIntegrityCapture(tx, {
        commandId: captureCommandId,
        runId: run.id,
        executionHostId: assignment.executionHostId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        workspaceHandle: result.workspace.handle,
        workspaceGeneration: result.workspace.generation,
        attempt: 1,
        expectedHead: primaryResource.pinnedCommit,
        ownedBranchRef: primaryResource.ownedBranchRef,
        limits,
      });
      gitLog.info(
        {
          runId: run.id,
          commandId: captureCommandId,
          fromStage: "prepare",
          toStage: "capture",
          cleanupArmed: false,
        },
        "chained operational integrity capture after preparation",
      );
    }
  }
}
