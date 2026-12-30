import { normalizeWorkspaceRelativeFilePath } from "./repository-path.ts";
import { readProjectChecks, readProjectObservation } from "./project-checks.ts";
import { readDiscovery, readDiscoveryPreview } from "./execution-host-registration.ts";
import { readTransferWindow } from "./project-transfer.ts";
import {
  isMcpPreparationRequest,
  type McpPreparationRequest,
} from "./mcp-distribution.ts";
import type {
  ProjectControl,
  ProjectOperationRelay,
} from "./execution-host-project-operation.ts";
import { isRepositoryMethod } from "./repository-read.ts";
import {
  readProjectMcpProbe,
  readProjectSetupRequest,
  readConfigCommit,
  readConfigPush,
  readProjectDisposal,
  readProjectMutation,
  readProjectLookup,
  readProjectSettlement,
  readProjectRetirement,
  readProjectReceipt,
  projectOperationNames,
} from "./execution-host-project-operation.ts";
import type { WorkspaceAttachmentCapture } from "./workspace-change-preview.ts";
import {
  readWorkspaceOutputVerificationArguments,
  type WorkspaceOutputVerificationRequest,
} from "./workspace-output-verification.ts";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "./execution-host-reads.ts";
import type {
  WorkspaceAssignmentOwner,
  WorkspaceRetainedRequest,
  WorkspaceCancelWorkloadRequest,
  WorkspaceCheckpointRequest,
  WorkspaceRestoreRequest,
  WorkspaceAnswerFile,
  WorkspaceInputObject,
  WorkspaceMaterializeRequest,
  WorkspaceWorkloadRequest,
} from "./workspace-prepare.ts";
import type {
  HttpsMultiWindowUploadRelay,
  HttpsObjectReadRelay,
  HttpsObjectUploadRelay,
  ObjectDataCommand,
} from "./execution-host-object-transfer.ts";
import type { ProjectRunnerCheckControl, ProjectRunnerCheckRelay } from "./execution-host-runner-check.ts";
import type {
  CompanyBindingControl,
  CompanyBindingRelay,
  CompanyFacadeProbeControl,
  CompanyFacadeProbeRelay,
  CompanyRunnerCheckControl,
  CompanyRunnerCheckRelay,
} from "./execution-host-company-binding.ts";
import {
  COMPANY_RUNNER_CHECK_TIMEOUT_MS,
  readCompanyBindingRequest,
  readCompanyFacadeProbeRequest,
  readCompanyRunnerCheckRequest,
} from "./execution-host-company-binding.ts";
import type { ExecutionHostMode } from "./execution-host-hello.ts";
import type { ProjectBindingUpdate } from "./execution-host-project-binding.ts";

import {
  parseWorkspaceIntegrityRequest,
  type WorkspaceIntegrityRequest,
} from "./operational-workspace.ts";
import {
  GIT_OBJECT_ID,
  isWaitHeadRequest,
  type WaitHeadObservationRequest,
} from "./wait-head.ts";
import {
  isOutboundPublication,
  type WorkspacePublicationRequest,
} from "./workspace-publication.ts";
import { isPublicChangePath } from "./workspace-change-preview.ts";
import {
  checkpointPayloadSchema,
  restorePayloadSchema,
} from "./workspace-recovery.ts";
import {
  COMPANY_EXECUTION,
  connectorCapabilities,
  intersectOperations,
  negotiatedExecutionIsolation,
  operationCatalog,
  WORKSPACE_ANSWER_FILES,
  WORKSPACE_GIT_RECOVERY,
  WORKSPACE_PREPARE_BRANCH,
  WORKSPACE_PREPARE_COMPANY,
  WORKSPACE_RETAINED_BRANCH_UPDATE,
  WORKSPACE_RETAINED_DIAGNOSTIC,
  workloadTokens,
  workloadVariants,
} from "./execution-host-profile.ts";
import {
  parseIsolationBinding,
  parseIsolationIntent,
  type IsolationBinding,
  type IsolationIntent,
} from "./execution-isolation.ts";
import {
  PROJECT_RUNNER_CHECK_TIMEOUT_MS,
  readProjectRunnerCheckWorkloadInput,
} from "./execution-host-runner-check.ts";
import { EXECUTION_HOST_KEY_PATTERN } from "./execution-host-address.ts";
import {
  MAX_LOGICAL_OBJECT_BYTES,
  MULTI_WINDOW_ATTEMPT_DEADLINE_MS,
  readObjectDataArguments,
} from "./execution-host-object-transfer.ts";
import { readProjectBindingUpdate } from "./execution-host-project-binding.ts";
import {
  isWorkspaceAssignmentOwner,
  isWorkspaceRetainedRequest,
  WORKSPACE_ANSWER_ALIAS,
  WORKSPACE_MAX_ANSWER_FILES,
  WORKSPACE_MAX_ARTIFACTS,
  WORKSPACE_WORKLOAD_KINDS,
} from "./workspace-prepare.ts";
import {
  controlContext,
  executionHostCommandIdPattern,
  exactRecord,
  executionHostPollReadOperations,
  executionHostReadOperations,
  isRuntimeEventWatermark,
  readCommand,
  readReply,
} from "./execution-host-reads.ts";

type FencedCommandKind =
  | "runtime_object.delete"
  | "runtime_object.reserve"
  | "runtime_object.upload"
  | "session.cancel"
  | "workspace.publication"
  | "workspace.observe_head"
  | "mcp.prepare"
  | "session.create"
  | "session.delete"
  | "session.input"
  | "session.prompt"
  | "session.steer"
  | "session.checkpoint";
type FencedCommandEnvelope<Kind extends FencedCommandKind, Payload> = Readonly<{
  command: Readonly<{ id: string; kind: Kind; issuedAt: string }>;
  fence: Readonly<{
    hostKey: string;
    assignmentId: string;
    assignmentEpoch: number;
    runId: string;
  }>;
  payload: Payload;
}>;

type BoundPayload = Readonly<{ isolationBinding?: IsolationBinding }>;
type StartPromptPayload = BoundPayload & Readonly<{
  stepId: string;
  prompt: string;
  nodeAttemptId?: unknown;
  contentBlocks?: unknown;
  readOnlyTurn?: unknown;
}>;

const RUN_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/u;
const ISO_INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function parseFencedCommand<Kind extends FencedCommandKind>(
  value: unknown,
  kind: Kind,
) {
  const envelope = exactRecord(value, ["command", "fence", "payload"]);
  const command = exactRecord(envelope?.command, ["id", "kind", "issuedAt"]);
  const fence = exactRecord(envelope?.fence, [
    "hostKey",
    "assignmentId",
    "assignmentEpoch",
    "runId",
  ]);
  if (
    command?.kind !== kind ||
    typeof command.id !== "string" ||
    !executionHostCommandIdPattern.test(command.id) ||
    typeof command.issuedAt !== "string" ||
    command.issuedAt.length > 40 ||
    !ISO_INSTANT_PATTERN.test(command.issuedAt) ||
    !Number.isFinite(Date.parse(command.issuedAt)) ||
    !fence ||
    typeof fence.hostKey !== "string" ||
    !EXECUTION_HOST_KEY_PATTERN.test(fence.hostKey) ||
    typeof fence.assignmentId !== "string" ||
    !executionHostCommandIdPattern.test(fence.assignmentId) ||
    typeof fence.assignmentEpoch !== "number" ||
    !Number.isSafeInteger(fence.assignmentEpoch) ||
    fence.assignmentEpoch < 1 ||
    fence.assignmentEpoch > 2_147_483_647 ||
    typeof fence.runId !== "string" ||
    !RUN_ID_PATTERN.test(fence.runId)
  ) {
    throw new Error("Invalid execution-host command envelope");
  }
  return {
    command: { kind, id: command.id, issuedAt: command.issuedAt },
    fence: {
      hostKey: fence.hostKey,
      assignmentId: fence.assignmentId,
      assignmentEpoch: fence.assignmentEpoch,
      runId: fence.runId,
    },
    payload: envelope?.payload,
  };
}

function parseEmptySessionControl<
  Kind extends "session.cancel" | "session.delete",
>(
  value: unknown,
  kind: Kind,
): FencedCommandEnvelope<Kind, Record<string, never>> {
  const envelope = parseFencedCommand(value, kind);
  if (!exactRecord(envelope.payload, []))
    throw new Error("Invalid execution-host teardown payload");
  return { ...envelope, payload: {} };
}

function bindingFields(payload: object): BoundPayload {
  return "isolationBinding" in payload
    ? { isolationBinding: parseIsolationBinding(payload.isolationBinding) }
    : {};
}

function parseCheckpoint(value: unknown): FencedCommandEnvelope<"session.checkpoint", BoundPayload> {
  const envelope = parseFencedCommand(value, "session.checkpoint");
  const payload = exactRecord(envelope.payload, []) ?? exactRecord(envelope.payload, ["isolationBinding"]);
  if (!payload) throw new Error("Invalid execution-host checkpoint payload");
  return { ...envelope, payload: bindingFields(payload) };
}

function parseStartPrompt(
  value: unknown,
): FencedCommandEnvelope<"session.prompt", StartPromptPayload> {
  const envelope = parseFencedCommand(value, "session.prompt");
  const payload = envelope.payload;
  if (
    !payload ||
    typeof payload !== "object" ||
    !("stepId" in payload) ||
    typeof payload.stepId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(payload.stepId) ||
    !("prompt" in payload) ||
    typeof payload.prompt !== "string" ||
    payload.prompt.length > 1_000_000 ||
    Object.keys(payload).some(
      (key) =>
        ![
          "stepId",
          "prompt",
          "nodeAttemptId",
          "contentBlocks",
          "readOnlyTurn",
          "isolationBinding",
        ].includes(key),
    )
  ) {
    throw new Error("Invalid execution-host prompt payload");
  }
  // The existing prompt handler validates content blocks and their authority.
  return {
    ...envelope,
    payload: { ...payload, ...bindingFields(payload), stepId: payload.stepId, prompt: payload.prompt },
  };
}

function assignedIntent(
  raw: unknown,
  kind: "acp_session" | "workspace_command",
  commandId: string,
  fence: FencedCommandEnvelope<"session.create", unknown>["fence"],
  workspaceId: string,
  generation?: number,
): IsolationIntent {
  const intent = parseIsolationIntent(raw);
  const { owner, target } = intent;
  if (
    owner.kind !== kind || owner.commandId !== commandId ||
    owner.assignmentId !== fence.assignmentId || owner.assignmentEpoch !== fence.assignmentEpoch ||
    owner.runId !== fence.runId || target.hostKey !== fence.hostKey ||
    target.workspace?.id !== workspaceId ||
    (generation !== undefined && target.workspace.generation !== generation)
  )
    throw new Error("Execution isolation intent does not match command ownership");
  return intent;
}

function parseSessionCreate(
  value: unknown,
): FencedCommandEnvelope<"session.create", Record<string, unknown>> {
  const envelope = parseFencedCommand(value, "session.create");
  const payload = envelope.payload;
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    !("executionWorkspaceId" in payload) ||
    typeof payload.executionWorkspaceId !== "string" ||
    !/^ws_[0-9a-f]{32}$/u.test(payload.executionWorkspaceId)
  )
    throw new Error("Invalid execution-host session workspace");
  // The workload validates the full payload and resolves the owned workspace.
  // ADR-257 qualifies local-direct sessions only. Relays cannot inherit that proof.
  if ("purpose" in payload) throw new Error("Unsupported relayed session purpose");
  if ("isolationBinding" in payload) throw new Error("Unexpected isolation binding on create");
  if ("isolationIntent" in payload) {
    const isolationIntent = assignedIntent(payload.isolationIntent, "acp_session", envelope.command.id,
      envelope.fence, payload.executionWorkspaceId);
    return { ...envelope, payload: { ...payload, isolationIntent } };
  }
  return { ...envelope, payload: { ...payload } };
}

export type ExecutionHostPermissionInput = BoundPayload & Readonly<{
  kind: "permission";
  action: "select" | "cancel";
  requestId: string;
  optionId?: string;
  reason?: string;
}>;

export function parsePermissionInput(
  value: unknown,
): ExecutionHostPermissionInput {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) =>
        !["kind", "action", "requestId", "optionId", "reason", "isolationBinding"].includes(key),
    ) ||
    !("kind" in value) ||
    value.kind !== "permission" ||
    !("action" in value) ||
    (value.action !== "select" && value.action !== "cancel") ||
    !("requestId" in value) ||
    typeof value.requestId !== "string" ||
    !executionHostCommandIdPattern.test(value.requestId)
  )
    throw new Error("Invalid execution-host permission response");
  const optionId = "optionId" in value ? value.optionId : undefined;
  const reason = "reason" in value ? value.reason : undefined;
  if (
    (optionId !== undefined &&
      (typeof optionId !== "string" || optionId.length === 0)) ||
    (value.action === "select" && optionId === undefined) ||
    (reason !== undefined &&
      (typeof reason !== "string" ||
        reason.length === 0 ||
        reason.length > 256))
  )
    throw new Error(
      "Invalid execution-host permission response option or reason",
    );
  return {
    ...bindingFields(value),
    kind: value.kind,
    action: value.action,
    requestId: value.requestId,
    ...(optionId === undefined ? {} : { optionId }),
    ...(reason === undefined ? {} : { reason }),
  };
}

type CancelPromptControl = Readonly<{
  operation: "cancelPrompt";
  arguments: [
    target: string,
    envelope: FencedCommandEnvelope<"session.cancel", Record<string, never>>,
  ];
}>;
type DeleteSessionControl = Readonly<{
  operation: "deleteSession";
  arguments: [
    target: string,
    envelope: FencedCommandEnvelope<"session.delete", Record<string, never>>,
  ];
}>;
type CheckpointSessionControl = Readonly<{
  operation: "checkpointSession";
  arguments: [target: string, envelope: FencedCommandEnvelope<"session.checkpoint", BoundPayload>];
}>;
type SteerControl = Readonly<{
  operation: "steer";
  arguments: [
    target: string,
    envelope: FencedCommandEnvelope<
      "session.steer",
      ReturnType<typeof parseSteerPayload>
    >,
  ];
}>;

function validSteerBlock(block: unknown): boolean {
  if (!block || typeof block !== "object" || !("type" in block)) return false;
  if (block.type === "text")
    return typeof exactRecord(block, ["type", "text"])?.text === "string";
  const meta = ["name", "mimeType", "description"];
  if (block.type !== "workspace_file_ref" && block.type !== "runtime_object")
    return false;
  const keys =
    block.type === "workspace_file_ref"
      ? ["relativePath", "ordinal"]
      : ["objectId"];
  if (
    Object.keys(block).some((key) => !["type", ...keys, ...meta].includes(key))
  )
    return false;
  for (const [key, value] of Object.entries(block)) {
    if (
      meta.includes(key) &&
      (typeof value !== "string" ||
        value.length > (key === "description" ? 4000 : 255) ||
        (key !== "description" && !value))
    )
      return false;
  }
  if (block.type === "runtime_object")
    return (
      "name" in block &&
      "objectId" in block &&
      typeof block.objectId === "string" &&
      executionHostCommandIdPattern.test(block.objectId)
    );
  return (
    "relativePath" in block &&
    typeof block.relativePath === "string" &&
    normalizeWorkspaceRelativeFilePath(block.relativePath) !== null &&
    "ordinal" in block &&
    typeof block.ordinal === "number" &&
    Number.isInteger(block.ordinal) &&
    block.ordinal >= 0 &&
    block.ordinal < 30
  );
}

export function parseSteerPayload(
  value: unknown,
): BoundPayload & Readonly<{ parentCommandId: string; contentBlocks: readonly unknown[] }> {
  const body = exactRecord(value, ["parentCommandId", "contentBlocks"]) ??
    exactRecord(value, ["parentCommandId", "contentBlocks", "isolationBinding"]);
  if (
    !body ||
    typeof body.parentCommandId !== "string" ||
    !executionHostCommandIdPattern.test(body.parentCommandId) ||
    !Array.isArray(body.contentBlocks) ||
    !body.contentBlocks.length ||
    body.contentBlocks.length > 64 ||
    !body.contentBlocks.every(validSteerBlock)
  )
    throw new Error("Invalid execution-host steering payload");
  return {
    ...bindingFields(body),
    parentCommandId: body.parentCommandId,
    contentBlocks: body.contentBlocks,
  };
}

type StartPromptControl = Readonly<{
  operation: "startPrompt";
  arguments: [
    target: string,
    envelope: FencedCommandEnvelope<"session.prompt", StartPromptPayload>,
  ];
}>;
type CreateSessionControl = Readonly<{
  operation: "createSession";
  arguments: [
    envelope: FencedCommandEnvelope<"session.create", Record<string, unknown>>,
  ];
}>;
type DeliverInputControl = Readonly<{
  operation: "deliverInput";
  arguments: [
    target: string,
    envelope: FencedCommandEnvelope<
      "session.input",
      ExecutionHostPermissionInput
    >,
  ];
}>;
type PrepareWorkspaceControl = Readonly<{
  operation: "sendWorkspacePreparation";
  arguments: [
    request: {
      workspaceProtocol: 1;
      command: { id: string; kind: "workspace.prepare"; issuedAt: string };
      owner: WorkspaceAssignmentOwner;
      payload: Record<string, unknown>;
    },
  ];
}>;

type StopPreparationControl = Readonly<{
  operation: "stopWorkspacePreparation";
  arguments: [null, PrepareWorkspaceControl["arguments"][0]] | [string, WorkspaceMaterializeRequest];
}>;
type MaterializeWorkspaceControl = Readonly<{
  operation: "sendWorkspaceMaterialization";
  arguments: [handle: string, request: WorkspaceMaterializeRequest];
}>;
type RunWorkspaceControl = Readonly<{
  operation: "sendWorkspaceWorkload";
  arguments: [handle: string, request: WorkspaceWorkloadRequest];
}>;
type RetainedWorkspaceControl = Readonly<{
  operation: "sendRetainedWorkspaceCommand";
  arguments: [request: WorkspaceRetainedRequest];
}>;
type IntegrityWorkspaceControl = Readonly<{
  operation: "sendWorkspaceIntegrityCommand";
  arguments: [handle: string, request: WorkspaceIntegrityRequest];
}>;
type GitWorkspaceControl = Readonly<{
  operation: "sendWorkspaceGitCommand";
  arguments: [handle: string, request: WorkspaceCheckpointRequest | WorkspaceRestoreRequest];
}>;
type CancelWorkspaceControl = Readonly<{
  operation: "cancelWorkspaceWorkload";
  arguments: [
    handle: string,
    targetCommandId: string,
    request: WorkspaceCancelWorkloadRequest,
  ];
}>;

type ReserveRuntimeObjectControl = Readonly<{
  operation: "reserveRuntimeObject";
  arguments: [
    FencedCommandEnvelope<"runtime_object.reserve", Record<string, unknown>>,
  ];
}>;
type DeleteRuntimeObjectControl = Readonly<{
  operation: "deleteRuntimeObject";
  arguments: [
    objectId: string,
    envelope: FencedCommandEnvelope<
      "runtime_object.delete",
      { generation: number }
    >,
  ];
}>;
export type CommandRetirementProof = Readonly<{
  expectedRequestSha256: string | null;
  expectedPhase: "completed" | "rejected";
  assignmentEpoch: number;
}>;

type RetireCommandControl = Readonly<{
  operation: "retireCommand";
  arguments: [commandId: string, proof: CommandRetirementProof];
}>;
export type UploadRuntimeObjectControl = Readonly<{
  operation: "uploadRuntimeObject";
  arguments: [
    FencedCommandEnvelope<
      "runtime_object.upload",
      {
        objectId: string;
        generation: number;
        sizeBytes: number;
        sha256: string;
      }
    >,
  ];
}>;

function parseWorkspaceCommand<
  Kind extends
    | "workspace.prepare"
    | "workspace.materialize"
    | "workspace.run"
    | "workspace.checkpoint"
    | "workspace.restore"
    | "workspace.cancel",
>(input: unknown, kind: Kind) {
  const request = exactRecord(input, [
    "workspaceProtocol",
    "command",
    "owner",
    "payload",
  ]);
  const command = exactRecord(request?.command, ["id", "kind", "issuedAt"]);
  const payload = request?.payload;
  if (
    request?.workspaceProtocol !== 1 ||
    !isWorkspaceAssignmentOwner(request.owner) ||
    command?.kind !== kind ||
    typeof command.id !== "string" ||
    !executionHostCommandIdPattern.test(command.id) ||
    typeof command.issuedAt !== "string" ||
    command.issuedAt.length > 35 ||
    !ISO_INSTANT_PATTERN.test(command.issuedAt) ||
    !Number.isFinite(Date.parse(command.issuedAt)) ||
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  )
    throw new Error("Invalid execution-host workspace command");
  return {
    workspaceProtocol: 1 as const,
    command: { id: command.id, kind, issuedAt: command.issuedAt },
    owner: request.owner,
    payload: { ...(payload as Record<string, unknown>) },
  };
}

function parseMaterialization(input: unknown): WorkspaceMaterializeRequest {
  const request = parseWorkspaceCommand(input, "workspace.materialize");
  const payload = exactRecord(request.payload, [
    "generation",
    "manifestDigest",
    "objects",
  ]);
  if (
    typeof payload?.generation !== "number" ||
    !Number.isSafeInteger(payload.generation) ||
    payload.generation < 1 ||
    typeof payload.manifestDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(payload.manifestDigest) ||
    !Array.isArray(payload.objects) ||
    payload.objects.length < 1 ||
    payload.objects.length > 256
  )
    throw new Error("Invalid execution-host workspace input manifest");
  const objects: WorkspaceInputObject[] = payload.objects.map(
    readWorkspaceInputObject,
  );
  return {
    ...request,
    payload: {
      generation: payload.generation,
      manifestDigest: payload.manifestDigest,
      objects,
    },
  };
}

function readWorkspaceInputObject(value: unknown): WorkspaceInputObject {
  const object = exactRecord(value, ["objectId", "sha256"]);
  if (
    typeof object?.objectId !== "string" ||
    !executionHostCommandIdPattern.test(object.objectId) ||
    typeof object.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(object.sha256)
  )
    throw new Error("Invalid execution-host workspace input object");
  return { objectId: object.objectId, sha256: object.sha256 };
}

function readWorkspaceAnswers(value: unknown, workload: string): WorkspaceAnswerFile[] {
  if ((workload !== "cli" && workload !== "check") || !Array.isArray(value) ||
      !value.length || value.length > WORKSPACE_MAX_ANSWER_FILES)
    throw new Error("Invalid execution-host workspace answer files");
  const aliases = new Set<string>();
  return value.map((item: unknown) => {
    const file = exactRecord(item, ["alias", "objectId", "sha256"]);
    if (typeof file?.alias !== "string" || !WORKSPACE_ANSWER_ALIAS.test(file.alias) || aliases.has(file.alias))
      throw new Error("Invalid execution-host workspace answer alias");
    aliases.add(file.alias);
    const object = readWorkspaceInputObject({ objectId: file.objectId, sha256: file.sha256 });
    return { ...object, alias: file.alias };
  });
}

/** The direct route and enrolled transports must retain the same frozen intent and digest. */
export function parseWorkspaceWorkloadControlRequest(input: unknown, handle: string): WorkspaceWorkloadRequest {
  if (!/^ws_[0-9a-f]{32}$/u.test(handle))
    throw new Error("Invalid execution-host workspace workload handle");
  const request = parseWorkspaceCommand(input, "workspace.run");
  const payload = request.payload;
  const workload = WORKSPACE_WORKLOAD_KINDS.find(
    (name) => name === payload.workload,
  );
  if (
    Object.keys(payload).some(
      (key) =>
        ![
          "generation",
          "workload",
          "declarationId",
          "inputGeneration",
          "inputDigest",
          "templateContext",
          "artifactKeys",
          "answerFiles",
          "isolationIntent",
        ].includes(key),
    ) ||
    typeof payload.generation !== "number" ||
    !Number.isSafeInteger(payload.generation) ||
    payload.generation < 1 ||
    typeof payload.inputGeneration !== "number" ||
    !Number.isSafeInteger(payload.inputGeneration) ||
    payload.inputGeneration < 1 ||
    typeof payload.declarationId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(payload.declarationId) ||
    typeof payload.inputDigest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(payload.inputDigest) ||
    (payload.artifactKeys !== undefined && (
      !Array.isArray(payload.artifactKeys) || payload.artifactKeys.length < 1 ||
      payload.artifactKeys.length > WORKSPACE_MAX_ARTIFACTS ||
      payload.artifactKeys.some((key) => typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key)) ||
      new Set(payload.artifactKeys).size !== payload.artifactKeys.length ||
      (workload !== "cli" && workload !== "check")
    )) ||
    !workload
  )
    throw new Error("Invalid execution-host workspace workload");
  const templateContext =
    payload.templateContext === undefined
      ? undefined
      : readWorkspaceInputObject(payload.templateContext);
  return {
    ...request,
    payload: {
      generation: payload.generation,
      inputGeneration: payload.inputGeneration,
      declarationId: payload.declarationId,
      inputDigest: payload.inputDigest,
      workload,
      ...("isolationIntent" in payload ? { isolationIntent: assignedIntent(
        payload.isolationIntent, "workspace_command", request.command.id,
        request.owner, handle, payload.generation,
      ) } : {}),
      ...(templateContext ? { templateContext } : {}),
      ...(payload.artifactKeys ? { artifactKeys: payload.artifactKeys } : {}),
      ...(payload.answerFiles !== undefined ? { answerFiles: readWorkspaceAnswers(payload.answerFiles, workload) } : {}),
    },
  };
}

function readWorkspaceGitCommand(value: unknown): WorkspaceCheckpointRequest | WorkspaceRestoreRequest {
  const kind = (value as { command?: { kind?: unknown } } | null)?.command?.kind;
  if (kind === "workspace.checkpoint") {
    const request = parseWorkspaceCommand(value, kind);
    return {
      ...request,
      payload: checkpointPayloadSchema.parse(request.payload),
    };
  }
  if (kind !== "workspace.restore") throw new Error("Invalid execution-host Git operation");
  const request = parseWorkspaceCommand(value, kind);
  return { ...request, payload: restorePayloadSchema.parse(request.payload) };
}

function readWorkspaceCancellation(
  value: unknown,
): WorkspaceCancelWorkloadRequest {
  const request = parseWorkspaceCommand(value, "workspace.cancel");
  const payload = exactRecord(request.payload, ["generation"]);
  if (
    typeof payload?.generation !== "number" ||
    !Number.isSafeInteger(payload.generation) ||
    payload.generation < 1
  )
    throw new Error("Invalid execution-host workspace cancellation generation");
  return { ...request, payload: { generation: payload.generation } };
}

export const executionHostLedgerOperations = [
  "cancelPrompt",
  "checkpointSession",
  "steer",
  "workspacePublication",
  "observeWaitWorkspaceHead",
  "prepareMcp",
  "createSession",
  "deleteSession",
  "deliverInput",
  "startPrompt",
  "sendWorkspacePreparation",
  "stopWorkspacePreparation",
  "sendWorkspaceMaterialization",
  "sendWorkspaceWorkload",
  "sendRetainedWorkspaceCommand",
  "sendWorkspaceIntegrityCommand",
  "sendWorkspaceGitCommand",
  "cancelWorkspaceWorkload",
  "reserveRuntimeObject",
  "uploadRuntimeObject",
  "deleteRuntimeObject",
  "retireCommand",
] as const;
export type ExecutionHostLedgerOperation =
  (typeof executionHostLedgerOperations)[number];
type RuntimeEventAckControl = Readonly<{
  operation: "acknowledgeRuntimeEvents";
  arguments: [watermark: { streamId: string; throughSequence: string }];
}>;
export type ExecutionHostBindingControl = Readonly<{
  operation: "applyProjectBinding";
  arguments: [update: ProjectBindingUpdate];
}>;
export type ExecutionHostBindingRelay = Readonly<{
  operation: "applyProjectBinding";
  arguments: [projectId: string, revision: string];
}>;
export type WorkspaceCaptureControl = Readonly<{
  operation: "captureWorkspaceAttachment";
  arguments: [handle: string, input: WorkspaceAttachmentCapture];
}>;
export type WorkspaceCaptureRelay = Readonly<{
  operation: "captureWorkspaceAttachment";
  arguments: [commandId: string];
}>;
export type WorkspaceOutputVerificationControl = Readonly<{
  operation: "verifyWorkspaceOutputs";
  arguments: [handle: string, input: WorkspaceOutputVerificationRequest];
}>;
export type WorkspaceOutputVerificationRelay = Readonly<{
  operation: "verifyWorkspaceOutputs";
  arguments: [commandId: string];
}>;
export type ExecutionHostControl =
  | WorkspaceCaptureControl
  | WorkspaceOutputVerificationControl
  | ProjectControl
  | ProjectRunnerCheckControl
  | CompanyBindingControl
  | CompanyFacadeProbeControl
  | CompanyRunnerCheckControl
  | ExecutionHostRead
  | ExecutionHostBindingControl
  | CancelPromptControl
  | SteerControl
  | CheckpointSessionControl
  | Readonly<{
      operation: "workspacePublication";
      arguments: [
        string,
        FencedCommandEnvelope<
          "workspace.publication",
          WorkspacePublicationRequest
        >,
      ];
    }>
  | Readonly<{
      operation: "observeWaitWorkspaceHead";
      arguments: [
        string,
        FencedCommandEnvelope<
          "workspace.observe_head",
          WaitHeadObservationRequest
        >,
      ];
    }>
  | Readonly<{
      operation: "prepareMcp";
      arguments: [FencedCommandEnvelope<"mcp.prepare", McpPreparationRequest>];
    }>
  | CreateSessionControl
  | DeleteSessionControl
  | DeliverInputControl
  | PrepareWorkspaceControl
  | StopPreparationControl
  | MaterializeWorkspaceControl
  | RunWorkspaceControl
  | RetainedWorkspaceControl
  | IntegrityWorkspaceControl
  | GitWorkspaceControl
  | CancelWorkspaceControl
  | ReserveRuntimeObjectControl
  | DeleteRuntimeObjectControl
  | RetireCommandControl
  | UploadRuntimeObjectControl
  | StartPromptControl
  | ObjectDataCommand
  | RuntimeEventAckControl;
export type ExecutionHostLedgerRelay = Readonly<{
  operation: ExecutionHostLedgerOperation;
  arguments: [commandId: string];
}>;
export type ExecutionHostEventControl = Extract<
  ExecutionHostControl,
  { operation: "streamRuntimeEvents" | "acknowledgeRuntimeEvents" }
>;
export type ExecutionHostEventAckRelay = RuntimeEventAckControl & {
  claimOwner: string;
};
export type ExecutionHostRelayOperation =
  | WorkspaceCaptureRelay
  | WorkspaceOutputVerificationRelay
  | ProjectOperationRelay
  | ProjectRunnerCheckRelay
  | CompanyBindingRelay
  | CompanyFacadeProbeRelay
  | CompanyRunnerCheckRelay
  | ExecutionHostRead
  | ExecutionHostBindingRelay
  | ExecutionHostLedgerRelay
  | ExecutionHostEventAckRelay
  | HttpsObjectReadRelay
  | HttpsObjectUploadRelay
  | HttpsMultiWindowUploadRelay;
export type ExecutionHostControlCommand = Readonly<{
  kind: "command";
  sessionId: string;
  generation: string;
  correlationId: string;
  payload: ExecutionHostControl;
}>;
export type ExecutionHostControlReply = Readonly<{
  kind: "reply";
  sessionId: string;
  generation: string;
  correlationId: string;
  payload: {
    operation: ExecutionHostControl["operation"];
    result: ExecutionHostReadResult;
  };
}>;

export const executionHostWssOperations = [
  ...executionHostReadOperations,
  ...executionHostLedgerOperations,
  "acknowledgeRuntimeEvents",
  "openRuntimeObjectContent",
  "applyProjectBinding",
  ...projectOperationNames,
  "checkProjectRunner",
  "applyCompanyBinding",
  "probeCompanyFacade",
  "checkCompanyRunner",
  "captureWorkspaceAttachment",
  "verifyWorkspaceOutputs",
] as const;
export const EXECUTION_HOST_CONTROL_PROTOCOL = "maister.execution-host.v1";

export const HTTPS_POLL_LEDGER_CAPABILITY = connectorCapabilities.ledger;

export const PROTECTED_WORKSPACE_INPUTS = workloadVariants.sendWorkspaceMaterialization.token;

export const requiredProjectRunOperations = [
  "health",
  "capabilities",
  "diagnostics",
  "sendWorkspacePreparation",
  "sendWorkspaceMaterialization",
  "sendWorkspaceWorkload",
  "cancelWorkspaceWorkload",
  "getWorkspaceCommandReceipt",
  "getWorkspaceStatus",
  "getWorkspaceDiff",
  "getWorkspaceLog",
  "createSession",
  "startPrompt",
  "deliverInput",
  "cancelPrompt",
  "getCommandReceipt",
  "deleteSession",
  "listSessionsForRun",
  "retireCommand",
  "reserveRuntimeObject",
  "uploadRuntimeObject",
  "deleteRuntimeObject",
  "openRuntimeObjectContent",
  "streamRuntimeEvents",
  "acknowledgeRuntimeEvents",
  "applyProjectBinding",
  "resolveWorkspaceRevision",
  "listWorkspaceSourceRefs",
  "probeProjectFacade",
] as const satisfies readonly (typeof executionHostWssOperations)[number][];

export type ProjectRunOperation = (typeof requiredProjectRunOperations)[number];

export function missingProjectRunOperations(
  effectiveOperations: readonly string[],
): ProjectRunOperation[] {
  const effective = new Set(effectiveOperations);
  return requiredProjectRunOperations.filter(
    (operation) => !effective.has(operation),
  );
}
export const HTTPS_POLL_EVENTS_CAPABILITY = connectorCapabilities.events;

export const executionHostPollControlOperations = [
  ...executionHostReadOperations.filter(
    (operation) => operation !== "streamRuntimeEvents",
  ),
  ...executionHostLedgerOperations.filter(
    (operation) => operation !== "uploadRuntimeObject",
  ),
  "applyProjectBinding",
  ...projectOperationNames,
  "checkProjectRunner",
  "applyCompanyBinding",
  "probeCompanyFacade",
  "checkCompanyRunner",
  "captureWorkspaceAttachment",
  "verifyWorkspaceOutputs",
] as const;

/** The same mode ceiling applies at offer, activation and connector reply verification. */
export function effectiveExecutionHostOperations(
  mode: ExecutionHostMode,
  advertised: readonly string[],
): string[] {
  const poll = connectorCapabilities;
  const methods = mode === "wss"
    ? executionHostWssOperations
    : advertised.includes(poll.ledger)
      ? [
          ...executionHostPollControlOperations,
          ...(advertised.includes(poll.events) ? ["streamRuntimeEvents", "acknowledgeRuntimeEvents"] : []),
          ...(advertised.includes(poll.read) ? ["openRuntimeObjectContent"] : []),
          ...(advertised.includes(poll.upload) ? ["uploadRuntimeObject"] : []),
        ]
      : executionHostPollReadOperations;

  const effective = intersectOperations([...methods, poll.slots, ...workloadTokens], advertised);
  if (advertised.includes(poll.commandOutcome) &&
      executionHostLedgerOperations.some((operation) => effective.includes(operation)))
    effective.push(poll.commandOutcome);
  return effective;
}

export function permitsExecutionHostControl(
  effective: readonly string[],
  request: ExecutionHostControl,
): boolean {
  if (!effective.includes(request.operation)) return false;
  if (request.operation === "createSession" && "isolationIntent" in request.arguments[0].payload)
    return negotiatedExecutionIsolation(effective);
  if ((request.operation === "startPrompt" || request.operation === "deliverInput" ||
      request.operation === "steer" || request.operation === "checkpointSession") &&
      "isolationBinding" in request.arguments[1].payload && !negotiatedExecutionIsolation(effective))
    return false;
  if (request.operation === "sendWorkspacePreparation") {
    const payload = request.arguments[0].payload;
    if (
      "branch" in payload &&
      payload.branch !== undefined &&
      !effective.includes(WORKSPACE_PREPARE_BRANCH)
    )
      return false;
    if ("companyId" in payload && payload.companyId !== undefined) {
      return (
        payload.mode === "emptyDirectory" &&
        effective.includes(WORKSPACE_PREPARE_COMPANY) &&
        effective.includes(COMPANY_EXECUTION)
      );
    }
    return true;
  }
  if (request.operation === "sendWorkspaceWorkload") {
    if ("isolationIntent" in request.arguments[1].payload && !negotiatedExecutionIsolation(effective))
      return false;
    const { artifactKeys, answerFiles } = request.arguments[1].payload;
    return (!artifactKeys || effective.includes(workloadVariants.sendWorkspaceWorkload.token)) &&
      (!answerFiles || effective.includes(WORKSPACE_ANSWER_FILES));
  }
  if (request.operation === "sendRetainedWorkspaceCommand") {
    if (!effective.includes(workloadVariants.sendRetainedWorkspaceCommand.token))
      return false;
    const command = request.arguments[0];
    if (
      (command.command.kind === "workspace.preserve" ||
        command.command.kind === "workspace.release") &&
      "disposition" in command.payload &&
      command.payload.disposition === "diagnostic_archive"
    )
      return effective.includes(WORKSPACE_RETAINED_DIAGNOSTIC);
    if (
      command.command.kind === "workspace.publish" &&
      "updateExisting" in command.payload &&
      command.payload.updateExisting !== undefined
    )
      return effective.includes(WORKSPACE_RETAINED_BRANCH_UPDATE);
    return true;
  }
  if (
    request.operation === "captureWorkspaceAttachment" &&
    request.arguments[1].retained
  )
    return effective.includes(
      workloadVariants.sendRetainedWorkspaceCommand.token,
    );
  if (request.operation === "sendWorkspaceIntegrityCommand")
    return effective.includes(
      workloadVariants.sendWorkspaceIntegrityCommand.token,
    );
  if (
    request.operation === "steer" ||
    request.operation === "workspacePublication" ||
    request.operation === "observeWaitWorkspaceHead" ||
    request.operation === "verifyWorkspaceOutputs"
  )
    return effective.includes(workloadVariants[request.operation].token);
  if (request.operation === "prepareMcp")
    return effective.includes(workloadVariants.prepareMcp.token);
  if (request.operation === "sendWorkspaceGitCommand")
    return (
      effective.includes(workloadVariants.sendWorkspaceGitCommand.token) &&
      (!request.arguments[1].payload.recovery ||
        effective.includes(WORKSPACE_GIT_RECOVERY))
    );
  if (request.operation === "resolveProjectModels")
    return (
      effective.includes("transferProjectWindow") &&
      effective.includes(workloadVariants.transferProjectWindow.token)
    );
  if (isRepositoryMethod(request.operation))
    return effective.includes(workloadVariants.transferProjectWindow.token) && effective.includes("transferProjectWindow");
  if (request.operation === "transferProjectWindow") return effective.includes(workloadVariants.transferProjectWindow.token);
  if (request.operation === "inspectRegistrationSource")
    return (
      effective.includes(workloadVariants.inspectRegistrationSource.token) &&
      effective.includes(connectorCapabilities.slots)
    );
  if (request.operation === "probeProjectMcp")
    return (!request.arguments[0].isolationIntent || negotiatedExecutionIsolation(effective)) &&
      effective.includes(connectorCapabilities.slots);
  if (request.operation === "runProjectSetup")
    return (!request.arguments[0].isolationIntent || negotiatedExecutionIsolation(effective)) &&
      effective.includes(workloadVariants.runProjectSetup.token) && effective.includes(connectorCapabilities.slots);
  if (request.operation === "settleProjectOperation")
    return !request.arguments[0].setupRequest?.isolationIntent || negotiatedExecutionIsolation(effective);
  if (request.operation === "manageProjectRemotes" || request.operation === "disposeProjectCheckout" || request.operation === "persistProjectConfig" || request.operation === "pushProjectConfig")
    return effective.includes(workloadVariants.manageProjectRemotes.token) && effective.includes(connectorCapabilities.slots);
  if (request.operation === "checkProjectRunner")
    return effective.includes(workloadVariants.checkProjectRunner.token);
  if (
    request.operation === "applyCompanyBinding" ||
    request.operation === "probeCompanyFacade" ||
    request.operation === "checkCompanyRunner"
  )
    return effective.includes(COMPANY_EXECUTION);
  if (request.operation === "probeProjectFacade" && request.arguments[1] !== undefined)
    return effective.includes(workloadVariants.probeProjectFacade.token);
  return true;
}

const CONTROL_TIMEOUT_OVERRIDES: Partial<
  Record<ExecutionHostControl["operation"], number>
> = {
  checkProjectRunner: PROJECT_RUNNER_CHECK_TIMEOUT_MS,
  checkCompanyRunner: COMPANY_RUNNER_CHECK_TIMEOUT_MS,
  probeCompanyFacade: 15_000,
  applyCompanyBinding: 15_000,
  diagnostics: 15_000,
  probeProjectFacade: 15_000,
  applyProjectBinding: 5_000,
  resolveWorkspaceRevision: 75_000,
  deleteRuntimeObject: 30_000,
  reserveRuntimeObject: 10_000,
  retireCommand: 10_000,
  cancelWorkspaceWorkload: 10_000,
};

export function executionHostControlTimeoutMs(
  operation: ExecutionHostControl["operation"],
  options?: { multiWindowV2?: boolean },
): number {
  if (operation === "uploadRuntimeObject")
    return options?.multiWindowV2 ? MULTI_WINDOW_ATTEMPT_DEADLINE_MS : 20_000;
  const override = CONTROL_TIMEOUT_OVERRIDES[operation];
  if (override !== undefined) return override;
  if (operation in operationCatalog) {
    const deadline =
      operationCatalog[operation as keyof typeof operationCatalog].deadlineMs;
    if (typeof deadline === "number") return deadline;
  }
  return 5_000;
}

function readRetainedCaptureClaim(value: unknown): NonNullable<WorkspaceAttachmentCapture["retained"]> {
  const claim = exactRecord(value, ["claimId", "fence", "storeId", "expiresAt"]);
  if (!claim || typeof claim.claimId !== "string" || !executionHostCommandIdPattern.test(claim.claimId) ||
      typeof claim.fence !== "number" || !Number.isSafeInteger(claim.fence) || claim.fence < 1 ||
      typeof claim.storeId !== "string" || !executionHostCommandIdPattern.test(claim.storeId) ||
      typeof claim.expiresAt !== "string" || !Number.isFinite(Date.parse(claim.expiresAt)) ||
      new Date(claim.expiresAt).toISOString() !== claim.expiresAt)
    throw new Error("Invalid retained workspace capture claim");
  return { claimId: claim.claimId, fence: claim.fence, storeId: claim.storeId, expiresAt: claim.expiresAt };
}

function captureArguments(value: unknown): WorkspaceCaptureControl["arguments"] {
  if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string" || !/^ws_[a-f0-9]{32}$/u.test(value[0]))
    throw new Error("Invalid workspace capture handle");
  const keys = ["commandId", "runId", "assignmentId", "assignmentEpoch", "payload"];
  const input = exactRecord(value[1], keys) ?? exactRecord(value[1], [...keys, "retained"])
    ?? exactRecord(value[1], [...keys, "retained", "receiptOnly"]);
  if (input && "receiptOnly" in input && input.receiptOnly !== true)
    throw new Error("Invalid capture receipt query");
  const retained = input && "retained" in input ? readRetainedCaptureClaim(input.retained) : undefined;
  const fields = ["intentKey", "workspaceGeneration", "base", "witness", "path", "side"];
  const payload = exactRecord(input?.payload, fields) ?? exactRecord(input?.payload, [...fields, "declaredOutput"]);
  if (!input || !payload || (retained && "declaredOutput" in payload) ||
      typeof input.commandId !== "string" || !executionHostCommandIdPattern.test(input.commandId) ||
      typeof input.runId !== "string" || !RUN_ID_PATTERN.test(input.runId) ||
      typeof input.assignmentId !== "string" || !executionHostCommandIdPattern.test(input.assignmentId) ||
      typeof input.assignmentEpoch !== "number" || !Number.isInteger(input.assignmentEpoch) ||
      input.assignmentEpoch < 1 || input.assignmentEpoch > 2_147_483_647 ||
      typeof payload.intentKey !== "string" || !payload.intentKey || payload.intentKey.length > 256 ||
      typeof payload.workspaceGeneration !== "number" || !Number.isSafeInteger(payload.workspaceGeneration) ||
      payload.workspaceGeneration < 1 || typeof payload.base !== "string" || !GIT_OBJECT_ID.test(payload.base) ||
      typeof payload.witness !== "string" || !/^[a-f0-9]{64}$/u.test(payload.witness) ||
      typeof payload.path !== "string" || !isPublicChangePath(payload.path) ||
      (payload.side !== "base" && payload.side !== "worktree" && payload.side !== "index") ||
      ("declaredOutput" in payload && (payload.declaredOutput !== true || payload.side !== "worktree")))
    throw new Error("Invalid workspace capture request");
  return [value[0], {
    ...(retained && { retained }),
    ...(input.receiptOnly === true && { receiptOnly: true as const }),
    commandId: input.commandId, runId: input.runId, assignmentId: input.assignmentId, assignmentEpoch: input.assignmentEpoch,
    payload: { base: payload.base, workspaceGeneration: payload.workspaceGeneration, intentKey: payload.intentKey,
      path: payload.path, witness: payload.witness, side: payload.side, ...(payload.declaredOutput ? { declaredOutput: true } : {}) },
  }];
}

export function readWssCommand(value: unknown): ExecutionHostControlCommand {
  const { payload: body, ...context } = controlContext(value, "command");
  const payload = exactRecord(body, ["operation", "arguments"]);
  if (payload?.operation === "captureWorkspaceAttachment")
    return { ...context, kind: "command", payload: {
      operation: payload.operation, arguments: captureArguments(payload.arguments),
    } };
  if (payload?.operation === "verifyWorkspaceOutputs")
    return { ...context, kind: "command", payload: {
      operation: payload.operation,
      arguments: readWorkspaceOutputVerificationArguments(payload.arguments),
    } };
  if (payload?.operation === "checkProjectRunner") {
    if (!Array.isArray(payload.arguments) || payload.arguments.length !== 1)
      throw new Error("Invalid project runner check arguments");
    const request = readProjectRunnerCheckWorkloadInput(payload.arguments[0]);
    if (!request) throw new Error("Invalid project runner check profile");
    return { ...context, kind: "command", payload: {
      operation: "checkProjectRunner",
      arguments: [request],
    } };
  }
  const projectMethod = projectOperationNames.find((method) => method === payload?.operation);
  if (projectMethod) {
    if (!Array.isArray(payload?.arguments) || payload.arguments.length !== 1)
      throw new Error("Invalid project control");
    const value = payload.arguments[0];
    if (projectMethod === "transferProjectWindow") {
      const window = readTransferWindow(value);
      if (
        window.sessionId !== context.sessionId ||
        window.generation !== context.generation ||
        window.correlationId !== context.correlationId
      )
        throw new Error("Project window outside active command scope");
      return {
        ...context,
        kind: "command",
        payload: { operation: projectMethod, arguments: [window] },
      };
    }
    if (projectMethod === "inspectRegistrationSource")
      return { ...context, kind: "command", payload: { operation: projectMethod, arguments: [readDiscovery(value)] } };
    if (projectMethod === "observeProjectChecks")
      return {
        ...context,
        kind: "command",
        payload: {
          operation: projectMethod,
          arguments: [readProjectChecks(value)],
        },
      };
    if (projectMethod === "probeProjectMcp")
      return {
        ...context,
        kind: "command",
        payload: {
          operation: projectMethod,
          arguments: [readProjectMcpProbe(value)],
        },
      };
    if (projectMethod === "runProjectSetup")
      return { ...context, kind:"command", payload:{ operation:projectMethod,arguments:[readProjectSetupRequest(value)] } };
    if (projectMethod === "persistProjectConfig")
      return { ...context, kind:"command", payload:{ operation:projectMethod,arguments:[readConfigCommit(value)] } };
    if (projectMethod === "pushProjectConfig")
      return { ...context, kind:"command", payload:{ operation:projectMethod,arguments:[readConfigPush(value)] } };
    if (projectMethod === "settleProjectOperation")
      return { ...context, kind: "command", payload: { operation: projectMethod, arguments: [readProjectSettlement(value)] } };
    if (projectMethod === "disposeProjectCheckout")
      return { ...context, kind: "command", payload: { operation: projectMethod, arguments: [readProjectDisposal(value)] } };
    const request: ProjectControl =
      projectMethod === "manageProjectRemotes"
        ? { operation: projectMethod, arguments: [readProjectMutation(value)] }
        : projectMethod === "getProjectOperationReceipt"
          ? { operation: projectMethod, arguments: [readProjectLookup(value)] }
          : { operation: projectMethod, arguments: [readProjectRetirement(value)] };
    return { ...context, kind: "command", payload: request };
  }
  if (payload?.operation === "applyProjectBinding") {
    if (!Array.isArray(payload.arguments) || payload.arguments.length !== 1)
      throw new Error("Invalid execution-host project binding arguments");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: "applyProjectBinding",
        arguments: [readProjectBindingUpdate(payload.arguments[0])],
      },
    };
  }
  if (payload?.operation === "applyCompanyBinding") {
    if (!Array.isArray(payload.arguments) || payload.arguments.length !== 1)
      throw new Error("Invalid execution-host company binding arguments");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: "applyCompanyBinding",
        arguments: [readCompanyBindingRequest(payload.arguments[0])],
      },
    };
  }
  if (payload?.operation === "probeCompanyFacade") {
    if (!Array.isArray(payload.arguments) || payload.arguments.length !== 1)
      throw new Error("Invalid execution-host company facade probe arguments");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: "probeCompanyFacade",
        arguments: [readCompanyFacadeProbeRequest(payload.arguments[0])],
      },
    };
  }
  if (payload?.operation === "checkCompanyRunner") {
    if (!Array.isArray(payload.arguments) || payload.arguments.length !== 1)
      throw new Error("Invalid execution-host company runner check arguments");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: "checkCompanyRunner",
        arguments: [readCompanyRunnerCheckRequest(payload.arguments[0])],
      },
    };
  }
  if (payload?.operation === "sendRetainedWorkspaceCommand") {
    const args = payload.arguments;
    if (!Array.isArray(args) || args.length !== 1 || !isWorkspaceRetainedRequest(args[0]))
      throw new Error("Invalid retained workspace operation");
    return { ...context, kind: "command", payload: { operation: payload.operation, arguments: [args[0]] } };
  }
  if (payload?.operation === "sendWorkspaceIntegrityCommand") {
    const args = payload.arguments;
    if (
      !Array.isArray(args) ||
      args.length !== 2 ||
      typeof args[0] !== "string" ||
      !/^ws_[0-9a-f]{32}$/u.test(args[0])
    )
      throw new Error("Invalid workspace integrity command arguments");
    const parsed = parseWorkspaceIntegrityRequest(args[1]);
    if (parsed.owner.kind === "retained" && parsed.owner.workspaceHandle !== args[0])
      throw new Error("Retained workspace integrity owner handle mismatch");
    return {
      ...context,
      kind: "command",
      payload: { operation: payload.operation, arguments: [args[0], parsed] },
    };
  }
  if (payload?.operation === "sendWorkspaceGitCommand") {
    const args = payload.arguments;
    if (!Array.isArray(args) || args.length !== 2 || typeof args[0] !== "string" || !/^ws_[0-9a-f]{32}$/u.test(args[0]))
      throw new Error("Invalid execution-host Git arguments");
    return { ...context, kind: "command", payload: {
      operation: payload.operation, arguments: [args[0], readWorkspaceGitCommand(args[1])],
    } };
  }
  if (payload?.operation === "sendWorkspaceWorkload") {
    const args = payload.arguments;
    if (
      !Array.isArray(args) ||
      args.length !== 2 ||
      typeof args[0] !== "string"
    )
      throw new Error("Invalid execution-host workspace workload arguments");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: [args[0], parseWorkspaceWorkloadControlRequest(args[1], args[0])],
      },
    };
  }
  if (payload?.operation === "cancelWorkspaceWorkload") {
    const args = payload.arguments;
    if (
      !Array.isArray(args) ||
      args.length !== 3 ||
      typeof args[0] !== "string" ||
      !/^ws_[0-9a-f]{32}$/u.test(args[0]) ||
      typeof args[1] !== "string" ||
      !executionHostCommandIdPattern.test(args[1])
    )
      throw new Error(
        "Invalid execution-host workspace cancellation arguments",
      );
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: [args[0], args[1], readWorkspaceCancellation(args[2])],
      },
    };
  }
  if (payload?.operation === "deleteRuntimeObject") {
    const args = payload.arguments;
    if (
      !Array.isArray(args) ||
      args.length !== 2 ||
      typeof args[0] !== "string" ||
      !executionHostCommandIdPattern.test(args[0])
    )
      throw new Error(
        "Invalid execution-host runtime object deletion arguments",
      );
    const envelope = parseFencedCommand(args[1], "runtime_object.delete");
    const deletion = exactRecord(envelope.payload, ["generation"]);
    if (
      typeof deletion?.generation !== "number" ||
      !Number.isSafeInteger(deletion.generation) ||
      deletion.generation < 1
    )
      throw new Error(
        "Invalid execution-host runtime object deletion generation",
      );
    return {
      ...context,
      kind: "command",
      payload: {
        operation: "deleteRuntimeObject",
        arguments: [
          args[0],
          { ...envelope, payload: { generation: deletion.generation } },
        ],
      },
    };
  }
  if (payload?.operation === "retireCommand") {
    const args = payload.arguments;
    if (
      !Array.isArray(args) ||
      args.length !== 2 ||
      typeof args[0] !== "string" ||
      !executionHostCommandIdPattern.test(args[0])
    )
      throw new Error("Invalid execution-host receipt retirement arguments");
    const proof = exactRecord(args[1], [
      "expectedRequestSha256",
      "expectedPhase",
      "assignmentEpoch",
    ]);
    if (
      !proof ||
      (proof.expectedRequestSha256 !== null &&
        (typeof proof.expectedRequestSha256 !== "string" ||
          !/^[a-f0-9]{64}$/u.test(proof.expectedRequestSha256))) ||
      (proof.expectedPhase !== "completed" &&
        proof.expectedPhase !== "rejected") ||
      typeof proof.assignmentEpoch !== "number" ||
      !Number.isSafeInteger(proof.assignmentEpoch) ||
      proof.assignmentEpoch < 0 ||
      proof.assignmentEpoch > 2_147_483_647
    )
      throw new Error("Invalid execution-host receipt retirement proof");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: [
          args[0],
          {
            expectedRequestSha256: proof.expectedRequestSha256,
            expectedPhase: proof.expectedPhase,
            assignmentEpoch: proof.assignmentEpoch,
          },
        ],
      },
    };
  }
  if (payload?.operation === "uploadRuntimeObject") {
    const args = payload.arguments;
    if (!Array.isArray(args) || args.length !== 1)
      throw new Error("Invalid execution-host runtime object upload arguments");
    const envelope = parseFencedCommand(args[0], "runtime_object.upload");
    const upload = exactRecord(envelope.payload, [
      "objectId",
      "generation",
      "sizeBytes",
      "sha256",
    ]);
    if (
      typeof upload?.objectId !== "string" ||
      !executionHostCommandIdPattern.test(upload.objectId) ||
      typeof upload.generation !== "number" ||
      !Number.isSafeInteger(upload.generation) ||
      upload.generation < 1 ||
      typeof upload.sizeBytes !== "number" ||
      !Number.isSafeInteger(upload.sizeBytes) ||
      upload.sizeBytes < 0 ||
      upload.sizeBytes > MAX_LOGICAL_OBJECT_BYTES ||
      typeof upload.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(upload.sha256)
    )
      throw new Error("Invalid execution-host runtime object upload envelope");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: [
          {
            ...envelope,
            payload: {
              objectId: upload.objectId,
              generation: upload.generation,
              sizeBytes: upload.sizeBytes,
              sha256: upload.sha256,
            },
          },
        ],
      },
    };
  }
  if (payload?.operation === "reserveRuntimeObject") {
    const args = payload.arguments;
    if (!Array.isArray(args) || args.length !== 1)
      throw new Error(
        "Invalid execution-host runtime object reservation arguments",
      );
    const envelope = parseFencedCommand(args[0], "runtime_object.reserve");
    const declaration = envelope.payload;
    if (
      !declaration ||
      typeof declaration !== "object" ||
      Array.isArray(declaration) ||
      !("objectId" in declaration) ||
      typeof declaration.objectId !== "string" ||
      !executionHostCommandIdPattern.test(declaration.objectId)
    )
      throw new Error("Invalid execution-host runtime object declaration");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: [{ ...envelope, payload: { ...declaration } }],
      },
    };
  }
  if (payload?.operation === "openRuntimeObjectContent")
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: readObjectDataArguments(payload.arguments),
      },
    };
  if (payload?.operation === "sendWorkspacePreparation") {
    const args = payload.arguments;
    if (!Array.isArray(args) || args.length !== 1)
      throw new Error("Invalid execution-host workspace preparation arguments");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: [parseWorkspaceCommand(args[0], "workspace.prepare")],
      },
    };
  }
  if (payload?.operation === "stopWorkspacePreparation") {
    const args = payload.arguments;
    if (!Array.isArray(args) || args.length !== 2 ||
        !(args[0] === null || (typeof args[0] === "string" && /^ws_[0-9a-f]{32}$/u.test(args[0]))))
      throw new Error("Invalid execution-host preparation Stop target");
    const target: StopPreparationControl["arguments"] = args[0] === null
      ? [null, parseWorkspaceCommand(args[1], "workspace.prepare")]
      : [args[0], parseMaterialization(args[1])];
    return { ...context, kind: "command", payload: { operation: payload.operation, arguments: target } };
  }
  if (payload?.operation === "sendWorkspaceMaterialization") {
    const args = payload.arguments;
    if (
      !Array.isArray(args) ||
      args.length !== 2 ||
      typeof args[0] !== "string" ||
      !/^ws_[0-9a-f]{32}$/u.test(args[0])
    )
      throw new Error(
        "Invalid execution-host workspace materialization arguments",
      );
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: [args[0], parseMaterialization(args[1])],
      },
    };
  }
  if (payload?.operation === "acknowledgeRuntimeEvents") {
    const args = payload.arguments;
    const watermark =
      Array.isArray(args) && args.length === 1
        ? exactRecord(args[0], ["streamId", "throughSequence"])
        : undefined;
    if (
      !watermark ||
      typeof watermark.streamId !== "string" ||
      !executionHostCommandIdPattern.test(watermark.streamId) ||
      !isRuntimeEventWatermark(watermark.throughSequence)
    )
      throw new Error("Invalid execution-host event acknowledgement");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: "acknowledgeRuntimeEvents",
        arguments: [
          {
            streamId: watermark.streamId,
            throughSequence: watermark.throughSequence,
          },
        ],
      },
    };
  }
  if (
    payload?.operation === "workspacePublication" ||
    payload?.operation === "observeWaitWorkspaceHead"
  ) {
    const args = payload.arguments;
    if (
      !Array.isArray(args) ||
      args.length !== 2 ||
      typeof args[0] !== "string" ||
      !/^ws_[0-9a-f]{32}$/u.test(args[0])
    )
      throw new Error("Invalid execution workspace command target");
    if (payload.operation === "workspacePublication") {
      const envelope = parseFencedCommand(args[1], "workspace.publication");
      if (!isOutboundPublication(envelope.payload))
        throw new Error("Invalid enrolled workspace publication");
      return {
        ...context,
        kind: "command",
        payload: {
          operation: payload.operation,
          arguments: [args[0], { ...envelope, payload: envelope.payload }],
        },
      };
    }
    const envelope = parseFencedCommand(args[1], "workspace.observe_head");
    if (!isWaitHeadRequest(envelope.payload))
      throw new Error("Invalid workspace wait observation");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: [args[0], { ...envelope, payload: envelope.payload }],
      },
    };
  }
  if (payload?.operation === "prepareMcp") {
    const args = payload.arguments;
    if (!Array.isArray(args) || args.length !== 1)
      throw new Error("Invalid MCP preparation arguments");
    const envelope = parseFencedCommand(args[0], "mcp.prepare");
    if (!isMcpPreparationRequest(envelope.payload))
      throw new Error("Invalid MCP distribution");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: payload.operation,
        arguments: [{ ...envelope, payload: envelope.payload }],
      },
    };
  }
  if (payload?.operation === "createSession") {
    const args = payload.arguments;
    if (!Array.isArray(args) || args.length !== 1)
      throw new Error("Invalid execution-host session create arguments");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: "createSession",
        arguments: [parseSessionCreate(args[0])],
      },
    };
  }
  if (
    payload?.operation !== "cancelPrompt" &&
    payload?.operation !== "checkpointSession" &&
    payload?.operation !== "steer" &&
    payload?.operation !== "deleteSession" &&
    payload?.operation !== "startPrompt" &&
    payload?.operation !== "deliverInput"
  )
    return readCommand(value);
  const args = payload.arguments;
  if (
    !Array.isArray(args) ||
    args.length !== 2 ||
    typeof args[0] !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(args[0])
  )
    throw new Error("Invalid execution-host session control arguments");
  if (payload.operation === "steer") {
    const envelope = parseFencedCommand(args[1], "session.steer");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: "steer",
        arguments: [
          args[0],
          { ...envelope, payload: parseSteerPayload(envelope.payload) },
        ],
      },
    };
  }
  if (payload.operation === "deliverInput") {
    const envelope = parseFencedCommand(args[1], "session.input");
    return {
      ...context,
      kind: "command",
      payload: {
        operation: "deliverInput",
        arguments: [
          args[0],
          { ...envelope, payload: parsePermissionInput(envelope.payload) },
        ],
      },
    };
  }
  switch (payload.operation) {
    case "cancelPrompt":
      return {
        ...context,
        kind: "command",
        payload: {
          operation: payload.operation,
          arguments: [
            args[0],
            parseEmptySessionControl(args[1], "session.cancel"),
          ],
        },
      };
    case "deleteSession":
      return {
        ...context,
        kind: "command",
        payload: {
          operation: payload.operation,
          arguments: [
            args[0],
            parseEmptySessionControl(args[1], "session.delete"),
          ],
        },
      };
    case "checkpointSession":
      return {
        ...context,
        kind: "command",
        payload: {
          operation: payload.operation,
          arguments: [args[0], parseCheckpoint(args[1])],
        },
      };
    case "startPrompt":
      return {
        ...context,
        kind: "command",
        payload: {
          operation: payload.operation,
          arguments: [args[0], parseStartPrompt(args[1])],
        },
      };
  }
}

export function ledgerCommandId(request: ExecutionHostControl): string | undefined {
  switch (request.operation) {
    case "captureWorkspaceAttachment":
    case "verifyWorkspaceOutputs":
      return request.arguments[1].commandId;
    case "retireCommand":
      return request.arguments[0];
    case "sendRetainedWorkspaceCommand":
    case "sendWorkspacePreparation":
    case "reserveRuntimeObject":
    case "uploadRuntimeObject":
    case "prepareMcp":
    case "createSession":
      return request.arguments[0].command.id;
    case "cancelWorkspaceWorkload":
      return request.arguments[2].command.id;
    case "cancelPrompt":
    case "checkpointSession":
    case "steer":
    case "deleteSession":
    case "startPrompt":
    case "deliverInput":
    case "deleteRuntimeObject":
    case "stopWorkspacePreparation":
    case "sendWorkspaceMaterialization":
    case "sendWorkspaceWorkload":
    case "sendWorkspaceIntegrityCommand":
    case "sendWorkspaceGitCommand":
    case "workspacePublication":
    case "observeWaitWorkspaceHead":
      return request.arguments[1].command.id;
    default:
      return undefined;
  }
}

export type LedgerFault = Readonly<{
  correlationId: string;
  commandId: string;
} & (
  | { outcome: "unknown"; reason: "effect_unconfirmed" }
  | { outcome: "not_sent"; reason: "workload_admission_refused" }
)>;

/** Verify even a negative reply against the dispatched relay before accepting its disposition. */
export function readLedgerFault(
  result: ExecutionHostReadResult,
  effective: readonly string[],
  correlationId: string,
  commandId: string | undefined,
): LedgerFault | null {
  if (!commandId && result.status !== 503) return null;
  if (!result.body || typeof result.body !== "object" || !("outcome" in result.body) ||
      (result.body.outcome !== "unknown" && result.body.outcome !== "not_sent")) return null;
  const body = exactRecord(result.body, ["commandId", "correlationId", "outcome", "reason"]);
  if (!body || result.status !== 503 || !commandId || body.commandId !== commandId ||
      body.correlationId !== correlationId || !effective.includes(connectorCapabilities.commandOutcome))
    throw new Error("Unnegotiated or mismatched ledger disposition");
  if (body.outcome === "unknown" && body.reason === "effect_unconfirmed")
    return { commandId, correlationId, outcome: body.outcome, reason: body.reason };
  if (body.outcome === "not_sent" && body.reason === "workload_admission_refused")
    return { commandId, correlationId, outcome: body.outcome, reason: body.reason };
  throw new Error("Invalid ledger disposition");
}

export function readWssReply(value: unknown): ExecutionHostControlReply {
  const { payload: body, ...context } = controlContext(value, "reply");
  const payload = exactRecord(body, ["operation", "result"]);
  const operation =
    payload?.operation === "acknowledgeRuntimeEvents" ||
    payload?.operation === "applyProjectBinding" ||
    payload?.operation === "applyCompanyBinding" ||
    payload?.operation === "probeCompanyFacade" ||
    payload?.operation === "checkCompanyRunner" ||
    payload?.operation === "captureWorkspaceAttachment" ||
    payload?.operation === "verifyWorkspaceOutputs" ||
    payload?.operation === "checkProjectRunner" ||
    payload?.operation === "openRuntimeObjectContent" ||
    payload?.operation === "uploadRuntimeObject"
      ? payload.operation
      : projectOperationNames.find((method) => method === payload?.operation) ?? executionHostLedgerOperations.find(
          (name) => name === payload?.operation,
        );
  if (!operation) return readReply(value);
  const result = exactRecord(payload?.result, ["status", "body"]);
  if (
    !result ||
    typeof result.status !== "number" ||
    !Number.isInteger(result.status) ||
    result.status < 200 ||
    result.status > 599
  )
    throw new Error("Invalid execution-host session control reply");
  if (operation === "inspectRegistrationSource" && result.status < 300) {
    if (result.status !== 200) throw new Error("Invalid inspection reply");
    readDiscoveryPreview(result.body);
  } else if (operation === "observeProjectChecks" && result.status < 300) {
    if (result.status !== 200) throw new Error("Invalid provider check status");
    readProjectObservation(result.body);
  } else if (operation === "transferProjectWindow" && result.status < 300) {
    if (result.status !== 204 || result.body !== null)
      throw new Error("Unexpected transfer acknowledgement");
  } else if (
    projectOperationNames.some((method) => method === operation) &&
    result.status < 300
  ) {
    if (
      result.status !==
      (operation === "manageProjectRemotes" ||
      operation === "disposeProjectCheckout" ||
      operation === "runProjectSetup" ||
      operation === "probeProjectMcp" ||
      operation === "persistProjectConfig" ||
      operation === "pushProjectConfig"
        ? 202
        : 200)
    )
      throw new Error("Unexpected project operation status");
    readProjectReceipt(result.body);
  }
  return {
    ...context,
    kind: "reply",
    payload: {
      operation,
      result: { status: result.status, body: result.body },
    },
  };
}
