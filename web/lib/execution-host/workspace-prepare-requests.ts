import "server-only";

import type { ExecutionCommand } from "@/lib/db/schema";
import type { WorkspaceIntegrityRequest } from "../../../runtime/operational-workspace";
import type {
  WorkspaceAssignmentOwner,
  WorkspaceCancelWorkloadRequest,
  WorkspaceCheckpointRequest,
  WorkspaceCommandBinding,
  WorkspaceMaterializeRequest,
  WorkspacePrepareRequest,
  WorkspaceRestoreRequest,
  WorkspaceRetainedBinding,
  WorkspaceRetainedRequest,
  WorkspaceWorkloadRequest,
} from "../../../runtime/workspace-prepare";

import { z } from "zod";

import { parseWorkspaceWorkloadControlRequest } from "../../../runtime/execution-host-control";
import { parseWorkspaceIntegrityRequest } from "../../../runtime/operational-workspace";
import { MaisterError } from "@/lib/errors";

import {
  RetainedWorkspacePreserveSchema,
  RetainedWorkspacePublishSchema,
  RetainedWorkspaceReleaseSchema,
  RetainedWorkspaceSyncSchema,
  WorkspaceCancelWorkloadPayloadSchema,
  WorkspaceCheckpointPayloadSchema,
  WorkspaceMaterializationPayloadSchema,
  WorkspacePreparePayloadSchema,
  WorkspaceRestorePayloadSchema,
  WorkspaceWorkloadPayloadSchema,
} from "./workspace-prepare-schema";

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

export function retainedOwner(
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

export function workspaceAssignmentFenced(commandId: string): MaisterError {
  return new MaisterError("CONFLICT", "Workspace preparation assignment changed", {
    details: { reason: "assignment_fenced", commandId },
  });
}

export function retainedWorkspaceGitRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspaceCheckpointRequest | WorkspaceRestoreRequest {
  const owner = retainedOwner(command, hostKey);
  const issuedAt = command.createdAt.toISOString();

  if (command.kind === "workspace.checkpoint") {
    const payload = WorkspaceCheckpointPayloadSchema.safeParse(command.payload);

    if (payload.success) {
      return {
        workspaceProtocol: 1,
        owner,
        payload: payload.data,
        command: { id: command.id, kind: command.kind, issuedAt },
      };
    }
  }
  if (command.kind === "workspace.restore") {
    const payload = WorkspaceRestorePayloadSchema.safeParse(command.payload);

    if (payload.success) {
      return {
        workspaceProtocol: 1,
        owner,
        payload: payload.data,
        command: { id: command.id, kind: command.kind, issuedAt },
      };
    }
  }
  throw new MaisterError(
    "ACP_PROTOCOL",
    "Stored workspace Git operation is invalid",
  );
}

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
      : retainedOwner(command, hostKey);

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

function retainedWorkspaceEnvelope(
  command: ExecutionCommand,
  hostKey: string,
  identity: { generation: number; claimId: string; fence: number },
) {
  if (!command.targetSessionId) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workspace operation lacks a retained handle",
    );
  }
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

export function retainedWorkspaceOperationRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspaceRetainedRequest {
  const identity = { id: command.id, issuedAt: command.createdAt.toISOString() };

  if (command.kind === "workspace.sync") {
    const {
      claimId,
      fence,
      resolverIntent: _intent,
      resolverProbeId: _probe,
      ...payload
    } = RetainedWorkspaceSyncSchema.parse(command.payload);

    return {
      ...retainedWorkspaceEnvelope(command, hostKey, {
        ...payload,
        claimId,
        fence,
      }),
      command: { ...identity, kind: command.kind },
      payload,
    };
  }
  if (command.kind === "workspace.publish") {
    const {
      claimId,
      fence,
      deliveryPolicy: _policy,
      repositoryDigest: _repository,
      ...payload
    } = RetainedWorkspacePublishSchema.parse(command.payload);

    return {
      ...retainedWorkspaceEnvelope(command, hostKey, {
        ...payload,
        claimId,
        fence,
      }),
      command: { ...identity, kind: command.kind },
      payload,
    };
  }
  if (command.kind === "workspace.preserve") {
    const { claimId, fence, ...payload } =
      RetainedWorkspacePreserveSchema.parse(command.payload);

    return {
      ...retainedWorkspaceEnvelope(command, hostKey, {
        ...payload,
        claimId,
        fence,
      }),
      command: { ...identity, kind: command.kind },
      payload,
    };
  }
  if (command.kind === "workspace.release") {
    const { claimId, fence, ...payload } =
      RetainedWorkspaceReleaseSchema.parse(command.payload);

    return {
      ...retainedWorkspaceEnvelope(command, hostKey, {
        ...payload,
        claimId,
        fence,
      }),
      command: { ...identity, kind: command.kind },
      payload,
    };
  }
  throw new MaisterError(
    "ACP_PROTOCOL",
    "Stored retained workspace operation is invalid",
  );
}

export function retainedWorkspacePrepareRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspacePrepareRequest {
  const payload = WorkspacePreparePayloadSchema.safeParse(command.payload);

  if (!payload.success || command.kind !== "workspace.prepare") {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workspace preparation request is invalid",
    );
  }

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

  if (!payload.success || command.kind !== "workspace.materialize") {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workspace materialization request is invalid",
    );
  }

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

export function retainedWorkspaceWorkloadRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspaceWorkloadRequest {
  const payload = WorkspaceWorkloadPayloadSchema.safeParse(command.payload);

  if (command.kind !== "workspace.run" || !payload.success) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workspace workload payload is invalid",
    );
  }

  const request = {
    workspaceProtocol: 1,
    command: {
      id: command.id,
      kind: command.kind,
      issuedAt: command.createdAt.toISOString(),
    },
    owner: retainedOwner(command, hostKey),
    payload: payload.data,
  } as const;

  if (!payload.data.isolationIntent) return request;
  if (!command.targetSessionId) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workload isolation intent lacks a workspace",
    );
  }

  return parseWorkspaceWorkloadControlRequest(request, command.targetSessionId);
}

/** Protected workload delivery remains gated by T14a. */
export function dispatchableWorkspaceWorkloadRequest(
  command: ExecutionCommand,
  hostKey: string,
): WorkspaceWorkloadRequest {
  if (command.payload.isolationIntent !== undefined) {
    throw new MaisterError(
      "PRECONDITION",
      "Protected workspace workload delivery is unavailable",
      {
        details: { reason: "isolation_unavailable" },
      },
    );
  }

  return retainedWorkspaceWorkloadRequest(command, hostKey);
}

export function retainedWorkspaceCancellation(
  command: ExecutionCommand,
  hostKey: string,
): { request: WorkspaceCancelWorkloadRequest; targetCommandId: string } {
  const parsed = WorkspaceCancelWorkloadPayloadSchema.extend({
    targetCommandId: z.string().uuid(),
  }).safeParse(command.payload);

  if (command.kind !== "workspace.cancel" || !parsed.success) {
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Stored workload cancellation payload is invalid",
    );
  }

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
