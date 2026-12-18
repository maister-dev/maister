import type { WorkspaceChangeQuery, WorkspaceFileMediaQuery } from "./workspace-change-preview.ts";
import type {
  WorkspaceChangeSummaryQuery,
  WorkspaceDiffQuery,
  WorkspaceLogQuery,
  WorkspacePublicationTarget,
  WorkspacePullRequestQuery,
} from "./workspace-prepare.ts";

import { readRunnerProbe, type RunnerProbe } from "./project-runner-probe.ts";
import { repositoryReadOperations } from "./repository-methods.ts";
import { type RepositoryRead, isRepositoryMethod, readRepositoryRequest, readRepositoryRange, readRepositoryPage } from "./repository-read.ts";
import { isPublicChangePath } from "./workspace-change-preview.ts";
import { GIT_OBJECT_ID } from "./wait-head.ts";
import { isWorkspaceSourceRef, WORKSPACE_LOG_MAX_PAGE_SIZE } from "./workspace-prepare.ts";

export const executionHostPollReadOperations = [
  "health",
  "capabilities",
  "diagnostics",
] as const;
export const executionHostReadOperations = [
  ...executionHostPollReadOperations,
  "getCommandReceipt",
  "getWorkspaceCommandReceipt",
  "getWorkspaceStatus",
  "getWorkspacePublicationTarget",
  "getWorkspacePullRequest",
  "getWorkspaceDiff",
  "getWorkspaceChangeSummary",
  "getWorkspaceReviewFingerprint",
  "getWorkspaceRepositoryFiles",
  "getWorkspaceChangePreview",
  "getWorkspaceFileMedia",
  "getWorkspaceLog",
  "listSessionsForRun",
  "streamRuntimeEvents",
  "resolveWorkspaceRevision",
  "listWorkspaceSourceRefs",
  ...repositoryReadOperations,
  "probeProjectEnvRefs",
  "resolveProjectModels",
  "probeProjectFacade",
] as const;
export type ExecutionHostReadOperation =
  (typeof executionHostReadOperations)[number];
export type ProjectFacadeProbe = Readonly<{
  challenge: string;
  revision: string;
  digest: string;
}>;

export type ExecutionHostRead =
  | RunnerProbe
  | RepositoryRead
  | { operation: "health"; arguments: [] }
  | { operation: "capabilities"; arguments: [] }
  | { operation: "diagnostics"; arguments: [refresh: boolean] }
  | { operation: "getCommandReceipt"; arguments: [commandId: string] }
  | { operation: "listSessionsForRun"; arguments: [runId: string] }
  | {
      operation: "resolveWorkspaceRevision";
      arguments: [repositoryId: string, ref: string, pinnedCommit?: string];
    }
  | {
      operation: "listWorkspaceSourceRefs";
      arguments: [repositoryId: string, cursor?: string];
    }
  | { operation: "probeProjectFacade"; arguments: [repositoryId: string, probe?: ProjectFacadeProbe] }
  | {
      operation: "getWorkspaceCommandReceipt";
      arguments: [commandId: string, eventId?: string];
    }
  | {
      operation: "getWorkspaceStatus";
      arguments: [handle: string, generation: number];
    }
  | {
      operation: "getWorkspacePullRequest";
      arguments: [handle: string, query: WorkspacePullRequestQuery];
    }
  | {
      operation: "getWorkspacePublicationTarget";
      arguments: [handle: string, query: Omit<WorkspacePublicationTarget, "priorTarget">];
    }
  | {
      operation: "getWorkspaceDiff";
      arguments: [handle: string, query: WorkspaceDiffQuery];
    }
  | {
      operation: "getWorkspaceChangeSummary";
      arguments: [handle: string, query: WorkspaceChangeSummaryQuery];
    }
  | {
      operation: "getWorkspaceReviewFingerprint";
      arguments: [handle: string, query: { generation: number; base: string }];
    }
  | {
      operation: "getWorkspaceRepositoryFiles";
      arguments: [handle: string, query: { generation: number; base: string }];
    }
  | {
      operation: "getWorkspaceChangePreview";
      arguments: [handle: string, query: WorkspaceChangeQuery];
    }
  | {
      operation: "getWorkspaceFileMedia";
      arguments: [handle: string, query: WorkspaceFileMediaQuery];
    }
  | {
      operation: "getWorkspaceLog";
      arguments: [handle: string, query: WorkspaceLogQuery];
    }
  | {
      operation: "streamRuntimeEvents";
      arguments: [
        cursor: { streamId: string | null; afterSequence: string | null },
      ];
    };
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
// A durable outbox event may itself occupy the full event-page byte budget.
export const HOST_WSS_MAX_BYTES = HOST_CONTROL_MAX_BYTES + 4_096;
const identifier = /^[A-Za-z0-9_-]{1,128}$/u;
const generation = /^[1-9][0-9]{0,18}$/u;
export const executionHostCommandIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

function readProjectFacadeProbe(value: unknown): ProjectFacadeProbe {
  const probe = exactRecord(value, ["challenge", "revision", "digest"]);
  if (typeof probe?.challenge !== "string" || !executionHostCommandIdPattern.test(probe.challenge) ||
      !isRuntimeEventWatermark(probe.revision) || probe.revision === "0" ||
      typeof probe.digest !== "string" || !/^[a-f0-9]{64}$/u.test(probe.digest))
    throw new Error("Invalid project façade probe");
  return { challenge: probe.challenge, revision: probe.revision, digest: probe.digest };
}

export function isRuntimeEventWatermark(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^(0|[1-9][0-9]{0,18})$/u.test(value) &&
    BigInt(value) <= 9_223_372_036_854_775_807n
  );
}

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

function readWorkspaceDiffQuery(value: unknown): WorkspaceDiffQuery {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) =>
        !["generation", "base", "head", "checkpointId", "format"].includes(key),
    )
  )
    throw new Error("Invalid execution-host workspace diff query");
  const generation = "generation" in value ? value.generation : undefined;
  const base = "base" in value ? value.base : undefined;
  const head = "head" in value ? value.head : undefined;
  const checkpointId = "checkpointId" in value ? value.checkpointId : undefined;
  const format = "format" in value ? value.format : undefined;
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    (base !== undefined &&
      (typeof base !== "string" || !GIT_OBJECT_ID.test(base))) ||
    (head !== undefined &&
      (typeof head !== "string" || !GIT_OBJECT_ID.test(head))) ||
    (checkpointId !== undefined &&
      (typeof checkpointId !== "string" ||
        !executionHostCommandIdPattern.test(checkpointId))) ||
    (checkpointId !== undefined &&
      (base !== undefined || head !== undefined)) ||
    (format !== undefined &&
      (format !== "review" ||
        (base === undefined && checkpointId === undefined) ||
        head !== undefined))
  )
    throw new Error("Invalid execution-host workspace diff bounds");
  return {
    generation,
    ...(base === undefined ? {} : { base }),
    ...(head === undefined ? {} : { head }),
    ...(checkpointId === undefined ? {} : { checkpointId }),
    ...(format === undefined ? {} : { format }),
  };
}

function readWorkspaceSummaryQuery(value: unknown): WorkspaceChangeSummaryQuery {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !["generation", "base", "checkpointId", "fingerprint"].includes(key)))
    throw new Error("Invalid execution-host workspace summary query");
  const { fingerprint, ...range } = value as Record<string, unknown>;
  const query = readWorkspaceDiffQuery(range);
  if (fingerprint === undefined) return query;
  if (fingerprint === "current" && !query.base && !query.checkpointId)
    return { ...query, fingerprint };
  if (fingerprint === "restart" && query.checkpointId)
    return { ...query, fingerprint };
  if (fingerprint !== "review" || query.base === undefined)
    throw new Error("Invalid execution-host review fingerprint range");
  return { ...query, fingerprint };
}

function readWorkspaceBase(value: unknown): { generation: number; base: string } {
  const range = exactRecord(value, ["generation", "base"]);
  const { generation, base } = readWorkspaceDiffQuery(range);
  if (!base) throw new Error("Missing execution-host review base");
  return { generation, base };
}

function readWorkspaceChangeQuery(value: unknown): WorkspaceChangeQuery {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !["generation", "base", "mode", "path", "sourceWitness", "limit", "cursor", "includeIndexWitness"].includes(key)))
    throw new Error("Invalid workspace change query");
  const { mode, path, sourceWitness, cursor, limit, includeIndexWitness, ...range } = value as Record<string, unknown>;
  const selected = readWorkspaceBase(range);
  if (
    (mode !== "changes" && mode !== "diff" && mode !== "file" && mode !== "literal") ||
    (path !== undefined && (typeof path !== "string" || !isPublicChangePath(path))) ||
    (sourceWitness !== undefined && (typeof sourceWitness !== "string" || !/^[a-f0-9]{64}$/u.test(sourceWitness))) ||
    ((mode === "file" || mode === "literal") && (!path || !sourceWitness)) ||
    (includeIndexWitness !== undefined && typeof includeIndexWitness !== "boolean") ||
    (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 2048)) ||
    (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50)) ||
    ((mode !== "changes" || path !== undefined) && (cursor !== undefined || limit !== undefined || includeIndexWitness))
  ) throw new Error("Invalid workspace change selection");
  return { ...selected, mode, ...(path === undefined ? {} : { path }),
    ...(sourceWitness === undefined ? {} : { sourceWitness }), ...(limit === undefined ? {} : { limit }),
    ...(cursor === undefined ? {} : { cursor }), ...(includeIndexWitness === undefined ? {} : { includeIndexWitness }) };
}

function readWorkspaceMediaQuery(value: unknown): WorkspaceFileMediaQuery {
  const query = exactRecord(value, ["generation", "base", "path", "sourceWitness", "side"]);
  if (!query || (query.side !== "worktree" && query.side !== "base") ||
      typeof query.path !== "string" || !isPublicChangePath(query.path) ||
      typeof query.sourceWitness !== "string" || !/^[a-f0-9]{64}$/u.test(query.sourceWitness))
    throw new Error("Invalid workspace file media selection");
  const { generation, base } = readWorkspaceBase({ generation: query.generation, base: query.base });
  return { generation, base, path: query.path, sourceWitness: query.sourceWitness, side: query.side };
}

function readWorkspaceLogQuery(value: unknown): WorkspaceLogQuery {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) => !["generation", "base", "head", "cursor", "limit"].includes(key),
    )
  )
    throw new Error("Invalid execution-host workspace history query");
  const { generation, base, head, cursor, limit } = value as Record<
    string,
    unknown
  >;
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1
  )
    throw new Error("Invalid execution-host workspace history generation");
  if (base !== undefined || head !== undefined) {
    if (
      typeof base !== "string" ||
      !GIT_OBJECT_ID.test(base) ||
      typeof head !== "string" ||
      !GIT_OBJECT_ID.test(head) ||
      cursor !== undefined ||
      limit !== undefined
    )
      throw new Error("Invalid execution-host workspace history commit range");
    return { generation, base, head };
  }
  if (
    (cursor !== undefined &&
      (typeof cursor !== "string" ||
        cursor.length < 1 ||
        cursor.length > 512)) ||
    (limit !== undefined &&
      (typeof limit !== "number" ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > WORKSPACE_LOG_MAX_PAGE_SIZE))
  )
    throw new Error("Invalid execution-host workspace history page");
  return { generation, cursor, limit };
}

export function readCommand(value: unknown): ExecutionHostReadCommand {
  const { payload: body, ...context } = controlContext(value, "command");
  const payload = exactRecord(body, ["operation", "arguments"]);
  if (!payload || !Array.isArray(payload.arguments))
    throw new Error("Invalid execution-host read arguments");
  const { operation, arguments: args } = payload;
  if (
    operation === "probeProjectEnvRefs" ||
    operation === "resolveProjectModels"
  )
    return {
      ...context,
      kind: "command",
      payload: readRunnerProbe(operation, args),
    };
  if (isRepositoryMethod(operation))
    return { ...context, kind: "command", payload: readRepositoryRequest(operation, args) };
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
  if (
    operation === "listSessionsForRun" &&
    args.length === 1 &&
    typeof args[0] === "string" &&
    /^[A-Za-z0-9._:-]{1,128}$/u.test(args[0])
  )
    return {
      ...context,
      kind: "command",
      payload: { operation, arguments: [args[0]] },
    };
  if (
    operation === "resolveWorkspaceRevision" &&
    typeof args[0] === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(args[0]) &&
    typeof args[1] === "string" &&
    isWorkspaceSourceRef(args[1])
  ) {
    if (args.length === 2)
      return { ...context, kind: "command", payload: { operation, arguments: [args[0], args[1]] } };
    if (args.length === 3 && typeof args[2] === "string" && /^[a-f0-9]{7,64}$/iu.test(args[2]))
      return { ...context, kind: "command", payload: { operation, arguments: [args[0], args[1], args[2]] } };
  }
  if (
    operation === "listWorkspaceSourceRefs" &&
    typeof args[0] === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(args[0])
  ) {
    if (args.length === 1)
      return { ...context, kind: "command", payload: { operation, arguments: [args[0]] } };
    if (args.length === 2 && typeof args[1] === "string" && /^[A-Za-z0-9_-]{1,512}$/u.test(args[1]))
      return { ...context, kind: "command", payload: { operation, arguments: [args[0], args[1]] } };
  }
  if (
    operation === "probeProjectFacade" &&
    typeof args[0] === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(args[0])
  ) {
    if (args.length === 1)
      return { ...context, kind: "command", payload: { operation, arguments: [args[0]] } };
    if (args.length === 2)
      return { ...context, kind: "command", payload: { operation, arguments: [args[0], readProjectFacadeProbe(args[1])] } };
  }
  if (
    operation === "getWorkspaceCommandReceipt" &&
    typeof args[0] === "string" &&
    executionHostCommandIdPattern.test(args[0])
  ) {
    if (args.length === 1)
      return {
        ...context,
        kind: "command",
        payload: { operation, arguments: [args[0]] },
      };
    if (
      args.length === 2 &&
      typeof args[1] === "string" &&
      executionHostCommandIdPattern.test(args[1])
    )
      return {
        ...context,
        kind: "command",
        payload: { operation, arguments: [args[0], args[1]] },
      };
  }
  if (
    operation === "getWorkspaceStatus" &&
    args.length === 2 &&
    typeof args[0] === "string" &&
    /^ws_[a-f0-9]{32}$/u.test(args[0]) &&
    typeof args[1] === "number" &&
    Number.isSafeInteger(args[1]) &&
    args[1] > 0
  )
    return {
      ...context,
      kind: "command",
      payload: { operation, arguments: [args[0], args[1]] },
    };
  if (args.length === 2 && typeof args[0] === "string" && /^ws_[a-f0-9]{32}$/u.test(args[0])) {
    const handle = args[0];
    const frame = { ...context, kind: "command" as const };
    switch (operation) {
      case "getWorkspacePullRequest": {
        const query = exactRecord(args[1], ["generation", "remoteId", "number", "url", "baseRef"]);
        if (!query || typeof query.generation !== "number" || !Number.isSafeInteger(query.generation) || query.generation < 1 ||
            typeof query.remoteId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(query.remoteId) ||
            typeof query.number !== "number" || !Number.isSafeInteger(query.number) || query.number < 1 ||
            typeof query.url !== "string" || query.url.length > 2048 ||
            typeof query.baseRef !== "string" || !isWorkspaceSourceRef(query.baseRef))
          throw new Error("Invalid workspace PR identity");
        const { generation, remoteId, number, url, baseRef } = query;
        const target = URL.parse(url);
        if (!target || target.protocol !== "https:" || target.username || target.password ||
            target.origin + target.pathname !== url || !target.pathname.endsWith("/" + number))
          throw new Error("Invalid workspace PR URL");
        return { ...frame, payload: { operation, arguments: [handle, { generation, remoteId, number, url, baseRef }] } };
      }
      case "getWorkspacePublicationTarget": {
        const query = exactRecord(args[1], ["generation", "remoteId", "targetRef"]);
        if (!query || typeof query.generation !== "number" || !Number.isSafeInteger(query.generation) || query.generation < 1 ||
            typeof query.remoteId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(query.remoteId) ||
            typeof query.targetRef !== "string" || !isWorkspaceSourceRef(query.targetRef))
          throw new Error("Invalid publication target");
        const { generation, remoteId, targetRef } = query;
        return { ...frame, payload: { operation, arguments: [handle, { generation, remoteId, targetRef }] } };
      }
      case "getWorkspaceDiff":
        return { ...frame, payload: { operation, arguments: [handle, readWorkspaceDiffQuery(args[1])] } };
      case "getWorkspaceChangeSummary":
        return { ...frame, payload: { operation, arguments: [handle, readWorkspaceSummaryQuery(args[1])] } };
      case "getWorkspaceReviewFingerprint":
        return { ...frame, payload: { operation, arguments: [handle, readWorkspaceBase(args[1])] } };
      case "getWorkspaceRepositoryFiles":
        return { ...frame, payload: { operation, arguments: [handle, readWorkspaceBase(args[1])] } };
      case "getWorkspaceChangePreview":
        return { ...frame, payload: { operation, arguments: [handle, readWorkspaceChangeQuery(args[1])] } };
      case "getWorkspaceFileMedia":
        return { ...frame, payload: { operation, arguments: [handle, readWorkspaceMediaQuery(args[1])] } };
      case "getWorkspaceLog":
        return { ...frame, payload: { operation, arguments: [handle, readWorkspaceLogQuery(args[1])] } };
    }
  }
  if (operation === "streamRuntimeEvents" && args.length === 1) {
    const cursor = exactRecord(args[0], ["streamId", "afterSequence"]);
    if (
      cursor &&
      (cursor.streamId === null ||
        (typeof cursor.streamId === "string" &&
          executionHostCommandIdPattern.test(cursor.streamId))) &&
      (cursor.afterSequence === null ||
        isRuntimeEventWatermark(cursor.afterSequence))
    )
      return {
        ...context,
        kind: "command",
        payload: {
          operation,
          arguments: [
            { streamId: cursor.streamId, afterSequence: cursor.afterSequence },
          ],
        },
      };
  }
  throw new Error("Execution-host read operation or arguments unavailable");
}

export function readReply(value: unknown): ExecutionHostReadReply {
  const { payload: body, ...context } = controlContext(value, "reply");
  const payload = exactRecord(body, ["operation", "result"]);
  const result = exactRecord(payload?.result, ["status", "body"]);
  const operation = executionHostReadOperations.find(
    (name) => name === payload?.operation,
  );
  if (!operation)
    throw new Error("Invalid execution-host read reply operation");
  if (
    !result ||
    typeof result.status !== "number" ||
    !Number.isInteger(result.status) ||
    result.status < 200 ||
    result.status > 599
  )
    throw new Error("Invalid execution-host read reply result");
  if (isRepositoryMethod(operation) && result.status < 300) {
    if (result.status !== 200) throw new Error("Invalid repository reply status");
    if (operation === "readRepositoryBlob") readRepositoryRange(result.body);
    else readRepositoryPage(result.body);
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

export function decodeControlJson(
  data: Buffer | ArrayBuffer | Buffer[],
  maxBytes = HOST_CONTROL_MAX_BYTES,
): unknown {
  const bytes = Array.isArray(data)
    ? Buffer.concat(data)
    : Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);
  if (bytes.length > maxBytes)
    throw new Error("Execution-host control frame exceeds its limit");
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
}
