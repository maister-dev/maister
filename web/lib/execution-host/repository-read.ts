import "server-only";
import type { Db } from "./db";
import type { RepositoryReader } from "./repository-read-authority";
import type {
  RepositoryRead,
  RepositoryPins,
  RepositoryRange,
  RepositoryMethod,
} from "../../../runtime/repository-read";

import { randomUUID } from "node:crypto";
import pino from "pino";
import { z } from "zod";
import { MAX_OBJECT_RESPONSE_BYTES } from "../../../runtime/object-integrity";
import { isSafeWorkspaceRelativeFilePath } from "../../../runtime/repository-path";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";
import {
  readRepositoryPage,
  readRepositoryRange,
  readRepositoryRequest,
  repositoryRequestDigest,
} from "../../../runtime/repository-read";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { filterVisibleProjectBranchNames } from "@/lib/scratch-runs/project-git-visibility";
import { transportForSelectedHostId } from "./default-transport";
import {
  checkRepositoryReply,
  invalidRepositoryReply,
  repositorySelection,
  requireRepositoryRead,
} from "./repository-read-authority";
import {
  settleInterruptedRead,
  reserveReadWindow,
  readRepositoryObject,
} from "./repository-transfer";

const log = pino({ name: "project-repository-transfer" });
async function dispatch(db: Db, request: RepositoryRead, maxBytes?: number) {
  const { hostId } = request.arguments[1];
  const transport = await transportForSelectedHostId(db, hostId);
  const read = transport[request.operation];
  if (!read || !transport.transferProjectWindow)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected host does not support repository reads",
      { details: { reason: "source_unavailable" } },
    );
  let lost: RepositoryRange | undefined;
  for (;;) {
    await db.transaction((tx) => requireRepositoryRead(tx, hostId, request));
    const result = await read(request);
    checkRepositoryReply(request, result);
    const page =
      request.operation === "readRepositoryBlob"
        ? undefined
        : readRepositoryPage(result.body);
    const range: RepositoryRange = page
      ? {
          objectId: page.entries.objectId,
          byteLength: page.entries.byteLength,
          representation: page.entries.sha256,
          etag: page.entries.sha256,
          generation: 1,
          offset: 0,
          length: page.entries.byteLength,
          sha256: page.entries.sha256,
          ...(page.entries.byteLength ? { ticketId: randomUUID() } : {}),
        }
      : readRepositoryRange(result.body);

    if (
      maxBytes !== undefined &&
      (!Number.isSafeInteger(maxBytes) || range.byteLength > maxBytes)
    )
      throw new MaisterError(
        "PRECONDITION",
        "Repository content exceeds the caller's limit",
        { details: { reason: "source_limit_exceeded", size: range.byteLength } },
      );
    if (
      lost &&
      (lost.ticketId === range.ticketId ||
        lost.sha256 !== range.sha256 ||
        lost.length !== range.length ||
        lost.byteLength !== range.byteLength ||
        lost.representation !== range.representation)
    )
      invalidRepositoryReply();
    await reserveReadWindow(db, request, range);
    if (!range.ticketId) return { range, page };
    try {
      const reply = await transport.transferProjectWindow({
        operation: "transferProjectWindow",
        arguments: [
          range.objectId,
          repositoryRequestDigest(request),
          range.ticketId,
        ],
      });
      if (reply.status !== 204 || reply.body !== null) invalidRepositoryReply();
      return { range, page };
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE")
        throw error;
      const received = await settleInterruptedRead(db, request, range);
      log.warn(
        {
          hostId,
          operation: request.operation,
          offset: range.offset,
          received,
        },
        "repository transfer interrupted",
      );
      if (received) return { range, page };
      if (lost) throw error;
      lost = range;
    }
  }
}

type BlobRead = RepositoryReader &
  Readonly<{ path: string; size?: number; maxBytes?: number }>;
export async function readProjectBlob(
  db: Db,
  owner: BlobRead,
): Promise<Buffer> {
  const scope = await repositorySelection(db, owner);
  const { actorId, path, size = MAX_OBJECT_RESPONSE_BYTES } = owner;
  let offset = 0;
  let pins: RepositoryPins | undefined;
  for (;;) {
    const request = readRepositoryRequest("readRepositoryBlob", [
      actorId,
      { ...scope, path, offset, size, ...pins },
    ]);
    const { range } = await dispatch(db, request, owner.maxBytes);
    const { objectId, generation, representation, etag, byteLength } = range;
    offset += range.length;
    if (offset === byteLength)
      return db.transaction((tx) =>
        readRepositoryObject(tx, request, objectId),
      );
    pins = { objectId, generation, representation, etag, byteLength };
  }
}

const oid = z.string().regex(GIT_OBJECT_ID);
const filePath = z.string().refine(isSafeWorkspaceRelativeFilePath);
const tree = z.strictObject({
  name: filePath.refine((v) => !v.includes("/")),
  kind: z.enum(["tree", "blob"]),
  oid,
});
const tag = z.strictObject({
  name: z.string().refine((v) => isWorkspaceSourceRef("refs/heads/" + v)),
  commit: oid,
});
const history = z.strictObject({
  commit: oid,
  timestamp: z.number().int(),
  subject: z.string(),
});
const patch = z.strictObject({ path: filePath, patch: z.string() });
const change = z.strictObject({
  path: filePath,
  status: z.enum(["A", "D", "M", "T"]),
});
type PageRead = RepositoryReader &
  Readonly<{
    operation: Exclude<RepositoryMethod, "readRepositoryBlob">;
    path?: string;
    view?: "tags";
    cursor?: string;
    base?: string;
  }>;
export async function readProjectPage(db: Db, owner: PageRead) {
  const { operation, actorId, projectId, ref, commit, hostId, ...options } =
    owner;
  const scope = await repositorySelection(db, {
    projectId,
    ref,
    commit,
    hostId,
    actorId,
  });
  const request = readRepositoryRequest(operation, [
    actorId,
    { ...scope, ...options },
  ]);
  const { page, range } = await dispatch(db, request);
  if (!page) invalidRepositoryReply();
  return db.transaction(async (tx) => {
    const bytes = await readRepositoryObject(tx, request, range.objectId);
    const raw: unknown = bytes.length
      ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
      : [];
    const meta = {
      commit: page.commit,
      ...(page.cursor ? { cursor: page.cursor } : {}),
    };
    if (options.view === "tags") {
      const tags = tag.array().max(100).parse(raw);
      const visible = new Set(
        await filterVisibleProjectBranchNames({
          db: tx,
          projectId,
          viewerUserId: actorId,
          refs: tags.map((t) => "refs/heads/" + t.name),
        }),
      );
      return { ...meta, entries: tags.filter((t) => visible.has(t.name)) };
    }
    if (operation === "listRepositoryTree")
      return { ...meta, entries: tree.array().max(100).parse(raw) };
    if (operation === "readRepositoryHistory")
      return { ...meta, entries: history.array().max(100).parse(raw) };
    if (!options.path)
      return { ...meta, entries: change.array().max(100).parse(raw) };
    const entries = patch.array().max(1).parse(raw);
    if (entries.some((entry) => entry.path !== options.path))
      invalidRepositoryReply();
    return { ...meta, entries };
  });
}

export async function projectPathExists(
  db: Db,
  owner: RepositoryReader & { path: string },
): Promise<boolean> {
  const { path, ...scope } = owner;
  filePath.parse(path);
  const at = path.lastIndexOf("/");
  const name = path.slice(at + 1);
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await readProjectPage(db, {
      ...scope,
      operation: "listRepositoryTree",
      ...(at >= 0 ? { path: path.slice(0, at) } : {}),
      ...(cursor ? { cursor } : {}),
    });
    if (page.entries.some((entry) => "name" in entry && entry.name === name))
      return true;
    cursor = page.cursor;
    if (cursor && seen.has(cursor)) invalidRepositoryReply();
    if (cursor) seen.add(cursor);
  } while (cursor);
  return false;
}
