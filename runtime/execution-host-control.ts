import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "./execution-host-reads";

import { EXECUTION_HOST_KEY_PATTERN } from "./execution-host-address";
import {
  controlContext,
  executionHostCommandIdPattern,
  exactRecord,
  executionHostReadOperations,
  readCommand,
  readReply,
} from "./execution-host-reads";

type SessionControlKind =
  "session.cancel" | "session.create" | "session.prompt";
type SessionControlEnvelope<
  Kind extends SessionControlKind,
  Payload,
> = Readonly<{
  command: Readonly<{ id: string; kind: Kind; issuedAt: string }>;
  fence: Readonly<{
    hostKey: string;
    assignmentId: string;
    assignmentEpoch: number;
    runId: string;
  }>;
  payload: Payload;
}>;

type StartPromptPayload = Readonly<{
  stepId: string;
  prompt: string;
  nodeAttemptId?: unknown;
  contentBlocks?: unknown;
  readOnlyTurn?: unknown;
}>;

function parseSessionControl<Kind extends SessionControlKind>(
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
    !/^[A-Za-z0-9_-]{1,128}$/u.test(fence.runId)
  ) {
    throw new Error("Invalid execution-host session control envelope");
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

function parseCancellation(
  value: unknown,
): SessionControlEnvelope<"session.cancel", Record<string, never>> {
  const envelope = parseSessionControl(value, "session.cancel");
  if (!exactRecord(envelope.payload, []))
    throw new Error("Invalid execution-host cancellation payload");
  return { ...envelope, payload: {} };
}

function parseStartPrompt(
  value: unknown,
): SessionControlEnvelope<"session.prompt", StartPromptPayload> {
  const envelope = parseSessionControl(value, "session.prompt");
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
        ].includes(key),
    )
  ) {
    throw new Error("Invalid execution-host prompt payload");
  }
  // The existing prompt handler validates content blocks and their authority.
  return {
    ...envelope,
    payload: { ...payload, stepId: payload.stepId, prompt: payload.prompt },
  };
}

function parseSessionCreate(
  value: unknown,
): SessionControlEnvelope<"session.create", Record<string, unknown>> {
  const envelope = parseSessionControl(value, "session.create");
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
  return { ...envelope, payload: { ...payload } };
}

type CancelPromptControl = Readonly<{
  operation: "cancelPrompt";
  arguments: [
    target: string,
    envelope: SessionControlEnvelope<"session.cancel", Record<string, never>>,
  ];
}>;
type StartPromptControl = Readonly<{
  operation: "startPrompt";
  arguments: [
    target: string,
    envelope: SessionControlEnvelope<"session.prompt", StartPromptPayload>,
  ];
}>;
type CreateSessionControl = Readonly<{
  operation: "createSession";
  arguments: [
    envelope: SessionControlEnvelope<"session.create", Record<string, unknown>>,
  ];
}>;
export const executionHostSessionOperations = [
  "cancelPrompt",
  "createSession",
  "startPrompt",
] as const;
export type ExecutionHostSessionOperation =
  (typeof executionHostSessionOperations)[number];
export type ExecutionHostControl =
  | ExecutionHostRead
  | CancelPromptControl
  | CreateSessionControl
  | StartPromptControl;
export type ExecutionHostSessionRelay = Readonly<{
  operation: ExecutionHostSessionOperation;
  arguments: [commandId: string];
}>;
export type ExecutionHostRelayOperation =
  ExecutionHostRead | ExecutionHostSessionRelay;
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
  ...executionHostSessionOperations,
] as const;

export function executionHostControlTimeoutMs(
  operation: ExecutionHostControl["operation"],
): number {
  if (operation === "createSession") return 30_000;
  if (operation === "diagnostics") return 15_000;
  return 5_000;
}

export function readWssCommand(value: unknown): ExecutionHostControlCommand {
  const { payload: body, ...context } = controlContext(value, "command");
  const payload = exactRecord(body, ["operation", "arguments"]);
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
    payload?.operation !== "startPrompt"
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
  return {
    ...context,
    kind: "command",
    payload:
      payload.operation === "cancelPrompt"
        ? {
            operation: "cancelPrompt",
            arguments: [args[0], parseCancellation(args[1])],
          }
        : {
            operation: "startPrompt",
            arguments: [args[0], parseStartPrompt(args[1])],
          },
  };
}

export function readWssReply(value: unknown): ExecutionHostControlReply {
  const { payload: body, ...context } = controlContext(value, "reply");
  const payload = exactRecord(body, ["operation", "result"]);
  if (
    payload?.operation !== "cancelPrompt" &&
    payload?.operation !== "createSession" &&
    payload?.operation !== "startPrompt"
  )
    return readReply(value);
  const result = exactRecord(payload.result, ["status", "body"]);
  if (
    !result ||
    typeof result.status !== "number" ||
    !Number.isInteger(result.status) ||
    result.status < 200 ||
    result.status > 599
  )
    throw new Error("Invalid execution-host session control reply");
  return {
    ...context,
    kind: "reply",
    payload: {
      operation: payload.operation,
      result: { status: result.status, body: result.body },
    },
  };
}
