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

type CancelPromptEnvelope = Readonly<{
  command: Readonly<{ id: string; kind: "session.cancel"; issuedAt: string }>;
  fence: Readonly<{
    hostKey: string;
    assignmentId: string;
    assignmentEpoch: number;
    runId: string;
  }>;
  payload: Record<string, never>;
}>;

function parseCancellation(value: unknown): CancelPromptEnvelope {
  const envelope = exactRecord(value, ["command", "fence", "payload"]);
  const command = exactRecord(envelope?.command, ["id", "kind", "issuedAt"]);
  const fence = exactRecord(envelope?.fence, [
    "hostKey",
    "assignmentId",
    "assignmentEpoch",
    "runId",
  ]);
  if (
    command?.kind !== "session.cancel" ||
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
    typeof fence.runId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(fence.runId) ||
    !exactRecord(envelope?.payload, [])
  ) {
    throw new Error("Invalid execution-host cancellation envelope");
  }
  return {
    command: { kind: command.kind, id: command.id, issuedAt: command.issuedAt },
    fence: {
      hostKey: fence.hostKey,
      assignmentId: fence.assignmentId,
      assignmentEpoch: fence.assignmentEpoch,
      runId: fence.runId,
    },
    payload: {},
  };
}

export type CancelPromptControl = Readonly<{
  operation: "cancelPrompt";
  arguments: [target: string, envelope: CancelPromptEnvelope];
}>;
export type ExecutionHostControl = ExecutionHostRead | CancelPromptControl;
export type ExecutionHostRelayOperation = ExecutionHostRead | Readonly<{
  operation: "cancelPrompt";
  arguments: [commandId: string];
}>;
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
  "cancelPrompt",
] as const;

export function readWssCommand(value: unknown): ExecutionHostControlCommand {
  const { payload: body, ...context } = controlContext(value, "command");
  const payload = exactRecord(body, ["operation", "arguments"]);
  if (payload?.operation !== "cancelPrompt") return readCommand(value);
  const args = payload.arguments;
  if (
    !Array.isArray(args) ||
    args.length !== 2 ||
    typeof args[0] !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(args[0])
  )
    throw new Error("Invalid execution-host cancellation arguments");
  return {
    ...context,
    kind: "command",
    payload: {
      operation: "cancelPrompt",
      arguments: [args[0], parseCancellation(args[1])],
    },
  };
}

export function readWssReply(value: unknown): ExecutionHostControlReply {
  const { payload: body, ...context } = controlContext(value, "reply");
  const payload = exactRecord(body, ["operation", "result"]);
  if (payload?.operation !== "cancelPrompt") return readReply(value);
  const result = exactRecord(payload.result, ["status", "body"]);
  if (
    !result ||
    typeof result.status !== "number" ||
    !Number.isInteger(result.status) ||
    result.status < 200 ||
    result.status > 599
  )
    throw new Error("Invalid execution-host cancellation reply");
  return {
    ...context,
    kind: "reply",
    payload: {
      operation: "cancelPrompt",
      result: { status: result.status, body: result.body },
    },
  };
}
