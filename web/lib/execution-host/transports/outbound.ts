import type { ExecutionHostRead } from "../../../../runtime/execution-host-reads";
import {
  registerWorkspaceRetirementReceiptReader,
  type ExecutionHostTransport,
} from "../contracts";
import type { createExecutionHostWssGateway } from "./wss-gateway";

import { readTransportCommandReceipt } from "../receipt-primitives";
import { verifyRuntimeObjectResponse } from "../runtime-object-response";
import {
  WorkspaceAttachmentSealSchema,
  WorkspaceOutputVerificationResponseSchema,
  WorkspaceChangePreviewSchema,
  WorkspaceRepositoryFilesSchema,
  WorkspaceMediaEvidenceSchema,
  WorkspaceChangeSummarySchema,
  WorkspaceCommandReceiptSchema,
  WorkspaceWorkloadRetirementReceiptSchema,
  WorkspaceReviewFingerprintSchema,
  WorkspaceEvidenceObjectSchema,
  WorkspaceRevisionObservationSchema,
  WorkspaceSourceRefPageSchema,
  WorkspaceStatusSchema,
  WorkspacePublicationTargetSchema,
  WorkspacePullRequestStatusSchema,
} from "../workspace-prepare-schema";

import {
  ExecutionHostDataPlaneCapabilitiesSchema,
  platformStatusFromSupervisorHealth,
  readScopedSessionInventory,
  SupervisorDiagnosticsSchema,
  SupervisorHealthSchema,
  supervisorErrorToMaister,
} from "@/lib/supervisor-client";
import { MaisterError } from "@/lib/errors";

type OutboundGateway = Pick<
  ReturnType<typeof createExecutionHostWssGateway>,
  | "read"
  | "projectOperation"
  | "checkProjectRunner"
  | "applyCompanyBinding"
  | "probeCompanyFacade"
  | "checkCompanyRunner"
  | "captureWorkspaceAttachment"
  | "verifyWorkspaceOutputs"
  | "openObject"
  | "createSession"
  | "startPrompt"
  | "cancelPrompt"
  | "observeWaitWorkspaceHead"
  | "workspacePublication"
  | "prepareMcp"
  | "steer"
  | "checkpointSession"
  | "deliverInput"
  | "deleteSession"
  | "retireCommand"
  | "stopWorkspacePreparation"
  | "sendWorkspacePreparation"
  | "sendWorkspaceMaterialization"
  | "sendRetainedWorkspaceCommand"
  | "sendWorkspaceIntegrityCommand"
  | "sendWorkspaceGitCommand"
  | "sendWorkspaceWorkload"
  | "cancelWorkspaceWorkload"
  | "reserveRuntimeObject"
  | "uploadRuntimeObject"
  | "deleteRuntimeObject"
>;

export function createOutboundExecutionHostTransport(
  hostId: string,
  gateway: OutboundGateway,
): ExecutionHostTransport {
  function unavailable(operation: keyof ExecutionHostTransport): MaisterError {
    return new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `The enrolled execution host transport cannot deliver ${operation}`,
      {
        details: {
          reason: "execution_host_operation_unavailable",
          hostId,
          operation,
        },
      },
    );
  }

  function unsupported(
    operation: keyof ExecutionHostTransport,
  ): () => Promise<never> {
    return () => Promise.reject(unavailable(operation));
  }

  async function read(request: ExecutionHostRead): Promise<unknown> {
    const result = await gateway.read(hostId, request);

    if (result.status !== 200)
      throw supervisorErrorToMaister(
        result.status,
        result.body,
        "ACP_PROTOCOL",
      );

    return result.body;
  }

  const openRuntimeObjectContent: ExecutionHostTransport["openRuntimeObjectContent"] =
    (id, opts = {}) => gateway.openObject(hostId, id, opts);

  async function* unavailableStream(
    operation: "streamSession" | "streamRuntimeEvents",
  ): AsyncGenerator<never, void, void> {
    throw unavailable(operation);
  }

  const platformStatus: ExecutionHostTransport["platformStatus"] = async () => {
    const parsed = SupervisorHealthSchema.safeParse(
      await read({ operation: "health", arguments: [] }),
    );

    if (!parsed.success)
      return {
        kind: "unavailable",
        reason: "malformed",
        message: parsed.error.message,
      };

    return platformStatusFromSupervisorHealth(parsed.data);
  };

  const transport: ExecutionHostTransport = {
    platformStatus,
    probeProjectEnvRefs: (request) => gateway.read(hostId, request),
    resolveProjectModels: (request) => gateway.read(hostId, request),
    listRepositoryTree: (request) => gateway.read(hostId, request),
    readRepositoryBlob: (request) => gateway.read(hostId, request),
    readRepositoryHistory: (request) => gateway.read(hostId, request),
    readRepositoryDiff: (request) => gateway.read(hostId, request),
    transferProjectWindow: (request) => gateway.projectOperation(hostId, request),
    inspectRegistrationSource: (request) => gateway.projectOperation(hostId, request),
    manageProjectRemotes: (request) => gateway.projectOperation(hostId, request),
    disposeProjectCheckout: (request) => gateway.projectOperation(hostId, request),
    runProjectSetup: (request) => gateway.projectOperation(hostId, request),
    observeProjectChecks: (request) =>
      gateway.projectOperation(hostId, request),
    probeProjectMcp: (request) => gateway.projectOperation(hostId, request),
    persistProjectConfig: (request) => gateway.projectOperation(hostId, request),
    pushProjectConfig: (request) => gateway.projectOperation(hostId, request),
    getProjectOperationReceipt: (request) => gateway.projectOperation(hostId, request),
    settleProjectOperation: (request) => gateway.projectOperation(hostId, request),
    retireProjectOperation: (request) => gateway.projectOperation(hostId, request),
    checkProjectRunner: (request) =>
      gateway.checkProjectRunner(hostId, request),
    applyCompanyBinding: (request) =>
      gateway.applyCompanyBinding(hostId, request),
    probeCompanyFacade: (request) =>
      gateway.probeCompanyFacade(hostId, request),
    checkCompanyRunner: (request) =>
      gateway.checkCompanyRunner(hostId, request),
    async health() {
      const status = await platformStatus();

      if (status.kind !== "ready") return status;
      const { health } = status;

      return {
        kind: "ready",
        identity: health.host ?? null,
        version: health.version,
        sessions: health.sessions,
        ...(health.stream === undefined ? {} : { stream: health.stream }),
      };
    },
    async capabilities() {
      const result = await gateway.read(hostId, {
        operation: "capabilities",
        arguments: [],
      });

      if (result.status === 404) return null;
      if (result.status !== 200)
        throw supervisorErrorToMaister(
          result.status,
          result.body,
          "ACP_PROTOCOL",
        );

      return ExecutionHostDataPlaneCapabilitiesSchema.parse(result.body);
    },
    async diagnostics(opts) {
      const parsed = SupervisorDiagnosticsSchema.safeParse(
        await read({
          operation: "diagnostics",
          arguments: [Boolean(opts?.refresh)],
        }),
      );

      if (!parsed.success)
        return {
          kind: "unavailable",
          reason: "malformed",
          message: parsed.error.message,
        };

      return { kind: "ready", diagnostics: parsed.data };
    },
    async listSessionsForRun(runId) {
      const body = await read({
        operation: "listSessionsForRun",
        arguments: [runId],
      });

      if (
        !body ||
        typeof body !== "object" ||
        !("version" in body) ||
        !("records" in body)
      )
        throw unavailable("listSessionsForRun");

      return readScopedSessionInventory(runId, body.version, body.records);
    },
    async getCommandReceipt(commandId) {
      const result = await gateway.read(hostId, {
        operation: "getCommandReceipt",
        arguments: [commandId],
      });

      if (result.status === 404) return null;
      if (result.status !== 200)
        throw supervisorErrorToMaister(
          result.status,
          result.body,
          "ACP_PROTOCOL",
        );

      return readTransportCommandReceipt(result.body);
    },
    async getWorkspaceCommandReceipt(commandId, eventId) {
      const result = await gateway.read(hostId, {
        operation: "getWorkspaceCommandReceipt",
        arguments: eventId === undefined ? [commandId] : [commandId, eventId],
      });

      if (result.status === 404) return null;
      if (result.status !== 200)
        throw supervisorErrorToMaister(
          result.status,
          result.body,
          "ACP_PROTOCOL",
        );

      return WorkspaceCommandReceiptSchema.parse(result.body);
    },
    async getWorkspacePullRequest(handle, query) {
      return WorkspacePullRequestStatusSchema.parse(await read({
        operation: "getWorkspacePullRequest", arguments: [handle, query],
      }));
    },
    async getWorkspacePublicationTarget(handle, query) {
      return WorkspacePublicationTargetSchema.parse(await read({
        operation: "getWorkspacePublicationTarget", arguments: [handle, query],
      }));
    },
    async getWorkspaceStatus(handle, generation) {
      return WorkspaceStatusSchema.parse(
        await read({
          operation: "getWorkspaceStatus",
          arguments: [handle, generation],
        }),
      );
    },
    async getWorkspaceDiff(handle, query) {
      return WorkspaceEvidenceObjectSchema.parse(
        await read({
          operation: "getWorkspaceDiff",
          arguments: [handle, query],
        }),
      );
    },
    async getWorkspaceChangeSummary(handle, query, signal) {
      signal.throwIfAborted();
      const result = await read({ operation: "getWorkspaceChangeSummary", arguments: [handle, query] });
      signal.throwIfAborted();
      return WorkspaceChangeSummarySchema.parse(result);
    },
    async getWorkspaceReviewFingerprint(handle, query) {
      return WorkspaceReviewFingerprintSchema.parse(
        await read({ operation: "getWorkspaceReviewFingerprint", arguments: [handle, query] }),
      );
    },
    async getWorkspaceRepositoryFiles(handle, query) {
      return WorkspaceRepositoryFilesSchema.parse(
        await read({ operation: "getWorkspaceRepositoryFiles", arguments: [handle, query] }),
      ).paths;
    },
    async getWorkspaceChangePreview(handle, query) {
      return WorkspaceChangePreviewSchema.parse(
        await read({ operation: "getWorkspaceChangePreview", arguments: [handle, query] }),
      );
    },
    async getWorkspaceFileMedia(handle, query, signal) {
      signal?.throwIfAborted();
      const result = await read({ operation: "getWorkspaceFileMedia", arguments: [handle, query] });
      signal?.throwIfAborted();
      return WorkspaceMediaEvidenceSchema.parse(result);
    },
    async captureWorkspaceAttachment(handle, input) {
      const result = await gateway.captureWorkspaceAttachment(hostId, {
        operation: "captureWorkspaceAttachment", arguments: [handle, input],
      });
      if (
        result.status === 503 &&
        result.body &&
        typeof result.body === "object" &&
        "outcome" in result.body &&
        (result.body.outcome === "unknown" || result.body.outcome === "not_sent") &&
        "reason" in result.body &&
        typeof result.body.reason === "string"
      )
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Workspace capture could not be confirmed by the connector",
          {
            details: {
              reason: result.body.reason,
              operation: "captureWorkspaceAttachment",
              ...(result.body.outcome === "not_sent"
                ? { transport: "not_sent" }
                : {}),
            },
          },
        );
      if (result.status !== 200) throw supervisorErrorToMaister(result.status, result.body, "ACP_PROTOCOL");
      const seal = WorkspaceAttachmentSealSchema.safeParse(result.body);
      if (!seal.success || seal.data.objectId !== input.commandId)
        throw new MaisterError("ACP_PROTOCOL", "Workspace capture returned a different object");
      return seal.data;
    },
    async verifyWorkspaceOutputs(handle, input) {
      const result = await gateway.verifyWorkspaceOutputs(hostId, {
        operation: "verifyWorkspaceOutputs",
        arguments: [handle, input],
      });
      if (
        result.status === 503 &&
        result.body &&
        typeof result.body === "object" &&
        "outcome" in result.body &&
        (result.body.outcome === "unknown" || result.body.outcome === "not_sent") &&
        "reason" in result.body &&
        typeof result.body.reason === "string"
      ) {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Workspace output verification could not be confirmed by the connector",
          {
            details: {
              reason: result.body.reason,
              operation: "verifyWorkspaceOutputs",
              ...(result.body.outcome === "not_sent"
                ? { transport: "not_sent" }
                : {}),
            },
          },
        );
      }
      if (result.status !== 200) {
        throw supervisorErrorToMaister(result.status, result.body, "ACP_PROTOCOL");
      }
      const parsed = WorkspaceOutputVerificationResponseSchema.safeParse(result.body);
      if (
        !parsed.success ||
        parsed.data.commandId !== input.commandId ||
        parsed.data.mode !== input.payload.mode ||
        parsed.data.workspaceGeneration !== input.payload.workspaceGeneration
      ) {
        throw new MaisterError(
          "ACP_PROTOCOL",
          "Workspace output verification returned an invalid response",
        );
      }
      return parsed.data;
    },
    async getWorkspaceLog(handle, query) {
      return WorkspaceEvidenceObjectSchema.parse(
        await read({
          operation: "getWorkspaceLog",
          arguments: [handle, query],
        }),
      );
    },
    async resolveWorkspaceRevision(repositoryId, ref, pinnedCommit) {
      return WorkspaceRevisionObservationSchema.parse(
        await read({
          operation: "resolveWorkspaceRevision",
          arguments:
            pinnedCommit === undefined
              ? [repositoryId, ref]
              : [repositoryId, ref, pinnedCommit],
        }),
      );
    },
    async observeWorkspaceRevision(repositoryId, ref) {
      const observation = WorkspaceRevisionObservationSchema.parse(
        await read({
          operation: "resolveWorkspaceRevision",
          arguments: [repositoryId, ref],
        }),
      );

      return observation.commit;
    },
    async listWorkspaceSourceRefs(repositoryId, cursor) {
      return WorkspaceSourceRefPageSchema.parse(
        await read({
          operation: "listWorkspaceSourceRefs",
          arguments:
            cursor === undefined ? [repositoryId] : [repositoryId, cursor],
        }),
      );
    },
    openRuntimeObjectContent,
    async getRuntimeObjectContent(id, opts) {
      const content = await verifyRuntimeObjectResponse(
        await openRuntimeObjectContent(id, opts),
        opts,
      );

      return {
        bytes: new Uint8Array(await new Response(content.body).arrayBuffer()),
        contentRange: content.contentRange,
        contentDigest: content.contentDigest,
        reprDigest: content.reprDigest,
        etag: content.etag,
      };
    },
    createSession: (envelope) =>
      gateway.createSession(hostId, envelope.command.id),
    startPrompt: (_sessionId, envelope) =>
      gateway.startPrompt(hostId, envelope.command.id),
    cancelPrompt: (_sessionId, envelope) =>
      gateway.cancelPrompt(hostId, envelope.command.id),
    prepareMcp: (envelope) => gateway.prepareMcp(hostId, envelope.command.id),
    checkpointSession: (_sessionId, envelope) =>
      gateway.checkpointSession(hostId, envelope.command.id),
    deliverInput: (_sessionId, envelope) =>
      gateway.deliverInput(hostId, envelope.command.id),
    deleteSession: (_sessionId, envelope) =>
      gateway.deleteSession(hostId, envelope.command.id),
    retireCommand: (id, proof) => gateway.retireCommand(hostId, id, proof),
    stopWorkspacePreparation: (_handle, request) =>
      gateway.stopWorkspacePreparation(hostId, request.command.id),
    sendWorkspacePreparation: (request) =>
      gateway.sendWorkspacePreparation(hostId, request.command.id),
    sendWorkspaceMaterialization: (_handle, request) =>
      gateway.sendWorkspaceMaterialization(hostId, request.command.id),
    sendRetainedWorkspaceCommand: (request) =>
      gateway.sendRetainedWorkspaceCommand(hostId, request.command.id),
    sendWorkspaceIntegrityCommand: (_handle, request) =>
      gateway.sendWorkspaceIntegrityCommand(hostId, request.command.id),
    sendWorkspaceGitCommand: (_handle, request) =>
      gateway.sendWorkspaceGitCommand(hostId, request.command.id),
    sendWorkspaceWorkload: (_handle, request) =>
      gateway.sendWorkspaceWorkload(hostId, request.command.id),
    cancelWorkspaceWorkload: (_handle, _target, request) =>
      gateway.cancelWorkspaceWorkload(hostId, request.command.id),
    reserveRuntimeObject: (envelope) =>
      gateway.reserveRuntimeObject(hostId, envelope.command.id),
    uploadRuntimeObject: ({ envelope, bytes, readWindow }) =>
      gateway.uploadRuntimeObject(
        hostId,
        envelope.command.id,
        bytes,
        readWindow,
      ),
    deleteRuntimeObject: (_id, envelope) =>
      gateway.deleteRuntimeObject(hostId, envelope.command.id),
    checkEnvRefs: unsupported("checkEnvRefs"),
    resolveModelSuggestions: unsupported("resolveModelSuggestions"),
    probeMcp: unsupported("probeMcp"),
    listSessions: unsupported("listSessions"),
    streamSession: () => unavailableStream("streamSession"),
    streamRuntimeEvents: () => unavailableStream("streamRuntimeEvents"),
    acknowledgeRuntimeEvents: unsupported("acknowledgeRuntimeEvents"),
    readRuntimeEventSpan: async () => ({
      state: "unavailable",
      reason: "request_failed",
    }),
    getWorkspace: unsupported("getWorkspace"),
    getRuntimeObject: unsupported("getRuntimeObject"),
    adoptWorkspace: unsupported("adoptWorkspace"),
    dispatchStandRestart: unsupported("dispatchStandRestart"),
    readStandReceipt: unsupported("readStandReceipt"),
    observeStandOperation: unsupported("observeStandOperation"),
    verifyStandOperation: unsupported("verifyStandOperation"),
    readStandLogs: unsupported("readStandLogs"),
    releaseWorkspace: unsupported("releaseWorkspace"),
    observeWaitWorkspaceHead: (_handle, envelope) =>
      gateway.observeWaitWorkspaceHead(hostId, envelope.command.id),
    workspacePublication: (_handle, envelope) =>
      gateway.workspacePublication(hostId, envelope.command.id),
    steer: (_sessionId, envelope) => gateway.steer(hostId, envelope.command.id),
  };

  registerWorkspaceRetirementReceiptReader(transport, async (commandId) => {
    const result = await gateway.read(hostId, {
      operation: "getWorkspaceCommandReceipt",
      arguments: [commandId],
    });

    if (result.status === 404) return null;
    if (result.status !== 200)
      throw supervisorErrorToMaister(
        result.status,
        result.body,
        "ACP_PROTOCOL",
      );

    return WorkspaceWorkloadRetirementReceiptSchema.parse(result.body);
  });

  return transport;
}
