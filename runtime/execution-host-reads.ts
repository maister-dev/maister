export const executionHostPollReadOperations = [
  "health",
  "capabilities",
  "diagnostics",
] as const;
export const executionHostReadOperations = [
  ...executionHostPollReadOperations,
  "getCommandReceipt",
] as const;
export type ExecutionHostReadOperation =
  (typeof executionHostReadOperations)[number];

export type ExecutionHostRead =
  | { operation: "health"; arguments: [] }
  | { operation: "capabilities"; arguments: [] }
  | { operation: "diagnostics"; arguments: [refresh: boolean] }
  | { operation: "getCommandReceipt"; arguments: [commandId: string] };
export type ExecutionHostReadResult = Readonly<{
  status: number;
  body: unknown;
}>;

type ControlContext = Readonly<{
  sessionId: string;
  generation: string;
  correlationId: string;
}>;
export type ExecutionHostReadCommand = ControlContext & {
  kind: "command";
  payload: ExecutionHostRead;
};
export type ExecutionHostReadReply = ControlContext & {
  kind: "reply";
  payload: {
    operation: ExecutionHostReadOperation;
    result: ExecutionHostReadResult;
  };
};

export const HOST_CONTROL_MAX_BYTES = 1024 * 1024;
const identifier = /^[A-Za-z0-9_-]{1,128}$/u;
const generation = /^[1-9][0-9]{0,18}$/u;
export const executionHostCommandIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

export function exactRecord(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    return undefined;
  const value = input as Record<string, unknown>;
  return Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
    ? value
    : undefined;
}

export function controlContext(value: unknown, kind: "command" | "reply") {
  const record = exactRecord(value, [
    "sessionId",
    "generation",
    "correlationId",
    "kind",
    "payload",
  ]);
  if (
    !record ||
    record.kind !== kind ||
    typeof record.sessionId !== "string" ||
    !identifier.test(record.sessionId) ||
    typeof record.correlationId !== "string" ||
    !identifier.test(record.correlationId) ||
    typeof record.generation !== "string" ||
    !generation.test(record.generation)
  )
    throw new Error("Invalid execution-host frame scope");
  return {
    sessionId: record.sessionId,
    generation: record.generation,
    correlationId: record.correlationId,
    payload: record.payload,
  };
}

export function readCommand(value: unknown): ExecutionHostReadCommand {
  const { payload: body, ...context } = controlContext(value, "command");
  const payload = exactRecord(body, ["operation", "arguments"]);
  if (!payload || !Array.isArray(payload.arguments))
    throw new Error("Invalid execution-host read arguments");
  const { operation, arguments: args } = payload;
  if (
    (operation === "health" || operation === "capabilities") &&
    args.length === 0
  )
    return {
      ...context,
      kind: "command",
      payload: { operation, arguments: [] },
    };
  if (
    operation === "diagnostics" &&
    args.length === 1 &&
    typeof args[0] === "boolean"
  )
    return {
      ...context,
      kind: "command",
      payload: { operation, arguments: [args[0]] },
    };
  if (
    operation === "getCommandReceipt" &&
    args.length === 1 &&
    typeof args[0] === "string" &&
    executionHostCommandIdPattern.test(args[0])
  )
    return {
      ...context,
      kind: "command",
      payload: { operation, arguments: [args[0]] },
    };
  throw new Error("Execution-host read operation or arguments unavailable");
}

export function readReply(value: unknown): ExecutionHostReadReply {
  const { payload: body, ...context } = controlContext(value, "reply");
  const payload = exactRecord(body, ["operation", "result"]);
  const result = exactRecord(payload?.result, ["status", "body"]);
  const operation = payload?.operation;
  if (
    operation !== "health" &&
    operation !== "capabilities" &&
    operation !== "diagnostics" &&
    operation !== "getCommandReceipt"
  )
    throw new Error("Invalid execution-host read reply operation");
  if (
    !result ||
    typeof result.status !== "number" ||
    !Number.isInteger(result.status) ||
    result.status < 200 ||
    result.status > 599
  )
    throw new Error("Invalid execution-host read reply result");
  return {
    ...context,
    kind: "reply",
    payload: {
      operation,
      result: { status: result.status, body: result.body },
    },
  };
}

export function decodeControlJson(
  data: Buffer | ArrayBuffer | Buffer[],
): unknown {
  const bytes = Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
  if (bytes.length > HOST_CONTROL_MAX_BYTES)
    throw new Error("Execution-host control frame exceeds its limit");
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
}
