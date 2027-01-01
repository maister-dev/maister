import "server-only";

import type {
  ExecutionAssignment,
  ExecutionCommand,
  ExecutionHost,
} from "@/lib/db/schema";
import type { Logger } from "pino";
import type {
  WorkspaceCommandReceipt,
  WorkspaceWorkloadRequest,
} from "../../../runtime/workspace-prepare";
import type { ExecutionHostTransport } from "./contracts";
import type { Db } from "./db";

import { and, eq, sql } from "drizzle-orm";

import { workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertNoUnqualifiedCompanionEffect } from "@/lib/execution-isolation/preflight";

import { assertRetainedBranchUpdateSupported } from "./branch-update-authority";
import { isAddressedRetainedWorkspaceCommand } from "./command-authority";
import { markFenced } from "./commands";
import { holdOutboundCommandForReceipt } from "./outbound-command-continuity";
import {
  holdWorkspaceIsolationBinding,
  refuseUnsentWorkspaceDispatch,
  settleWorkspaceWorkloadReceipt,
} from "./workspace-isolation-retirement";
import { admitsWorkspaceEffect } from "./workspace-prepare-capacity";
import {
  dispatchableWorkspaceWorkloadRequest,
  isWorkspaceIntegrityCommandKind,
  retainedWorkspaceCancellation,
  retainedWorkspaceGitRequest,
  retainedWorkspaceIntegrityRequest,
  retainedWorkspaceMaterializeRequest,
  retainedWorkspaceOperationRequest,
  retainedWorkspacePrepareRequest,
  workspaceAssignmentFenced,
} from "./workspace-prepare-requests";

export async function deliverWorkspaceCommand(args: {
  db: Db;
  command: ExecutionCommand;
  current: ExecutionCommand;
  unsentBeforeClaim: boolean;
  host: ExecutionHost;
  assignment: ExecutionAssignment;
  transport: ExecutionHostTransport;
  at: Date;
  logger: Logger;
  protectedWorkload: boolean;
  protectedRequest: WorkspaceWorkloadRequest | undefined;
}): Promise<void> {
  const {
    db,
    command,
    current,
    unsentBeforeClaim,
    host,
    assignment,
    transport,
    at,
    logger,
    protectedWorkload,
    protectedRequest,
  } = args;

  if (
    !(await admitsWorkspaceEffect(db, current, unsentBeforeClaim, at, logger))
  ) {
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
  if (command.kind === "workspace.prepare") {
    return transport.sendWorkspacePreparation!(
      retainedWorkspacePrepareRequest(command, host.hostKey),
    );
  }
  const handle = command.targetSessionId;

  if (!handle || handle !== assignment.executionWorkspaceId) {
    throw new MaisterError(
      "CONFLICT",
      "Workspace command no longer owns its prepared target",
    );
  }
  if (command.kind === "workspace.run" && !protectedWorkload) {
    await assertNoUnqualifiedCompanionEffect(db, command.runId, "flow_command");
  }
  if (
    isAddressedRetainedWorkspaceCommand(command) &&
    transport.sendRetainedWorkspaceCommand
  ) {
    const retainedRequest = retainedWorkspaceOperationRequest(
      command,
      host.hostKey,
    );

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
  ) {
    return transport.sendWorkspaceMaterialization(
      handle,
      retainedWorkspaceMaterializeRequest(command, host.hostKey),
    );
  }
  if (command.kind === "workspace.run" && transport.sendWorkspaceWorkload) {
    return transport.sendWorkspaceWorkload(
      handle,
      protectedRequest ??
        dispatchableWorkspaceWorkloadRequest(command, host.hostKey),
    );
  }
  if (
    (command.kind === "workspace.checkpoint" ||
      command.kind === "workspace.restore") &&
    transport.sendWorkspaceGitCommand
  ) {
    return transport.sendWorkspaceGitCommand(
      handle,
      retainedWorkspaceGitRequest(command, host.hostKey),
    );
  }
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
  if (command.kind === "workspace.cancel" && transport.cancelWorkspaceWorkload) {
    const { request, targetCommandId } = retainedWorkspaceCancellation(
      command,
      host.hostKey,
    );

    return transport.cancelWorkspaceWorkload(handle, targetCommandId, request);
  }
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Transport lacks the addressed operation",
    {
      details: { reason: "workspace_protocol_unsupported" },
    },
  );
}

export async function handleProtectedWorkloadReconciliation(args: {
  db: Db;
  command: ExecutionCommand;
  host: ExecutionHost;
  assignment: ExecutionAssignment;
  at: Date;
  readReceipt: () => Promise<WorkspaceCommandReceipt | null>;
}): Promise<false> {
  const { db, command, host, assignment, at, readReceipt } = args;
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
