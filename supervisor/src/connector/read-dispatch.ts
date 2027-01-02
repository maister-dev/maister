import type { WebSocket } from "ws";
import type { SlotAdmission } from "./slot-admission";
import type {
  ObjectDataCommand,
  ObjectTransferOffer,
  ObjectWindowAck,
} from "../../../runtime/execution-host-object-transfer";
import type { ObjectDataConnector } from "./object-data";
import type { ActiveWindowUpload } from "./window-uploads";
import type { ExecutionDeliveryScope } from "../../../runtime/execution-host-http-proof";
import type {
  ExecutionHostControl,
  ExecutionHostControlCommand,
  LedgerFault,
  ExecutionHostControlReply,
  UploadRuntimeObjectControl,
} from "../../../runtime/execution-host-control";
import type { ProjectSettlement } from "../../../runtime/execution-host-project-operation";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../runtime/execution-host-reads";

import {
  connectorCapabilities,
  negotiatedExecutionIsolation,
  WORKSPACE_GIT_RECOVERY,
  WORKSPACE_INTEGRITY,
  WORKSPACE_RETAINED_BRANCH_UPDATE,
  workloadVariants,
} from "../../../runtime/execution-host-profile";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";

import pino from "pino";

import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_ISOLATION_HEADER,
  WORKSPACE_BRANCH_UPDATE_HEADER,
  WORKSPACE_GIT_RECOVERY_HEADER,
  OPERATIONAL_WORKSPACE_HEADER,
  WORKSPACE_OUTPUT_VERIFICATION_HEADER,
  CAPABILITY_PROFILE_V2,
  EXECUTION_HOST_KEY_HEADER,
  WORKLOAD_WEB_ORIGIN_HEADER,
} from "../../../runtime/execution-host-address";
import {
  decodeControlJson,
  HOST_CONTROL_MAX_BYTES,
  HOST_WSS_MAX_BYTES,
} from "../../../runtime/execution-host-reads";
import {
  ledgerCommandId,
  executionHostControlTimeoutMs,
  executionHostLedgerOperations,
  permitsExecutionHostControl,
  readWssCommand,
} from "../../../runtime/execution-host-control";
import {
  readObjectTransferOffer,
  readObjectWindowOffer,
} from "../../../runtime/execution-host-object-transfer";
import { deliveryAuthorization } from "../../../runtime/execution-host-http-proof";
import {
  repositoryResource,
  type RepositoryRead,
} from "../../../runtime/repository-read";

import { RUNNER_EPOCH_HEADER } from "../workload-profile";
import { transferProjectWindow } from "./project-transfer";
import { runnerCheckEpoch } from "./enrollment";
import {
  prepareObjectSend,
  interruptedUploadReply,
  receiveMultiWindowUpload,
  receiveObjectUpload,
} from "./object-data";
import { WindowUploadCoordinator } from "./window-uploads";

const log = pino({ name: "execution-host-read-dispatch" });
const maxReads = 16;
const maxBodyBytes = HOST_CONTROL_MAX_BYTES - 4096;
type JsonControl = Exclude<
  ExecutionHostControl,
  ObjectDataCommand | UploadRuntimeObjectControl
>;

function workloadReadPath(
  request: Exclude<
    ExecutionHostRead,
    | {
        operation:
          | "resolveWorkspaceRevision"
          | "probeProjectEnvRefs"
          | "resolveProjectModels";
      }
    | RepositoryRead
  >,
): string {
  switch (request.operation) {
    case "health":
      return "/health";
    case "capabilities":
      return "/capabilities";
    case "diagnostics":
      return request.arguments[0] ? "/diagnostics?refresh=1" : "/diagnostics";
    case "probeProjectFacade":
      return `/_workload/project-facade/${encodeURIComponent(request.arguments[0])}`;
    case "listWorkspaceSourceRefs": {
      const [id, cursor] = request.arguments;
      return `/v1/repositories/${encodeURIComponent(id)}/refs${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`;
    }
    case "getCommandReceipt":
      return `/commands/${encodeURIComponent(request.arguments[0])}`;
    case "listSessionsForRun":
      return `/sessions?runId=${encodeURIComponent(request.arguments[0])}`;
    case "getWorkspaceCommandReceipt": {
      const [commandId, eventId] = request.arguments;
      const suffix =
        eventId === undefined ? "" : `?eventId=${encodeURIComponent(eventId)}`;
      return `/v1/commands/${encodeURIComponent(commandId)}${suffix}`;
    }
    case "getWorkspaceStatus": {
      const [handle, generation] = request.arguments;
      return `/v1/workspaces/${encodeURIComponent(handle)}/status?generation=${generation}`;
    }
    case "getWorkspacePullRequest": {
      const [handle, { generation, remoteId, number, url, baseRef }] =
        request.arguments;
      const query = new URLSearchParams({
        generation: String(generation),
        remoteId,
        number: String(number),
        url,
        baseRef,
      });
      return `/v1/workspaces/${encodeURIComponent(handle)}/pull-request?${query}`;
    }
    case "getWorkspacePublicationTarget": {
      const [handle, { generation, remoteId, targetRef }] = request.arguments;
      const query = new URLSearchParams({ generation: String(generation), remoteId, targetRef });
      return `/v1/workspaces/${encodeURIComponent(handle)}/publication-target?${query}`;
    }
    case "getWorkspaceDiff": {
      const [handle, { generation, base, head, checkpointId, format }] =
        request.arguments;
      const query = new URLSearchParams({ generation: String(generation) });
      if (base !== undefined) query.set("base", base);
      if (head !== undefined) query.set("head", head);
      if (checkpointId !== undefined) query.set("checkpointId", checkpointId);
      if (format !== undefined) query.set("format", format);
      return `/v1/workspaces/${encodeURIComponent(handle)}/diff?${query}`;
    }
    case "getWorkspaceChangeSummary": {
      const [handle, { generation, base, checkpointId, fingerprint }] = request.arguments;
      const query = new URLSearchParams({ generation: String(generation) });
      if (base !== undefined) query.set("base", base);
      if (checkpointId !== undefined) query.set("checkpointId", checkpointId);
      if (fingerprint !== undefined) query.set("fingerprint", fingerprint);
      return `/v1/workspaces/${encodeURIComponent(handle)}/change-summary?${query}`;
    }
    case "getWorkspaceReviewFingerprint": {
      const [handle, { generation, base }] = request.arguments;
      const query = new URLSearchParams({ generation: String(generation), base });
      return `/v1/workspaces/${encodeURIComponent(handle)}/review-fingerprint?${query}`;
    }
    case "getWorkspaceRepositoryFiles":
    case "getWorkspaceChangePreview":
    case "getWorkspaceFileMedia": {
      const [handle, selection] = request.arguments;
      const resource = request.operation === "getWorkspaceRepositoryFiles" ? "repository-files" :
        request.operation === "getWorkspaceChangePreview" ? "change-preview" : "media-object";
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(selection)) {
        if (key === "includeIndexWitness") {
          if (value) query.set(key, "1");
        } else if (value !== undefined) query.set(key, String(value));
      }
      return `/v1/workspaces/${encodeURIComponent(handle)}/${resource}?${query}`;
    }
    case "getWorkspaceLog": {
      const [handle, { generation, base, head, cursor, limit }] =
        request.arguments;
      const query = new URLSearchParams({ generation: String(generation) });
      if (base !== undefined) query.set("base", base);
      if (head !== undefined) query.set("head", head);
      if (cursor !== undefined) query.set("cursor", cursor);
      if (limit !== undefined) query.set("limit", String(limit));
      return `/v1/workspaces/${encodeURIComponent(handle)}/log?${query}`;
    }
    case "streamRuntimeEvents": {
      const [{ streamId, afterSequence }] = request.arguments;
      const query = new URLSearchParams();
      if (streamId !== null) query.set("streamId", streamId);
      if (afterSequence !== null) query.set("afterSequence", afterSequence);
      return `/runtime-events/page?${query}`;
    }
  }
}

class AdmissionRefused extends Error {}

export function ledgerIpcFailure(
  command: ExecutionHostControlCommand,
  effective: readonly string[],
  error: unknown,
): ExecutionHostReadResult | undefined {
  const commandId = ledgerCommandId(command.payload);
  if (!commandId || !effective.includes(connectorCapabilities.commandOutcome)) return;
  const identity = { commandId, correlationId: command.correlationId };
  const body: LedgerFault = error instanceof AdmissionRefused
    ? { ...identity, outcome: "not_sent", reason: "workload_admission_refused" }
    : { ...identity, outcome: "unknown", reason: "effect_unconfirmed" };
  log.warn({
    ...identity,
    operation: command.payload.operation,
    stage: error instanceof AdmissionRefused ? "admission" : "ipc",
    disposition: body.outcome,
  }, "workload command requires reconciliation");
  return { status: 503, body };
}

export async function executeWorkloadControl(
  request: JsonControl,
  connection: AbortSignal,
  hostKey?: string,
  webOrigin?: string,
  admitLocalSlot?: SlotAdmission,
  delivery?: Readonly<{ scope: ExecutionDeliveryScope; connector: ObjectDataConnector; serverClock: () => number }>,
  effectiveOperations: readonly string[] = [],
): Promise<ExecutionHostReadResult> {
  // A successful drain invalidates checks that passed the pause guard but have not reached the workload.
  const epoch =
    request.operation === "checkProjectRunner" ||
    request.operation === "checkCompanyRunner"
      ? await runnerCheckEpoch()
      : undefined;
  let settle: Awaited<ReturnType<SlotAdmission>>;
  try {
    settle = await admitLocalSlot?.(request, connection);
  } catch (cause) {
    if (!ledgerCommandId(request)) throw cause;
    throw new AdmissionRefused("Local command admission refused", { cause });
  }
  if (request.operation === "transferProjectWindow") {
    if (!delivery || !hostKey) throw new Error("Signed project transfer requires an active delivery channel");
    return transferProjectWindow(request.arguments[0], connection, hostKey, delivery);
  }
  const settleMissing = settle
    ? (settlement: ProjectSettlement) =>
        executeWorkloadControl(
          { operation: "settleProjectOperation", arguments: [settlement] },
          connection,
          hostKey,
          webOrigin,
          undefined,
          undefined,
          effectiveOperations,
        ).catch(() => ({ status: 503, body: null }))
    : undefined;
  let result: ExecutionHostReadResult;
  try {
    const socketPath = process.env.MAISTER_WORKLOAD_SOCKET;
    if (!socketPath)
      throw new Error("The private workload socket is not configured");
    const probe = request.operation === "probeProjectFacade" ? request.arguments[1] : undefined;
    const dispatch = probe && delivery ? (() => {
      const proof = { sessionId: delivery.scope.sessionId, generation: delivery.scope.generation,
        ...probe, repositoryId: request.arguments[0] };
      const authorization = deliveryAuthorization(delivery.scope, "facadeProbe", delivery.serverClock(),
        proof, delivery.connector.privateKey, probe.challenge);
      return { path: workloadReadPath({ operation: "probeProjectFacade", arguments: [String(request.arguments[0])] }),
        body: JSON.stringify({ proof, authorization }), receiptLocation: undefined, method: "POST" };
    })() : workloadRequest(request);
    const {
      path,
      body,
      receiptLocation,
      method = body === undefined ? "GET" : "POST",
    } = dispatch;
    const responseLimit =
      request.operation === "streamRuntimeEvents"
        ? HOST_CONTROL_MAX_BYTES + 1024
        : maxBodyBytes;
    const signal = AbortSignal.any([
      connection,
      AbortSignal.timeout(
        executionHostControlTimeoutMs(request.operation) - 1_000,
      ),
    ]);
    const sendLocalRequest = (targetPath: string) =>
      new Promise<ExecutionHostReadResult>((resolve, reject) => {
        const query = httpRequest(
          {
            socketPath,
            path: targetPath,
            agent: false,
            signal,
            method,
            headers: {
              ...(request.operation === "getProjectOperationReceipt" ? {
                "x-maister-project-host": request.arguments[0].hostId,
                "x-maister-project-store": request.arguments[0].storeId,
                "x-maister-project-request": request.arguments[0].requestDigest,
              } : {}),
              ...(epoch ? { [RUNNER_EPOCH_HEADER]: epoch } : {}),
              ...(request.operation === "capabilities" && effectiveOperations.includes(CAPABILITY_PROFILE_V2)
                ? {
                    [CAPABILITY_PROFILE_HEADER]: "2",
                    ...(negotiatedExecutionIsolation(effectiveOperations)
                      ? { [EXECUTION_ISOLATION_HEADER]: "1" }
                      : {}),
                  ...(effectiveOperations.includes(WORKSPACE_GIT_RECOVERY)
                    ? { [WORKSPACE_GIT_RECOVERY_HEADER]: "1" }
                    : {}),
                  ...(effectiveOperations.includes(
                    WORKSPACE_RETAINED_BRANCH_UPDATE,
                  )
                    ? { [WORKSPACE_BRANCH_UPDATE_HEADER]: "1" }
                    : {}),
                  ...(effectiveOperations.includes(WORKSPACE_INTEGRITY)
                    ? { [OPERATIONAL_WORKSPACE_HEADER]: "1" }
                    : {}),
                  ...(effectiveOperations.includes(
                    workloadVariants.verifyWorkspaceOutputs.token,
                  )
                    ? { [WORKSPACE_OUTPUT_VERIFICATION_HEADER]: "1" }
                    : {}),
                }
              : {}),
            ...(hostKey === undefined
              ? {}
              : { [EXECUTION_HOST_KEY_HEADER]: hostKey }),
            ...(webOrigin &&
            (request.operation === "createSession" ||
              request.operation === "probeProjectFacade" ||
              request.operation === "probeCompanyFacade")
              ? { [WORKLOAD_WEB_ORIGIN_HEADER]: webOrigin }
              : {}),
            ...(body === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(body),
                }),
          },
        },
        (response) => {
          let bytes = 0;
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > responseLimit)
              response.destroy(
                new Error("Workload read exceeds the control response limit"),
              );
            else chunks.push(chunk);
          });
          response.once("error", reject);
          response.once("end", () => {
            const status = response.statusCode;
            if (!status || status < 200 || status > 599) {
              reject(new Error("Workload read returned an invalid status"));
              return;
            }
            try {
              if (
                receiptLocation !== undefined &&
                status === 202 &&
                response.headers.location !== receiptLocation
              ) {
                reject(
                  new Error(
                    "Workload acceptance does not identify its workspace receipt",
                  ),
                );
                return;
              }
              const body: unknown =
                bytes === 0
                  ? null
                  : JSON.parse(
                      new TextDecoder("utf8", { fatal: true }).decode(
                        Buffer.concat(chunks),
                      ),
                    );
              if (request.operation === "listSessionsForRun" && status === 200) {
                const version =
                  response.headers["x-maister-session-ownership-version"];
                resolve({
                  status,
                  body: {
                    version: typeof version === "string" ? version : null,
                    records: body,
                  },
                });
                return;
              }
              if ((request.operation === "deliverInput" || request.operation === "steer") && status === 200) {
                resolve({
                  status,
                  body: {
                    ...(body && typeof body === "object" ? body : {}),
                    replayed:
                      response.headers["x-maister-command-replayed"] === "true",
                  },
                });
                return;
              }
              resolve({ status, body });
            } catch {
              reject(new Error("Workload read returned invalid JSON"));
            }
          });
        },
      );
      query.once("error", reject);
      query.end(body);
    });
    result = await sendLocalRequest(path);
    if (
      request.operation === "retireCommand" &&
      result.status === 409 &&
      result.body &&
      typeof result.body === "object" &&
      "details" in result.body &&
      (result.body as { details?: { reason?: unknown } }).details?.reason ===
        "identity_mismatch"
    ) {
      result = await sendLocalRequest(
        `/v1/commands/${encodeURIComponent(request.arguments[0])}/retirement`,
      );
    }
  } catch (error) {
    if (settle && !connection.aborted) {
      await settle({ status: 503, body: null }, settleMissing).catch(
        (settleError: unknown) => {
          log.warn(
            {
              operation: request.operation,
              errorType:
                settleError instanceof Error ? settleError.name : "unknown",
            },
            "failed to settle project slot after workload IPC failure",
          );
        },
      );
    }
    throw error;
  }
  if (settle) {
    await settle(result, settleMissing);
  }
  return result;
}

function workloadRequest(request: Exclude<JsonControl, { operation: "transferProjectWindow" }>): {
  path: string;
  body?: string;
  method?: "DELETE";
  receiptLocation?: string;
} {
  switch (request.operation) {
    case "probeProjectEnvRefs":
      return {
        path: "/_workload/env-refs",
        body: JSON.stringify(request.arguments[1]),
      };
    case "resolveProjectModels":
      return {
        path: "/_workload/model-suggestions",
        body: JSON.stringify(request.arguments[1]),
      };
    case "listRepositoryTree":
    case "readRepositoryBlob":
    case "readRepositoryHistory":
    case "readRepositoryDiff": {
      const [, input] = request.arguments;

      return {
        path:
          "/v1/repositories/" +
          encodeURIComponent(input.projectId) +
          "/" +
          repositoryResource[request.operation],
        body: JSON.stringify(input),
      };
    }
    case "resolveWorkspaceRevision": {
      const [repositoryId, ref, pinnedCommit] = request.arguments;
      return {
        path: "/v1/repositories/resolve-revision",
        body: JSON.stringify({ repositoryId, ref, pinnedCommit }),
      };
    }
    case "captureWorkspaceAttachment":
      return {
        path: `/v1/workspaces/${encodeURIComponent(request.arguments[0])}/attachment-captures`,
        body: JSON.stringify(request.arguments[1]),
      };
    case "verifyWorkspaceOutputs":
      return {
        path: `/v1/workspaces/${encodeURIComponent(request.arguments[0])}/output-verifications`,
        body: JSON.stringify(request.arguments[1]),
      };
    case "checkProjectRunner":
      return { path: "/_workload/runner-checks", body: JSON.stringify(request.arguments[0]) };
    case "applyCompanyBinding":
      return {
        path: "/_workload/company-bindings",
        body: JSON.stringify(request.arguments[0]),
      };
    case "probeCompanyFacade":
      return {
        path: `/_workload/company-facade/${encodeURIComponent(request.arguments[0].companyId)}`,
        body: JSON.stringify(request.arguments[0]),
      };
    case "checkCompanyRunner":
      return {
        path: "/_workload/company-runner-checks",
        body: JSON.stringify(request.arguments[0]),
      };
    case "inspectRegistrationSource":
      return { path: "/_workload/registration-inspect", body: JSON.stringify(request.arguments[0]) };
    case "disposeProjectCheckout":
      return {
        path: "/v1/projects/" + encodeURIComponent(request.arguments[0].projectId) + "/checkout-disposal",
        body: JSON.stringify(request.arguments[0]),
      };
    case "observeProjectChecks":
      return {
        path:
          "/v1/projects/" +
          encodeURIComponent(request.arguments[0].projectId) +
          "/checks",
        body: JSON.stringify(request.arguments[0]),
      };
    case "probeProjectMcp": {
      const probe = request.arguments[0];
      return {
        path: probe.isolationIntent
          ? `/v1/projects/${encodeURIComponent(probe.projectId)}/mcp-probe`
          : "/_workload/mcp-probe",
        body: JSON.stringify(probe),
      };
    }
    case "runProjectSetup":
      return {
        path:
          "/v1/projects/" +
          encodeURIComponent(request.arguments[0].projectId) +
          "/setup",
        body: JSON.stringify(request.arguments[0]),
      };
    case "persistProjectConfig":
      return {
        path: "/v1/projects/" + encodeURIComponent(request.arguments[0].projectId) + "/config-commit",
        body: JSON.stringify(request.arguments[0]),
      };
    case "pushProjectConfig":
      return {
        path: "/v1/projects/" + encodeURIComponent(request.arguments[0].projectId) + "/config-push",
        body: JSON.stringify(request.arguments[0]),
      };
    case "manageProjectRemotes":
      return {
        path: "/v1/projects/" + encodeURIComponent(request.arguments[0].projectId) + "/remotes",
        body: JSON.stringify(request.arguments[0]),
      };
    case "getProjectOperationReceipt":
      return { path: "/non-run-commands/" + encodeURIComponent(request.arguments[0].operationId) };
    case "settleProjectOperation":
      return {
        path: "/non-run-commands/" + encodeURIComponent(request.arguments[0].operationId) + "/settle",
        body: JSON.stringify(request.arguments[0]),
      };
    case "retireProjectOperation":
      return {
        path: "/non-run-commands/" + encodeURIComponent(request.arguments[0].operationId) + "/retire",
        body: JSON.stringify(request.arguments[0]),
      };
    case "applyProjectBinding":
      return {
        path: "/_workload/project-bindings",
        body: JSON.stringify(request.arguments[0]),
      };
    case "deleteRuntimeObject": {
      const [id, envelope] = request.arguments;
      return {
        method: "DELETE",
        path: `/runtime-objects/${encodeURIComponent(id)}`,
        body: JSON.stringify(envelope),
      };
    }
    case "retireCommand": {
      const [id, proof] = request.arguments;
      return {
        path: `/commands/${encodeURIComponent(id)}/retirement`,
        body: JSON.stringify(proof),
      };
    }
    case "reserveRuntimeObject":
      return {
        path: "/runtime-objects",
        body: JSON.stringify(request.arguments[0]),
      };
    case "stopWorkspacePreparation": {
      const [handle, command] = request.arguments;
      return addressedWorkspaceRequest(handle === null ? "/v1/workspaces/prepare/stop" :
        "/v1/workspaces/" + encodeURIComponent(handle) + "/materialization/stop", command);
    }
    case "sendWorkspacePreparation":
      return addressedWorkspaceRequest(
        "/v1/workspaces/prepare",
        request.arguments[0],
      );
    case "sendWorkspaceMaterialization": {
      const [handle, materialize] = request.arguments;
      return addressedWorkspaceRequest(
        `/v1/workspaces/${encodeURIComponent(handle)}/materialization`,
        materialize,
      );
    }
    case "sendRetainedWorkspaceCommand": {
      const [command] = request.arguments;
      const workspace = "/v1/workspaces/" + encodeURIComponent(command.owner.workspaceHandle);
      if (command.command.kind === "workspace.release")
        return { ...addressedWorkspaceRequest(workspace, command), method: "DELETE" };
      const action = command.command.kind === "workspace.preserve" ? "preserve" :
        command.command.kind === "workspace.sync" ? "sync" : "publication";
      return addressedWorkspaceRequest(workspace + "/" + action, command);
    }
    case "sendWorkspaceGitCommand": {
      const [handle, command] = request.arguments;
      const action = command.command.kind === "workspace.checkpoint" ? "checkpoint" : "restore";
      return addressedWorkspaceRequest(`/v1/workspaces/${encodeURIComponent(handle)}/${action}`, command);
    }
    case "sendWorkspaceIntegrityCommand": {
      const [handle, command] = request.arguments;
      return addressedWorkspaceRequest(
        `/v1/workspaces/${encodeURIComponent(handle)}/integrity/${command.payload.stage}`,
        command,
      );
    }
    case "sendWorkspaceWorkload": {
      const [handle, command] = request.arguments;
      return addressedWorkspaceRequest(
        `/v1/workspaces/${encodeURIComponent(handle)}/commands`,
        command,
      );
    }
    case "cancelWorkspaceWorkload": {
      const [handle, target, command] = request.arguments;
      return addressedWorkspaceRequest(
        `/v1/workspaces/${encodeURIComponent(handle)}/commands/${encodeURIComponent(target)}/cancel`,
        command,
      );
    }
    case "acknowledgeRuntimeEvents":
      return {
        path: "/runtime-events/ack",
        body: JSON.stringify(request.arguments[0]),
      };
    case "workspacePublication":
    case "observeWaitWorkspaceHead": {
      const [handle, envelope] = request.arguments;
      const action =
        request.operation === "workspacePublication" ? "publication" : "head";
      return {
        path: `/workspaces/${encodeURIComponent(handle)}/${action}`,
        body: JSON.stringify(envelope),
      };
    }
    case "prepareMcp":
      return {
        path: "/mcp/prepare",
        body: JSON.stringify(request.arguments[0]),
      };
    case "createSession":
      return { path: "/sessions", body: JSON.stringify(request.arguments[0]) };
    case "deleteSession": {
      const [target, envelope] = request.arguments;
      return {
        method: "DELETE",
        path: `/sessions/${encodeURIComponent(target)}`,
        body: JSON.stringify(envelope),
      };
    }
    case "startPrompt": {
      const [target, envelope] = request.arguments;
      // Web dispatches its frozen v2 request with the target in the channel's
      // positional argument. Restore that field for native event and receipt digests.
      return {
        path: `/sessions/${encodeURIComponent(target)}/prompts`,
        body: JSON.stringify({ requestVersion: 2, ...envelope, target: { hostSessionId: target } }),
      };
    }
    case "cancelPrompt":
    case "checkpointSession":
    case "steer":
    case "deliverInput": {
      const [target, envelope] = request.arguments;
      const action = {
        cancelPrompt: "cancel",
        checkpointSession: "checkpoint",
        steer: "steer",
        deliverInput: "input",
      }[request.operation];

      return {
        path: `/sessions/${encodeURIComponent(target)}/${action}`,
        body: JSON.stringify(envelope),
      };
    }
    default:
      return { path: workloadReadPath(request) };
  }
}

function addressedWorkspaceRequest(
  path: string,
  request: Readonly<{ command: Readonly<{ id: string }> }>,
): { path: string; body: string; receiptLocation: string } {
  return {
    path,
    body: JSON.stringify(request),
    receiptLocation: `/v1/commands/${request.command.id}`,
  };
}

export function bindWorkloadControl(
  socket: WebSocket,
  ready: Promise<
    Readonly<{
      sessionId: string;
      generation: string;
      effectiveOperations: readonly string[];
      serverTime?: string;
    }>
  >,
  hostKey: string,
  objectData?: ObjectDataConnector,
  admitLocalSlot?: SlotAdmission,
): void {
  const inFlight = new Map<string, string>();
  const offers = new Map<string, ObjectTransferOffer>();
  const windowUploads = new WindowUploadCoordinator();
  const disconnected = new AbortController();
  const clock = ready.then(({ serverTime }) => {
    if (serverTime === undefined) return () => Date.now();
    const parsed = Date.parse(serverTime);
    if (!Number.isFinite(parsed))
      throw new Error("Execution host lease received an invalid serverTime");
    const started = performance.now();
    return () => Math.trunc(parsed + performance.now() - started);
  });
  void clock.catch(() => undefined);
  socket.once("close", () => {
    disconnected.abort();
    windowUploads.abortAll("control_socket_closed");
  });
  socket.on("message", (data, binary) => {
    void (async () => {
      if (binary) throw new Error("Execution control requires JSON text");
      const frame = decodeControlJson(data);
      if (
        frame &&
        typeof frame === "object" &&
        "kind" in frame &&
        frame.kind === "window_offer"
      ) {
        const offer = readObjectWindowOffer(frame);
        const lease = await ready;
        if (!objectData)
          throw new Error("Object window offer is outside the active scope");
        if (windowUploads.deliver(offer, lease)) return;
        if (offer.payload.windowIndex !== 0) return;
        windowUploads.stage(offer, lease);
        return;
      }
      if (
        frame &&
        typeof frame === "object" &&
        "kind" in frame &&
        frame.kind === "transfer"
      ) {
        const offer = readObjectTransferOffer(frame);
        const lease = await ready;
        if (
          !objectData ||
          offer.sessionId !== lease.sessionId ||
          offer.generation !== lease.generation ||
          !lease.effectiveOperations.includes(offer.payload.operation) ||
          offers.has(offer.correlationId) ||
          offers.size >= 2
        )
          throw new Error("Object transfer offer is outside the active scope");
        offers.set(offer.correlationId, offer);
        const cleanup = setTimeout(
          () => offers.delete(offer.correlationId),
          15_000,
        );
        cleanup.unref();
        return;
      }
      const command = readWssCommand(frame);
      const digest = createHash("sha256")
        .update(JSON.stringify(command))
        .digest("hex");
      const existing = inFlight.get(command.correlationId);
      if (existing) {
        if (existing !== digest)
          throw new Error(
            "Execution host correlation ID was reused with a different request",
          );
        log.debug(
          { correlationId: command.correlationId },
          "ignored duplicate in-flight execution host request",
        );
        return;
      }
      if (inFlight.size >= maxReads)
        throw new Error("Too many execution host reads");
      inFlight.set(command.correlationId, digest);
      let transfer: Awaited<ReturnType<typeof prepareObjectSend>> | undefined;
      let activeWindowUpload: ActiveWindowUpload | undefined;
      try {
        const lease = await ready;
        if (
          command.sessionId !== lease.sessionId ||
          command.generation !== lease.generation ||
          !permitsExecutionHostControl(lease.effectiveOperations, command.payload)
        )
          throw new Error("Execution host read is outside the active scope");
        const serverClock = objectData ? await clock : undefined;
        const isObjectCommand =
          command.payload.operation === "openRuntimeObjectContent" ||
          command.payload.operation === "uploadRuntimeObject";
        const firstWindowOffer = windowUploads.takePending(
          command.correlationId,
        );
        const offer = offers.get(command.correlationId);
        if (offer) offers.delete(command.correlationId);
        if (offer && firstWindowOffer)
          throw new Error("Execution host command has conflicting data tickets");
        if (!isObjectCommand && (offer || firstWindowOffer))
          throw new Error("Execution host command has an unexpected data ticket");
        if (
          firstWindowOffer &&
          command.payload.operation !== "uploadRuntimeObject"
        )
          throw new Error("Object window offer does not match its command");
        if (isObjectCommand && !objectData)
          throw new Error("Missing object data connector");
        if (isObjectCommand && !firstWindowOffer && !offer)
          throw new Error("Missing matching data ticket");
        if (offer && offer.payload.operation !== command.payload.operation)
          throw new Error("Object transfer offer does not match its command");
        if (firstWindowOffer) {
          activeWindowUpload = windowUploads.begin(firstWindowOffer, lease);
        }
        let result: ExecutionHostReadResult;
        try {
          if (
            command.payload.operation === "uploadRuntimeObject" &&
            firstWindowOffer &&
            activeWindowUpload &&
            objectData &&
            serverClock
          ) {
            result = await receiveMultiWindowUpload({
              command: command.payload,
              firstOffer: firstWindowOffer,
              connector: objectData,
              hostKey,
              connection: disconnected.signal,
              mode: "wss",
              serverClock,
              nextWindowOffer: activeWindowUpload.nextWindowOffer,
              sendWindowAck: async (ack: ObjectWindowAck) => {
                if (socket.readyState !== socket.OPEN)
                  throw new Error("control_socket_closed");
                const encodedAck = JSON.stringify(ack);
                await new Promise<void>((resolve, reject) =>
                  socket.send(encodedAck, (err) =>
                    err ? reject(err) : resolve(),
                  ),
                );
              },
            });
          } else if (
            command.payload.operation === "openRuntimeObjectContent" &&
            offer &&
            objectData
          ) {
            transfer = await prepareObjectSend({
              offer,
              connector: objectData,
              hostKey,
              connection: disconnected.signal,
              command: command.payload,
            });
            result = transfer.result;
          } else if (
            command.payload.operation === "uploadRuntimeObject" &&
            offer &&
            objectData
          ) {
            result = await receiveObjectUpload({
              offer,
              connector: objectData,
              hostKey,
              connection: disconnected.signal,
              command: command.payload,
            });
          } else {
            if (isObjectCommand)
              throw new Error("Missing matching data ticket");
            result = await executeWorkloadControl(
              command.payload,
              disconnected.signal,
              hostKey,
              objectData?.origin,
              admitLocalSlot,
              objectData && serverClock
                ? { scope: lease, connector: objectData, serverClock }
                : undefined,
              lease.effectiveOperations,
            );
          }
        } catch (error) {
          if (command.payload.operation === "uploadRuntimeObject") {
            result = interruptedUploadReply(error);
          } else if (
            executionHostLedgerOperations.some(
              (operation) => operation === command.payload.operation,
            )
          ) {
            const fault = ledgerIpcFailure(command, lease.effectiveOperations, error);
            if (fault) result = fault;
            else {
              // A lost IPC response can follow a committed SQLite receipt.
              const code = error instanceof Error && "code" in error ? error.code : undefined;
              log.warn({
                operation: command.payload.operation,
                errorType: error instanceof Error ? error.name : typeof error,
                errorCode: typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? code : undefined,
              }, "workload command reply unavailable");
              socket.close(1011, "Workload command reply unavailable");
              return;
            }
          } else {
            log.warn(
              {
                operation: command.payload.operation,
                errorType: error instanceof Error ? error.name : "unknown",
              },
              "workload read failed",
            );
            result = {
              status: 502,
              body: {
                reason: "workload_read_failed",
                message: "The private workload read failed",
              },
            };
          }
        } finally {
          activeWindowUpload?.close("upload_terminated");
        }
        const reply: ExecutionHostControlReply = {
          kind: "reply",
          sessionId: command.sessionId,
          generation: command.generation,
          correlationId: command.correlationId,
          payload: { operation: command.payload.operation, result },
        };
        const encoded = JSON.stringify(reply);
        const limit =
          command.payload.operation === "streamRuntimeEvents"
            ? HOST_WSS_MAX_BYTES
            : HOST_CONTROL_MAX_BYTES;
        if (Buffer.byteLength(encoded) > limit)
          throw new Error(
            "Execution host read reply exceeds the control response limit",
          );
        if (socket.readyState === socket.OPEN) {
          await new Promise<void>((resolve, reject) =>
            socket.send(encoded, (error) =>
              error ? reject(error) : resolve(),
            ),
          );
        }
        if (transfer)
          await transfer.pump().catch((error: unknown) => {
            log.warn(
              {
                correlationId: command.correlationId,
                errorType: error instanceof Error ? error.name : "unknown",
              },
              "object data transfer interrupted",
            );
          });
      } finally {
        activeWindowUpload?.close("upload_terminated");
        transfer?.abort();
        inFlight.delete(command.correlationId);
      }
    })().catch((error: unknown) => {
      log.warn(
        { errorType: error instanceof Error ? error.name : "unknown" },
        "execution host read refused",
      );
      socket.close(1008, "Execution host read refused");
    });
  });
}
