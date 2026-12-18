import "server-only";
import { activeMcpProbe } from "./project-mcp-authority";
import { activeSetup } from "./project-setup-authority";
import { activeConfig, configSettlement } from "./project-config-authority";
import { assembledRead, requireReadObject } from "./repository-transfer";
import { activeInspection } from "@/lib/project-registration-intent";

import type { Db } from "./db";
import type { ProjectObject } from "../../../runtime/execution-host-project-operation";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { TransferWindow } from "../../../runtime/project-transfer";

import { createHash, randomUUID } from "node:crypto";
import { and, eq, isNull, lt, sql } from "drizzle-orm";

import { decodeMachinePublicKey } from "../../../runtime/execution-host-enrollment";
import { readProjectReceipt } from "../../../runtime/execution-host-project-operation";
import {
  objectDigest,
  parseObjectContentLength,
  parseObjectDigest,
} from "../../../runtime/object-integrity";
import {
  projectTransferPath,
  readTransferWindow,
  validProjectTransferAuthorization,
} from "../../../runtime/project-transfer";
import {
  projectHostOperations as ops,
  projectTransferObjects as objects,
  projectTransferWindows as windows,
} from "@/lib/db/schema";
import { databaseNow } from "./enrollment/invitations";
import {
  lockPlacementHost,
  readActiveDeliveryLease,
} from "./enrollment/session-lease";
import { EnrollmentProblem } from "./enrollment/problem";
import {
  activeFetch,
  currentProjectLease,
} from "./project-operation-authority";
import { readRange } from "./transports/https-object-data";

function invalid(): never {
  throw new EnrollmentProblem(
    409,
    "project_transfer_expired",
    "A current matching project transfer is required",
  );
}

async function authorizedResult(db: Db, id: string) {
  const [row] = await db.select().from(ops).where(eq(ops.id, id)).for("share");
  if (!row || !row.completedAt || row.appliedAt) invalid();
  const receipt = readProjectReceipt(row.receiptRef);
  if (receipt.phase !== "completed") invalid();
  const claim =
    row.purpose === "registration_inspect"
      ? await activeInspection(db, row)
      : row.purpose === "config_commit" || row.purpose === "config_push"
        ? await configSettlement(db, row)
        : await activeFetch(db, row);
  return { row, result: receipt.result, claim };
}

async function projectInput(tx: Db, operationId: string) {
  const [owner] = await tx
    .select()
    .from(ops)
    .where(eq(ops.id, operationId))
    .for("share");
  const now = await databaseNow(tx);
  if (
    !owner ||
    (owner.purpose !== "config_commit" &&
      owner.purpose !== "mcp_probe" &&
      owner.purpose !== "dependency_setup") ||
    owner.completedAt ||
    !owner.claimToken ||
    !owner.leaseExpiresAt ||
    owner.leaseExpiresAt <= now ||
    owner.deadlineAt <= now
  )
    invalid();
  if (owner.purpose === "mcp_probe") return activeMcpProbe(tx, owner);
  if (owner.purpose === "dependency_setup") return activeSetup(tx, owner);
  const { command, bytes } = await activeConfig(tx, owner);
  if (!("projection" in command) || !bytes) invalid();
  return { command, bytes };
}

/** Each delivery has a separate sealed database record, including retries after losing the HTTP response. */
async function issueProjectInput(
  tx: Db,
  operationId: string,
  current: ActiveDeliveryLease,
  correlationId: string,
) {
  const { command, bytes } = await projectInput(tx, operationId);
  if (command.hostId !== current.hostId || command.storeId !== current.storeId)
    invalid();
  const { projection } = command;
  const now = await databaseNow(tx);
  const [object] = await tx
    .insert(objects)
    .values({
      id: randomUUID(),
      operationId,
      projectId: command.projectId,
      executionHostId: command.hostId,
      hostStoreId: command.storeId,
      direction: "toHost",
      authorityDigest: command.authorityDigest,
      requestDigest: command.requestDigest,
      sha256: projection.sha256,
      byteLength: BigInt(bytes.length),
      expiresAt: new Date(command.deadline),
    })
    .returning();
  const [ticket] = await tx
    .insert(windows)
    .values({
      ticketId: randomUUID(),
      objectId: object.id,
      sessionId: current.sessionId,
      generation: current.generation,
      correlationId,
      startByte: 0n,
      byteLength: bytes.length,
      sha256: projection.sha256,
      body: bytes,
      expiresAt: new Date(
        Math.min(now.getTime() + 30000, object.expiresAt.getTime()),
      ),
    })
    .returning();
  return windowOffer({ ...object, id: projection.objectId }, ticket);
}

export async function issueProjectWindow(
  db: Db,
  id: string,
  lease: ActiveDeliveryLease,
  correlationId: string = randomUUID(),
): Promise<TransferWindow> {
  return db.transaction(async (tx) => {
    const current = await currentProjectLease(tx, lease);
    const [operation] = await tx
      .select({ purpose: ops.purpose, completedAt: ops.completedAt })
      .from(ops)
      .where(eq(ops.id, id));
    if (
      (operation?.purpose === "config_commit" ||
        operation?.purpose === "mcp_probe" ||
        operation?.purpose === "dependency_setup") &&
      !operation.completedAt
    )
      return issueProjectInput(tx, id, current, correlationId);
    const { row, result, claim } = await authorizedResult(tx, id);
    if (
      row.executionHostId !== current.hostId ||
      row.hostStoreId !== current.storeId ||
      !result.byteLength
    )
      invalid();
    const now = await databaseNow(tx);
    await tx
      .insert(objects)
      .values({
        id: result.objectId,
        projectId: row.projectId,
        registrationIntentId: row.registrationIntentId,
        operationId: id,
        executionHostId: row.executionHostId,
        hostStoreId: row.hostStoreId,
        direction: "fromHost",
        authorityDigest: claim.authorityDigest,
        requestDigest: claim.requestDigest,
        sha256: result.sha256,
        byteLength: BigInt(result.byteLength),
        expiresAt: new Date(now.getTime() + 86_400_000),
      })
      .onConflictDoNothing();
    let [object] = await tx
      .select()
      .from(objects)
      .where(eq(objects.id, result.objectId))
      .for("update");
    if (
      !object ||
      object.operationId !== id ||
      object.authorityDigest !== claim.authorityDigest ||
      object.sha256 !== result.sha256 ||
      object.byteLength !== BigInt(result.byteLength) ||
      object.sealedAt ||
      object.direction !== "fromHost" ||
      object.requestDigest !== row.requestDigest
    )
      invalid();
    if (object.expiresAt <= now) {
      [object] = await tx
        .update(objects)
        .set({ expiresAt: sql`statement_timestamp()+interval '24 hours'` })
        .where(eq(objects.id, object.id))
        .returning();
    }
    const [prior] = await tx
      .select()
      .from(windows)
      .where(eq(windows.objectId, object.id));
    if (prior) {
      if (prior.consumedAt) invalid();
      if (
        prior.expiresAt > now &&
        prior.sessionId === current.sessionId &&
        prior.generation === current.generation &&
        prior.correlationId === correlationId
      )
        return windowOffer(object, prior);
      await tx
        .delete(windows)
        .where(
          and(eq(windows.ticketId, prior.ticketId), isNull(windows.consumedAt)),
        );
    }
    const [ticket] = await tx
      .insert(windows)
      .values({
        ticketId: randomUUID(),
        objectId: object.id,
        sessionId: current.sessionId,
        generation: current.generation,
        correlationId,
        startByte: 0n,
        byteLength: result.byteLength,
        sha256: result.sha256,
        expiresAt: new Date(
          Math.min(now.getTime() + 30_000, object.expiresAt.getTime()),
        ),
      })
      .returning();
    if (!ticket) invalid();
    return windowOffer(object, ticket);
  });
}

export function windowOffer(
  object: typeof objects.$inferSelect,
  ticket: typeof windows.$inferSelect,
): TransferWindow {
  return readTransferWindow({
    ticketId: ticket.ticketId,
    objectId: object.id,
    hostId: object.executionHostId,
    storeId: object.hostStoreId,
    sessionId: ticket.sessionId,
    generation: ticket.generation.toString(),
    correlationId: ticket.correlationId,
    direction: object.direction,
    offset: Number(ticket.startByte),
    length: ticket.byteLength,
    sha256: ticket.sha256,
    expiresAt: ticket.expiresAt.toISOString(),
  });
}

async function authorizedWindow(tx: Db, request: Request, ticketId: string) {
  const [match] = await tx
    .select({ object: objects, ticket: windows })
    .from(windows)
    .innerJoin(objects, eq(objects.id, windows.objectId))
    .where(eq(windows.ticketId, ticketId))
    .for("update");
  if (!match || match.ticket.consumedAt || match.object.sealedAt) invalid();
  const { object, ticket } = match;
  const input =
    object.direction === "toHost" && object.operationId
      ? await projectInput(tx, object.operationId)
      : null;
  if (
    object.direction === "toHost" &&
    (!input ||
      input.command.projection.sha256 !== object.sha256 ||
      input.command.projection.byteLength !== Number(object.byteLength) ||
      input.command.authorityDigest !== object.authorityDigest ||
      input.command.requestDigest !== object.requestDigest)
  )
    invalid();
  const offer = windowOffer(
    input ? { ...object, id: input.command.projection.objectId } : object,
    ticket,
  );
  const url = new URL(request.url);
  if (
    request.method !== (offer.direction === "fromHost" ? "PUT" : "GET") ||
    url.pathname !== projectTransferPath(ticketId) ||
    url.search
  )
    invalid();
  await lockPlacementHost(tx, offer.hostId);
  const lease = await readActiveDeliveryLease(tx, offer.hostId);
  if (
    !lease ||
    lease.sessionId !== ticket.sessionId ||
    lease.generation !== ticket.generation ||
    lease.storeId !== offer.storeId
  )
    invalid();
  const key = decodeMachinePublicKey(lease.successorPublicKey);
  if (
    !key ||
    !validProjectTransferAuthorization(
      offer,
      key.key,
      request.headers.get("authorization"),
    )
  )
    throw new EnrollmentProblem(
      401,
      "invalid_project_transfer_proof",
      "Authenticate the project transfer",
    );
  const now = await databaseNow(tx);
  if (ticket.expiresAt <= now || object.expiresAt <= now) invalid();
  if (input) return { ticket, object, offer, now };
  if (!object.operationId) {
    await requireReadObject(tx, object, now);
    return { ticket, object, offer, now };
  }
  const { result, claim } = await authorizedResult(tx, object.operationId);
  if (
    result.objectId !== object.id ||
    result.sha256 !== offer.sha256 ||
    result.byteLength !== offer.length ||
    offer.offset !== 0 ||
    claim.authorityDigest !== object.authorityDigest
  )
    invalid();
  return { ticket, object, offer, now };
}

export async function redeemProjectWindow(
  db: Db,
  request: Request,
  ticketId: string,
): Promise<Response> {
  const settle = async (
    tx: Db,
    upload?: Buffer,
  ): Promise<Response> => {
    const { ticket, object, offer, now } = await authorizedWindow(
      tx,
      request,
      ticketId,
    );
    const bytes = upload ?? ticket.body;
    if (
      !bytes ||
      createHash("sha256").update(bytes).digest("hex") !== offer.sha256
    )
      invalid();
    await tx
      .update(windows)
      .set({ body: bytes, consumedAt: now })
      .where(eq(windows.ticketId, ticketId));
    if (ticket.startByte + BigInt(ticket.byteLength) === object.byteLength) {
      if (!object.operationId) await assembledRead(tx, object);
      await tx
        .update(objects)
        .set({ sealedAt: now })
        .where(eq(objects.id, object.id));
    }
    const headers = { "cache-control": "private, no-store, no-transform" };
    return upload
      ? new Response(null, { status: 204, headers })
      : new Response(new Uint8Array(bytes), {
          status: 200,
          headers: {
            ...headers,
            "content-type": "application/octet-stream",
            "content-digest": objectDigest(offer.sha256),
            "content-length": String(bytes.length),
          },
        });
  };
  if (request.method !== "PUT") {
    return db.transaction((tx) => settle(tx));
  }
  const { offer } = await db.transaction((tx) =>
    authorizedWindow(tx, request, ticketId),
  );
  if (
    parseObjectContentLength(request.headers.get("content-length")) !==
      offer.length ||
    parseObjectDigest(request.headers.get("content-digest")) !== offer.sha256 ||
    request.headers.get("content-type") !== "application/octet-stream" ||
    request.headers.has("content-encoding")
  )
    invalid();
  const incoming = await readRange(request, offer.length, 15_000);
  if (incoming.sha256 !== offer.sha256) invalid();
  return db.transaction((tx) => settle(tx, incoming.bytes));
}

export async function readSealedProjectObject(
  db: Db,
  id: string,
  object: ProjectObject,
): Promise<Buffer> {
  return db.transaction(async (tx) => {
    const { result } = await authorizedResult(tx, id);
    if (
      result.objectId !== object.objectId ||
      result.byteLength !== object.byteLength ||
      result.sha256 !== object.sha256
    )
      invalid();
    if (result.byteLength === 0) return Buffer.alloc(0);
    const [row] = await tx
      .select({
        body: windows.body,
        sealed: objects.sealedAt,
        consumed: windows.consumedAt,
      })
      .from(objects)
      .innerJoin(windows, eq(windows.objectId, objects.id))
      .where(and(eq(objects.id, result.objectId), eq(objects.operationId, id)))
      .for("share");
    if (
      !row?.sealed ||
      !row.consumed ||
      !row.body ||
      row.body.length !== result.byteLength ||
      createHash("sha256").update(row.body).digest("hex") !== result.sha256
    )
      invalid();
    return row.body;
  });
}

export async function purgeExpiredProjectTransfers(db: Db): Promise<number> {
  const removed = await db
    .delete(objects)
    .where(
      and(
        lt(objects.expiresAt, sql`now()`),
        sql`NOT EXISTS (SELECT FROM project_host_operations op WHERE op.id=${objects.operationId} AND op.applied_at IS NULL AND op.state<>'cancelled')`,
        sql`NOT EXISTS (SELECT FROM project_registration_intents i WHERE i.id=${objects.registrationIntentId} AND i.state='reviewed' AND i.manifest_digest=${objects.sha256})`,
      ),
    )
    .returning({ id: objects.id });
  return removed.length;
}
