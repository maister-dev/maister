import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ObjectTransferHeaders } from "../../../../runtime/execution-host-object-transfer";

import { createHash } from "node:crypto";

import { and, eq, gt, inArray, isNull, ne, sql } from "drizzle-orm";

import { readWssCommand } from "../../../../runtime/execution-host-control";
import { decodeMachinePublicKey } from "../../../../runtime/execution-host-enrollment";
import {
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  OBJECT_DATA_WINDOW_MS,
  readObjectTransferOffer,
  readObjectWindowOffer,
  verifyObjectHttpsDownload,
  verifyObjectHttpsUpload,
  verifyObjectWindowDownload,
  type ObjectWindowOffer,
} from "../../../../runtime/execution-host-object-transfer";
import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
  parseObjectContentLength,
  parseObjectDigest,
} from "../../../../runtime/object-integrity";
import { executionHostReadRelays } from "@/lib/db/schema";
import { lockPollLease } from "@/lib/execution-host/enrollment/delivery-proof";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import { isApplicationStopping } from "@/lib/server-lifecycle";
import { findAvailableRuntimeObjectSeal } from "../runtime-object-metadata";
import { isMaisterError } from "@/lib/errors";
import {
  readLedgerCommand,
  readLedgerControl,
  renderLedgerControl,
} from "./ledger-control";

type RelayIdentity = Pick<
  typeof executionHostReadRelays.$inferSelect,
  "id" | "sessionId" | "generation" | "request"
>;

function transferOffer(row: RelayIdentity, payload: unknown) {
  const offer = readObjectTransferOffer({
    kind: "transfer",
    sessionId: row.sessionId,
    generation: row.generation.toString(),
    correlationId: row.id,
    payload,
  });
  if (offer.payload.transferId !== row.id)
    throw new Error("The HTTPS object offer has inconsistent ownership");
  return offer;
}

export function readHttpsInputOffer(row: RelayIdentity) {
  if (
    row.request.operation !== "uploadRuntimeObject" ||
    !("transfer" in row.request)
  )
    return null;
  const offer = transferOffer(row, row.request.transfer);
  if (offer.payload.direction !== "toHost")
    throw new Error("The HTTPS input ticket has the wrong direction");
  return {
    offer,
    relay: {
      operation: row.request.operation,
      arguments: row.request.arguments,
    },
  };
}

export function readHttpsMultiWindowOffer(row: RelayIdentity): {
  offer: ObjectWindowOffer;
  relay: { operation: "uploadRuntimeObject"; arguments: [string] };
  offeredTransferId?: string;
} | null {
  if (
    row.request.operation !== "uploadRuntimeObject" ||
    !("multiWindow" in row.request) ||
    !row.request.multiWindow.windowOffer
  ) {
    return null;
  }
  const offer = readObjectWindowOffer({
    kind: "window_offer",
    sessionId: row.sessionId,
    generation: row.generation.toString(),
    correlationId: row.id,
    payload: row.request.multiWindow.windowOffer,
  });
  const offeredTransferId =
    "offeredTransferId" in row.request.multiWindow &&
    typeof (row.request.multiWindow as { offeredTransferId?: unknown })
      .offeredTransferId === "string"
      ? (row.request.multiWindow as { offeredTransferId: string })
          .offeredTransferId
      : undefined;
  return {
    offer,
    relay: {
      operation: row.request.operation,
      arguments: row.request.arguments,
    },
    offeredTransferId,
  };
}

export function readHttpsObjectTransfer(row: RelayIdentity) {
  const request = row.request;
  if (request.operation !== "openRuntimeObjectContent") return null;
  const scope = {
    sessionId: row.sessionId,
    generation: row.generation.toString(),
    correlationId: row.id,
  };
  const command = readWssCommand({
    ...scope,
    kind: "command",
    payload: { operation: request.operation, arguments: request.arguments },
  });
  const offer = transferOffer(row, request.transfer);
  if (offer.payload.direction !== "toWeb")
    throw new Error("The HTTPS read ticket has the wrong direction");
  return {
    command,
    offer,
    arguments: request.arguments,
    expectedReference: request.expectedReference,
  };
}

async function loadTransferRelay(
  db: Db,
  id: string,
): Promise<RelayIdentity | undefined> {
  const [row] = await db
    .select({
      id: executionHostReadRelays.id,
      request: executionHostReadRelays.request,
      sessionId: executionHostReadRelays.sessionId,
      generation: executionHostReadRelays.generation,
    })
    .from(executionHostReadRelays)
    .where(eq(executionHostReadRelays.id, id));
  return row;
}

function hasValidEot2Syntax(authorization: string): boolean {
  const match = /^Bearer eot2\.([A-Za-z0-9_-]{86})$/u.exec(authorization);
  if (!match) return false;
  const decoded = Buffer.from(match[1], "base64url");
  return decoded.length === 64 && decoded.toString("base64url") === match[1];
}

function invalidTicket(): EnrollmentProblem {
  return new EnrollmentProblem(
    401,
    "invalid_transfer_proof",
    "Use the current signed object transfer ticket",
  );
}

function staleTicket(): EnrollmentProblem {
  return new EnrollmentProblem(
    409,
    "object_transfer_expired",
    "Request a fresh object transfer window",
  );
}

function readHeaders(request: Request): ObjectTransferHeaders {
  const declaredLength = request.headers.get("content-length");
  if (
    declaredLength !== null &&
    /^\d+$/u.test(declaredLength) &&
    Number(declaredLength) > MAX_OBJECT_RESPONSE_BYTES
  )
    throw new EnrollmentProblem(
      413,
      "object_transfer_too_large",
      "The object window exceeds 8 MiB",
    );
  const contentLength = parseObjectContentLength(declaredLength);
  const contentDigest = request.headers.get("content-digest");
  const reprDigest = request.headers.get("repr-digest");
  const etag = request.headers.get("etag");
  const contentRange = request.headers.get("content-range");
  if (
    contentLength === null ||
    !contentDigest ||
    !reprDigest ||
    !etag ||
    request.headers.get("if-match") !== etag ||
    (contentRange !== null && contentRange.length > 128) ||
    request.headers.get("content-type") !== "application/octet-stream" ||
    ![null, "identity"].includes(request.headers.get("content-encoding"))
  )
    throw new EnrollmentProblem(
      400,
      "invalid_object_transfer_headers",
      "Provide the sealed object length and digests",
    );
  return { contentLength, contentRange, contentDigest, reprDigest, etag };
}

export async function readRange(
  request: Request,
  length: number,
  deadline: number,
): Promise<{ bytes: Buffer; sha256: string }> {
  const reader = request.body?.getReader();
  const signal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(deadline),
  ]);
  const cancel = (): void => {
    void reader?.cancel(signal.reason).catch(() => undefined);
  };
  const buffer = Buffer.alloc(length);
  const hash = createHash("sha256");
  let offset = 0;

  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    while (reader) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > length)
        throw new EnrollmentProblem(
          413,
          "object_transfer_too_large",
          "The object window exceeds its signed length",
        );
      buffer.set(value, offset);
      hash.update(value);
      offset += value.byteLength;
    }
    if (signal.aborted) throw staleTicket();
    if (offset !== length)
      throw new EnrollmentProblem(
        400,
        "invalid_object_transfer_length",
        "The object window ended before its signed length",
      );
    return { bytes: buffer, sha256: hash.digest("hex") };
  } finally {
    signal.removeEventListener("abort", cancel);
    reader?.releaseLock();
  }
}

export async function uploadHttpsObjectRange(
  db: Db,
  request: Request,
  id: string,
): Promise<void> {
  if (isApplicationStopping())
    throw new EnrollmentProblem(
      503,
      "gateway_draining",
      "Retry after the Web gateway restarts",
    );
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer eot1.")) throw invalidTicket();
  const headers = readHeaders(request);
  const row = await loadTransferRelay(db, id);
  const transfer = row && readHttpsObjectTransfer(row);
  if (!transfer) throw invalidTicket();
  const { offer, expectedReference } = transfer;
  const [objectId, range] = transfer.arguments;
  const expectedContentSha = parseObjectDigest(headers.contentDigest);
  const period = await db.transaction(async (tx) => {
    const { lease, now } = await lockPollLease(tx, offer);
    const key = decodeMachinePublicKey(lease.successorPublicKey);
    if (
      !key ||
      !verifyObjectHttpsUpload(offer, headers, authorization, key.key)
    )
      throw invalidTicket();
    const remaining = Date.parse(offer.payload.expiresAt) - now.getTime();
    if (remaining <= 0 || remaining > OBJECT_DATA_WINDOW_MS)
      throw staleTicket();
    if (expectedReference && expectedReference.objectId !== objectId)
      throw invalidTicket();
    const object = expectedReference ??
      (await findAvailableRuntimeObjectSeal(tx, lease.hostId, objectId));
    if (
      !object ||
      object.sha256 !== offer.payload.sha256 ||
      object.sizeBytes === null
    )
      throw new EnrollmentProblem(
        403,
        "resource_forbidden",
        "The host no longer owns the available object",
      );
    if (
      !expectedContentSha ||
      (!range && expectedContentSha !== offer.payload.sha256) ||
      parseObjectDigest(headers.reprDigest) !== offer.payload.sha256 ||
      headers.etag !== objectEtag(object.generation, offer.payload.sha256) ||
      headers.contentLength !== offer.payload.length ||
      headers.contentLength > MAX_OBJECT_RESPONSE_BYTES ||
      headers.contentRange !==
        (range ? `bytes ${range.start}-${range.end}/${object.sizeBytes}` : null)
    )
      throw new EnrollmentProblem(
        416,
        "range_outside_transfer",
        "Send the exact representation range on the transfer ticket",
      );
    const claimed = await tx
      .update(executionHostReadRelays)
      .set({ transferClaimed: true })
      .where(
        and(
          eq(executionHostReadRelays.id, id),
          eq(executionHostReadRelays.hostId, lease.hostId),
          eq(executionHostReadRelays.state, "running"),
          eq(executionHostReadRelays.transferClaimed, false),
          isNull(executionHostReadRelays.transferBytes),
          gt(executionHostReadRelays.expiresAt, now),
        ),
      )
      .returning({ id: executionHostReadRelays.id });
    if (!claimed[0]) throw staleTicket();
    return remaining;
  });

  try {
    const { bytes, sha256 } = await readRange(
      request,
      headers.contentLength,
      period,
    );
    if (sha256 !== expectedContentSha)
      throw new EnrollmentProblem(
        400,
        "runtime_object_integrity_mismatch",
        "The received bytes do not match the signed digest",
      );
    await db.transaction(async (tx) => {
      const { lease, now } = await lockPollLease(tx, offer);
      const [stored] = await tx
        .update(executionHostReadRelays)
        .set({ transferBytes: bytes, transferClaimed: false })
        .where(
          and(
            eq(executionHostReadRelays.id, id),
            eq(executionHostReadRelays.hostId, lease.hostId),
            eq(executionHostReadRelays.state, "running"),
            eq(executionHostReadRelays.transferClaimed, true),
            gt(executionHostReadRelays.expiresAt, now),
          ),
        )
        .returning({ id: executionHostReadRelays.id });
      if (!stored) throw staleTicket();
    });
  } catch (error) {
    await db
      .update(executionHostReadRelays)
      .set({ transferClaimed: false })
      .where(eq(executionHostReadRelays.id, id));
    throw error;
  }
}

export async function downloadHttpsInputRange(
  db: Db,
  request: Request,
  id: string,
) {
  if (isApplicationStopping())
    throw new EnrollmentProblem(
      503,
      "gateway_draining",
      "Retry after the Web gateway restarts",
    );
  const range = request.headers.get("range");
  const expectedEtag = request.headers.get("if-match");
  const authorization = request.headers.get("authorization");
  if (!expectedEtag || !authorization) throw invalidTicket();

  if (authorization.startsWith("Bearer eot2.")) {
    // Validate eot2 syntax before querying Postgres; full Ed25519 verification
    // needs the stored offer payload and delivery public key loaded below.
    if (!hasValidEot2Syntax(authorization)) throw invalidTicket();
    const [row] = await db
      .select({
        id: executionHostReadRelays.id,
        request: executionHostReadRelays.request,
        sessionId: executionHostReadRelays.sessionId,
        generation: executionHostReadRelays.generation,
      })
      .from(executionHostReadRelays)
      .where(
        and(
          inArray(executionHostReadRelays.state, ["queued", "running"]),
          ne(executionHostReadRelays.windowState, "single"),
          sql`(${executionHostReadRelays.request}->'multiWindow'->'windowOffer'->>'transferId') IS NOT NULL`,
          sql`(${executionHostReadRelays.request}->'multiWindow'->'windowOffer'->>'transferId') = ${id}`,
        ),
      )
      .limit(1);
    const mw = row && readHttpsMultiWindowOffer(row);
    if (!mw || mw.offer.payload.transferId !== id) throw invalidTicket();
    const { offer, relay } = mw;

    return db.transaction(async (tx) => {
      const { lease, now } = await lockPollLease(tx, offer);
      if (!lease.effectiveOperations.includes(MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY))
        throw invalidTicket();
      const key = decodeMachinePublicKey(lease.successorPublicKey);
      if (
        !key ||
        !verifyObjectWindowDownload(
          offer,
          range,
          expectedEtag,
          authorization,
          key.key,
        )
      )
        throw invalidTicket();
      if (Date.parse(offer.payload.expiresAt) <= now.getTime())
        throw staleTicket();
      const witness = await readLedgerCommand(tx, lease.hostId, relay).catch(
        (error: unknown) => {
          if (!isMaisterError(error)) throw error;
          throw new EnrollmentProblem(
            403,
            "resource_forbidden",
            "The host no longer owns the approved input command",
          );
        },
      );
      const mwMeta =
        "multiWindow" in row.request &&
        row.request.multiWindow &&
        typeof row.request.multiWindow === "object"
          ? (row.request.multiWindow as {
              assignmentId?: string;
              commandAttempts?: number;
            })
          : null;
      if (!witness.owner)
        throw new EnrollmentProblem(
          403,
          "resource_forbidden",
          "The upload command has no committed owner",
        );
      if (
        (mwMeta?.commandAttempts !== undefined &&
          witness.owner.command.attempts !== mwMeta.commandAttempts) ||
        (mwMeta?.assignmentId !== undefined &&
          witness.owner.command.executionAssignmentId !== mwMeta.assignmentId)
      )
        throw new EnrollmentProblem(
          403,
          "resource_forbidden",
          "The upload command attempt or assignment changed before delivery",
        );
      const control = renderLedgerControl(relay, witness);
      if (control.operation !== "uploadRuntimeObject")
        throw new Error("The HTTPS input relay identifies another operation");
      const { sha256, sizeBytes, generation } = control.arguments[0].payload;
      const etag = objectEtag(generation, sha256);
      const offsetNum = Number(offer.payload.offset);
      const end = offsetNum + offer.payload.length - 1;
      const expectedRange =
        sizeBytes === 0 ? null : `bytes=${offsetNum}-${end}`;
      if (
        etag !== expectedEtag ||
        sha256 !== offer.payload.objectSha256 ||
        sizeBytes !== offer.payload.totalLength ||
        range !== expectedRange
      )
        throw new EnrollmentProblem(
          416,
          "range_outside_transfer",
          "Request the exact input window on the transfer ticket",
        );
      const [claimed] = await tx
        .update(executionHostReadRelays)
        .set({
          windowState: "window_claimed",
          transferClaimed: true,
        })
        .where(
          and(
            eq(executionHostReadRelays.id, row.id),
            eq(executionHostReadRelays.hostId, lease.hostId),
            eq(executionHostReadRelays.attemptId, offer.payload.attemptId),
            eq(executionHostReadRelays.state, "running"),
            eq(executionHostReadRelays.windowState, "window_ready"),
            eq(executionHostReadRelays.windowIndex, offer.payload.windowIndex),
            eq(executionHostReadRelays.transferClaimed, false),
            gt(executionHostReadRelays.expiresAt, now),
            sql`(${executionHostReadRelays.windowExpiresAt} IS NULL OR ${executionHostReadRelays.windowExpiresAt} > ${now})`,
          ),
        )
        .returning({ bytes: executionHostReadRelays.transferBytes });
      if (
        !claimed?.bytes ||
        claimed.bytes.byteLength !== offer.payload.length
      )
        throw staleTicket();
      return {
        bytes: claimed.bytes,
        etag,
        contentDigest: objectDigest(offer.payload.windowSha256),
        reprDigest: objectDigest(sha256),
        contentRange:
          sizeBytes === 0 ? null : `bytes ${offsetNum}-${end}/${sizeBytes}`,
      };
    });
  }

  if (!authorization.startsWith("Bearer eot1.")) throw invalidTicket();
  const row = await loadTransferRelay(db, id);
  const transfer = row && readHttpsInputOffer(row);
  if (!transfer) throw invalidTicket();
  const { offer, relay } = transfer;

  return db.transaction(async (tx) => {
    const { lease, now } = await lockPollLease(tx, offer);
    const key = decodeMachinePublicKey(lease.successorPublicKey);
    if (
      !key ||
      !verifyObjectHttpsDownload(
        offer,
        range,
        expectedEtag,
        authorization,
        key.key,
      )
    )
      throw invalidTicket();
    if (Date.parse(offer.payload.expiresAt) <= now.getTime())
      throw staleTicket();
    const control = await readLedgerControl(tx, lease.hostId, relay).catch(
      (error: unknown) => {
        if (!isMaisterError(error)) throw error;
        throw new EnrollmentProblem(
          403,
          "resource_forbidden",
          "The host no longer owns the approved input command",
        );
      },
    );
    if (control.operation !== "uploadRuntimeObject")
      throw new Error("The HTTPS input relay identifies another operation");
    const { sha256, sizeBytes, generation } = control.arguments[0].payload;
    const etag = objectEtag(generation, sha256);
    const end = sizeBytes - 1;
    if (
      etag !== expectedEtag ||
      sha256 !== offer.payload.sha256 ||
      sizeBytes !== offer.payload.length ||
      offer.payload.offset !== "0" ||
      range !== (sizeBytes ? `bytes=0-${end}` : null)
    )
      throw new EnrollmentProblem(
        416,
        "range_outside_transfer",
        "Request the exact input representation on the transfer ticket",
      );
    const [claimed] = await tx
      .update(executionHostReadRelays)
      .set({ transferClaimed: true })
      .where(
        and(
          eq(executionHostReadRelays.id, id),
          eq(executionHostReadRelays.hostId, lease.hostId),
          eq(executionHostReadRelays.state, "running"),
          eq(executionHostReadRelays.transferClaimed, false),
          gt(executionHostReadRelays.expiresAt, now),
        ),
      )
      .returning({ bytes: executionHostReadRelays.transferBytes });
    if (!claimed?.bytes || claimed.bytes.byteLength !== sizeBytes)
      throw staleTicket();
    const digest = objectDigest(sha256);
    return {
      bytes: claimed.bytes,
      etag,
      contentDigest: digest,
      reprDigest: digest,
      contentRange: sizeBytes ? `bytes 0-${end}/${sizeBytes}` : null,
    };
  });
}
