import "server-only";

import type { LivePreviewCapture } from "@/lib/product-workspace/live-preview-capture";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";

import { createHash } from "node:crypto";
import path from "node:path";

import {
  canonicalCommandJson,
  CommandJsonError,
} from "../../../runtime/command-json";

import { MaisterError } from "@/lib/errors";

export const SCRATCH_MAX_JSON_BODY_BYTES = 512 * 1024;
export const SCRATCH_MAX_UPLOAD_FILES = 10;
export const SCRATCH_MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
export const SCRATCH_MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
export const SCRATCH_MAX_MULTIPART_BODY_BYTES =
  SCRATCH_MAX_UPLOAD_TOTAL_BYTES + 1024 * 1024;
export const SCRATCH_MAX_METADATA_ATTACHMENTS = 20;
export const SCRATCH_MAX_ATTACHMENT_LABEL_LENGTH = 200;
export const SCRATCH_MAX_ATTACHMENT_VALUE_LENGTH = 20_000;
export const SCRATCH_MAX_PROMPT_LENGTH = 60_000;
export const SCRATCH_MAX_SAFE_FILENAME_LENGTH = 160;
export const SCRATCH_MAX_ORIGINAL_FILENAME_LENGTH = 255;
export const SCRATCH_MAX_MIME_TYPE_LENGTH = 255;
export const SCRATCH_MAX_TOTAL_TURN_ITEMS =
  SCRATCH_MAX_METADATA_ATTACHMENTS + SCRATCH_MAX_UPLOAD_FILES;

export type CanonicalMetadataAttachmentInput = Readonly<{
  kind: "issue_url" | "file_path" | "text_note";
  label?: string;
  value: string;
}>;

export type CanonicalUploadedFileInput = Readonly<{
  fileName: string;
  mimeType: string;
  byteSize: number;
  bytes: Uint8Array;
  sourceProvenance?: LivePreviewCapture;
}>;

export type CanonicalTurnInputItem =
  | Readonly<{
      ordinal: number;
      kind: "issue_url" | "file_path" | "text_note";
      label: string | null;
      value: string;
    }>
  | Readonly<{
      ordinal: number;
      kind: "uploaded_file";
      fileName: string;
      originalFileName: string;
      mimeType: string;
      byteSize: number;
      sha256: string;
      sourceProvenance: LivePreviewCapture | null;
      bytes: Uint8Array;
    }>;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

/**
 * Validate and sanitize a Scratch upload filename without echoing raw user
 * filenames in any thrown error message.
 */
export function sanitizeScratchUploadFileName(fileName: string): string {
  if (
    CONTROL_CHARS_RE.test(fileName) ||
    fileName.length > SCRATCH_MAX_ORIGINAL_FILENAME_LENGTH
  ) {
    throw new MaisterError("PRECONDITION", "invalid upload filename", {
      details: { reason: "invalid_file_reference" },
    });
  }
  const trimmed = fileName.trim();

  if (
    trimmed.length === 0 ||
    path.isAbsolute(trimmed) ||
    path.win32.isAbsolute(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed !== path.basename(trimmed) ||
    trimmed !== path.win32.basename(trimmed)
  ) {
    throw new MaisterError("PRECONDITION", "invalid upload filename", {
      details: { reason: "invalid_file_reference" },
    });
  }

  const safeName = trimmed
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SCRATCH_MAX_SAFE_FILENAME_LENGTH)
    .replace(/-+$/g, "");

  if (safeName.length === 0 || safeName === "." || safeName === "..") {
    throw new MaisterError("PRECONDITION", "invalid upload filename", {
      details: { reason: "invalid_file_reference" },
    });
  }

  return safeName;
}

/**
 * Validate and normalize an uploaded file's MIME type so it satisfies
 * downstream runtime-object and prompt-block schemas (`1..255` non-control chars).
 */
export function normalizeScratchUploadMimeType(
  mimeType: string | null | undefined,
): string {
  const trimmed = (mimeType ?? "").trim();

  if (trimmed.length === 0) {
    return "application/octet-stream";
  }
  if (
    CONTROL_CHARS_RE.test(trimmed) ||
    trimmed.length > SCRATCH_MAX_MIME_TYPE_LENGTH
  ) {
    throw new MaisterError("CONFIG", "Invalid upload media type", {
      details: { reason: "validation_error" },
    });
  }

  return trimmed;
}

/**
 * Normalize Scratch turn inputs into deterministic ordinal order (metadata
 * first in caller order, then uploaded files in caller order), enforcing exact
 * count, per-file, aggregate byte, and filename boundaries from actual bytes.
 */
export function normalizeScratchTurnInputs(args: {
  attachments?: readonly CanonicalMetadataAttachmentInput[];
  uploadedFiles?: readonly CanonicalUploadedFileInput[];
}): CanonicalTurnInputItem[] {
  const metadata = args.attachments ?? [];
  const uploads = args.uploadedFiles ?? [];

  if (metadata.length > SCRATCH_MAX_METADATA_ATTACHMENTS) {
    throw new MaisterError(
      "PRECONDITION",
      "Metadata attachments exceed the maximum allowed count",
      { details: { reason: "file_limit_exceeded" } },
    );
  }
  if (uploads.length > SCRATCH_MAX_UPLOAD_FILES) {
    throw new MaisterError(
      "PRECONDITION",
      "Uploaded files exceed the maximum allowed count",
      { details: { reason: "file_limit_exceeded" } },
    );
  }

  const items: CanonicalTurnInputItem[] = [];
  let ordinal = 0;

  for (const attachment of metadata) {
    const trimmedLabel = attachment.label?.trim();

    items.push({
      ordinal,
      kind: attachment.kind,
      label: trimmedLabel && trimmedLabel.length > 0 ? trimmedLabel : null,
      value: attachment.value,
    });
    ordinal += 1;
  }

  let totalUploadBytes = 0;

  for (const file of uploads) {
    const actualByteSize = file.bytes.byteLength;

    if (actualByteSize > SCRATCH_MAX_UPLOAD_FILE_BYTES) {
      throw new MaisterError(
        "PRECONDITION",
        "Uploaded file exceeds the maximum allowed size",
        { details: { reason: "file_limit_exceeded" } },
      );
    }
    totalUploadBytes += actualByteSize;
    if (totalUploadBytes > SCRATCH_MAX_UPLOAD_TOTAL_BYTES) {
      throw new MaisterError(
        "PRECONDITION",
        "Uploaded files exceed the maximum aggregate size",
        { details: { reason: "file_limit_exceeded" } },
      );
    }

    const safeName = sanitizeScratchUploadFileName(file.fileName);
    const normalizedMimeType = normalizeScratchUploadMimeType(file.mimeType);
    const sha256 = createHash("sha256").update(file.bytes).digest("hex");

    items.push({
      ordinal,
      kind: "uploaded_file",
      fileName: safeName,
      originalFileName: file.fileName,
      mimeType: normalizedMimeType,
      byteSize: actualByteSize,
      sha256,
      sourceProvenance: file.sourceProvenance ?? null,
      bytes: file.bytes,
    });
    ordinal += 1;
  }

  return items;
}

// Retained manifests have the digest of the bytes, never the bytes themselves.
type ManifestItem =
  | Exclude<CanonicalTurnInputItem, { kind: "uploaded_file" }>
  | (Omit<
      Extract<CanonicalTurnInputItem, { kind: "uploaded_file" }>,
      "bytes" | "sourceProvenance"
    > & {
      sourceProvenance: Readonly<Record<string, unknown>> | null;
    });

function digestableTurnItems(items: readonly ManifestItem[]) {
  return items.map((item) =>
    item.kind === "uploaded_file"
      ? {
          ordinal: item.ordinal,
          kind: item.kind,
          fileName: item.fileName,
          originalFileName: item.originalFileName,
          mimeType: item.mimeType,
          byteSize: item.byteSize,
          sha256: item.sha256,
          sourceProvenance: item.sourceProvenance,
        }
      : {
          ordinal: item.ordinal,
          kind: item.kind,
          label: item.label,
          value: item.value,
        },
  );
}

function sha256Canonical(value: unknown): string {
  try {
    return createHash("sha256")
      .update(canonicalCommandJson(JSON.parse(JSON.stringify(value))), "utf8")
      .digest("hex");
  } catch (error) {
    if (error instanceof CommandJsonError) {
      throw new MaisterError("CONFIG", "Request input contains invalid text", {
        cause: error,
        details: { reason: "validation_error" },
      });
    }
    throw error;
  }
}

export function computeScratchTurnManifestDigest(
  items: readonly ManifestItem[],
): string {
  return sha256Canonical({
    version: 1,
    items: digestableTurnItems(items),
  });
}

export function assertScratchLaunchIdempotencyKeys(args: {
  launchKey?: string;
  requestId?: string;
}): void {
  if (args.launchKey && args.requestId) {
    throw new MaisterError(
      "CONFIG",
      "launchKey and requestId are mutually exclusive",
      { details: { reason: "validation_error" } },
    );
  }
}

export function assertScratchMessageIdempotencyKeys(args: {
  requestId?: string;
  viaOperationId?: string;
}): void {
  if (args.requestId && args.viaOperationId) {
    throw new MaisterError(
      "CONFIG",
      "requestId and viaOperationId are mutually exclusive",
      { details: { reason: "validation_error" } },
    );
  }
}

export type CanonicalLaunchDigestInput = Readonly<{
  projectId: string;
  placement?: TaskLaunchPlacementPolicy;
  productSource?: { revisionId: string; targetId: string };
  baseBranch: string;
  branchName?: string;
  name?: string;
  runnerId?: string;
  workMode?: string;
  reasoningEffort: string;
  planMode?: string;
  prompt: string;
  linkedTaskId?: string;
  linkedIssueUrl?: string;
  visibility?: ScratchVisibility;
  attachments?: readonly CanonicalMetadataAttachmentInput[];
  capabilities?: {
    mcpIds?: readonly string[];
    skillIds?: readonly string[];
    ruleIds?: readonly string[];
    agentDefinitionIds?: readonly string[];
    restrictionIds?: readonly string[];
  };
}>;

/**
 * Versioned canonical digest for Scratch launches (`requestId` and `launchKey`),
 * covering placement, visibility, runner/policy, source, ordered metadata,
 * normalized filename, original display metadata, media type, provenance,
 * exact byte length, and SHA-256 per ordinal.
 */
export function computeScratchLaunchRequestDigest(args: {
  body: CanonicalLaunchDigestInput;
  effectiveVisibility: ScratchVisibility;
  uploadedFiles?: readonly CanonicalUploadedFileInput[];
}): string {
  const items = normalizeScratchTurnInputs({
    attachments: args.body.attachments,
    uploadedFiles: args.uploadedFiles,
  });

  return sha256Canonical({
    version: 1,
    scope: "scratch_launch",
    projectId: args.body.projectId,
    placement: args.body.placement ?? null,
    visibility: args.effectiveVisibility,
    productSource: args.body.productSource ?? null,
    baseBranch: args.body.baseBranch,
    branchName: args.body.branchName ?? null,
    name: args.body.name ?? null,
    runnerId: args.body.runnerId ?? null,
    workMode: args.body.workMode ?? null,
    reasoningEffort: args.body.reasoningEffort,
    planMode: args.body.planMode ?? null,
    prompt: args.body.prompt,
    linkedTaskId: args.body.linkedTaskId ?? null,
    linkedIssueUrl: args.body.linkedIssueUrl ?? null,
    capabilities: args.body.capabilities ?? null,
    items: digestableTurnItems(items),
  });
}

/**
 * Pre-0507 legacy `launchKey` digest preserved strictly for replay comparison
 * against rows committed before migration 0507.
 */
export function computeLegacyLaunchKeyDigest(args: {
  body: Record<string, unknown>;
  uploadedFiles?: readonly CanonicalUploadedFileInput[];
}): string {
  const uploads = (args.uploadedFiles ?? []).map((file) => ({
    name: file.fileName,
    type: file.mimeType,
    digest: createHash("sha256").update(file.bytes).digest("hex"),
  }));

  return sha256Canonical({
    body: args.body,
    uploads,
  });
}

export function computeScratchMessageRequestDigest(args: {
  body: Readonly<{
    content: string;
    attachments?: readonly CanonicalMetadataAttachmentInput[];
  }>;
  uploadedFiles?: readonly CanonicalUploadedFileInput[];
}): string {
  const items = normalizeScratchTurnInputs({
    attachments: args.body.attachments,
    uploadedFiles: args.uploadedFiles,
  });

  return sha256Canonical({
    version: 1,
    scope: "scratch_message",
    content: args.body.content,
    items: digestableTurnItems(items),
  });
}

export type ScratchLaunchReplayKeyKind = "launch_key" | "request_id";

export function compareScratchLaunchReplay(args: {
  keyKind: ScratchLaunchReplayKeyKind;
  storedDigest: string | null;
  incomingDigest: string;
  legacyDigests?: readonly string[];
}): "match" | "legacy_match" {
  if (args.storedDigest !== null && args.storedDigest === args.incomingDigest) {
    return "match";
  }
  if (
    args.storedDigest !== null &&
    args.legacyDigests?.some((legacy) => legacy === args.storedDigest)
  ) {
    return "legacy_match";
  }

  if (args.keyKind === "request_id") {
    throw new MaisterError(
      "CONFLICT",
      "This launch request ID was already used with different inputs.",
      { details: { reason: "request_id_conflict" } },
    );
  }

  throw new MaisterError(
    "CONFLICT",
    "This launch key was already used with different inputs.",
    { details: { reason: "launch_key_conflict" } },
  );
}

export function compareScratchMessageReplay(args: {
  storedDigest: string | null;
  incomingDigest: string;
}): "match" {
  if (args.storedDigest !== null && args.storedDigest === args.incomingDigest) {
    return "match";
  }

  throw new MaisterError(
    "CONFLICT",
    "This message request ID was already used with different inputs.",
    { details: { reason: "request_id_conflict" } },
  );
}
