import { isSafeWorkspaceRelativeFilePath } from "./repository-path.ts";
import {
  isWorkspaceSourceRef,
  workspaceEvidenceDigest,
} from "./workspace-prepare.ts";
import { MAX_OBJECT_RESPONSE_BYTES } from "./object-integrity.ts";
import { GIT_OBJECT_ID } from "./wait-head.ts";
import { exactRecord, isRuntimeEventWatermark } from "./execution-host-reads.ts";
import {
  readProjectObject,
  type ProjectObject,
} from "./execution-host-project-operation.ts";

import { repositoryReadOperations } from "./repository-methods.ts";
export { repositoryReadOperations };
export type RepositoryMethod = (typeof repositoryReadOperations)[number];
export const repositoryResource: Record<RepositoryMethod, string> = {
  listRepositoryTree: "tree",
  readRepositoryBlob: "blob",
  readRepositoryHistory: "history",
  readRepositoryDiff: "diff",
};
export const repositoryBlobLimit = 64 * 1024 * 1024;
export type RepositorySelection = Readonly<{
  projectId: string;
  hostId: string;
  storeId: string;
  grantRevision: string;
  sourceRevision: string;
  ref: string;
  commit: string;
}>;
export type RepositoryPins = Readonly<{
  objectId: string;
  generation: number;
  representation: string;
  etag: string;
  byteLength: number;
}>;
export type RepositoryRange = RepositoryPins &
  Readonly<{
    offset: number;
    length: number;
    sha256: string;
    ticketId?: string;
  }>;
export type RepositoryPage = Readonly<{
  commit: string;
  entries: ProjectObject;
  cursor?: string;
}>;
export type RepositoryBrowse = RepositorySelection &
  Readonly<{ path?: string; cursor?: string; view?: "tags"; base?: string }>;
export type RepositoryBlob = RepositorySelection &
  Readonly<{ path: string; offset: number; size: number }> &
  Partial<RepositoryPins>;
export type RepositoryRead =
  | {
      operation: "readRepositoryBlob";
      arguments: [actorId: string, input: RepositoryBlob];
    }
  | {
      operation: Exclude<RepositoryMethod, "readRepositoryBlob">;
      arguments: [actorId: string, input: RepositoryBrowse];
    };

export function isRepositoryMethod(value: unknown): value is RepositoryMethod {
  return repositoryReadOperations.some((method) => method === value);
}
export function isRepositoryRead(value: {
  operation: string;
}): value is RepositoryRead {
  return isRepositoryMethod(value.operation);
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const digest = /^[0-9a-f]{64}$/u;
const id = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const empty =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const matches = (v: unknown, p: RegExp): v is string =>
  typeof v === "string" && p.test(v);
const bounded = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
const token = (v: unknown): v is string =>
  matches(v, /^[^\u0000-\u001f\u007f]{1,512}$/u);
const pinKeys = [
  "objectId",
  "generation",
  "representation",
  "etag",
  "byteLength",
];
function pins(r: Record<string, unknown>): RepositoryPins {
  if (
    !matches(r.objectId, uuid) ||
    !bounded(r.generation, Number.MAX_SAFE_INTEGER) ||
    !r.generation ||
    !matches(r.representation, digest) ||
    !token(r.etag) ||
    !bounded(r.byteLength, repositoryBlobLimit)
  )
    throw new Error("Invalid repository representation");
  return {
    objectId: r.objectId,
    generation: r.generation,
    representation: r.representation,
    etag: r.etag,
    byteLength: r.byteLength,
  };
}
export function readRepositoryRequest(
  method: unknown,
  args: unknown,
): RepositoryRead {
  if (
    !isRepositoryMethod(method) ||
    !Array.isArray(args) ||
    args.length !== 2 ||
    !matches(args[0], id)
  )
    throw new Error("Invalid repository request");
  const [actor, value] = args;
  const raw: unknown = value;
  if (!raw || typeof raw !== "object")
    throw new Error("Missing repository selection");
  const keys = [
    "projectId",
    "hostId",
    "storeId",
    "grantRevision",
    "sourceRevision",
    "ref",
    "commit",
  ];
  if ("path" in raw) keys.push("path");
  if (method === "readRepositoryBlob") {
    keys.push("offset", "size");
    if ("offset" in raw && raw.offset !== 0) keys.push(...pinKeys);
  } else {
    if ("cursor" in raw) keys.push("cursor");
    if (method === "listRepositoryTree" && "view" in raw) keys.push("view");
    if (method === "readRepositoryDiff") keys.push("base");
  }
  const r = exactRecord(raw, keys);
  if (
    !r ||
    !matches(r.hostId, id) ||
    !matches(r.storeId, id) ||
    !matches(r.projectId, id) ||
    !isRuntimeEventWatermark(r.grantRevision) ||
    r.grantRevision === "0" ||
    !isRuntimeEventWatermark(r.sourceRevision) ||
    !token(r.ref) ||
    !isWorkspaceSourceRef(r.ref) ||
    !matches(r.commit, GIT_OBJECT_ID) ||
    ("path" in r &&
      (typeof r.path !== "string" || !isSafeWorkspaceRelativeFilePath(r.path)))
  )
    throw new Error("Invalid repository source");
  const scope = {
    hostId: r.hostId,
    storeId: r.storeId,
    projectId: r.projectId,
    grantRevision: r.grantRevision,
    sourceRevision: r.sourceRevision,
    ref: r.ref,
    commit: r.commit,
  };
  if (method === "readRepositoryBlob") {
    if (
      typeof r.path !== "string" ||
      !bounded(r.offset, repositoryBlobLimit) ||
      !bounded(r.size, MAX_OBJECT_RESPONSE_BYTES) ||
      !r.size
    )
      throw new Error("Invalid repository interval");
    const previous = r.offset ? pins(r) : undefined;
    if (previous && r.offset >= previous.byteLength)
      throw new Error("Repository range past end");
    return {
      operation: method,
      arguments: [
        actor,
        { ...scope, path: r.path, offset: r.offset, size: r.size, ...previous },
      ],
    };
  }
  if (
    ("view" in r && (r.view !== "tags" || "path" in r)) ||
    ("cursor" in r && !token(r.cursor)) ||
    (method === "readRepositoryDiff" && !matches(r.base, GIT_OBJECT_ID))
  )
    throw new Error("Invalid repository page");
  return {
    operation: method,
    arguments: [
      actor,
      {
        ...scope,
        ...(typeof r.path === "string" ? { path: r.path } : {}),
        ...(typeof r.cursor === "string" ? { cursor: r.cursor } : {}),
        ...(typeof r.base === "string" ? { base: r.base } : {}),
        ...(r.view === "tags" ? { view: "tags" as const } : {}),
      },
    ],
  };
}

export function readRepositoryPage(value: unknown): RepositoryPage {
  const r =
    exactRecord(value, ["commit", "entries", "cursor"]) ??
    exactRecord(value, ["commit", "entries"]);
  if (
    !r ||
    !matches(r.commit, GIT_OBJECT_ID) ||
    ("cursor" in r && !token(r.cursor))
  )
    throw new Error("Invalid repository page result");
  return {
    commit: r.commit,
    entries: readProjectObject(r.entries),
    ...(typeof r.cursor === "string" ? { cursor: r.cursor } : {}),
  };
}

export function readRepositoryRange(value: unknown): RepositoryRange {
  const keys = [...pinKeys, "offset", "length", "sha256"];
  const r =
    exactRecord(value, [...keys, "ticketId"]) ?? exactRecord(value, keys);
  if (
    !r ||
    !bounded(r.offset, repositoryBlobLimit) ||
    !bounded(r.length, MAX_OBJECT_RESPONSE_BYTES) ||
    !matches(r.sha256, digest)
  )
    throw new Error("Invalid repository range result");
  const p = pins(r);
  if (
    r.offset + r.length > p.byteLength ||
    (r.length === p.byteLength && r.sha256 !== p.representation) ||
    (p.byteLength === 0
      ? "ticketId" in r || p.representation !== empty || r.sha256 !== empty
      : !r.length || !matches(r.ticketId, uuid))
  )
    throw new Error("Invalid repository window proof");
  return {
    ...p,
    offset: r.offset,
    length: r.length,
    sha256: r.sha256,
    ...(typeof r.ticketId === "string" ? { ticketId: r.ticketId } : {}),
  };
}

export function repositoryRequestDigest(request: RepositoryRead): string {
  const [actor, input] = request.arguments;
  const selection =
    request.operation === "readRepositoryBlob"
      ? {
          projectId: input.projectId,
          hostId: input.hostId,
          storeId: input.storeId,
          grantRevision: input.grantRevision,
          sourceRevision: input.sourceRevision,
          ref: input.ref,
          commit: input.commit,
          path: input.path,
        }
      : input;
  return workspaceEvidenceDigest([
    "repository-read.v1",
    actor,
    request.operation,
    selection,
  ]);
}
