import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";
import type { ScratchUploadedFileInput } from "./types";

import { createHash, randomUUID } from "node:crypto";

import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { MAX_OBJECT_RESPONSE_BYTES } from "../../../runtime/object-transfer-windows";
import { parseObjectDigest } from "../../../runtime/object-integrity";

import {
  normalizeScratchUploadMimeType,
  sanitizeScratchUploadFileName,
  SCRATCH_MAX_UPLOAD_FILE_BYTES,
  SCRATCH_MAX_UPLOAD_FILES,
  SCRATCH_MAX_UPLOAD_TOTAL_BYTES,
} from "./canonical-input";
import { ownScratch, personalScope, scratchError } from "./external-view";
import {
  resolveScratchEffectivePlacement,
  resolveScratchLaunchPlacementOptions,
} from "./placement";
import { unavailableScratchRun } from "./visibility";

import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  executionAssignments,
  executionHosts,
  externalScratchInputDrafts,
  projects,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { evaluateHostCapability } from "@/lib/execution-host/capability-decision";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { handleExt } from "@/lib/tokens/ext-handler";
import {
  externalRequestDigest,
  operationKey,
} from "@/lib/tokens/external-operation-key";
import { auditedResponse } from "@/lib/tokens/project-write";
import { lockPublicProjectAuthority } from "@/lib/tokens/public-project-authority";
import { tokenHasScope } from "@/lib/tokens/scopes";

const log = pino({
  name: "external-scratch-inputs",
  level: process.env.LOG_LEVEL ?? "info",
});

const DRAFT_TTL_MS = 15 * 60_000;
const PUT_BODY_TIMEOUT_MS = 60_000;
const MAX_ACTIVE_DRAFTS_PER_TOKEN = 32;
const MAX_ACTIVE_DRAFTS_PER_USER = 64;

const reserveBodySchema = z.strictObject({
  name: z.string().min(1).max(512),
  size: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mediaType: z.string().min(1).max(512),
  runId: z.string().min(1).max(256).optional(),
});

export const externalScratchInputIdsSchema = z
  .array(z.string().min(1).max(256))
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, "Duplicate inputId");

type DraftRow = typeof externalScratchInputDrafts.$inferSelect;
type Audit = { request: Request; endpoint: string; context: ExtCtx };

function coarseMediaKind(mediaType: string): string {
  const prefix = mediaType.split("/")[0]?.trim().toLowerCase() ?? "";

  if (["text", "image", "audio", "video", "application"].includes(prefix)) {
    return prefix;
  }

  return "other";
}

function declaredSizeClass(size: number): string {
  if (size === 0) return "zero";
  if (size <= 1024 * 1024) return "le_1m";
  if (size <= MAX_OBJECT_RESPONSE_BYTES) return "le_8m";

  return "le_25m";
}

function hashDraftIdempotencyKey(rawKey: string): string {
  return "v1:" + contentDigest(["external-key/v1", rawKey]);
}

function draftPutPath(slug: string, uploadId: string): string {
  return (
    "/api/v1/ext/projects/" +
    encodeURIComponent(slug) +
    "/scratch-runs/inputs/" +
    encodeURIComponent(uploadId) +
    "/content"
  );
}

function serializeDraft(slug: string, row: DraftRow, nowMs = Date.now()) {
  const consumed = row.consumedAt !== null;
  const expired =
    !consumed && (row.status === "expired" || row.expiresAt.getTime() <= nowMs);
  const status = consumed ? "consumed" : expired ? "expired" : row.status;

  return {
    uploadId: row.id,
    status,
    ...(status === "sealed" && row.inputId ? { inputId: row.inputId } : {}),
    ...(status === "reserved" ? { putPath: draftPutPath(slug, row.id) } : {}),
    expiresAt: row.expiresAt.toISOString(),
  };
}

async function resolveProjectOrUnavailable(db: Db, projectId: string) {
  const [target] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (!target || target.archivedAt) throw unavailableScratchRun();

  return target;
}

async function resolveHostUploadCap(
  tx: Db,
  hostId: string,
  declaredSize: number,
): Promise<number> {
  const [host] = await tx
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId))
    .limit(1);
  const lease =
    host?.kind === "outbound"
      ? await readActiveDeliveryLease(tx, host.id)
      : null;
  const baseDecision = evaluateHostCapability(host, lease, {
    kind: "data_plane_media",
  });

  if (!baseDecision.allowed) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The execution host does not support uploaded file attachments",
      { details: { reason: baseDecision.reason } },
    );
  }

  const multiWindowAllowed =
    host!.kind !== "outbound" ||
    evaluateHostCapability(host, lease, {
      kind: "data_plane_media",
      requireMultiWindowUpload: true,
    }).allowed;
  const maxBytesAllowed = multiWindowAllowed
    ? SCRATCH_MAX_UPLOAD_FILE_BYTES
    : MAX_OBJECT_RESPONSE_BYTES;

  if (declaredSize > maxBytesAllowed) {
    throw new MaisterError(
      "PRECONDITION",
      "The execution host does not support uploads larger than 8 MiB",
      { details: { reason: "multi_window_upload_unsupported" } },
    );
  }

  return maxBytesAllowed;
}

async function resolveNegotiatedMaxUploadBytes(
  tx: Db,
  args: {
    project: typeof projects.$inferSelect;
    ownerUserId: string;
    runId: string | null;
    declaredSize: number;
  },
): Promise<{
  maxBytesAllowed: number;
  attempt: string | null;
  epoch: number | null;
}> {
  if (args.declaredSize > SCRATCH_MAX_UPLOAD_FILE_BYTES) {
    throw new MaisterError(
      "PRECONDITION",
      "Uploaded file exceeds the maximum allowed size",
      { details: { reason: "file_limit_exceeded" } },
    );
  }

  if (args.runId) {
    const [row] = await tx
      .select({
        ownershipKind: workspaces.ownershipKind,
        assignmentId: runs.executionAssignmentId,
        epoch: executionAssignments.epoch,
        hostId: executionAssignments.executionHostId,
      })
      .from(runs)
      .leftJoin(workspaces, eq(workspaces.runId, runs.id))
      .leftJoin(
        executionAssignments,
        eq(executionAssignments.id, runs.executionAssignmentId),
      )
      .where(eq(runs.id, args.runId))
      .limit(1);

    if (!row) throw unavailableScratchRun();

    if (row.ownershipKind !== "host_owned") {
      return {
        maxBytesAllowed: SCRATCH_MAX_UPLOAD_FILE_BYTES,
        attempt: row.assignmentId ?? null,
        epoch: row.epoch ?? null,
      };
    }

    if (!row.hostId) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "No active execution host is assigned for this Scratch Run",
        { details: { reason: "host_unavailable" } },
      );
    }

    const maxBytesAllowed = await resolveHostUploadCap(
      tx,
      row.hostId,
      args.declaredSize,
    );

    return {
      maxBytesAllowed,
      attempt: row.assignmentId ?? null,
      epoch: row.epoch ?? null,
    };
  }

  // Launch draft (no existing runId): inspect effective project placement.
  const effective = await resolveScratchEffectivePlacement(tx, args.project);

  if (!effective.addressed) {
    return {
      maxBytesAllowed: SCRATCH_MAX_UPLOAD_FILE_BYTES,
      attempt: null,
      epoch: null,
    };
  }

  if (effective.targetHostId) {
    const maxBytesAllowed = await resolveHostUploadCap(
      tx,
      effective.targetHostId,
      args.declaredSize,
    );

    return { maxBytesAllowed, attempt: null, epoch: null };
  }

  if (effective.mode === "auto_any_eligible") {
    const options = await resolveScratchLaunchPlacementOptions(
      tx,
      args.project,
      args.ownerUserId,
    );
    const uploadCapable = options.candidates.filter(
      (c) => c.ready && c.supportsUploads,
    );

    if (uploadCapable.length === 0) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "No eligible execution host supports uploaded file attachments",
        { details: { reason: "data_plane_unsupported" } },
      );
    }

    // Check if any ready upload-capable candidate supports > 8 MiB.
    let supports25MiB = uploadCapable.some(
      (c) =>
        c.transport === "local_direct" || c.transport === "addressed_direct",
    );

    if (!supports25MiB && args.declaredSize > MAX_OBJECT_RESPONSE_BYTES) {
      const outboundIds = uploadCapable.map((c) => c.id);
      const hosts = await tx
        .select()
        .from(executionHosts)
        .where(inArray(executionHosts.id, outboundIds));

      for (const host of hosts) {
        const lease = await readActiveDeliveryLease(tx, host.id);

        if (
          evaluateHostCapability(host, lease, {
            kind: "data_plane_media",
            requireMultiWindowUpload: true,
          }).allowed
        ) {
          supports25MiB = true;
          break;
        }
      }
    }

    const maxBytesAllowed = supports25MiB
      ? SCRATCH_MAX_UPLOAD_FILE_BYTES
      : MAX_OBJECT_RESPONSE_BYTES;

    if (args.declaredSize > maxBytesAllowed) {
      throw new MaisterError(
        "PRECONDITION",
        "No eligible execution host supports uploads larger than 8 MiB",
        { details: { reason: "multi_window_upload_unsupported" } },
      );
    }

    return { maxBytesAllowed, attempt: null, epoch: null };
  }

  // Unresolved addressed placement (e.g. implicit_configured_direct or
  // project_default_outbound with targetHostId: null) must refuse rather than
  // silently advertising a 25 MiB cap for an unavailable host.
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "No eligible execution host is available for Scratch uploads",
    {
      details: {
        reason:
          effective.mode === "project_default_outbound"
            ? "outbound_lease_inactive"
            : "host_unavailable",
      },
    },
  );
}

async function enforceDraftScopeInTx(
  tx: Db,
  context: ExtCtx,
  runId: string | null,
) {
  const issuer = personalScope(context);

  if (runId) {
    if (!tokenHasScope(context.actor.scopes, "scratch:message")) {
      throw new MaisterError("UNAUTHORIZED", "Missing scratch:message scope");
    }
    await lockPublicProjectAuthority(
      tx,
      issuer,
      issuer.projectId,
      ["scratch:message"],
      ["operateScratchRun"],
    );
    await ownScratch(tx, context, runId);

    return;
  }

  if (!tokenHasScope(context.actor.scopes, "scratch:start")) {
    throw new MaisterError("UNAUTHORIZED", "Missing scratch:start scope");
  }
  await lockPublicProjectAuthority(
    tx,
    issuer,
    issuer.projectId,
    ["scratch:start"],
    ["launchRun"],
  );
}

async function readBoundedBinaryBody(
  request: Request,
  args: {
    declaredSize: number;
    maxBytesAllowed: number;
    declaredSha256: string;
  },
): Promise<Buffer> {
  const contentType = request.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();

  if (contentType !== "application/octet-stream") {
    throw new MaisterError("CONFIG", "Expected application/octet-stream", {
      details: { reason: "unsupported_media_type" },
    });
  }

  const headerDigest = request.headers.get("content-digest");

  if (headerDigest !== null) {
    const parsed = parseObjectDigest(headerDigest);

    if (parsed !== args.declaredSha256) {
      throw new MaisterError("CONFIG", "Upload digest mismatch", {
        details: { reason: "upload_digest_mismatch" },
      });
    }
  }

  if (!request.body) {
    if (args.declaredSize !== 0) {
      throw new MaisterError("CONFIG", "Upload size mismatch", {
        details: { reason: "upload_size_mismatch" },
      });
    }
    const emptySha = createHash("sha256").update(Buffer.alloc(0)).digest("hex");

    if (emptySha !== args.declaredSha256) {
      throw new MaisterError("CONFIG", "Upload digest mismatch", {
        details: { reason: "upload_digest_mismatch" },
      });
    }

    return Buffer.alloc(0);
  }

  const deadline = AbortSignal.timeout(PUT_BODY_TIMEOUT_MS);
  const signal = streamAbortSignal(request.signal, deadline);
  const translateAbort = (error: unknown): never => {
    if (error instanceof MaisterError) throw error;
    if (deadline.aborted) {
      throw new MaisterError("CONFIG", "Upload body timed out", {
        details: { reason: "upload_timeout" },
      });
    }
    throw new MaisterError("CONFIG", "Upload body was interrupted", {
      cause: error,
      details: { reason: "transfer_interrupted" },
    });
  };

  try {
    signal.throwIfAborted();
  } catch (error) {
    translateAbort(error);
  }
  const reader = request.body.getReader();
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };

  signal.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  const hasher = createHash("sha256");
  let totalRead = 0;
  let complete = false;

  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();

      signal.throwIfAborted();
      if (next.done) {
        complete = true;
        break;
      }
      totalRead += next.value.byteLength;
      if (
        totalRead > SCRATCH_MAX_UPLOAD_FILE_BYTES ||
        totalRead > args.maxBytesAllowed
      ) {
        throw new MaisterError(
          "PRECONDITION",
          "Uploaded file exceeds negotiated byte limit",
          { details: { reason: "file_limit_exceeded" } },
        );
      }
      if (totalRead > args.declaredSize) {
        throw new MaisterError("CONFIG", "Upload size mismatch", {
          details: { reason: "upload_size_mismatch" },
        });
      }
      hasher.update(next.value);
      chunks.push(next.value);
    }
  } catch (error) {
    translateAbort(error);
  } finally {
    signal.removeEventListener("abort", abort);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (totalRead !== args.declaredSize) {
    throw new MaisterError("CONFIG", "Upload size mismatch", {
      details: { reason: "upload_size_mismatch" },
    });
  }

  const actualSha = hasher.digest("hex");

  if (actualSha !== args.declaredSha256) {
    throw new MaisterError("CONFIG", "Upload digest mismatch", {
      details: { reason: "upload_digest_mismatch" },
    });
  }

  return Buffer.concat(chunks, totalRead);
}

async function reserveDraft(db: Db, audit: Audit, slug: string) {
  const { request, context } = audit;
  const { actor, projectId } = context;
  const { ownerUserId } = personalScope(context);

  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/json"
  ) {
    return privateJson({ code: "CONFIG", message: "JSON required" }, 415);
  }

  const rawKey = request.headers.get("Idempotency-Key");
  const parsedKey = operationKey.safeParse(rawKey);

  if (!parsedKey.success) {
    throw new MaisterError("CONFIG", "Missing or invalid Idempotency-Key");
  }

  const rawBody = await readBoundedJson(request, 65536);
  const rawRunId =
    rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>).runId
      : undefined;
  const requiredScope =
    typeof rawRunId === "string" && rawRunId.length > 0
      ? "scratch:message"
      : "scratch:start";

  if (!tokenHasScope(actor.scopes, requiredScope)) {
    throw new MaisterError(
      "UNAUTHORIZED",
      `Missing required scope ${requiredScope}`,
    );
  }

  const parsed = reserveBodySchema.safeParse(rawBody);

  if (!parsed.success) {
    throw new MaisterError("CONFIG", "Invalid Scratch upload reservation");
  }

  const body = parsed.data;
  const safeName = sanitizeScratchUploadFileName(body.name);
  const mediaType = normalizeScratchUploadMimeType(body.mediaType);
  const runId = body.runId ?? null;
  const idemHash = hashDraftIdempotencyKey(parsedKey.data);
  const reqDigest = externalRequestDigest({
    name: body.name,
    size: body.size,
    sha256: body.sha256,
    mediaType,
    runId,
  });

  const runReserveTx = () =>
    db.transaction(async (tx) => {
      await enforceDraftScopeInTx(tx, context, runId);
      const targetProject = await resolveProjectOrUnavailable(tx, projectId);

      const [existing] = await tx
        .select()
        .from(externalScratchInputDrafts)
        .where(
          and(
            eq(externalScratchInputDrafts.tokenId, actor.tokenId),
            eq(externalScratchInputDrafts.projectId, projectId),
            eq(externalScratchInputDrafts.idempotencyKey, idemHash),
          ),
        )
        .limit(1);

      if (existing) {
        if (existing.requestDigest !== reqDigest) {
          throw new MaisterError(
            "CONFLICT",
            "Idempotency-Key already used with a different upload payload",
            { details: { reason: "idempotency_payload_mismatch" } },
          );
        }
        const payload = serializeDraft(slug, existing);

        return auditedResponse(tx, audit, payload, 200);
      }

      const now = new Date();

      // Serialize per-owner active draft quota checks across concurrent
      // launch/follow-up/cross-project reservations.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${"scratch-input-quota:" + ownerUserId}, 0))`,
      );

      const [activeCounts] = await tx
        .select({
          tokenActive: sql<number>`count(*) filter (where ${externalScratchInputDrafts.tokenId} = ${actor.tokenId})::int`,
          userActive: sql<number>`count(*)::int`,
        })
        .from(externalScratchInputDrafts)
        .where(
          and(
            eq(externalScratchInputDrafts.ownerUserId, ownerUserId),
            isNull(externalScratchInputDrafts.consumedAt),
            inArray(externalScratchInputDrafts.status, [
              "reserved",
              "staged",
              "sealed",
            ]),
            gt(externalScratchInputDrafts.expiresAt, now),
          ),
        );

      if (
        (activeCounts?.tokenActive ?? 0) >= MAX_ACTIVE_DRAFTS_PER_TOKEN ||
        (activeCounts?.userActive ?? 0) >= MAX_ACTIVE_DRAFTS_PER_USER
      ) {
        throw new MaisterError(
          "BUDGET_EXCEEDED",
          "Too many active Scratch upload drafts",
          { details: { reason: "upload_quota_exceeded" } },
        );
      }

      const { maxBytesAllowed, attempt, epoch } =
        await resolveNegotiatedMaxUploadBytes(tx, {
          project: targetProject,
          ownerUserId,
          runId,
          declaredSize: body.size,
        });

      const expiresAt = new Date(now.getTime() + DRAFT_TTL_MS);
      const [inserted] = await tx
        .insert(externalScratchInputDrafts)
        .values({
          tokenId: actor.tokenId,
          ownerUserId,
          projectId,
          runId,
          idempotencyKey: idemHash,
          requestDigest: reqDigest,
          fileName: body.name,
          safeName,
          mediaType,
          declaredSize: body.size,
          declaredSha256: body.sha256,
          maxBytesAllowed,
          status: "reserved",
          expiresAt,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const payload = serializeDraft(slug, inserted, now.getTime());

      log.info(
        {
          runId,
          attempt,
          epoch,
          mediaKind: coarseMediaKind(mediaType),
          declaredSizeClass: declaredSizeClass(body.size),
          receiptState: payload.status,
        },
        "scratch-external-input-reserved",
      );

      return auditedResponse(tx, audit, payload, 200);
    });

  try {
    return await runReserveTx();
  } catch (error) {
    if (pgErrorOf(error)?.code === "23505") {
      return await runReserveTx();
    }
    throw error;
  }
}

async function readDraftStatus(
  db: Db,
  audit: Audit,
  slug: string,
  uploadId: string,
) {
  const { context } = audit;
  const { actor, projectId } = context;
  const { ownerUserId } = personalScope(context);

  return db.transaction(async (tx) => {
    await resolveProjectOrUnavailable(tx, projectId);
    const [row] = await tx
      .select()
      .from(externalScratchInputDrafts)
      .where(
        and(
          eq(externalScratchInputDrafts.id, uploadId),
          eq(externalScratchInputDrafts.tokenId, actor.tokenId),
          eq(externalScratchInputDrafts.ownerUserId, ownerUserId),
          eq(externalScratchInputDrafts.projectId, projectId),
        ),
      )
      .limit(1);

    if (!row) throw unavailableScratchRun();
    await enforceDraftScopeInTx(tx, context, row.runId);

    return privateJson(serializeDraft(slug, row));
  });
}

async function uploadDraftBytes(
  db: Db,
  audit: Audit,
  slug: string,
  uploadId: string,
) {
  const { request, context } = audit;
  const { actor, projectId } = context;
  const { ownerUserId } = personalScope(context);

  if (
    request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
    "application/octet-stream"
  ) {
    return privateJson(
      { code: "CONFIG", message: "application/octet-stream required" },
      415,
    );
  }

  const preCheck = await db.transaction(async (tx) => {
    await resolveProjectOrUnavailable(tx, projectId);
    const [row] = await tx
      .select()
      .from(externalScratchInputDrafts)
      .where(
        and(
          eq(externalScratchInputDrafts.id, uploadId),
          eq(externalScratchInputDrafts.tokenId, actor.tokenId),
          eq(externalScratchInputDrafts.ownerUserId, ownerUserId),
          eq(externalScratchInputDrafts.projectId, projectId),
        ),
      )
      .for("update");

    if (!row) throw unavailableScratchRun();
    await enforceDraftScopeInTx(tx, context, row.runId);

    const now = new Date();

    if (row.consumedAt !== null) {
      throw new MaisterError("CONFLICT", "Upload draft already consumed", {
        details: { reason: "upload_already_consumed" },
      });
    }
    if (row.status === "expired" || row.expiresAt.getTime() <= now.getTime()) {
      await tx
        .update(externalScratchInputDrafts)
        .set({ status: "expired", bytes: null, updatedAt: now })
        .where(eq(externalScratchInputDrafts.id, row.id));

      return { expired: true as const };
    }
    if (row.status === "failed") {
      throw new MaisterError("CONFLICT", "Upload draft failed", {
        details: { reason: "upload_not_sealed" },
      });
    }

    return { expired: false as const, row };
  });

  if (preCheck.expired) {
    throw new MaisterError("CONFLICT", "Upload draft expired", {
      details: { reason: "upload_expired" },
    });
  }

  const buffer = await readBoundedBinaryBody(request, {
    declaredSize: preCheck.row.declaredSize,
    maxBytesAllowed: preCheck.row.maxBytesAllowed,
    declaredSha256: preCheck.row.declaredSha256,
  });

  const sealed = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(externalScratchInputDrafts)
      .where(
        and(
          eq(externalScratchInputDrafts.id, uploadId),
          eq(externalScratchInputDrafts.tokenId, actor.tokenId),
          eq(externalScratchInputDrafts.ownerUserId, ownerUserId),
          eq(externalScratchInputDrafts.projectId, projectId),
        ),
      )
      .for("update");

    if (!locked) throw unavailableScratchRun();
    await enforceDraftScopeInTx(tx, context, locked.runId);

    const now = new Date();

    if (locked.consumedAt !== null) {
      throw new MaisterError("CONFLICT", "Upload draft already consumed", {
        details: { reason: "upload_already_consumed" },
      });
    }
    if (
      locked.status === "expired" ||
      locked.expiresAt.getTime() <= now.getTime()
    ) {
      await tx
        .update(externalScratchInputDrafts)
        .set({ status: "expired", bytes: null, updatedAt: now })
        .where(eq(externalScratchInputDrafts.id, locked.id));

      return { expired: true as const };
    }
    if (locked.status === "failed") {
      throw new MaisterError("CONFLICT", "Upload draft failed", {
        details: { reason: "upload_not_sealed" },
      });
    }

    if (locked.status === "sealed" && locked.inputId) {
      const payload = serializeDraft(slug, locked, now.getTime());

      return {
        expired: false as const,
        response: await auditedResponse(tx, audit, payload, 200),
      };
    }

    const inputId = randomUUID();
    const [updated] = await tx
      .update(externalScratchInputDrafts)
      .set({
        status: "sealed",
        inputId,
        bytes: buffer,
        updatedAt: now,
      })
      .where(eq(externalScratchInputDrafts.id, locked.id))
      .returning();

    const payload = serializeDraft(slug, updated, now.getTime());

    log.info(
      {
        runId: updated.runId,
        attempt: null,
        epoch: null,
        mediaKind: coarseMediaKind(updated.mediaType),
        declaredSizeClass: declaredSizeClass(updated.declaredSize),
        receiptState: payload.status,
      },
      "scratch-external-input-sealed",
    );

    return {
      expired: false as const,
      response: await auditedResponse(tx, audit, payload, 200),
    };
  });

  if (sealed.expired) {
    throw new MaisterError("CONFLICT", "Upload draft expired", {
      details: { reason: "upload_expired" },
    });
  }

  return sealed.response;
}

async function resolveInputScopeLabel(args: {
  db: Db;
  actor: ExtCtx["actor"];
  projectId: string;
  uploadId?: string;
}): Promise<string> {
  if (args.uploadId && args.actor.ownerUserId) {
    const [row] = await args.db
      .select({ runId: externalScratchInputDrafts.runId })
      .from(externalScratchInputDrafts)
      .where(
        and(
          eq(externalScratchInputDrafts.id, args.uploadId),
          eq(externalScratchInputDrafts.tokenId, args.actor.tokenId),
          eq(externalScratchInputDrafts.ownerUserId, args.actor.ownerUserId),
          eq(externalScratchInputDrafts.projectId, args.projectId),
        ),
      )
      .limit(1);

    if (row) {
      return row.runId ? "scratch:message" : "scratch:start";
    }
  }

  if (tokenHasScope(args.actor.scopes, "scratch:start")) {
    return "scratch:start";
  }
  if (tokenHasScope(args.actor.scopes, "scratch:message")) {
    return "scratch:message";
  }

  return "scratch:start";
}

export async function scratchInputResponse(
  request: Request,
  { slug, uploadId }: { slug: string; uploadId?: string },
  action: "reserve" | "status" | "upload",
) {
  const db = getDb();
  const method =
    action === "reserve" ? "POST" : action === "upload" ? "PUT" : "GET";
  const endpoint =
    method +
    " /api/v1/ext/projects/[slug]/scratch-runs/inputs" +
    (action === "status"
      ? "/[uploadId]"
      : action === "upload"
        ? "/[uploadId]/content"
        : "");

  return handleExt(
    request,
    {
      slug,
      db,
      method,
      endpoint,
      scopeLabel: "scratch:start",
      resolveScopeLabel: ({ actor, projectId, db: d }) =>
        resolveInputScopeLabel({ db: d, actor, projectId, uploadId }),
      publicCredentials: ["P"],
      successAuditInWork: action !== "status",
    },
    async (context) => {
      try {
        if (new URL(request.url).searchParams.size > 0) {
          return privateJson({ code: "CONFIG", message: "Invalid query" }, 400);
        }
        if (action === "reserve") {
          return await reserveDraft(db, { request, endpoint, context }, slug);
        }
        if (!uploadId) throw unavailableScratchRun();
        if (action === "status") {
          return await readDraftStatus(
            db,
            { request, endpoint, context },
            slug,
            uploadId,
          );
        }

        return await uploadDraftBytes(
          db,
          { request, endpoint, context },
          slug,
          uploadId,
        );
      } catch (error) {
        return scratchError(error);
      }
    },
  );
}

function validateDraftForTurn(
  row: DraftRow,
  expectedRunId: string | null,
  nowMs: number,
) {
  if (row.runId !== expectedRunId) {
    throw new MaisterError(
      "PRECONDITION",
      "Upload draft is bound to a different Scratch target",
      { details: { reason: "invalid_file_reference" } },
    );
  }
  if (row.consumedAt !== null) {
    throw new MaisterError("CONFLICT", "Upload draft already consumed", {
      details: { reason: "upload_already_consumed" },
    });
  }
  if (row.status === "expired" || row.expiresAt.getTime() <= nowMs) {
    throw new MaisterError("CONFLICT", "Upload draft expired", {
      details: { reason: "upload_expired" },
    });
  }
  if (row.status !== "sealed" || !row.bytes) {
    throw new MaisterError("CONFLICT", "Upload draft is not sealed", {
      details: { reason: "upload_not_sealed" },
    });
  }
  if (row.bytes.byteLength !== row.declaredSize) {
    throw new MaisterError("CONFIG", "Upload size mismatch", {
      details: { reason: "upload_size_mismatch" },
    });
  }
  const actualSha = createHash("sha256").update(row.bytes).digest("hex");

  if (actualSha !== row.declaredSha256) {
    throw new MaisterError("CONFIG", "Upload digest mismatch", {
      details: { reason: "upload_digest_mismatch" },
    });
  }
}

export async function loadSealedScratchInputDrafts(
  db: Db,
  args: {
    tokenId: string;
    ownerUserId: string;
    projectId: string;
    runId: string | null;
    inputIds: readonly string[];
  },
): Promise<ScratchUploadedFileInput[]> {
  if (args.inputIds.length === 0) return [];
  if (args.inputIds.length > SCRATCH_MAX_UPLOAD_FILES) {
    throw new MaisterError(
      "PRECONDITION",
      "Uploaded files exceed the maximum allowed count",
      { details: { reason: "file_limit_exceeded" } },
    );
  }

  const rows = await db
    .select()
    .from(externalScratchInputDrafts)
    .where(
      and(
        eq(externalScratchInputDrafts.tokenId, args.tokenId),
        eq(externalScratchInputDrafts.ownerUserId, args.ownerUserId),
        eq(externalScratchInputDrafts.projectId, args.projectId),
        inArray(externalScratchInputDrafts.inputId, [...args.inputIds]),
      ),
    );
  const byInputId = new Map(rows.map((r) => [r.inputId, r]));
  const nowMs = Date.now();
  const files: ScratchUploadedFileInput[] = [];
  let totalBytes = 0;

  for (const inputId of args.inputIds) {
    const row = byInputId.get(inputId);

    if (!row) {
      throw new MaisterError("PRECONDITION", "Unavailable Scratch input", {
        details: { reason: "invalid_file_reference" },
      });
    }
    validateDraftForTurn(row, args.runId, nowMs);
    totalBytes += row.bytes!.byteLength;
    if (totalBytes > SCRATCH_MAX_UPLOAD_TOTAL_BYTES) {
      throw new MaisterError(
        "PRECONDITION",
        "Uploaded files exceed the maximum aggregate size",
        { details: { reason: "file_limit_exceeded" } },
      );
    }
    files.push({
      fileName: row.fileName,
      mimeType: row.mediaType,
      byteSize: row.bytes!.byteLength,
      bytes: new Uint8Array(
        row.bytes!.buffer,
        row.bytes!.byteOffset,
        row.bytes!.byteLength,
      ),
    });
  }

  return files;
}

export async function consumeScratchInputDraftsInTx(
  tx: Db,
  args: {
    tokenId: string;
    ownerUserId: string;
    projectId: string;
    runId: string | null;
    inputIds: readonly string[];
    operationId: string;
  },
): Promise<void> {
  if (args.inputIds.length === 0) return;

  const sortedIds = [...args.inputIds].sort();
  const rows = await tx
    .select()
    .from(externalScratchInputDrafts)
    .where(
      and(
        eq(externalScratchInputDrafts.tokenId, args.tokenId),
        eq(externalScratchInputDrafts.ownerUserId, args.ownerUserId),
        eq(externalScratchInputDrafts.projectId, args.projectId),
        inArray(externalScratchInputDrafts.inputId, sortedIds),
      ),
    )
    .orderBy(asc(externalScratchInputDrafts.id))
    .for("update");

  if (rows.length !== sortedIds.length) {
    throw new MaisterError("PRECONDITION", "Unavailable Scratch input", {
      details: { reason: "invalid_file_reference" },
    });
  }

  const now = new Date();

  for (const row of rows) {
    validateDraftForTurn(row, args.runId, now.getTime());
  }

  await tx
    .update(externalScratchInputDrafts)
    .set({
      consumedAt: now,
      consumedOperationId: args.operationId,
      bytes: null,
      updatedAt: now,
    })
    .where(
      and(
        inArray(
          externalScratchInputDrafts.id,
          rows.map((r) => r.id),
        ),
        isNull(externalScratchInputDrafts.consumedAt),
      ),
    );
}
