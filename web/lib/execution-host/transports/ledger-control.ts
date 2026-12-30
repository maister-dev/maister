import type { Db } from "../db";
import type {
  ExecutionHostControl,
  ExecutionHostLedgerRelay,
} from "../../../../runtime/execution-host-control";

import { and, eq, gt, inArray, isNotNull, isNull, or } from "drizzle-orm";

import {
  approvedDistribution,
  requirePreparedDistributions,
} from "../mcp-distribution-authority";
import { isWaitHeadRequest } from "../../../../runtime/wait-head";
import { isOutboundPublication } from "../../../../runtime/workspace-publication";
import { requireWorkspaceReadOwner } from "../workspace-read-authority";
import { isMcpPreparationRequest } from "../../../../runtime/mcp-distribution";
import pino from "pino";
import { z } from "zod";

import {
  executionHostLedgerOperations,
  parsePermissionInput,
  parseSteerPayload,
} from "../../../../runtime/execution-host-control";
import { canReconcileWorkspaceCommand } from "../../../../runtime/workspace-prepare";

import {
  executionAssignments,
  runSyncAttempts,
  workspaces,
  executionCommands,
  executionHosts,
  runs,
  executionRuntimeObjects,
} from "@/lib/db/schema";
import { readPromptRequest } from "@/lib/execution-host/command-request";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { readCommandRetirementProof } from "@/lib/execution-host/retirement";
import {
  assertWorkspaceIsolationReceiptPeer,
  retainedWorkspaceCancellation,
  retainedWorkspaceGitRequest,
  retainedWorkspaceIntegrityRequest,
  retainedWorkspaceOperationRequest,
  retainedWorkspaceMaterializeRequest,
  retainedWorkspacePrepareRequest,
  dispatchableWorkspaceWorkloadRequest,
} from "@/lib/execution-host/workspace-prepare-delivery";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertSyncResolverOwner, assertSyncResolverRunner } from "../project-placement";
import { RetainedWorkspaceSyncSchema } from "../workspace-prepare-schema";
import { assertOutboundGitAuthority } from "../workspace-checkpoint";
import { assertWorkspaceRunAuthority } from "../workspace-input-authority";
import {
  admitsCommandEffect,
  admitsPreparationStop,
  isAddressedRetainedWorkspaceCommand,
  requiresOrdinaryReceipt,
} from "../command-authority";
import { evaluateAssignmentCapability } from "../capability-decision";
import { isPrivateCommandKind, readPrivateLedgerRequest } from "../private-command-request";
import { requireAppliedProjectBinding } from "../project-binding-delivery";
import { requireAppliedCompanyBinding } from "../company-bindings";
import { findRetryDisposalCommand } from "./retry-disposal-ledger";
import type { WorkspaceRetainedRequest } from "../../../../runtime/workspace-prepare";

export { readPrivateLedgerRequest };

const log = pino({ name: "execution-host-ledger-control" });

export const executionHostLedgerRelaySchema = z.strictObject({
  operation: z.enum(executionHostLedgerOperations),
  arguments: z.tuple([z.guid()]),
});

function unavailable(reason: string, message: string): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
    details: { reason },
  });
}

export function runtimeObjectReservationFence(commandId: string): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "The workspace no longer owns this input reservation",
    { details: { reason: "assignment_fenced", transport: "not_sent", commandId } },
  );
}

/** Only Web may record this disposition, before exposing a command to the connector. */
export function reservationFenceRelayResult(error: unknown, commandId: string) {
  if (
    !isMaisterError(error) || error.code !== "CONFLICT" ||
    error.details?.reason !== "assignment_fenced" || error.details?.transport !== "not_sent" ||
    error.details.commandId !== commandId
  ) return null;
  return { status: 409, body: null, unsentReservationId: commandId } as const;
}

const ledgerCommandKinds = {
  cancelPrompt: "session.cancel",
  workspacePublication: "workspace.publication",
  observeWaitWorkspaceHead: "workspace.observe_head",
  prepareMcp: "mcp.prepare",
  steer: "session.steer",
  checkpointSession: "session.checkpoint",
  createSession: "session.create",
  deleteSession: "session.delete",
  deliverInput: "session.input",
  startPrompt: "session.prompt",
  stopWorkspacePreparation: ["workspace.prepare", "workspace.materialize"],
  sendWorkspacePreparation: "workspace.prepare",
  sendWorkspaceMaterialization: "workspace.materialize",
  sendWorkspaceWorkload: "workspace.run",
  sendRetainedWorkspaceCommand: ["workspace.sync", "workspace.publish", "workspace.preserve", "workspace.release"],
  sendWorkspaceIntegrityCommand: ["workspace.integrity.capture", "workspace.integrity.advance", "workspace.integrity.verify"],
  sendWorkspaceGitCommand: ["workspace.checkpoint", "workspace.restore"],
  cancelWorkspaceWorkload: "workspace.cancel",
  reserveRuntimeObject: "runtime_object.reserve",
  deleteRuntimeObject: "runtime_object.delete",
  uploadRuntimeObject: "runtime_object.upload",
} as const;

export async function readLedgerCommandIdentity(
  db: Db,
  hostId: string,
  request:
    | ExecutionHostLedgerRelay
    | { operation: "uploadRuntimeObject"; arguments: [commandId: string] },
) {
  const [commandId] = request.arguments;

  if (request.operation === "retireCommand")
    throw new Error("Receipt retirement requires a terminal command witness");
  const kind = ledgerCommandKinds[request.operation];
  // A verified preparation receipt can resume the same command after restart.
  // Acceptance alone is not a delivery claim. Recovery commits a new attempt
  // with a backoff deadline while preserving the original acknowledgement.
  const preparationReplay =
    request.operation === "sendWorkspacePreparation" ||
    request.operation === "sendWorkspaceMaterialization"
      ? and(
          eq(executionCommands.state, "accepted"),
          eq(executionCommands.transportState, "acknowledged"),
          isNotNull(executionCommands.acceptedAt),
          gt(executionCommands.attempts, 1),
          isNotNull(executionCommands.nextAttemptAt),
        )
      : undefined;
  const [owner] = await db
    .select({
      command: executionCommands,
      hostKey: executionHosts.hostKey,
      assignment: executionAssignments,
      projectId: runs.projectId,
      companyId: runs.companyId,
    })
    .from(executionCommands)
    .innerJoin(
      runs,
      eq(runs.id, executionCommands.runId),
    )
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionCommands.executionHostId),
    )
    .innerJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, executionCommands.executionAssignmentId),
        eq(executionAssignments.runId, executionCommands.runId),
        eq(executionAssignments.epoch, executionCommands.assignmentEpoch),
        eq(
          executionAssignments.executionHostId,
          executionCommands.executionHostId,
        ),
      ),
    )
    .where(
      and(
        eq(executionCommands.id, commandId),
        // A private session cannot cross the outbound relay boundary.
        isNull(runs.agentConversationId),
        eq(executionCommands.executionHostId, hostId),
        typeof kind === "string" ? eq(executionCommands.kind, kind) : inArray(executionCommands.kind, [...kind]),
        request.operation === "stopWorkspacePreparation" || (typeof kind === "string" ? canReconcileWorkspaceCommand(kind) : kind.every(canReconcileWorkspaceCommand))
          ? inArray(executionCommands.state, ["delivering", "accepted"])
          : or(eq(executionCommands.state, "delivering"), preparationReplay),
        gt(executionCommands.attempts, 0),
      ),
    );
  if (!owner) {
    if (request.operation === "sendRetainedWorkspaceCommand") {
      const retryDisposal = await findRetryDisposalCommand(db, hostId, commandId, {
        requireActiveLease: true,
      });
      if (retryDisposal) {
        return {
          owner: null,
          target: retryDisposal.target,
          retryDisposalRequest: retryDisposal.request,
        };
      }
    }
    log.debug(
      { hostId, commandId, kind },
      "execution host command has no committed owner",
    );
    throw unavailable(
      "execution_host_command_not_owned",
      "The command has no admissible assignment on this host",
    );
  }
  if (request.operation === "cancelWorkspaceWorkload") {
    const [host] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, hostId));
    if (!host)
      throw unavailable(
        "execution_host_command_not_owned",
        "The command has no admissible assignment on this host",
      );
    await assertWorkspaceIsolationReceiptPeer(db, owner.command, host);
  }
  const target = owner.command.targetSessionId;
  const payload = isPrivateCommandKind(owner.command.kind)
    ? await readPrivateLedgerRequest(db, owner.command)
    : owner.command.payload;

  return {
    owner: { ...owner, command: { ...owner.command, payload } },
    target,
    retryDisposalRequest: null as WorkspaceRetainedRequest | null,
  };
}

export async function readLedgerCommand(
  db: Db,
  hostId: string,
  request:
    | ExecutionHostLedgerRelay
    | { operation: "uploadRuntimeObject"; arguments: [commandId: string] },
) {
  if (request.operation === "retireCommand")
    throw new Error("Receipt retirement requires a terminal command witness");
  const [commandId] = request.arguments;
  const identity = await readLedgerCommandIdentity(db, hostId, request);
  if (identity.retryDisposalRequest) {
    return identity;
  }
  const { owner, target } = identity;
  if (!owner) {
    throw unavailable(
      "execution_host_command_not_owned",
      "The command has no admissible assignment on this host",
    );
  }
  const kind = ledgerCommandKinds[request.operation];
  const payload = owner.command.payload;
  const admitted = (request.operation !== "sendRetainedWorkspaceCommand" ||
    isAddressedRetainedWorkspaceCommand(owner.command)) &&
    (request.operation === "stopWorkspacePreparation"
      ? await admitsPreparationStop(db, owner.command, owner.assignment)
      : await admitsCommandEffect(db, owner.command, owner.assignment, payload));

  if (
    !admitted ||
    (!target &&
      request.operation !== "prepareMcp" &&
      request.operation !== "createSession" &&
      request.operation !== "sendWorkspacePreparation")
  ) {
    log.debug(
      { hostId, commandId, kind },
      "execution host command has no committed owner",
    );
    if (!admitted && request.operation === "reserveRuntimeObject")
      throw runtimeObjectReservationFence(commandId);
    throw unavailable(
      "execution_host_command_not_owned",
      "The command has no admissible assignment on this host",
    );
  }
  if (
    request.operation === "workspacePublication" ||
    request.operation === "observeWaitWorkspaceHead" ||
    (request.operation === "sendRetainedWorkspaceCommand" &&
      owner.command.kind === "workspace.publish")
  ) {
    if (!target)
      throw unavailable(
        "execution_host_command_not_owned",
        "Missing physical workspace handle",
      );
    const [workspace] = await db
      .select({ generation: workspaces.workspaceGeneration })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.runId, owner.command.runId),
          eq(workspaces.executionHostId, hostId),
          eq(workspaces.executionWorkspaceId, target),
        ),
      );
    if (!workspace?.generation)
      throw unavailable(
        "execution_host_command_not_owned",
        "The physical workspace is missing",
      );
    const retained = await requireWorkspaceReadOwner(db, hostId, {
      operation: "getWorkspaceStatus",
      arguments: [target, workspace.generation],
    });
    if (
      retained.projectId !== owner.projectId ||
      retained.runId !== owner.command.runId ||
      (owner.command.kind === "workspace.publish" &&
        (payload.grantRevision !== retained.grant ||
          !payload.reviewDigest ||
          payload.generation !== workspace.generation)) ||
      (request.operation === "observeWaitWorkspaceHead" &&
        (!isWaitHeadRequest(payload) ||
          payload.workspaceGeneration !== workspace.generation))
    )
      throw unavailable(
        "execution_host_command_not_owned",
        "The project or workspace generation changed",
      );
  }
  if (
    request.operation === "workspacePublication" ||
    (request.operation === "sendRetainedWorkspaceCommand" &&
      (owner.command.kind === "workspace.publish" ||
        owner.command.kind === "workspace.sync"))
  ) {
    const [runKindRow] = await db
      .select({ agentKind: runs.agentKind })
      .from(runs)
      .where(eq(runs.id, owner.command.runId));
    if (runKindRow?.agentKind === "operational") {
      throw unavailable(
        "operational_delivery_forbidden",
        "Operational workspaces cannot be published, synced, or promoted",
      );
    }
  }
  if (request.operation === "prepareMcp") {
    if (!owner.projectId)
      throw unavailable(
        "project_binding_required",
        "MCP preparation requires an assigned project",
      );
    await requireAppliedProjectBinding(db, hostId, owner.projectId);
    await approvedDistribution(db, owner.projectId, payload);
  }
  if (request.operation === "createSession") {
    const { envelope } = readCreateIntent(owner.command, owner.hostKey);
    const servers = envelope.payload.mcpServers ?? [];
    if (servers.some((server) => server.distribution)) {
      if (!owner.projectId)
        throw unavailable(
          "project_binding_required",
          "A distributed MCP requires an assigned project",
        );
      await requireAppliedProjectBinding(db, hostId, owner.projectId);
      await requirePreparedDistributions(
        db,
        owner.projectId,
        owner.command,
        owner.hostKey,
        servers,
      );
    }
  }
  if (request.operation === "sendRetainedWorkspaceCommand" && owner.command.kind === "workspace.sync") {
    const step = RetainedWorkspaceSyncSchema.parse(owner.command.payload);
    if (step.onConflict === "prepareResolver" || step.resolver?.action === "verify")
      await assertSyncResolverOwner(db, hostId);
    if (step.resolver?.action !== "abort") {
      if (step.expected.remoteId !== owner.projectId)
        throw unavailable("project_binding_required", "The sync source is outside this project");
      await requireAppliedProjectBinding(db, hostId, step.expected.remoteId);
    }
  }
  if (owner.assignment.placementReason === "sync_resolver" &&
      (request.operation === "createSession" || request.operation === "startPrompt")) {
    const [resolver] = await db.select({
      runnerId: runSyncAttempts.runnerId, actorType: runSyncAttempts.actorType, actorId: runSyncAttempts.actorId,
    }).from(runSyncAttempts)
      .innerJoin(workspaces, eq(workspaces.id, runSyncAttempts.workspaceId))
      .innerJoin(runs, eq(runs.id, runSyncAttempts.runId))
      .where(and(eq(runs.id, owner.command.runId), eq(runs.executionAssignmentId, owner.assignment.id),
        eq(workspaces.lifecycleOperationName, "sync"), eq(workspaces.lifecycleOperationState, "claiming"),
        eq(workspaces.lifecycleOperationAttemptId, runSyncAttempts.id),
        eq(runSyncAttempts.mode, "agent"), eq(runSyncAttempts.phase, "agent_running")));
    if (!owner.projectId || !resolver?.runnerId)
      throw unavailable("execution_host_command_not_owned", "No active resolver owns this assignment");
    if (resolver.actorType === "user") {
      if (!resolver.actorId) throw unavailable("execution_host_command_not_owned", "Missing resolver actor");
      await assertTaskLaunchUserAuthority(db, owner.projectId, resolver.actorId, ["promoteRun"]);
    }
    await assertSyncResolverRunner(db, hostId, owner.projectId, resolver.runnerId);
  }
  if (request.operation === "sendWorkspaceGitCommand") {
    const { command } = owner;
    const git = retainedWorkspaceGitRequest(command, owner.hostKey);
    if (!target) throw unavailable("execution_host_command_not_owned", "No Git workspace handle");
    // The recovery path was checked against its specific retained claim by admitsCommandEffect.
    if (!git.payload.recovery) {
      await assertWorkspaceRunAuthority(db, command.runId);
      await assertOutboundGitAuthority(
        db,
        command.runId,
        command.executionAssignmentId,
        hostId,
        target,
        git.payload.generation,
      );
    }
  }
  if (request.operation === "sendWorkspaceIntegrityCommand") {
    if (!target)
      throw unavailable(
        "execution_host_command_not_owned",
        "No integrity workspace handle",
      );
    const integrityReq = retainedWorkspaceIntegrityRequest(
      owner.command,
      owner.hostKey,
    );
    if (
      integrityReq.owner.kind === "retained" &&
      integrityReq.owner.workspaceHandle !== target
    )
      throw unavailable(
        "execution_host_command_not_owned",
        "Retained integrity workspace handle mismatch",
      );
  }
  if (request.operation === "sendWorkspacePreparation") {
    const { payload } = retainedWorkspacePrepareRequest(owner.command, owner.hostKey);
    if (owner.companyId !== null && owner.projectId === null) {
      if (payload.mode !== "emptyDirectory" || payload.companyId !== owner.companyId) {
        throw unavailable(
          "company_binding_required",
          "Company workspace preparation must target the owning company emptyDirectory",
        );
      }
      await requireAppliedCompanyBinding(db, hostId, owner.companyId);
    } else {
      if (!owner.projectId) {
        throw unavailable(
          "project_binding_required",
          "An outbound workspace requires an approved project source",
        );
      }
      if ("companyId" in payload && payload.companyId !== undefined) {
        throw unavailable(
          "project_binding_required",
          "Project workspace preparation cannot declare a company owner",
        );
      }
      if ("repositoryId" in payload && payload.repositoryId !== owner.projectId)
        throw unavailable(
          "project_binding_required",
          "The preparation source must belong to the Run's project",
        );
      if (
        "branch" in payload &&
        payload.branch !== undefined &&
        payload.branch.ref !== `refs/heads/maister-op/${owner.command.runId}`
      )
        throw unavailable(
          "execution_host_command_not_owned",
          "Operational worktree branch ref does not match the owning Run",
        );
      await requireAppliedProjectBinding(db, hostId, owner.projectId);
    }
  }
  if (
    request.operation === "sendWorkspaceMaterialization" &&
    owner.companyId !== null &&
    owner.projectId === null
  ) {
    await requireAppliedCompanyBinding(db, hostId, owner.companyId);
  }
  if (
    request.operation === "reserveRuntimeObject" ||
    request.operation === "uploadRuntimeObject" ||
    request.operation === "deleteRuntimeObject"
  ) {
    const [declaration] = target
      ? await db
          .select()
          .from(executionRuntimeObjects)
          .where(
            and(
              eq(executionRuntimeObjects.id, target),
              eq(executionRuntimeObjects.runId, owner.command.runId),
              eq(executionRuntimeObjects.executionHostId, hostId),
              eq(
                executionRuntimeObjects.executionAssignmentId,
                owner.command.executionAssignmentId,
              ),
              eq(
                executionRuntimeObjects.assignmentEpoch,
                owner.command.assignmentEpoch,
              ),
            ),
          )
      : [];
    const payload = owner.command.payload;

    if (request.operation === "deleteRuntimeObject") {
      if (
        !declaration ||
        declaration.generation !== payload.generation ||
        (declaration.state !== "deleting" && declaration.state !== "deleted")
      )
        throw unavailable(
          "execution_host_object_not_owned",
          "The object has no matching deletion claim",
        );

      return {
        owner,
        target,
        retryDisposalRequest: null as WorkspaceRetainedRequest | null,
      };
    }
    const expiresAt =
      typeof payload.expiresAt === "string"
        ? Date.parse(payload.expiresAt)
        : null;

    if (
      !declaration ||
      payload.objectId !== target ||
      declaration.generation !== payload.generation ||
      declaration.declaredSha256 !== payload.sha256 ||
      Number(declaration.declaredSizeBytes ?? -1n) !== payload.sizeBytes ||
      (request.operation === "reserveRuntimeObject" &&
        (declaration.kind !== payload.kind ||
          declaration.logicalName !== payload.logicalName ||
          declaration.mimeType !== payload.mimeType ||
          declaration.retentionClass !== payload.retentionClass ||
          (declaration.expiresAt?.getTime() ?? null) !== expiresAt)) ||
      (declaration.state !== "pending" && declaration.state !== "available")
    )
      throw unavailable(
        "execution_host_object_not_owned",
        "The object command has no matching catalogue declaration",
      );
  }

  if (
    request.operation === "steer" &&
    !requiresOrdinaryReceipt(owner.command)
  ) {
    const steer = parseSteerPayload(payload);
    const [parent] = await db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.id, steer.parentCommandId),
          eq(executionCommands.kind, "session.prompt"),
          eq(executionCommands.runId, owner.command.runId),
          eq(executionCommands.executionAssignmentId, owner.assignment.id),
          eq(executionCommands.assignmentEpoch, owner.assignment.epoch),
          eq(executionCommands.executionHostId, hostId),
          eq(executionCommands.targetSessionId, target!),
          eq(executionCommands.state, "accepted"),
        ),
      );
    if (!parent)
      throw unavailable(
        "steer_no_active_turn",
        "The steering turn is no longer active",
      );
    const media = steer.contentBlocks.filter(
      (block) =>
        block &&
        typeof block === "object" &&
        "type" in block &&
        block.type !== "text",
    );
    if (media.length) {
      const decision = await evaluateAssignmentCapability(
        db,
        owner.assignment.id,
        {
          kind: "data_plane_media",
          requireWorkspaceFileRef: media.some(
            (block) =>
              block &&
              typeof block === "object" &&
              "type" in block &&
              block.type === "workspace_file_ref",
          ),
        },
      );
      if (!decision.allowed)
        throw unavailable(
          decision.reason,
          "The active supervisor cannot deliver these steering attachments",
        );
    }
  }
  const command: typeof owner.command = { ...owner.command, payload };
  return {
    owner: { ...owner, command },
    target,
    retryDisposalRequest: null as WorkspaceRetainedRequest | null,
  };
}

export function renderLedgerControl(
  request: ExecutionHostLedgerRelay,
  witness: Awaited<ReturnType<typeof readLedgerCommand>>,
): ExecutionHostControl {
  if (
    request.operation === "sendRetainedWorkspaceCommand" &&
    witness.retryDisposalRequest
  ) {
    return {
      operation: request.operation,
      arguments: [witness.retryDisposalRequest],
    };
  }
  const { owner, target } = witness;
  if (!owner)
    throw unavailable(
      "execution_host_command_not_owned",
      "The command has no admissible assignment on this host",
    );
  const { command, hostKey } = owner;
  const fence = {
    hostKey,
    assignmentId: command.executionAssignmentId,
    assignmentEpoch: command.assignmentEpoch,
    runId: command.runId,
  };
  const identity = {
    id: command.id,
    issuedAt: command.createdAt.toISOString(),
  };

  if (request.operation === "workspacePublication") {
    if (!target || !isOutboundPublication(command.payload))
      throw unavailable(
        "private_request_invalid",
        "Invalid publication intent",
      );
    return {
      operation: request.operation,
      arguments: [
        target,
        {
          command: { ...identity, kind: "workspace.publication" },
          fence,
          payload: command.payload,
        },
      ],
    };
  }
  if (request.operation === "observeWaitWorkspaceHead") {
    if (!target || !isWaitHeadRequest(command.payload))
      throw unavailable("private_request_invalid", "Invalid wait observation");
    return {
      operation: request.operation,
      arguments: [
        target,
        {
          command: { ...identity, kind: "workspace.observe_head" },
          fence,
          payload: command.payload,
        },
      ],
    };
  }
  if (request.operation === "prepareMcp") {
    if (target !== null || !isMcpPreparationRequest(command.payload))
      throw unavailable(
        "private_request_invalid",
        "Invalid private preparation intent",
      );
    return {
      operation: "prepareMcp",
      arguments: [
        {
          command: { ...identity, kind: "mcp.prepare" },
          fence,
          payload: command.payload,
        },
      ],
    };
  }

  if (request.operation === "stopWorkspacePreparation") {
    if (command.kind === "workspace.prepare")
      return { operation: request.operation, arguments: [null, retainedWorkspacePrepareRequest(command, hostKey)] };
    if (!target) throw unavailable("execution_host_command_not_owned", "Missing workspace Stop target");
    return { operation: request.operation, arguments: [target, retainedWorkspaceMaterializeRequest(command, hostKey)] };
  }
  if (request.operation === "sendWorkspacePreparation") {
    return {
      operation: request.operation,
      arguments: [retainedWorkspacePrepareRequest(command, hostKey)],
    };
  }
  if (request.operation === "createSession") {
    const { envelope } = readCreateIntent(command, hostKey);

    return {
      operation: "createSession",
      arguments: [
        {
          ...envelope,
          command: { ...envelope.command, kind: "session.create" },
        },
      ],
    };
  }
  if (!target)
    throw unavailable(
      "execution_host_command_not_owned",
      "The command has no recorded session",
    );
  if (request.operation === "sendRetainedWorkspaceCommand")
    return {
      operation: request.operation,
      arguments: [retainedWorkspaceOperationRequest(command, hostKey)],
    };
  if (request.operation === "sendWorkspaceMaterialization")
    return {
      operation: request.operation,
      arguments: [
        target,
        retainedWorkspaceMaterializeRequest(command, hostKey),
      ],
    };
  if (request.operation === "sendWorkspaceGitCommand")
    return {
      operation: request.operation,
      arguments: [target, retainedWorkspaceGitRequest(command, hostKey)],
    };
  if (request.operation === "sendWorkspaceIntegrityCommand")
    return {
      operation: request.operation,
      arguments: [target, retainedWorkspaceIntegrityRequest(command, hostKey)],
    };
  if (request.operation === "sendWorkspaceWorkload")
    return {
      operation: request.operation,
      arguments: [target, dispatchableWorkspaceWorkloadRequest(command, hostKey)],
    };
  if (request.operation === "cancelWorkspaceWorkload") {
    const cancel = retainedWorkspaceCancellation(command, hostKey);

    return {
      operation: request.operation,
      arguments: [target, cancel.targetCommandId, cancel.request],
    };
  }
  if (request.operation === "startPrompt") {
    const {
      command: identity,
      fence,
      payload,
    } = readPromptRequest(command, hostKey);

    return {
      operation: "startPrompt",
      arguments: [target, { command: identity, fence, payload }],
    };
  }
  if (request.operation === "reserveRuntimeObject")
    return {
      operation: request.operation,
      arguments: [
        {
          command: { ...identity, kind: "runtime_object.reserve" },
          fence,
          payload: command.payload,
        },
      ],
    };
  if (request.operation === "uploadRuntimeObject") {
    const { generation, sizeBytes, sha256 } = command.payload;
    if (
      typeof generation !== "number" ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      typeof sizeBytes !== "number" ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0 ||
      typeof sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(sha256)
    )
      throw new MaisterError(
        "CONFLICT",
        "The committed runtime object upload metadata is invalid",
        {
          details: { reason: "runtime_object_integrity_mismatch" },
        },
      );
    return {
      operation: request.operation,
      arguments: [
        {
          command: { ...identity, kind: "runtime_object.upload" },
          fence,
          payload: { objectId: target, generation, sizeBytes, sha256 },
        },
      ],
    };
  }
  if (request.operation === "deleteRuntimeObject") {
    const generation = command.payload.generation;

    if (
      typeof generation !== "number" ||
      !Number.isSafeInteger(generation) ||
      generation < 1
    )
      throw new MaisterError(
        "CONFLICT",
        "The recorded runtime object generation is invalid",
        {
          details: { reason: "runtime_object_integrity_mismatch" },
        },
      );

    return {
      operation: request.operation,
      arguments: [
        target,
        {
          command: { ...identity, kind: "runtime_object.delete" },
          fence,
          payload: { generation },
        },
      ],
    };
  }
  if (request.operation === "steer") {
    return {
      operation: "steer",
      arguments: [
        target,
        {
          command: { ...identity, kind: "session.steer" },
          fence,
          payload: parseSteerPayload(command.payload),
        },
      ],
    };
  }
  if (request.operation === "deliverInput") {
    return {
      operation: "deliverInput",
      arguments: [
        target,
        {
          command: { ...identity, kind: "session.input" },
          fence,
          payload: parsePermissionInput(command.payload),
        },
      ],
    };
  }
  if (request.operation === "deleteSession") {
    return {
      operation: "deleteSession",
      arguments: [
        target,
        {
          command: { ...identity, kind: "session.delete" },
          fence,
          payload: {},
        },
      ],
    };
  }

  if (request.operation === "cancelPrompt")
    return {
      operation: "cancelPrompt",
      arguments: [
        target,
        {
          command: { ...identity, kind: "session.cancel" },
          fence,
          payload: {},
        },
      ],
    };

  if (request.operation === "checkpointSession")
    return {
      operation: "checkpointSession",
      arguments: [target, { command: { ...identity, kind: "session.checkpoint" }, fence, payload: {} }],
    };

  throw new Error(
    "The execution host command requires a different evidence path",
  );
}

export async function readLedgerControl(
  db: Db,
  hostId: string,
  request: ExecutionHostLedgerRelay,
): Promise<ExecutionHostControl> {
  if (request.operation === "retireCommand") {
    const [commandId] = request.arguments;
    const proof = await readCommandRetirementProof(db, hostId, commandId);

    return { operation: request.operation, arguments: [commandId, proof] };
  }

  return renderLedgerControl(
    request,
    await readLedgerCommand(db, hostId, request),
  );
}
