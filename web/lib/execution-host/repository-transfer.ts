import "server-only";
import {
  type ModelProbe,
  readRunnerProbe,
} from "../../../runtime/project-runner-probe";
import { requireRunnerProbe } from "./project-runner-probes";
import type { Db } from "./db";
import type {
  RepositoryRead,
  RepositoryRange,
} from "../../../runtime/repository-read";
import type { ProjectOperationRelay } from "../../../runtime/execution-host-project-operation";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";

import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";

import {
  readRepositoryRequest,
  repositoryRequestDigest,
} from "../../../runtime/repository-read";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  projectTransferObjects as objects,
  projectTransferWindows as windows,
} from "@/lib/db/schema";
import { databaseNow } from "./enrollment/invitations";
import {
  requireRepositoryRead,
  invalidRepositoryReply as invalid,
} from "./repository-read-authority";

export function projectReadDigest(
  request: RepositoryRead | ModelProbe,
): string {
  return request.operation === "resolveProjectModels"
    ? workspaceEvidenceDigest(["model-catalog.v1", request])
    : repositoryRequestDigest(request);
}
function requireRead(
  tx: Db,
  hostId: string,
  request: RepositoryRead | ModelProbe,
) {
  return request.operation === "resolveProjectModels"
    ? requireRunnerProbe(tx, hostId, request)
    : requireRepositoryRead(tx, hostId, request);
}
type Stored = typeof objects.$inferSelect;
function authority(
  digest: string,
  id: string,
  generation: unknown,
  etag: unknown,
  sha: string,
  length: number,
) {
  return workspaceEvidenceDigest([
    "repository-authority.v1",
    digest,
    id,
    generation,
    etag,
    sha,
    length,
  ]);
}

export async function requireReadObject(tx: Db, object: Stored, now: Date) {
  const scope = object.readScope;
  if (
    !scope ||
    object.operationId ||
    object.direction !== "fromHost" ||
    object.expiresAt <= now
  )
    invalid();
  const request =
    scope.operation === "resolveProjectModels"
      ? readRunnerProbe(scope.operation, scope.arguments)
      : readRepositoryRequest(scope.operation, scope.arguments);
  if (request.operation === "probeProjectEnvRefs") invalid();
  const digest = projectReadDigest(request);
  if (
    digest !== object.requestDigest ||
    object.authorityDigest !==
      authority(
        digest,
        object.id,
        scope.generation,
        scope.etag,
        object.sha256,
        Number(object.byteLength),
      )
  )
    invalid();
  return requireRead(tx, object.executionHostId, request);
}

export async function reserveReadWindow(
  db: Db,
  request: RepositoryRead | ModelProbe,
  range: RepositoryRange,
): Promise<void> {
  const [, q] = request.arguments;
  const {
    objectId,
    byteLength,
    representation,
    generation,
    etag,
    length,
    offset,
    ticketId,
  } = range;
  const digest = projectReadDigest(request);
  const proof = authority(
    digest,
    objectId,
    generation,
    etag,
    representation,
    byteLength,
  );
  await db.transaction(async (tx) => {
    const lease = await requireRead(tx, q.hostId, request);
    const now = await databaseNow(tx);
    let expiresAt = new Date(now.getTime() + 300000);
    if (!offset) {
      const [fresh] = await tx
        .insert(objects)
        .values({
          id: objectId,
          executionHostId: q.hostId,
          hostStoreId: q.storeId,
          projectId: q.projectId,
          direction: "fromHost",
          requestDigest: digest,
          authorityDigest: proof,
          readScope: { ...request, generation, etag },
          sha256: representation,
          byteLength: BigInt(byteLength),
          expiresAt,
          sealedAt: byteLength ? null : now,
        })
        .onConflictDoNothing()
        .returning({ id: objects.id });
      if (!fresh) invalid();
    } else {
      const [object] = await tx
        .select()
        .from(objects)
        .where(eq(objects.id, objectId))
        .for("update");
      if (
        !object ||
        object.sealedAt ||
        !object.readScope ||
        object.expiresAt <= now ||
        object.authorityDigest !== proof ||
        object.requestDigest !== digest
      )
        invalid();
      expiresAt = object.expiresAt;
      const [previous] = await tx
        .select({
          consumed: windows.consumedAt,
          start: windows.startByte,
          length: windows.byteLength,
        })
        .from(windows)
        .where(eq(windows.objectId, objectId))
        .orderBy(desc(windows.startByte))
        .limit(1);
      if (
        !previous?.consumed ||
        Number(previous.start) + previous.length !== offset
      )
        invalid();
    }
    if (!length) return;
    if (!ticketId) invalid();
    const [fresh] = await tx
      .insert(windows)
      .values({
        ticketId,
        objectId,
        sessionId: lease.sessionId,
        generation: lease.generation,
        correlationId: randomUUID(),
        startByte: BigInt(offset),
        byteLength: length,
        sha256: range.sha256,
        expiresAt: new Date(
          Math.min(expiresAt.getTime(), now.getTime() + 30000),
        ),
      })
      .onConflictDoNothing()
      .returning({ id: windows.ticketId });
    if (!fresh) invalid();
  });
}

/** Retire an undelivered offer under lock or recognize a committed PUT whose ACK was lost. */
export async function settleInterruptedRead(
  db: Db,
  request: RepositoryRead | ModelProbe,
  range: RepositoryRange,
): Promise<boolean> {
  const { ticketId, objectId } = range;
  if (!ticketId) invalid();
  return db.transaction(async (tx) => {
    const [match] = await tx
      .select({ object: objects, consumed: windows.consumedAt })
      .from(objects)
      .innerJoin(windows, eq(windows.objectId, objects.id))
      .where(
        and(
          eq(objects.id, objectId),
          eq(windows.ticketId, ticketId),
          eq(windows.sha256, range.sha256),
        ),
      )
      .for("update");
    if (!match || match.object.requestDigest !== projectReadDigest(request))
      invalid();
    await requireReadObject(tx, match.object, await databaseNow(tx));
    if (match.consumed) return true;
    await tx
      .delete(windows)
      .where(and(eq(windows.ticketId, ticketId), isNull(windows.consumedAt)));
    return false;
  });
}

export async function repositoryWindow(
  db: Db,
  lease: ActiveDeliveryLease,
  relay: ProjectOperationRelay,
  correlationId?: string,
) {
  const [id, digest, ticketId] = relay.arguments;
  return db.transaction(async (tx) => {
    const [match] = await tx
      .select({ object: objects, ticket: windows })
      .from(objects)
      .innerJoin(windows, eq(windows.objectId, objects.id))
      .where(and(eq(objects.id, id), eq(windows.ticketId, ticketId)))
      .for("update");
    if (!match) invalid();
    const { object, ticket } = match;
    const now = await databaseNow(tx);
    if (
      object.requestDigest !== digest ||
      object.executionHostId !== lease.hostId ||
      object.hostStoreId !== lease.storeId ||
      object.sealedAt ||
      ticket.consumedAt ||
      ticket.expiresAt <= now ||
      ticket.generation !== lease.generation ||
      ticket.sessionId !== lease.sessionId
    )
      invalid();
    const current = await requireReadObject(tx, object, now);
    if (
      current.sessionId !== lease.sessionId ||
      current.generation !== lease.generation
    )
      invalid();
    if (!correlationId || correlationId === ticket.correlationId) return match;
    // Poll delivery binds the signed window to its relay ID before the first offer.
    await tx
      .delete(windows)
      .where(and(eq(windows.ticketId, ticketId), isNull(windows.consumedAt)));
    const [bound] = await tx
      .insert(windows)
      .values({ ...ticket, correlationId })
      .returning();
    if (!bound) invalid();
    return { object, ticket: bound };
  });
}

export async function assembledRead(tx: Db, object: Stored): Promise<Buffer> {
  const parts = await tx
    .select()
    .from(windows)
    .where(eq(windows.objectId, object.id))
    .orderBy(windows.startByte);
  const hash = createHash("sha256");
  const buffers: Buffer[] = [];
  let next = 0;
  for (const part of parts) {
    if (
      !part.body ||
      !part.consumedAt ||
      part.body.length !== part.byteLength ||
      part.startByte !== BigInt(next)
    )
      invalid();
    next += part.byteLength;
    hash.update(part.body);
    buffers.push(part.body);
  }
  if (
    BigInt(next) !== object.byteLength ||
    hash.digest("hex") !== object.sha256
  )
    invalid();
  return Buffer.concat(buffers, next);
}

export async function readRepositoryObject(
  tx: Db,
  request: RepositoryRead | ModelProbe,
  objectId: string,
): Promise<Buffer> {
  const [object] = await tx
    .select()
    .from(objects)
    .where(eq(objects.id, objectId))
    .for("share");
  if (!object?.sealedAt || object.requestDigest !== projectReadDigest(request))
    invalid();
  await requireReadObject(tx, object, await databaseNow(tx));
  return assembledRead(tx, object);
}
