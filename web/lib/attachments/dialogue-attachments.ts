import "server-only";

import type { PromptContentBlock } from "@/lib/execution-host";
import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";
import type { DialogueAttachmentOwnerKind } from "@/lib/db/schema";

import { createHash } from "node:crypto";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { objectDigest } from "../../../runtime/object-integrity";
import { sniffRasterMediaType, type RasterMediaType } from "../../../runtime/passive-media-profile";

export type RuntimeObjectContentBlock = Extract<
  PromptContentBlock,
  { type: "runtime_object" }
>;

import { privateJson } from "@/lib/api/private-json";
import { dialogueAttachments } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  mediaPreviewResponse,
  validatePassiveMediaQueued,
} from "@/lib/execution-host/media-representation";
import {
  deterministicRuntimeObjectId,
  publishRuntimeObject,
} from "@/lib/execution-host/runtime-objects";
import { readBoundedJson } from "@/lib/http/bounded-json";
import {
  parseMediaType,
  readBoundedFormData,
} from "@/lib/http/bounded-multipart";
import { safeDownloadHeaders } from "@/lib/http/safe-download";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export const DIALOGUE_MAX_FILES = 6;
export const DIALOGUE_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const DIALOGUE_MAX_TOTAL_BYTES = 24 * 1024 * 1024;
export const DIALOGUE_MAX_JSON_BYTES = 262_144;
export const DIALOGUE_MAX_MULTIPART_BYTES =
  DIALOGUE_MAX_TOTAL_BYTES + 512 * 1024;
export const ACP_CONTENT_BLOCK_LIMIT = 64;

const MAX_FILE_NAME_LENGTH = 160;

const log = pino({
  name: "dialogue-attachments",
  level: process.env.LOG_LEVEL ?? "info",
});

export type DialogueVerifiedMediaType = RasterMediaType;

export type DialogueAttachmentOwner =
  | { ownerKind: "librarian_message"; librarianMessageId: string }
  | { ownerKind: "space_message"; spaceDiscussionId: string; spaceMessageId: string }
  | {
      ownerKind: "specialist_input";
      specialistAssignmentId: string;
      specialistInputRevision: number;
    }
  | { ownerKind: "gate_chat_message"; gateChatMessageId: string };

export type DialogueAttachmentOwnerBatchQuery =
  | { ownerKind: "librarian_message"; librarianMessageIds: readonly string[] }
  | {
      ownerKind: "space_message";
      spaceDiscussionId: string;
      spaceMessageIds: readonly string[];
    }
  | {
      ownerKind: "specialist_input";
      specialistAssignmentId: string;
      specialistInputRevisions: readonly number[];
    }
  | { ownerKind: "gate_chat_message"; gateChatMessageIds: readonly string[] };

export type DialogueAttachmentClearTarget =
  | DialogueAttachmentOwner
  | { ownerKind: "librarian_message"; librarianMessageIds: readonly string[] };

export type ValidatedDialogueImage = Readonly<{
  ordinal: number;
  fileName: string;
  verifiedMediaType: DialogueVerifiedMediaType;
  byteSize: number;
  sha256: string;
  width: number;
  height: number;
  bytes: Buffer;
}>;

export type DialogueAttachmentMetadata = Readonly<{
  id: string;
  ownerKind: DialogueAttachmentOwnerKind;
  ordinal: number;
  fileName: string;
  verifiedMediaType: DialogueVerifiedMediaType;
  byteSize: number;
  sha256: string;
  width: number;
  height: number;
  hasContent: boolean;
}>;

export type DialogueAttachmentOwnerRecord = DialogueAttachmentMetadata &
  Readonly<{
    owner: DialogueAttachmentOwner;
    createdByUserId: string;
  }>;

export type DialogueAttachmentContentRecord = DialogueAttachmentOwnerRecord &
  Readonly<{
    contentBytes: Buffer | null;
  }>;

export type DialogueAttachmentSummary = Readonly<{
  id: string;
  fileName: string;
  mediaType: DialogueVerifiedMediaType;
  byteSize: number;
  width: number;
  height: number;
  previewUrl: string;
  downloadUrl: string;
}>;

function invalidMediaError(message: string): MaisterError {
  return new MaisterError("PRECONDITION", message, {
    details: { reason: "invalid_media" },
  });
}

export { sniffRasterMediaType };

function safeLogicalExtension(fileName: string): string {
  const base = fileName.split(/[\\/]/u).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  const rawExt = base.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,7}$/u.test(rawExt) ? `.${rawExt}` : "";
}

function sanitizeFileName(rawName: string, mediaType: DialogueVerifiedMediaType, ordinal: number): string {
  const defaultExt = mediaType === "image/png" ? "png" : "jpg";
  const base = rawName
    .split(/[\\/]/u)
    .pop()
    ?.replace(/[\x00-\x1f\x7f]/gu, "")
    .trim();

  if (!base || base === "." || base === "..") {
    return `pasted-image-${ordinal + 1}.${defaultExt}`;
  }
  if (base.length <= MAX_FILE_NAME_LENGTH) {
    return base;
  }
  const dot = base.lastIndexOf(".");
  if (dot > 0 && base.length - dot <= 8) {
    const ext = base.slice(dot);
    return `${base.slice(0, MAX_FILE_NAME_LENGTH - ext.length)}${ext}`;
  }
  return base.slice(0, MAX_FILE_NAME_LENGTH);
}

function deduplicateFileName(name: string, usedLower: Set<string>): string {
  const lower = name.toLowerCase();
  if (!usedLower.has(lower)) {
    usedLower.add(lower);
    return name;
  }

  const dot = name.lastIndexOf(".");
  const hasShortExt = dot > 0 && name.length - dot <= 8;
  const stem = hasShortExt ? name.slice(0, dot) : name;
  const ext = hasShortExt ? name.slice(dot) : "";
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const tail = `-${suffix}${ext}`;
    const trimmedStem = stem.slice(0, Math.max(1, MAX_FILE_NAME_LENGTH - tail.length));
    const candidate = `${trimmedStem}${tail}`.slice(0, MAX_FILE_NAME_LENGTH);
    const candidateLower = candidate.toLowerCase();
    if (!usedLower.has(candidateLower)) {
      usedLower.add(candidateLower);
      return candidate;
    }
  }
  const fallback = `pasted-image-${usedLower.size + 1}${ext}`.slice(0, MAX_FILE_NAME_LENGTH);
  usedLower.add(fallback.toLowerCase());
  return fallback;
}

export function dialogueAttachmentMediaErrorResponse(error: unknown): Response | null {
  if (isMaisterError(error) && error.details?.reason === "invalid_media") {
    return privateJson(
      {
        code: error.code,
        message: error.message,
        details: { reason: "invalid_media" },
      },
      422,
    );
  }
  return null;
}

export async function parseDialogueMultipartRequest<T>(
  req: Request,
  parsePayload: (raw: unknown) => T,
): Promise<{ payload: T; files: File[]; isMultipart: boolean }> {
  const mediaType = parseMediaType(req.headers.get("content-type"));

  if (mediaType === "application/json") {
    const raw = await readBoundedJson(req, DIALOGUE_MAX_JSON_BYTES, {
      contentType: "This request requires application/json or multipart/form-data",
      missing: "Invalid JSON body",
      tooLarge: "JSON request body exceeds its byte limit",
      tooLargeReason: "json_body_too_large",
      invalid: "Invalid JSON body",
    });
    const payload = parsePayload(raw);
    log.debug(
      { contentType: "application/json", fileCount: 0, totalBytes: 0 },
      "parsed dialogue request",
    );
    return { payload, files: [], isMultipart: false };
  }

  if (mediaType !== "multipart/form-data") {
    throw new MaisterError(
      "CONFIG",
      "Unsupported Content-Type: expected application/json or multipart/form-data",
    );
  }

  try {
    assertInteractiveLaunchOrigin(req);
  } catch (err) {
    log.warn({ reason: "launch_interactive_origin_required" }, "rejected cross-site multipart dialogue request");
    throw err;
  }

  const formData = await readBoundedFormData(req, DIALOGUE_MAX_MULTIPART_BYTES, {
    tooLargeReason: "payload_too_large",
    tooLargeMessage: "Multipart request body exceeds the 24 MiB attachment limit",
    invalidMessage: "Invalid multipart/form-data body",
  });

  const payloadEntries = formData.getAll("payload");
  if (payloadEntries.length > 1) {
    throw new MaisterError("CONFIG", "Multipart request must contain at most one payload field");
  }
  const rawPayloadField = payloadEntries[0] ?? null;
  let rawPayload: unknown = {};
  if (typeof rawPayloadField === "string" && rawPayloadField.trim().length > 0) {
    if (Buffer.byteLength(rawPayloadField, "utf8") > DIALOGUE_MAX_JSON_BYTES) {
      throw new MaisterError(
        "CONFIG",
        "Multipart payload JSON exceeds the 256 KiB limit",
        { details: { reason: "json_body_too_large" } },
      );
    }
    try {
      rawPayload = JSON.parse(rawPayloadField);
    } catch {
      throw new MaisterError("CONFIG", "Invalid JSON in multipart payload field");
    }
  } else if (rawPayloadField !== null && typeof rawPayloadField !== "string") {
    throw new MaisterError("CONFIG", "Multipart payload field must be a JSON string");
  }

  const rawFiles = formData.getAll("files");
  const files: File[] = [];
  let totalBytes = 0;

  for (const entry of rawFiles) {
    if (typeof entry === "string") {
      if (entry.length === 0) continue;
      throw new MaisterError("CONFIG", "Multipart files entries must be binary files");
    }
    files.push(entry);
    totalBytes += entry.size;
  }

  if (files.length > DIALOGUE_MAX_FILES) {
    log.warn(
      { reason: "invalid_media", fileCount: files.length, totalBytes },
      "rejected multipart dialogue request exceeding file count",
    );
    throw invalidMediaError(
      `Too many attachments: maximum ${DIALOGUE_MAX_FILES} images per message`,
    );
  }

  for (const file of files) {
    if (file.size > DIALOGUE_MAX_FILE_BYTES) {
      log.warn(
        { reason: "invalid_media", byteSize: file.size, fileCount: files.length },
        "rejected multipart dialogue request exceeding per-file byte limit",
      );
      throw invalidMediaError(
        `Attachment exceeds maximum size of ${DIALOGUE_MAX_FILE_BYTES} bytes`,
      );
    }
  }

  if (totalBytes > DIALOGUE_MAX_TOTAL_BYTES) {
    log.warn(
      { reason: "invalid_media", fileCount: files.length, totalBytes },
      "rejected multipart dialogue request exceeding total byte limit",
    );
    throw invalidMediaError(
      `Total attachments size exceeds ${DIALOGUE_MAX_TOTAL_BYTES} bytes`,
    );
  }

  const payload = parsePayload(rawPayload);
  log.debug(
    { contentType: "multipart/form-data", fileCount: files.length, totalBytes },
    "parsed multipart dialogue request",
  );
  return { payload, files, isMultipart: true };
}

export function computeDialogueAttachmentDigest(
  images: readonly Pick<
    ValidatedDialogueImage,
    "ordinal" | "sha256" | "verifiedMediaType" | "byteSize"
  >[],
): string | null {
  if (images.length === 0) return null;
  const canonical = [...images]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((img) => ({
      ordinal: img.ordinal,
      sha256: img.sha256,
      verifiedMediaType: img.verifiedMediaType,
      byteSize: img.byteSize,
    }));
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

export async function validateDialogueImages(
  files: readonly File[],
  signal?: AbortSignal,
): Promise<{ images: ValidatedDialogueImage[]; attachmentDigest: string | null }> {
  if (files.length === 0) {
    return { images: [], attachmentDigest: null };
  }
  if (files.length > DIALOGUE_MAX_FILES) {
    throw invalidMediaError(`Too many images: maximum ${DIALOGUE_MAX_FILES} per message`);
  }

  const images: ValidatedDialogueImage[] = [];
  const usedNames = new Set<string>();
  let totalValidatedBytes = 0;

  // Validate sequentially so multi-image pastes never self-contend on decodeConcurrency = 2.
  for (let ordinal = 0; ordinal < files.length; ordinal += 1) {
    const file = files[ordinal]!;
    const startedAt = Date.now();
    const rawBytes = Buffer.from(await file.arrayBuffer());

    if (rawBytes.byteLength === 0 || rawBytes.byteLength > DIALOGUE_MAX_FILE_BYTES) {
      log.warn(
        { reason: "invalid_media", ordinal, byteSize: rawBytes.byteLength },
        "rejected dialogue image outside byte bounds",
      );
      throw invalidMediaError("Image attachment must be between 1 byte and 8 MiB");
    }

    const detectedType = sniffRasterMediaType(rawBytes);
    if (!detectedType) {
      log.warn(
        { reason: "invalid_media", ordinal, byteSize: rawBytes.byteLength },
        "rejected dialogue image with unsupported raster signature",
      );
      throw invalidMediaError("Only valid PNG and JPEG images are supported");
    }

    let decoded;
    try {
      decoded = await validatePassiveMediaQueued(rawBytes, detectedType, signal);
    } catch (error) {
      if (isMaisterError(error) && error.details?.reason === "invalid_media") {
        log.warn(
          { reason: "invalid_media", ordinal, byteSize: rawBytes.byteLength },
          "rejected invalid dialogue image during passive media validation",
        );
        throw error;
      }
      log.error(
        { ordinal, errorCode: isMaisterError(error) ? error.code : "CRASH" },
        "unexpected error validating dialogue image",
      );
      throw error;
    }

    if (decoded.kind !== "image" || (decoded.mediaType !== "image/png" && decoded.mediaType !== "image/jpeg")) {
      throw invalidMediaError("Only valid PNG and JPEG images are supported");
    }
    if (decoded.bytes.byteLength === 0 || decoded.bytes.byteLength > DIALOGUE_MAX_FILE_BYTES) {
      throw invalidMediaError("Re-encoded image exceeds 8 MiB limit");
    }

    totalValidatedBytes += decoded.bytes.byteLength;
    if (totalValidatedBytes > DIALOGUE_MAX_TOTAL_BYTES) {
      throw invalidMediaError("Total validated images exceed 24 MiB limit");
    }

    const safeName = deduplicateFileName(
      sanitizeFileName(file.name, decoded.mediaType, ordinal),
      usedNames,
    );

    log.debug(
      {
        ordinal,
        verifiedMediaType: decoded.mediaType,
        byteSize: decoded.bytes.byteLength,
        width: decoded.width,
        height: decoded.height,
        sha256Prefix: decoded.sha256.slice(0, 12),
        durationMs: Date.now() - startedAt,
      },
      "validated dialogue image",
    );

    images.push({
      ordinal,
      fileName: safeName,
      verifiedMediaType: decoded.mediaType,
      byteSize: decoded.bytes.byteLength,
      sha256: decoded.sha256,
      width: decoded.width,
      height: decoded.height,
      bytes: decoded.bytes,
    });
  }

  return {
    images,
    attachmentDigest: computeDialogueAttachmentDigest(images),
  };
}

function ownerColumnsForInsert(owner: DialogueAttachmentOwner) {
  switch (owner.ownerKind) {
    case "librarian_message":
      return {
        ownerKind: owner.ownerKind,
        librarianMessageId: owner.librarianMessageId,
        spaceDiscussionId: null,
        spaceMessageId: null,
        specialistAssignmentId: null,
        specialistInputRevision: null,
        gateChatMessageId: null,
      };
    case "space_message":
      return {
        ownerKind: owner.ownerKind,
        librarianMessageId: null,
        spaceDiscussionId: owner.spaceDiscussionId,
        spaceMessageId: owner.spaceMessageId,
        specialistAssignmentId: null,
        specialistInputRevision: null,
        gateChatMessageId: null,
      };
    case "specialist_input":
      return {
        ownerKind: owner.ownerKind,
        librarianMessageId: null,
        spaceDiscussionId: null,
        spaceMessageId: null,
        specialistAssignmentId: owner.specialistAssignmentId,
        specialistInputRevision: owner.specialistInputRevision,
        gateChatMessageId: null,
      };
    case "gate_chat_message":
      return {
        ownerKind: owner.ownerKind,
        librarianMessageId: null,
        spaceDiscussionId: null,
        spaceMessageId: null,
        specialistAssignmentId: null,
        specialistInputRevision: null,
        gateChatMessageId: owner.gateChatMessageId,
      };
  }
}

function ownerWhereClause(owner: DialogueAttachmentOwner) {
  switch (owner.ownerKind) {
    case "librarian_message":
      return and(
        eq(dialogueAttachments.ownerKind, "librarian_message"),
        eq(dialogueAttachments.librarianMessageId, owner.librarianMessageId),
      );
    case "space_message":
      return and(
        eq(dialogueAttachments.ownerKind, "space_message"),
        eq(dialogueAttachments.spaceDiscussionId, owner.spaceDiscussionId),
        eq(dialogueAttachments.spaceMessageId, owner.spaceMessageId),
      );
    case "specialist_input":
      return and(
        eq(dialogueAttachments.ownerKind, "specialist_input"),
        eq(dialogueAttachments.specialistAssignmentId, owner.specialistAssignmentId),
        eq(dialogueAttachments.specialistInputRevision, owner.specialistInputRevision),
      );
    case "gate_chat_message":
      return and(
        eq(dialogueAttachments.ownerKind, "gate_chat_message"),
        eq(dialogueAttachments.gateChatMessageId, owner.gateChatMessageId),
      );
  }
}

function ownerLogId(owner: DialogueAttachmentOwner): string {
  switch (owner.ownerKind) {
    case "librarian_message":
      return owner.librarianMessageId;
    case "space_message":
      return `${owner.spaceDiscussionId}:${owner.spaceMessageId}`;
    case "specialist_input":
      return `${owner.specialistAssignmentId}:r${owner.specialistInputRevision}`;
    case "gate_chat_message":
      return owner.gateChatMessageId;
  }
}

function rowToOwner(row: {
  ownerKind: DialogueAttachmentOwnerKind;
  librarianMessageId: string | null;
  spaceDiscussionId: string | null;
  spaceMessageId: string | null;
  specialistAssignmentId: string | null;
  specialistInputRevision: number | null;
  gateChatMessageId: string | null;
}): DialogueAttachmentOwner {
  switch (row.ownerKind) {
    case "librarian_message":
      return {
        ownerKind: "librarian_message",
        librarianMessageId: row.librarianMessageId!,
      };
    case "space_message":
      return {
        ownerKind: "space_message",
        spaceDiscussionId: row.spaceDiscussionId!,
        spaceMessageId: row.spaceMessageId!,
      };
    case "specialist_input":
      return {
        ownerKind: "specialist_input",
        specialistAssignmentId: row.specialistAssignmentId!,
        specialistInputRevision: row.specialistInputRevision!,
      };
    case "gate_chat_message":
      return {
        ownerKind: "gate_chat_message",
        gateChatMessageId: row.gateChatMessageId!,
      };
  }
}

export async function insertDialogueAttachments(
  tx: Db,
  input: {
    owner: DialogueAttachmentOwner;
    images: readonly ValidatedDialogueImage[];
    createdByUserId: string;
  },
): Promise<DialogueAttachmentMetadata[]> {
  if (input.images.length === 0) return [];
  const ownerCols = ownerColumnsForInsert(input.owner);
  const rows = await tx
    .insert(dialogueAttachments)
    .values(
      input.images.map((img) => ({
        ...ownerCols,
        ordinal: img.ordinal,
        fileName: img.fileName,
        verifiedMediaType: img.verifiedMediaType,
        byteSize: img.byteSize,
        sha256: img.sha256,
        width: img.width,
        height: img.height,
        contentBytes: img.bytes,
        createdByUserId: input.createdByUserId,
      })),
    )
    .returning({
      id: dialogueAttachments.id,
      ownerKind: dialogueAttachments.ownerKind,
      ordinal: dialogueAttachments.ordinal,
      fileName: dialogueAttachments.fileName,
      verifiedMediaType: dialogueAttachments.verifiedMediaType,
      byteSize: dialogueAttachments.byteSize,
      sha256: dialogueAttachments.sha256,
      width: dialogueAttachments.width,
      height: dialogueAttachments.height,
    });

  const totalBytes = input.images.reduce((sum, img) => sum + img.byteSize, 0);
  log.info(
    {
      ownerKind: input.owner.ownerKind,
      ownerId: ownerLogId(input.owner),
      count: rows.length,
      totalBytes,
    },
    "inserted dialogue attachments",
  );

  return rows
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((r) => ({
      id: r.id,
      ownerKind: r.ownerKind,
      ordinal: r.ordinal,
      fileName: r.fileName,
      verifiedMediaType: r.verifiedMediaType as DialogueVerifiedMediaType,
      byteSize: r.byteSize,
      sha256: r.sha256,
      width: r.width,
      height: r.height,
      hasContent: true,
    }));
}

export async function listDialogueAttachmentsByOwners(
  db: Db,
  query: DialogueAttachmentOwnerBatchQuery,
): Promise<Map<string, DialogueAttachmentMetadata[]>> {
  const result = new Map<string, DialogueAttachmentMetadata[]>();

  let whereClause;
  switch (query.ownerKind) {
    case "librarian_message":
      if (query.librarianMessageIds.length === 0) return result;
      whereClause = and(
        eq(dialogueAttachments.ownerKind, "librarian_message"),
        inArray(dialogueAttachments.librarianMessageId, [...query.librarianMessageIds]),
      );
      break;
    case "space_message":
      if (query.spaceMessageIds.length === 0) return result;
      whereClause = and(
        eq(dialogueAttachments.ownerKind, "space_message"),
        eq(dialogueAttachments.spaceDiscussionId, query.spaceDiscussionId),
        inArray(dialogueAttachments.spaceMessageId, [...query.spaceMessageIds]),
      );
      break;
    case "specialist_input":
      if (query.specialistInputRevisions.length === 0) return result;
      whereClause = and(
        eq(dialogueAttachments.ownerKind, "specialist_input"),
        eq(dialogueAttachments.specialistAssignmentId, query.specialistAssignmentId),
        inArray(dialogueAttachments.specialistInputRevision, [...query.specialistInputRevisions]),
      );
      break;
    case "gate_chat_message":
      if (query.gateChatMessageIds.length === 0) return result;
      whereClause = and(
        eq(dialogueAttachments.ownerKind, "gate_chat_message"),
        inArray(dialogueAttachments.gateChatMessageId, [...query.gateChatMessageIds]),
      );
      break;
  }

  // Intentionally omit `content_bytes` on list projections.
  const rows = await db
    .select({
      id: dialogueAttachments.id,
      ownerKind: dialogueAttachments.ownerKind,
      librarianMessageId: dialogueAttachments.librarianMessageId,
      spaceMessageId: dialogueAttachments.spaceMessageId,
      specialistInputRevision: dialogueAttachments.specialistInputRevision,
      gateChatMessageId: dialogueAttachments.gateChatMessageId,
      ordinal: dialogueAttachments.ordinal,
      fileName: dialogueAttachments.fileName,
      verifiedMediaType: dialogueAttachments.verifiedMediaType,
      byteSize: dialogueAttachments.byteSize,
      sha256: dialogueAttachments.sha256,
      width: dialogueAttachments.width,
      height: dialogueAttachments.height,
      hasContent: sql<boolean>`${dialogueAttachments.contentBytes} IS NOT NULL`,
    })
    .from(dialogueAttachments)
    .where(whereClause)
    .orderBy(asc(dialogueAttachments.ordinal));

  for (const row of rows) {
    const key =
      query.ownerKind === "librarian_message"
        ? row.librarianMessageId!
        : query.ownerKind === "space_message"
          ? row.spaceMessageId!
          : query.ownerKind === "specialist_input"
            ? String(row.specialistInputRevision!)
            : row.gateChatMessageId!;
    const bucket = result.get(key) ?? [];
    bucket.push({
      id: row.id,
      ownerKind: row.ownerKind,
      ordinal: row.ordinal,
      fileName: row.fileName,
      verifiedMediaType: row.verifiedMediaType as DialogueVerifiedMediaType,
      byteSize: row.byteSize,
      sha256: row.sha256,
      width: row.width,
      height: row.height,
      hasContent: Boolean(row.hasContent),
    });
    result.set(key, bucket);
  }

  return result;
}

export function toDialogueAttachmentSummaries(
  rows: readonly DialogueAttachmentMetadata[] | undefined,
  buildUrls: (id: string) => { previewUrl: string; downloadUrl: string },
): DialogueAttachmentSummary[] {
  if (!rows || rows.length === 0) return [];
  return rows
    .filter((r) => r.hasContent)
    .map((r) => {
      const { previewUrl, downloadUrl } = buildUrls(r.id);
      return {
        id: r.id,
        fileName: r.fileName,
        mediaType: r.verifiedMediaType,
        byteSize: r.byteSize,
        width: r.width,
        height: r.height,
        previewUrl,
        downloadUrl,
      };
    });
}

/**
 * Reads only owner and metadata columns (without TOASTed `content_bytes`) so
 * preview routes can verify authorization before loading up to 8 MiB of bytes.
 */
export async function readDialogueAttachmentOwner(
  db: Db,
  attachmentId: string,
): Promise<DialogueAttachmentOwnerRecord | null> {
  const [row] = await db
    .select({
      id: dialogueAttachments.id,
      ownerKind: dialogueAttachments.ownerKind,
      librarianMessageId: dialogueAttachments.librarianMessageId,
      spaceDiscussionId: dialogueAttachments.spaceDiscussionId,
      spaceMessageId: dialogueAttachments.spaceMessageId,
      specialistAssignmentId: dialogueAttachments.specialistAssignmentId,
      specialistInputRevision: dialogueAttachments.specialistInputRevision,
      gateChatMessageId: dialogueAttachments.gateChatMessageId,
      ordinal: dialogueAttachments.ordinal,
      fileName: dialogueAttachments.fileName,
      verifiedMediaType: dialogueAttachments.verifiedMediaType,
      byteSize: dialogueAttachments.byteSize,
      sha256: dialogueAttachments.sha256,
      width: dialogueAttachments.width,
      height: dialogueAttachments.height,
      hasContent: sql<boolean>`${dialogueAttachments.contentBytes} IS NOT NULL`,
      createdByUserId: dialogueAttachments.createdByUserId,
    })
    .from(dialogueAttachments)
    .where(eq(dialogueAttachments.id, attachmentId))
    .limit(1);

  if (!row) return null;

  return {
    id: row.id,
    ownerKind: row.ownerKind,
    owner: rowToOwner(row),
    ordinal: row.ordinal,
    fileName: row.fileName,
    verifiedMediaType: row.verifiedMediaType as DialogueVerifiedMediaType,
    byteSize: row.byteSize,
    sha256: row.sha256,
    width: row.width,
    height: row.height,
    hasContent: Boolean(row.hasContent),
    createdByUserId: row.createdByUserId,
  };
}

export async function readDialogueAttachmentContent(
  db: Db,
  attachmentId: string,
): Promise<DialogueAttachmentContentRecord | null> {
  const [row] = await db
    .select()
    .from(dialogueAttachments)
    .where(eq(dialogueAttachments.id, attachmentId))
    .limit(1);

  if (!row) return null;

  return {
    id: row.id,
    ownerKind: row.ownerKind,
    owner: rowToOwner(row),
    ordinal: row.ordinal,
    fileName: row.fileName,
    verifiedMediaType: row.verifiedMediaType as DialogueVerifiedMediaType,
    byteSize: row.byteSize,
    sha256: row.sha256,
    width: row.width,
    height: row.height,
    hasContent: row.contentBytes !== null,
    contentBytes: row.contentBytes,
    createdByUserId: row.createdByUserId,
  };
}

export async function clearDialogueAttachmentBytes(
  tx: Db,
  target: DialogueAttachmentClearTarget,
): Promise<number> {
  let whereClause;
  let ownerIdForLog: string;
  if ("librarianMessageIds" in target) {
    if (target.librarianMessageIds.length === 0) return 0;
    whereClause = and(
      eq(dialogueAttachments.ownerKind, "librarian_message"),
      inArray(dialogueAttachments.librarianMessageId, [...target.librarianMessageIds]),
      sql`${dialogueAttachments.contentBytes} IS NOT NULL`,
    );
    ownerIdForLog = `batch:${target.librarianMessageIds.length}`;
  } else {
    whereClause = and(
      ownerWhereClause(target),
      sql`${dialogueAttachments.contentBytes} IS NOT NULL`,
    );
    ownerIdForLog = ownerLogId(target);
  }

  const updated = await tx
    .update(dialogueAttachments)
    .set({ contentBytes: null })
    .where(whereClause)
    .returning({ id: dialogueAttachments.id });

  if (updated.length > 0) {
    log.warn(
      {
        ownerKind: target.ownerKind,
        ownerId: ownerIdForLog,
        clearedCount: updated.length,
        reason: "bytes_cleared",
      },
      "cleared dialogue attachment bytes",
    );
  }
  return updated.length;
}

export async function materializeDialogueAttachmentsToHost(
  db: Db,
  input: {
    client: BoundClient;
    owner: DialogueAttachmentOwner;
    scopeKey: string;
    existingBlockCount?: number;
    signal?: AbortSignal;
  },
): Promise<{ contentBlocks: RuntimeObjectContentBlock[]; objectIds: string[] }> {
  const rows = await db
    .select()
    .from(dialogueAttachments)
    .where(ownerWhereClause(input.owner))
    .orderBy(asc(dialogueAttachments.ordinal));

  if (rows.length === 0) {
    return { contentBlocks: [], objectIds: [] };
  }

  const available = rows.filter((row) => {
    if (row.contentBytes === null) {
      log.warn(
        {
          ownerKind: input.owner.ownerKind,
          ownerId: ownerLogId(input.owner),
          attachmentId: row.id,
          reason: "content_cleared",
        },
        "skipping dialogue attachment with cleared bytes during materialization",
      );
      return false;
    }
    return true;
  });

  if (available.length === 0) {
    return { contentBlocks: [], objectIds: [] };
  }

  const existing = input.existingBlockCount ?? 0;
  if (existing + available.length > ACP_CONTENT_BLOCK_LIMIT) {
    throw new MaisterError(
      "PRECONDITION",
      `Prompt content blocks (${existing + available.length}) would exceed the ${ACP_CONTENT_BLOCK_LIMIT}-block ACP limit`,
      { details: { reason: "content_block_limit_exceeded" } },
    );
  }

  const contentBlocks: RuntimeObjectContentBlock[] = [];
  const objectIds: string[] = [];
  let totalBytes = 0;

  for (const row of available) {
    input.signal?.throwIfAborted();
    const bytes = row.contentBytes!;
    const objectId = deterministicRuntimeObjectId({
      runId: input.client.assignment.runId,
      // Scope by execution assignment ID so retries/resumes on a replacement
      // assignment reserve cleanly instead of colliding with prior assignment bindings.
      // Bumped to v2 when logicalName switched away from raw user-supplied fileName.
      sourceKey: `dialogue-attachment:v2:${input.client.assignment.id}:${input.scopeKey}:${row.id}`,
      sha256: row.sha256,
    });
    const logicalName = `dialogue-attachment-${row.id}${safeLogicalExtension(row.fileName)}`;

    try {
      await publishRuntimeObject({
        client: input.client,
        objectId,
        kind: "attachment",
        logicalName,
        mimeType: row.verifiedMediaType,
        retentionClass: "run",
        bytes: new Uint8Array(bytes),
      });
    } catch (error) {
      log.error(
        {
          ownerKind: input.owner.ownerKind,
          ownerId: ownerLogId(input.owner),
          runId: input.client.assignment.runId,
          assignmentId: input.client.assignment.id,
          errorCode: isMaisterError(error) ? error.code : "CRASH",
        },
        "failed to publish dialogue attachment runtime object",
      );
      const isFenced =
        isMaisterError(error) &&
        error.code === "CONFLICT" &&
        error.details?.reason === "assignment_fenced";
      if (!isFenced && objectIds.length > 0) {
        for (const publishedId of objectIds) {
          await input.client
            .deleteRuntimeObject({ objectId: publishedId, generation: 1 })
            .catch(() => undefined);
        }
      }
      throw error;
    }

    totalBytes += bytes.byteLength;
    objectIds.push(objectId);
    contentBlocks.push({
      type: "runtime_object",
      objectId,
      name: row.fileName,
      mimeType: row.verifiedMediaType,
    });
  }

  log.info(
    {
      ownerKind: input.owner.ownerKind,
      ownerId: ownerLogId(input.owner),
      runId: input.client.assignment.runId,
      assignmentId: input.client.assignment.id,
      count: contentBlocks.length,
      totalBytes,
    },
    "materialized dialogue attachments to execution host",
  );

  return { contentBlocks, objectIds };
}

export function serveDialogueAttachmentResponse(
  attachment: {
    fileName: string;
    verifiedMediaType: DialogueVerifiedMediaType;
    sha256: string;
    width: number;
    height: number;
    contentBytes: Buffer | null;
  },
  req: Request,
): Response {
  if (!attachment.contentBytes) {
    return privateJson({ code: "PRECONDITION", message: "Attachment not found" }, 404);
  }

  const view = new URL(req.url).searchParams.get("view");
  if (view === "original") {
    const headers = new Headers(
      safeDownloadHeaders({
        fileName: attachment.fileName,
        mediaClass: "opaque",
      }),
    );
    headers.set("Content-Length", String(attachment.contentBytes.byteLength));
    headers.set("Repr-Digest", objectDigest(attachment.sha256));
    headers.set("Vary", "Cookie, Authorization");
    headers.set("Referrer-Policy", "no-referrer");
    return new Response(new Uint8Array(attachment.contentBytes), {
      status: 200,
      headers,
    });
  }

  // Zero-redecode: bytes were already canonically validated and EXIF-stripped at upload time.
  return mediaPreviewResponse({
    kind: "image",
    mediaType: attachment.verifiedMediaType,
    bytes: attachment.contentBytes,
    sha256: attachment.sha256,
    width: attachment.width,
    height: attachment.height,
  });
}
