import "server-only";

import { assertNoUnqualifiedCompanionEffect } from "@/lib/execution-isolation/preflight";

import type {
  WorkspaceAssignmentOwner,
  WorkspaceCommandBinding,
  WorkspaceRetainedBinding,
  WorkspaceCommandReceipt,
  WorkspacePublishReceipt,
  WorkspaceWorkloadReceipt,
  WorkspaceMaterializeRequest,
  WorkspacePrepareRequest,
  WorkspaceWorkloadRequest,
  WorkspaceCancelWorkloadRequest,
  WorkspaceCheckpointRequest,
  WorkspaceRestoreRequest,
  WorkspaceRetainedRequest,
} from "../../../runtime/workspace-prepare";
import type {
  ExecutionAssignment,
  ExecutionCommand,
  ExecutionHost,
} from "@/lib/db/schema";
import type { Db } from "./db";
import { transportForExecutionHost } from "./default-transport";
import { reserveRunHostCapacity } from "./host-capacity";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForRun,
} from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { assertProjectLaunchFirstEffect } from "./project-placement";
import { redactPrivateLogger } from "./private-logger";
import { conversationOfRun } from "./conversation-command-authority";
import { assertConversationWorkspaceEffect } from "./conversation-isolation";
import type { ExecutionHostTransport } from "./contracts";

import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import pino from "pino";
import {
  parseWorkspaceIntegrityRequest,
  type WorkspaceIntegrityRequest,
} from "../../../runtime/operational-workspace";
import { IsolationCapabilitySchema, isOfflineWorktreeCommandPolicy } from "../../../runtime/execution-isolation";
import { readIsolationReceiptStore } from "./isolation-retirement";
import { parseWorkspaceWorkloadControlRequest } from "../../../runtime/execution-host-control";
import { UNKNOWN_OUTCOME_DETAIL } from "./contracts";
import { canReconcileWorkspaceCommand, workspaceCommandRequestDigest, workspacePrepareRequestDigest, workspaceEvidenceDigest, workspaceTerminalOutcome, WORKSPACE_FLOW_SETUP_ID } from "../../../runtime/workspace-prepare";

import {
  admitsCommandEffect,
  admitsPreparationStop,
  commandReceiptFamily,
  isAddressedRetainedWorkspaceCommand,
  readCommandAssignment,
} from "./command-authority";
import {
  casTransition,
  claimDelivering,
  getCommand,
  markAccepted,
  markFailed,
  markFenced,
} from "./commands";
import {
  holdOutboundCommandForReceipt,
  wasProvenUnsent,
} from "./outbound-command-continuity";
import { hostForAssignment } from "./resolver";
import { runEventWakeBus } from "./events/run-wake";
import {
  holdWorkspaceIsolationBinding,
  refuseUnsentWorkspaceDispatch,
  settleWorkspaceWorkloadReceipt,
} from "./workspace-isolation-retirement";
import { assertWorkspaceDispatch } from "./workspace-isolation";
import { assertRetainedBranchUpdateSupported } from "./branch-update-authority";
import { assertWorkspaceRunAuthority } from "./workspace-input-authority";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";
import {
  WorkspaceMaterializationPayloadSchema,
  WorkspacePreparePayloadSchema,
  WorkspaceWorkloadPayloadSchema,
  WorkspaceCancelWorkloadPayloadSchema,
  WorkspaceCheckpointPayloadSchema,
  WorkspaceRestorePayloadSchema,
  RetainedWorkspacePublishSchema,
  RetainedWorkspaceSyncSchema,
  RetainedWorkspacePreserveSchema,
  RetainedWorkspaceReleaseSchema,
} from "./workspace-prepare-schema";
import { z } from "zod";

import { executionCommands, runs, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  operationalLaunchLog,
  settlePendingOperationalFailureInTx,
} from "@/lib/agents/operational-remote-launch";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

const PRE_PREPARE_OPERATIONAL_SETTLEMENT_REASONS = new Set([
  "launch_execution_host_draining",
  "project_binding_required",
  "company_binding_required",
  "company_host_grant_required",
  "host_ineligible",
  "operational_integrity_unsupported",
  "workspace_protocol_unsupported",
]);

function retainedOwner(
  command: ExecutionCommand,
  hostKey: string,
): WorkspaceAssignmentOwner {
  return {
    kind: "assignment",
    hostKey,
    runId: command.runId,
    assignmentId: command.executionAssignmentId,
    assignmentEpoch: command.assignmentEpoch,
  };
}

export function retainedWorkspaceGitRequest(command: ExecutionCommand, hostKey: string): WorkspaceCheckpointRequest | WorkspaceRestoreRequest {
  const owner = retainedOwner(command, hostKey);
  const issuedAt = command.createdAt.toISOString();
  if (command.kind === "workspace.checkpoint") {
    const payload = WorkspaceCheckpointPayloadSchema.safeParse(command.payload);
    if (payload.success) return { workspaceProtocol: 1, owner, payload: payload.data,
      command: { id: command.id, kind: command.kind, issuedAt } };
  }
  if (command.kind === "workspace.restore") {
    const payload = WorkspaceRestorePayloadSchema.safeParse(command.payload);
    if (payload.success) return { workspaceProtocol: 1, owner, payload: payload.data,
      command: { id: command.id, kind: command.kind, issuedAt } };
  }
  throw new MaisterError("ACP_PROTOCOL", "Stored workspace Git operation is invalid");
}

export const matchingCommandKind = {
  stageCPrepare: "workspace.prepare",
  stageCMaterialize: "workspace.materialize",
  stageCRunWorkload: "workspace.run",
  stageCCancelWorkload: "workspace.cancel",
  stageCCheckpoint: "workspace.checkpoint",
  stageCRestore: "workspace.restore",
  stageCPublish: "workspace.publish",
  stageCSync: "workspace.sync",
  stageCPreserve: "workspace.preserve",
  stageCRelease: "workspace.release",
  stageCIntegrityCapture: "workspace.integrity.capture",
  stageCIntegrityAdvance: "workspace.integrity.advance",
  stageCIntegrityVerify: "workspace.integrity.verify",
} as const satisfies Record<
  (WorkspaceCommandBinding | WorkspaceRetainedBinding)["operationId"],
  string
>;

const deliveryLog = pino({
  name: "execution-host.delivery",
  level: process.env.LOG_LEVEL ?? "info",
});

export function isWorkspaceIntegrityCommandKind(kind: string): boolean {
  return (
    kind === "workspace.integrity.capture" ||
    kind === "workspace.integrity.advance" ||
    kind === "workspace.integrity.verify"
  );
}

export function retainedWorkspaceIntegrityRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspaceIntegrityRequest {
  const {
    owner: storedOwner,
    dispatchKey: _dispatchKey,
    ...rawPayload
  } = command.payload;
  const owner =
    storedOwner && typeof storedOwner === "object"
      ? {
          ...(storedOwner as Record<string, unknown>),
          hostKey,
          runId: command.runId,
        }
      : retainedOwnerFallback(command, hostKey);

  return parseWorkspaceIntegrityRequest({
    workspaceProtocol: 1,
    command: {
      id: command.id,
      kind: command.kind,
      issuedAt: command.createdAt.toISOString(),
    },
    owner,
    payload: rawPayload,
  });
}

function retainedOwnerFallback(command: ExecutionCommand, hostKey: string) {
  return {
    kind: "assignment" as const,
    hostKey,
    runId: command.runId,
    assignmentId: command.executionAssignmentId,
    assignmentEpoch: command.assignmentEpoch,
  };
}

function workspaceRequestDigest(
  command: ExecutionCommand,
  hostKey: string,
  operationId: keyof typeof matchingCommandKind,
): string {
  let expectedDigest: string;

  if (operationId === "stageCPrepare") {
    expectedDigest = workspacePrepareRequestDigest(
      retainedWorkspacePrepareRequest(command, hostKey),
    );
  } else if (
    operationId === "stageCPublish" ||
    operationId === "stageCSync" ||
    operationId === "stageCPreserve" ||
    operationId === "stageCRelease"
  ) {
    const request = retainedWorkspaceOperationRequest(command, hostKey);

    expectedDigest = workspaceCommandRequestDigest(request, {
      operationId: operationId,
      target: {
        kind: "workspace",
        handle: request.owner.workspaceHandle,
        generation: request.owner.workspaceGeneration,
      },
    });
  } else {
    if (!command.targetSessionId)
      throw new MaisterError("ACP_PROTOCOL", "Invalid workspace receipt owner");
    if (operationId === "stageCCancelWorkload") {
      const { request, targetCommandId } = retainedWorkspaceCancellation(
        command,
        hostKey,
      );

      expectedDigest = workspaceCommandRequestDigest(request, {
        operationId: operationId,
        target: {
          kind: "cancelWorkload",
          handle: command.targetSessionId,
          generation: request.payload.generation,
          commandId: targetCommandId,
        },
      });
    } else if (
      operationId === "stageCIntegrityCapture" ||
      operationId === "stageCIntegrityAdvance" ||
      operationId === "stageCIntegrityVerify"
    ) {
      const request = retainedWorkspaceIntegrityRequest(command, hostKey);

      expectedDigest = workspaceCommandRequestDigest(request, {
        operationId,
        target: {
          kind: "workspace",
          handle: command.targetSessionId,
          generation: request.payload.workspaceGeneration,
        },
      });
    } else {
      const request =
        operationId === "stageCMaterialize"
          ? retainedWorkspaceMaterializeRequest(command, hostKey)
          : operationId === "stageCRunWorkload"
            ? retainedWorkspaceWorkloadRequest(command, hostKey)
            : retainedWorkspaceGitRequest(command, hostKey);

      expectedDigest = workspaceCommandRequestDigest(request, {
        operationId: operationId,
        target: {
          kind: "workspace",
          handle: command.targetSessionId,
          generation: request.payload.generation,
        },
      });
    }
  }

  return expectedDigest;
}

/** A push may confirm only the original PR identified by its existing-branch request. */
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

export function matchesWorkspacePublication(
  request: WorkspaceRetainedRequest,
  receipt: Extract<WorkspacePublishReceipt, { phase: "completed" }>,
): boolean {
  if (!("publication" in request.payload)) return false;
  if (receipt.target.handle !== request.owner.workspaceHandle ||
      receipt.target.generation !== request.owner.workspaceGeneration) return false;
  return validateStageCPublishReceipt({ payload: request.payload, receipt });
}

export function assertWorkspaceReceipt(
  command: ExecutionCommand,
  hostKey: string,
  receipt: WorkspaceCommandReceipt,
): void {
  const retained = isAddressedRetainedWorkspaceCommand(command)
    ? retainedWorkspaceOperationRequest(command, hostKey)
    : null;
  const owner = retained
    ? retained.owner
    : receipt.operationId === "stageCIntegrityCapture" ||
        receipt.operationId === "stageCIntegrityAdvance" ||
        receipt.operationId === "stageCIntegrityVerify"
      ? retainedWorkspaceIntegrityRequest(command, hostKey).owner
      : retainedOwner(command, hostKey);

  if (
    receipt.commandId !== command.id ||
    matchingCommandKind[receipt.operationId] !== command.kind ||
    workspaceEvidenceDigest(owner) !== workspaceEvidenceDigest(receipt.owner) ||
    receipt.requestSha256 !==
      workspaceRequestDigest(command, hostKey, receipt.operationId)
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Workspace receipt does not match the original command or owner",
    );
  if (receipt.operationId === "stageCPublish" && receipt.phase === "completed" &&
      (!retained || !matchesWorkspacePublication(retained, receipt)))
    throw new MaisterError("ACP_PROTOCOL", "Publication receipt does not match the retained target or pull request");
  if (receipt.operationId === "stageCRunWorkload") {
    const request = retainedWorkspaceWorkloadRequest(command, hostKey);
    if (receipt.target.handle !== command.targetSessionId ||
        receipt.target.generation !== request.payload.generation)
      throw new MaisterError("ACP_PROTOCOL", "Workspace workload receipt targets a different workspace");
    assertWorkspaceIsolationEvidence(request, receipt);
  }
  if (receipt.operationId === "stageCCancelWorkload") {
    const { request, targetCommandId } = retainedWorkspaceCancellation(command, hostKey);
    if (receipt.target.handle !== command.targetSessionId ||
        receipt.target.generation !== request.payload.generation ||
        receipt.target.commandId !== targetCommandId)
      throw new MaisterError("ACP_PROTOCOL", "Workspace cancellation receipt targets a different workload");
  }
}

function assertWorkspaceIsolationEvidence(
  request: WorkspaceWorkloadRequest,
  receipt: WorkspaceWorkloadReceipt,
): void {
  const intent = request.payload.isolationIntent;
  const applied = receipt.phase === "completed" ? receipt.result.isolationApplied : undefined;
  const retirement = receipt.phase === "accepted" ? undefined : receipt.isolationRetirement;
  if (!intent && !applied && !retirement) return;
  const invalid = () => new MaisterError("ACP_PROTOCOL", "Workspace receipt lacks matching isolation evidence");
  if (!intent) throw invalid();
  if (receipt.phase === "accepted") return;

  if (receipt.outcomeSha256 !== workspaceEvidenceDigest(workspaceTerminalOutcome(receipt)))
    throw invalid();
  if (receipt.phase === "indeterminate" && !retirement) return;
  if (
    !retirement ||
    retirement.policyDigest !== intent.policyDigest ||
    workspaceEvidenceDigest(retirement.owner) !== workspaceEvidenceDigest(intent.owner) ||
    workspaceEvidenceDigest(retirement.target) !== workspaceEvidenceDigest(intent.target)
  ) throw invalid();
  if (receipt.phase !== "completed") return;

  if (request.payload.workload === "setup") {
    const result = receipt.result;
    const success = result.processOutcome === "exited" && result.exitCode === 0;
    if (request.payload.declarationId !== WORKSPACE_FLOW_SETUP_ID ||
        result.objects.length ||
        (success
          ? result.signal !== null || result.outputState !== "sealed" || result.checkValidity !== "notRequested"
          : result.outputState === "sealed" || result.checkValidity !== "unavailable"))
      throw invalid();
  }
  if (
    !applied ||
    receipt.result.generation !== receipt.target.generation ||
    receipt.result.quiescence !== "proved" ||
    receipt.result.setupReused ||
    request.payload.templateContext || request.payload.answerFiles?.length ||
    !isOfflineWorktreeCommandPolicy(intent.policy) ||
    applied.driver !== "darwin_seatbelt" ||
    applied.authorityDigest !== intent.authorityDigest ||
    applied.policyDigest !== intent.policyDigest ||
    workspaceEvidenceDigest(applied.owner) !== workspaceEvidenceDigest(intent.owner) ||
    workspaceEvidenceDigest(applied.target) !== workspaceEvidenceDigest(intent.target) ||
    Date.parse(applied.appliedAt) >= Date.parse(intent.expiresAt) ||
    retirement.reason !== "scope_empty" || retirement.executionId !== applied.executionId ||
    Date.parse(retirement.observedAt) < Date.parse(applied.appliedAt)
  ) throw invalid();
}

function retainedWorkspaceEnvelope(
  command: ExecutionCommand,
  hostKey: string,
  identity: { generation: number; claimId: string; fence: number },
) {
  if (!command.targetSessionId)
    throw new MaisterError("ACP_PROTOCOL", "Stored workspace operation lacks a retained handle");
  const { claimId, fence, generation } = identity;

  return {
    workspaceProtocol: 1,
    owner: {
      kind: "workspaceOperation",
      hostKey,
      workspaceHandle: command.targetSessionId,
      workspaceGeneration: generation,
      claimId,
      fence,
    },
  } as const;
}

export function retainedWorkspaceOperationRequest(command: ExecutionCommand, hostKey: string): WorkspaceRetainedRequest {
  const identity = { id: command.id, issuedAt: command.createdAt.toISOString() };
  if (command.kind === "workspace.sync") {
    const { claimId, fence, resolverIntent: _intent, resolverProbeId: _probe, ...payload } = RetainedWorkspaceSyncSchema.parse(command.payload);
    return { ...retainedWorkspaceEnvelope(command, hostKey, { ...payload, claimId, fence }),
      command: { ...identity, kind: command.kind }, payload };
  }
  if (command.kind === "workspace.publish") {
    const { claimId, fence, deliveryPolicy: _policy, repositoryDigest: _repository, ...payload } =
      RetainedWorkspacePublishSchema.parse(command.payload);
    return { ...retainedWorkspaceEnvelope(command, hostKey, { ...payload, claimId, fence }),
      command: { ...identity, kind: command.kind }, payload };
  }
  if (command.kind === "workspace.preserve") {
    const { claimId, fence, ...payload } = RetainedWorkspacePreserveSchema.parse(command.payload);
    return { ...retainedWorkspaceEnvelope(command, hostKey, { ...payload, claimId, fence }),
      command: { ...identity, kind: command.kind }, payload };
  }
  if (command.kind === "workspace.release") {
    const { claimId, fence, ...payload } = RetainedWorkspaceReleaseSchema.parse(command.payload);
    return { ...retainedWorkspaceEnvelope(command, hostKey, { ...payload, claimId, fence }),
      command: { ...identity, kind: command.kind }, payload };
  }
  throw new MaisterError("ACP_PROTOCOL", "Stored retained workspace operation is invalid");
}

export function retainedWorkspacePrepareRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspacePrepareRequest {
  const payload = WorkspacePreparePayloadSchema.safeParse(command.payload);
  if (!payload.success || command.kind !== "workspace.prepare")
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workspace preparation request is invalid",
    );

  return {
    workspaceProtocol: 1,
    command: {
      id: command.id,
      kind: command.kind,
      issuedAt: command.createdAt.toISOString(),
    },
    owner: retainedOwner(command, hostKey),
    payload: payload.data,
  };
}

export function retainedWorkspaceMaterializeRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspaceMaterializeRequest {
  const payload = WorkspaceMaterializationPayloadSchema.safeParse(
    command.payload,
  );
  if (!payload.success || command.kind !== "workspace.materialize")
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workspace materialization request is invalid",
    );

  return {
    workspaceProtocol: 1,
    command: {
      id: command.id,
      kind: command.kind,
      issuedAt: command.createdAt.toISOString(),
    },
    owner: retainedOwner(command, hostKey),
    payload: payload.data,
  };
}

function workspaceAssignmentFenced(commandId: string): MaisterError {
  return new MaisterError("CONFLICT", "Workspace preparation assignment changed", {
    details: { reason: "assignment_fenced", commandId },
  });
}

export async function assertWorkspaceIsolationReceiptPeer(
  db: Db,
  command: ExecutionCommand,
  host: ExecutionHost,
): Promise<void> {
  if (command.kind === "workspace.cancel") {
    const { targetCommandId } = retainedWorkspaceCancellation(
      command,
      host.hostKey,
    );
    const target = await getCommand(db, targetCommandId);

    if (
      target?.kind === "workspace.run" &&
      target.payload.isolationIntent !== undefined
    ) {
      if (
        target.executionHostId !== host.id ||
        target.executionAssignmentId !== command.executionAssignmentId ||
        target.assignmentEpoch !== command.assignmentEpoch
      ) {
        throw new MaisterError(
          "ACP_PROTOCOL",
          "Workspace cancellation target does not match its original owner",
        );
      }
      await assertWorkspaceIsolationReceiptPeer(db, target, host);
    }

    return;
  }
  if (command.kind !== "workspace.run" || command.payload.isolationIntent === undefined) return;
  const { isolationIntent } = retainedWorkspaceWorkloadRequest(command, host.hostKey).payload;
  const storeId = await readIsolationReceiptStore(db, host);
  const direct = host.kind === "local_direct"
    ? IsolationCapabilitySchema.safeParse(host.capabilities.isolation)
    : undefined;
  if (!isolationIntent || storeId !== isolationIntent.target.storeId ||
      (direct && (!direct.success || direct.data.hostKey !== host.hostKey ||
        direct.data.storeId !== storeId || direct.data.bootId !== host.lastBootId)))
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The protected workspace receipt peer is unavailable", {
      details: { reason: "isolation_unavailable", hostId: host.id },
    });
}

/** Receipt discovery remains bound to the original owner after authority changes. */
export async function resolveWorkspaceReceiptPeer(
  db: Db,
  command: ExecutionCommand,
  transport: ExecutionHostTransport,
): Promise<{ host: ExecutionHost; assignment: ExecutionAssignment; transport: ExecutionHostTransport }> {
  const assignment = await readCommandAssignment(db, command);

  if (!assignment || commandReceiptFamily(command) !== "workspace")
    throw workspaceAssignmentFenced(command.id);
  const host = await hostForAssignment(db, assignment, { transport });
  if (host.kind !== "outbound" && !usesHostWorkspacePreparation(host))
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Assigned host cannot prepare workspaces",
      {
        details: { reason: "workspace_protocol_unsupported", hostId: host.id },
      },
    );

  await assertWorkspaceIsolationReceiptPeer(db, command, host);
  return { host, assignment, transport: transportForExecutionHost(host, transport) };
}

export function retainedWorkspaceWorkloadRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspaceWorkloadRequest {
  const payload = WorkspaceWorkloadPayloadSchema.safeParse(command.payload);
  if (command.kind !== "workspace.run" || !payload.success)
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workspace workload payload is invalid",
    );

  const request = {
    workspaceProtocol: 1,
    command: { id: command.id, kind: command.kind, issuedAt: command.createdAt.toISOString() },
    owner: retainedOwner(command, hostKey),
    payload: payload.data,
  } as const;
  if (!payload.data.isolationIntent) return request;
  if (!command.targetSessionId)
    throw new MaisterError("ACP_PROTOCOL", "Stored workload isolation intent lacks a workspace");
  return parseWorkspaceWorkloadControlRequest(request, command.targetSessionId);
}

/** Protected workload delivery remains gated by T14a. */
export function dispatchableWorkspaceWorkloadRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspaceWorkloadRequest {
  if (command.payload.isolationIntent !== undefined)
    throw new MaisterError("PRECONDITION", "Protected workspace workload delivery is unavailable", {
      details: { reason: "isolation_unavailable" },
    });
  return retainedWorkspaceWorkloadRequest(command, hostKey);
}

export function retainedWorkspaceCancellation(
  command: ExecutionCommand,
  hostKey: string,
): { request: WorkspaceCancelWorkloadRequest; targetCommandId: string } {
  const parsed = WorkspaceCancelWorkloadPayloadSchema.extend({
    targetCommandId: z.string().uuid(),
  }).safeParse(command.payload);
  if (command.kind !== "workspace.cancel" || !parsed.success)
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workload cancellation payload is invalid",
    );

  return {
    request: {
      workspaceProtocol: 1,
      command: {
        id: command.id,
        kind: command.kind,
        issuedAt: command.createdAt.toISOString(),
      },
      owner: retainedOwner(command, hostKey),
      payload: { generation: parsed.data.generation },
    },
    targetCommandId: parsed.data.targetCommandId,
  };
}

async function admitsWorkspaceEffect(
  db: Db,
  command: ExecutionCommand,
  unsentBeforeClaim: boolean,
  at: Date,
  logger: typeof deliveryLog,
): Promise<boolean> {
  const assignment = await readCommandAssignment(db, command);
  try {
    return await admitsCommandEffect(db, command, assignment);
  } catch (error) {
    // Only a preflight refusal can release an unsent promotion. Any transport
    // error, even one with the same reason, still needs receipt reconciliation.
    if (
      command.kind !== "workspace.publish" ||
      !unsentBeforeClaim ||
      !isMaisterError(error) ||
      error.details?.reason !== "delivery_policy_restricted"
    ) throw error;
    const { reason, field } = error.details;
    const { claimId } = RetainedWorkspacePublishSchema.parse(command.payload);
    await db.transaction(async (tx) => {
      const refused = await markFailed(
        tx, command.id, command.attempts,
        { code: error.code, details: { reason } },
        { logger, now: at, transportState: "not_sent" },
      );
      if (!refused.changed) return;
      await tx
        .update(workspaces)
        .set({ promotionState: "failed" })
        .where(and(
          eq(workspaces.runId, command.runId),
          eq(workspaces.promotionAttemptId, claimId),
          eq(workspaces.promotionState, "claiming"),
        ));
    });
    logger.warn(
      { runId: command.runId, commandId: command.id, claimId, field },
      "[FIX:P04] unsent publication refused by current project restrictions",
    );
    throw error;
  }
}

/** The existing recovery sweep can retry the original command after an
 * unknown post-commit outcome. Terminal application belongs to its outbox event. */
export async function recoverWorkspacePreparation(
  db: Db,
  command: ExecutionCommand,
  defaultHostTransport: ExecutionHostTransport,
  at: Date,
): Promise<boolean> {
  const { host, assignment, transport } = await resolveWorkspaceReceiptPeer(
    db,
    command,
    defaultHostTransport,
  );
  const privateRun = (await conversationOfRun(db, command.runId)) !== null;
  const logger = privateRun ? redactPrivateLogger(deliveryLog) : deliveryLog;
  const privatePreparation = privateRun &&
    (command.kind === "workspace.prepare" || command.kind === "workspace.materialize");
  if (
    !privatePreparation &&
    command.kind === "workspace.prepare" &&
    command.state === "queued" &&
    command.attempts === 0
  ) {
    if (host.kind === "outbound") {
      // Project setup owns a connector slot until receipt settlement. Starting
      // the workspace first would strand a single-slot supervisor.
      const {
        rows: [setup],
      } =
        await db.execute(sql`SELECT workspace_dependency_setup_pending(${command.targetSessionId}) AS pending,
          bool_or(proof.status='running') AS running,
          bool_or(proof.status IS NULL OR proof.status NOT IN ('succeeded','running')) AS failed
          FROM workspace_input_captures c CROSS JOIN LATERAL unnest(c.dependency_setup_keys) k
          LEFT JOIN project_dependency_setup_receipts proof ON proof.material_key=k
          WHERE c.workspace_id=${command.targetSessionId}`);
      if (setup?.pending) {
        if (setup.failed || !setup.running) {
          // A terminal receipt can be stale after detach. Fence only the
          // never-dispatched command and let normal admission observe failure.
          await markFailed(
            db,
            command.id,
            0,
            {
              reason: "host_setup_unverified",
              runId: command.runId,
              hostId: host.id,
            },
            { logger, transportState: "not_sent" },
          );
        }
        return false;
      }
    }
    let reason: string | null;
    try {
      reason = await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        const [pendingAgent] = await tx
          .select({
            id: runs.id,
            runKind: runs.runKind,
            companyId: runs.companyId,
            projectId: runs.projectId,
            agentLinkId: runs.agentLinkId,
            sourceAgentId: runs.sourceAgentId,
            agentId: runs.agentId,
            taskLaunchIntentId: runs.taskLaunchIntentId,
            executionAssignmentId: runs.executionAssignmentId,
          })
          .from(runs)
          .where(eq(runs.id, command.runId))
          .for("no key update");
        if (
          !(await admitsCommandEffect(
            tx,
            command,
            await readCommandAssignment(tx, command),
          ))
        )
          throw workspaceAssignmentFenced(command.id);
        await assertProjectLaunchFirstEffect(tx, command.runId, host.id);

        if (
          pendingAgent &&
          pendingAgent.runKind === "agent" &&
          pendingAgent.companyId === null &&
          pendingAgent.projectId !== null &&
          pendingAgent.taskLaunchIntentId === null
        ) {
          const alreadyReserved = pendingAgent.executionAssignmentId
            ? (
                await tx.execute<{ present: boolean }>(sql`
                  SELECT EXISTS(
                    SELECT 1 FROM execution_host_slot_reservations
                    WHERE assignment_id = ${pendingAgent.executionAssignmentId}
                  ) AS present
                `)
              ).rows[0]?.present === true
            : false;

          if (!alreadyReserved) {
            const poolCap = await effectivePoolCap(tx, "agent");

            if (
              poolCap.fence ||
              (await countLiveRuns(tx, "agent")) >= poolCap.cap
            ) {
              return poolCap.fence ?? "launch_capacity_wait";
            }
          }
          // A lower attachment cap can apply after host reservation. The
          // capacity reader excludes this run's debit and later waiters.
          const attachmentCap = await checkAttachmentCapacityForRun(tx, pendingAgent);

          if (attachmentCap && !attachmentCap.available) {
            return ATTACHMENT_CAPACITY_WAIT_REASON;
          }
        }
        return reserveRunHostCapacity(tx, command.runId);
      });
    } catch (error) {
      const maisterErr = isMaisterError(error) ? error : null;
      const refusalReason =
        maisterErr && typeof maisterErr.details?.reason === "string"
          ? maisterErr.details.reason
          : null;
      if (
        maisterErr &&
        refusalReason &&
        PRE_PREPARE_OPERATIONAL_SETTLEMENT_REASONS.has(refusalReason)
      ) {
        let settledPending = false;
        let settledRunPool: "agent" | "flow" = "agent";
        await db.transaction(async (tx) => {
          await takeSchedulerLock(tx);
          const [runRow] = await tx
            .select({
              status: runs.status,
              runKind: runs.runKind,
              companyId: runs.companyId,
              agentKind: runs.agentKind,
              taskLaunchIntentId: runs.taskLaunchIntentId,
            })
            .from(runs)
            .where(eq(runs.id, command.runId))
            .for("update");
          if (
            (runRow?.agentKind === "operational" ||
              (runRow?.runKind === "flow" && runRow.companyId !== null)) &&
            runRow.status === "Pending" &&
            runRow.taskLaunchIntentId === null
          ) {
            await markFailed(
              tx,
              command.id,
              0,
              {
                code: maisterErr.code,
                message: maisterErr.message,
                details: {
                  reason: refusalReason,
                  runId: command.runId,
                  hostId: host.id,
                  transport: "not_sent",
                },
              },
              { logger, now: at, transportState: "not_sent" },
            );
            const settled = await settlePendingOperationalFailureInTx(tx, {
              runId: command.runId,
              status: "Failed",
              reason: refusalReason,
              occurredAt: at,
            });
            settledPending = settled.settled;
            settledRunPool = runRow.runKind === "flow" ? "flow" : "agent";
            operationalLaunchLog.warn(
              {
                runId: command.runId,
                commandId: command.id,
                hostId: host.id,
                reason: refusalReason,
              },
              "first-effect operational workspace.prepare refused before delivery",
            );
          }
        });
        if (settledPending) {
          const { promoteNextPending } = await import("@/lib/scheduler");
          runEventWakeBus.wake(command.runId);
          runEventWakeBus.wakeLaunchSource();
          try {
            await promoteNextPending({ db, pool: settledRunPool });
          } catch (promoteErr) {
            operationalLaunchLog.warn(
              {
                runId: command.runId,
                errorType:
                  promoteErr instanceof Error
                    ? promoteErr.name
                    : typeof promoteErr,
              },
              "scheduler promotion after first-effect operational workspace.prepare refusal deferred",
            );
          }
        }
      }
      throw error;
    }
    if (reason)
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "Workspace preparation awaits its selected host", {
        details: { reason, runId: command.runId, hostId: host.id },
      });
  }
  const getWorkspaceCommandReceipt = transport.getWorkspaceCommandReceipt;
  if (
    !transport.sendWorkspacePreparation ||
    !getWorkspaceCommandReceipt
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport lacks addressed workspace commands",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );
  const deliver = async (
    current: ExecutionCommand,
    unsentBeforeClaim: boolean,
  ): Promise<void> => {
    if (!(await admitsWorkspaceEffect(db, current, unsentBeforeClaim, at, logger))) {
      const fenced = workspaceAssignmentFenced(current.id);
      if (protectedRequest) {
        await refuseUnsentWorkspaceDispatch(db, current, host.hostKey);
        throw fenced;
      }
      if (unsentBeforeClaim) {
        await db.transaction(async (tx) => {
          const transitioned = await markFenced(
            tx,
            current.id,
            current.attempts,
            {
              code: fenced.code,
              message: fenced.message,
              details: { ...fenced.details, transport: "not_sent" },
            },
            { logger, now: at, transportState: "not_sent" },
          );
          if (
            transitioned.changed &&
            (current.kind === "workspace.checkpoint" ||
              current.kind === "workspace.restore")
          ) {
            await tx
              .update(workspaces)
              .set({ gitRecoveryClaim: null })
              .where(
                and(
                  eq(workspaces.runId, current.runId),
                  sql`${workspaces.gitRecoveryClaim}->>'commandId' = ${current.id}`,
                ),
              );
          }
        });
      }
      throw fenced;
    }
    if (command.kind === "workspace.prepare")
      return transport.sendWorkspacePreparation!(
        retainedWorkspacePrepareRequest(command, host.hostKey),
      );
    const handle = command.targetSessionId;
    if (!handle || handle !== assignment.executionWorkspaceId)
      throw new MaisterError(
        "CONFLICT",
        "Workspace command no longer owns its prepared target",
      );
    if (command.kind === "workspace.run" && !protectedWorkload)
      await assertNoUnqualifiedCompanionEffect(db, command.runId, "flow_command");
    if (isAddressedRetainedWorkspaceCommand(command) && transport.sendRetainedWorkspaceCommand) {
      const retainedRequest = retainedWorkspaceOperationRequest(command, host.hostKey);
      if (
        retainedRequest.command.kind === "workspace.publish" &&
        "updateExisting" in retainedRequest.payload &&
        retainedRequest.payload.updateExisting !== undefined
      ) {
        await assertRetainedBranchUpdateSupported(db, host.id);
      }
      return transport.sendRetainedWorkspaceCommand(retainedRequest);
    }
    if (
      command.kind === "workspace.materialize" &&
      transport.sendWorkspaceMaterialization
    )
      return transport.sendWorkspaceMaterialization(
        handle,
        retainedWorkspaceMaterializeRequest(command, host.hostKey),
      );
    if (command.kind === "workspace.run" && transport.sendWorkspaceWorkload)
      return transport.sendWorkspaceWorkload(
        handle,
        protectedRequest ?? dispatchableWorkspaceWorkloadRequest(command, host.hostKey),
      );
    if ((command.kind === "workspace.checkpoint" || command.kind === "workspace.restore") && transport.sendWorkspaceGitCommand)
      return transport.sendWorkspaceGitCommand(handle, retainedWorkspaceGitRequest(command, host.hostKey));
    if (
      isWorkspaceIntegrityCommandKind(command.kind) &&
      transport.sendWorkspaceIntegrityCommand
    ) {
      logger.debug(
        {
          commandId: command.id,
          kind: command.kind,
          hostId: host.id,
          hostKind: host.kind,
        },
        "delivering workspace integrity command",
      );
      return transport.sendWorkspaceIntegrityCommand(
        handle,
        retainedWorkspaceIntegrityRequest(command, host.hostKey),
      );
    }
    if (
      command.kind === "workspace.cancel" &&
      transport.cancelWorkspaceWorkload
    ) {
      const { request, targetCommandId } = retainedWorkspaceCancellation(
        command,
        host.hostKey,
      );

      return transport.cancelWorkspaceWorkload(
        handle,
        targetCommandId,
        request,
      );
    }
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport lacks the addressed operation",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );
  };
  const protectedWorkload = command.kind === "workspace.run" && command.payload.isolationIntent !== undefined;
  const firstDelivery = command.state === "queued" && command.attempts === 0 && host.kind === "local_direct";
  const protectedRequest = protectedWorkload && firstDelivery
    ? retainedWorkspaceWorkloadRequest(command, host.hostKey)
    : undefined;
  if (protectedRequest) {
    try {
      await assertWorkspaceDispatch(db, command, protectedRequest, assignment, host);
    } catch (error) {
      if (!isMaisterError(error) || error.details?.reason !== "isolation_unavailable") throw error;
      await refuseUnsentWorkspaceDispatch(db, command, host.hostKey);
      return false;
    }
  } else if (protectedWorkload && wasProvenUnsent(command)) return false;
  const readReceipt = async () => {
    const receipt =
      command.state === "queued" && (host.kind !== "outbound" || wasProvenUnsent(command))
        ? null
        : await getWorkspaceCommandReceipt.call(transport, command.id);
    if (receipt) assertWorkspaceReceipt(command, host.hostKey, receipt);
    return receipt;
  };
  if (protectedWorkload && !protectedRequest) {
    const receipt = await readReceipt();
    if (
      receipt &&
      receipt.operationId === "stageCRunWorkload" &&
      (receipt.phase === "completed" || receipt.phase === "rejected") &&
      (receipt.phase === "rejected" || receipt.result.quiescence === "proved") &&
      receipt.isolationRetirement
    ) {
      const outcome = await settleWorkspaceWorkloadReceipt(db, {
        command,
        host,
        receipt,
        now: at,
      });
      if (outcome === "retired") return false;
    }
    const holdReason =
      receipt === null
        ? "receipt_unavailable"
        : receipt.operationId === "stageCRunWorkload" &&
            (receipt.phase === "completed" || receipt.phase === "rejected") &&
            receipt.isolationRetirement
          ? "proof_mismatch"
          : "scope_unverified";
    await holdOutboundCommandForReceipt(db, command, at);
    await holdWorkspaceIsolationBinding(db, {
      commandId: command.id,
      holdReason,
      now: at,
      onlyIfDeadlineElapsed:
        receipt?.phase === "accepted" &&
        assignment.addressedStopRequestedAt === null,
    });
    return false;
  }
  const retained = await readReceipt();
  if (assignment.addressedStopRequestedAt &&
      (command.kind === "workspace.prepare" || command.kind === "workspace.materialize")) {
    if (retained?.phase === "completed" || retained?.phase === "rejected") return false;
    if (!transport.stopWorkspacePreparation || !(await admitsPreparationStop(db, command, assignment)))
      throw workspaceAssignmentFenced(command.id);
    // This method cannot execute a fresh prepare, even if delivery of the original is uncertain.
    if (command.kind === "workspace.prepare")
      await transport.stopWorkspacePreparation(null, retainedWorkspacePrepareRequest(command, host.hostKey));
    else
      await transport.stopWorkspacePreparation(command.targetSessionId, retainedWorkspaceMaterializeRequest(command, host.hostKey));
    return true;
  }
  if (!retained && host.kind === "outbound" && !wasProvenUnsent(command)) {
    await holdOutboundCommandForReceipt(db, command, at);
    return false;
  }
  const unconfirmedWorkload = retained?.phase === "completed" &&
    (retained.operationId === "stageCRunWorkload" || retained.operationId === "stageCCancelWorkload") &&
    retained.result.quiescence === "uncertain";
  if ((retained?.phase === "completed" && !unconfirmedWorkload) || retained?.phase === "rejected") return false;

  if (privatePreparation) {
    try {
      await assertConversationWorkspaceEffect(db, command);
    } catch (error) {
      if (
        !isMaisterError(error) ||
        ![
          "PRECONDITION",
          "UNAUTHORIZED",
          "CONFLICT",
          "EXECUTOR_UNAVAILABLE",
        ].includes(error.code)
      )
        throw error;
      // An attempted delivery still needs its original receipt. Never declare a
      // private workspace safe to release on the strength of revocation alone.
      if (wasProvenUnsent(command))
        await markFailed(
          db,
          command.id,
          command.attempts,
          { reason: "workspace_preparation_refused" },
          { logger, now: at, transportState: "not_sent" },
        );
      return false;
    }
  }

  if (
    canReconcileWorkspaceCommand(command.kind) &&
    (retained?.phase === "accepted" || retained?.phase === "indeterminate" || unconfirmedWorkload)
  ) {
    // Delivery is already witnessed. Reconcile the same receipt at a bounded
    // cadence without charging new admission attempts. The owner observes the
    // original workload group or fenced Git operation.
    const [retry] = await db
      .update(executionCommands)
      .set({ nextAttemptAt: new Date(at.getTime() + 30_000), updatedAt: at })
      .where(
        and(
          eq(executionCommands.id, command.id),
          eq(executionCommands.state, command.state),
          eq(executionCommands.attempts, command.attempts),
          or(
            isNull(executionCommands.nextAttemptAt),
            lte(executionCommands.nextAttemptAt, at),
          ),
        ),
      )
      .returning({ id: executionCommands.id });
    if (!retry) return false;
    if (
      (command.kind === "workspace.checkpoint" ||
        command.kind === "workspace.restore") &&
      command.payload.recovery === undefined
    )
      await assertWorkspaceRunAuthority(db, command.runId);
    await deliver(command, false);
    if (command.state === "delivering")
      await markAccepted(db, command.id, command.attempts, { logger, now: at });

    return true;
  }
  if (retained?.phase === "indeterminate") return false;
  if (
    command.kind === "workspace.materialize" ||
    command.kind === "workspace.run" ||
    ((command.kind === "workspace.checkpoint" ||
      command.kind === "workspace.restore") &&
      command.payload.recovery === undefined)
  )
    await assertWorkspaceRunAuthority(db, command.runId);
  if (command.attempts >= command.maxAttempts) {
    if (command.transportState !== "reconciliation_required")
      await casTransition(
        db,
        command.id,
        [command.state],
        command.attempts,
        {
          transportState: "reconciliation_required",
          lastError: { reason: "workspace_preparation_delivery_unconfirmed" },
        },
        { logger, now: at },
      );
    return false;
  }
  const unsentBeforeClaim = wasProvenUnsent(command);
  let delivery = command;
  if (command.state === "queued") {
    const claim = await claimDelivering(db, command.id, command.attempts, {
      logger,
      now: at,
      ...(host.kind === "outbound"
        ? { transportState: "dispatching" as const }
        : {}),
    });
    if (!claim.changed || !claim.row) return false;
    delivery = claim.row;
  } else {
    const retryAt = new Date(at.getTime() + 30_000);
    const retry = await casTransition(
      db,
      command.id,
      [command.state],
      command.attempts,
      {
        attempts: command.attempts + 1,
        nextAttemptAt: retryAt,
        // The matching receipt restores acknowledgement after a missing-receipt hold.
        ...(command.state === "accepted" &&
        (command.kind === "workspace.prepare" ||
          command.kind === "workspace.materialize") &&
        retained?.phase === "accepted" &&
        command.transportState === "reconciliation_required"
          ? { transportState: "acknowledged" as const, lastError: null }
          : {}),
        // The previous refusal proves nothing about this new attempt after a worker crash.
        ...(host.kind === "outbound" && unsentBeforeClaim
          ? { transportState: "dispatching" as const, lastError: null, deliveringSince: at }
          : {}),
      },
      { logger, now: at },
    );
    if (!retry.changed || !retry.row) return false;
    delivery = retry.row;
  }
  try {
    await deliver(delivery, unsentBeforeClaim);
  } catch (error) {
    if (error instanceof MaisterError && error.details?.reason === "effect_unconfirmed") {
      await holdOutboundCommandForReceipt(db, delivery, at);
      return false;
    }
    if (
      isWorkspaceIntegrityCommandKind(delivery.kind) &&
      error instanceof MaisterError &&
      error.details?.transport === UNKNOWN_OUTCOME_DETAIL
    ) {
      logger.warn(
        {
          commandId: delivery.id,
          kind: delivery.kind,
          hostId: host.id,
          hostKind: host.kind,
          reason: error.details?.reason ?? "unknown_outcome",
        },
        "workspace integrity wait budget exceeded; holding for receipt reconciliation",
      );
      if (host.kind === "outbound") {
        await holdOutboundCommandForReceipt(db, delivery, at);
      } else {
        await casTransition(
          db,
          delivery.id,
          [delivery.state],
          delivery.attempts,
          {
            transportState: "reconciliation_required",
            nextAttemptAt: new Date(at.getTime() + 5_000),
            lastError: {
              code: error.code,
              reason:
                typeof error.details?.reason === "string"
                  ? error.details.reason
                  : "unknown_outcome",
            },
          },
          { logger, now: at },
        );
      }
      return false;
    }
    throw error;
  }
  if (delivery.state === "delivering")
    await markAccepted(db, command.id, delivery.attempts, { logger, now: at });

  return true;
}
