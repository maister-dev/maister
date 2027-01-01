import "server-only";

import type {
  ExecutionAssignment,
  ExecutionCommand,
  ExecutionHost,
} from "@/lib/db/schema";
import type {
  WorkspaceCommandReceipt,
  WorkspacePublishReceipt,
  WorkspaceRetainedRequest,
  WorkspaceWorkloadReceipt,
  WorkspaceWorkloadRequest,
} from "../../../runtime/workspace-prepare";
import type { ExecutionHostTransport } from "./contracts";
import type { Db } from "./db";

import {
  IsolationCapabilitySchema,
  isOfflineWorktreeCommandPolicy,
} from "../../../runtime/execution-isolation";
import {
  WORKSPACE_FLOW_SETUP_ID,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
  workspacePrepareRequestDigest,
  workspaceTerminalOutcome,
} from "../../../runtime/workspace-prepare";
import { MaisterError } from "@/lib/errors";
import { conversationOfRun } from "./conversation-command-authority";
import { usesConversationWorkspace, usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";

import {
  commandReceiptFamily,
  isAddressedRetainedWorkspaceCommand,
  readCommandAssignment,
} from "./command-authority";
import { getCommand } from "./commands";
import { transportForExecutionHost } from "./default-transport";
import { readIsolationReceiptStore } from "./isolation-retirement";
import { hostForAssignment } from "./resolver";
import {
  matchingCommandKind,
  retainedOwner,
  retainedWorkspaceCancellation,
  retainedWorkspaceGitRequest,
  retainedWorkspaceIntegrityRequest,
  retainedWorkspaceMaterializeRequest,
  retainedWorkspaceOperationRequest,
  retainedWorkspacePrepareRequest,
  retainedWorkspaceWorkloadRequest,
  workspaceAssignmentFenced,
} from "./workspace-prepare-requests";

function workspaceRequestDigest(
  command: ExecutionCommand,
  hostKey: string,
  operationId: keyof typeof matchingCommandKind,
): string {
  if (operationId === "stageCPrepare") {
    return workspacePrepareRequestDigest(
      retainedWorkspacePrepareRequest(command, hostKey),
    );
  }
  if (
    operationId === "stageCPublish" ||
    operationId === "stageCSync" ||
    operationId === "stageCPreserve" ||
    operationId === "stageCRelease"
  ) {
    const request = retainedWorkspaceOperationRequest(command, hostKey);

    return workspaceCommandRequestDigest(request, {
      operationId,
      target: {
        kind: "workspace",
        handle: request.owner.workspaceHandle,
        generation: request.owner.workspaceGeneration,
      },
    });
  }
  if (!command.targetSessionId) {
    throw new MaisterError("ACP_PROTOCOL", "Invalid workspace receipt owner");
  }
  if (operationId === "stageCCancelWorkload") {
    const { request, targetCommandId } = retainedWorkspaceCancellation(
      command,
      hostKey,
    );

    return workspaceCommandRequestDigest(request, {
      operationId,
      target: {
        kind: "cancelWorkload",
        handle: command.targetSessionId,
        generation: request.payload.generation,
        commandId: targetCommandId,
      },
    });
  }
  if (
    operationId === "stageCIntegrityCapture" ||
    operationId === "stageCIntegrityAdvance" ||
    operationId === "stageCIntegrityVerify"
  ) {
    const request = retainedWorkspaceIntegrityRequest(command, hostKey);

    return workspaceCommandRequestDigest(request, {
      operationId,
      target: {
        kind: "workspace",
        handle: command.targetSessionId,
        generation: request.payload.workspaceGeneration,
      },
    });
  }
  const request =
    operationId === "stageCMaterialize"
      ? retainedWorkspaceMaterializeRequest(command, hostKey)
      : operationId === "stageCRunWorkload"
        ? retainedWorkspaceWorkloadRequest(command, hostKey)
        : retainedWorkspaceGitRequest(command, hostKey);

  return workspaceCommandRequestDigest(request, {
    operationId,
    target: {
      kind: "workspace",
      handle: command.targetSessionId,
      generation: request.payload.generation,
    },
  });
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
  if (
    receipt.target.handle !== request.owner.workspaceHandle ||
    receipt.target.generation !== request.owner.workspaceGeneration
  ) {
    return false;
  }

  return validateStageCPublishReceipt({ payload: request.payload, receipt });
}

function assertWorkspaceIsolationEvidence(
  request: WorkspaceWorkloadRequest,
  receipt: WorkspaceWorkloadReceipt,
): void {
  const intent = request.payload.isolationIntent;
  const applied =
    receipt.phase === "completed" ? receipt.result.isolationApplied : undefined;
  const retirement =
    receipt.phase === "accepted" ? undefined : receipt.isolationRetirement;

  if (!intent && !applied && !retirement) return;
  const invalid = () =>
    new MaisterError(
      "ACP_PROTOCOL",
      "Workspace receipt lacks matching isolation evidence",
    );

  if (!intent) throw invalid();
  if (receipt.phase === "accepted") return;

  if (
    receipt.outcomeSha256 !==
    workspaceEvidenceDigest(workspaceTerminalOutcome(receipt))
  ) {
    throw invalid();
  }
  if (receipt.phase === "indeterminate" && !retirement) return;
  if (
    !retirement ||
    retirement.policyDigest !== intent.policyDigest ||
    workspaceEvidenceDigest(retirement.owner) !==
      workspaceEvidenceDigest(intent.owner) ||
    workspaceEvidenceDigest(retirement.target) !==
      workspaceEvidenceDigest(intent.target)
  ) {
    throw invalid();
  }
  if (receipt.phase !== "completed") return;

  if (request.payload.workload === "setup") {
    const result = receipt.result;
    const success = result.processOutcome === "exited" && result.exitCode === 0;

    if (
      request.payload.declarationId !== WORKSPACE_FLOW_SETUP_ID ||
      result.objects.length ||
      (success
        ? result.signal !== null ||
          result.outputState !== "sealed" ||
          result.checkValidity !== "notRequested"
        : result.outputState === "sealed" ||
          result.checkValidity !== "unavailable")
    ) {
      throw invalid();
    }
  }
  if (
    !applied ||
    receipt.result.generation !== receipt.target.generation ||
    receipt.result.quiescence !== "proved" ||
    receipt.result.setupReused ||
    request.payload.templateContext ||
    request.payload.answerFiles?.length ||
    !isOfflineWorktreeCommandPolicy(intent.policy) ||
    applied.driver !== "darwin_seatbelt" ||
    applied.authorityDigest !== intent.authorityDigest ||
    applied.policyDigest !== intent.policyDigest ||
    workspaceEvidenceDigest(applied.owner) !==
      workspaceEvidenceDigest(intent.owner) ||
    workspaceEvidenceDigest(applied.target) !==
      workspaceEvidenceDigest(intent.target) ||
    Date.parse(applied.appliedAt) >= Date.parse(intent.expiresAt) ||
    retirement.reason !== "scope_empty" ||
    retirement.executionId !== applied.executionId ||
    Date.parse(retirement.observedAt) < Date.parse(applied.appliedAt)
  ) {
    throw invalid();
  }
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
  ) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Workspace receipt does not match the original command or owner",
    );
  }
  if (
    receipt.operationId === "stageCPublish" &&
    receipt.phase === "completed" &&
    (!retained || !matchesWorkspacePublication(retained, receipt))
  ) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Publication receipt does not match the retained target or pull request",
    );
  }
  if (receipt.operationId === "stageCRunWorkload") {
    const request = retainedWorkspaceWorkloadRequest(command, hostKey);

    if (
      receipt.target.handle !== command.targetSessionId ||
      receipt.target.generation !== request.payload.generation
    ) {
      throw new MaisterError(
        "ACP_PROTOCOL",
        "Workspace workload receipt targets a different workspace",
      );
    }
    assertWorkspaceIsolationEvidence(request, receipt);
  }
  if (receipt.operationId === "stageCCancelWorkload") {
    const { request, targetCommandId } = retainedWorkspaceCancellation(
      command,
      hostKey,
    );

    if (
      receipt.target.handle !== command.targetSessionId ||
      receipt.target.generation !== request.payload.generation ||
      receipt.target.commandId !== targetCommandId
    ) {
      throw new MaisterError(
        "ACP_PROTOCOL",
        "Workspace cancellation receipt targets a different workload",
      );
    }
  }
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
  if (
    command.kind !== "workspace.run" ||
    command.payload.isolationIntent === undefined
  ) {
    return;
  }
  const { isolationIntent } = retainedWorkspaceWorkloadRequest(
    command,
    host.hostKey,
  ).payload;
  const storeId = await readIsolationReceiptStore(db, host);
  const direct =
    host.kind === "local_direct"
      ? IsolationCapabilitySchema.safeParse(host.capabilities.isolation)
      : undefined;

  if (
    !isolationIntent ||
    storeId !== isolationIntent.target.storeId ||
    (direct &&
      (!direct.success ||
        direct.data.hostKey !== host.hostKey ||
        direct.data.storeId !== storeId ||
        direct.data.bootId !== host.lastBootId))
  ) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The protected workspace receipt peer is unavailable",
      {
        details: { reason: "isolation_unavailable", hostId: host.id },
      },
    );
  }
}

/** Receipt discovery remains bound to the original owner after authority changes. */
export async function resolveWorkspaceReceiptPeer(
  db: Db,
  command: ExecutionCommand,
  transport: ExecutionHostTransport,
): Promise<{
  host: ExecutionHost;
  assignment: ExecutionAssignment;
  transport: ExecutionHostTransport;
}> {
  const assignment = await readCommandAssignment(db, command);

  if (!assignment || commandReceiptFamily(command) !== "workspace") {
    throw workspaceAssignmentFenced(command.id);
  }
  const host = await hostForAssignment(db, assignment, { transport });

  if (
    host.kind !== "outbound" &&
    !usesHostWorkspacePreparation(host) &&
    !(usesConversationWorkspace(host) &&
      ["workspace.prepare", "workspace.materialize", "workspace.preserve", "workspace.release"].includes(command.kind) &&
      (await conversationOfRun(db, command.runId)) !== null)
  ) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Assigned host cannot prepare workspaces",
      {
        details: { reason: "workspace_protocol_unsupported", hostId: host.id },
      },
    );
  }

  await assertWorkspaceIsolationReceiptPeer(db, command, host);

  return {
    host,
    assignment,
    transport: transportForExecutionHost(host, transport),
  };
}
