import "server-only";

import type {
  ScratchAttachmentInput,
  ScratchUploadedFileInput,
  StoredScratchAttachment,
} from "@/lib/scratch-runs/types";
import type { PromptContentBlock } from "@/lib/execution-host";

import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { normalizeWorkspaceRelativeFilePath } from "../../../runtime/repository-path";

import { MaisterError } from "@/lib/errors";
import { sanitizeScratchUploadFileName } from "@/lib/scratch-runs/canonical-input";

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);

  return (
    relative.length === 0 ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

export function resolveScratchAttachmentPath(args: {
  value: string;
  projectRepoPath: string;
  worktreePath: string;
}): string {
  if (
    /^file:/i.test(args.value) ||
    /[\u0000-\u001f\u007f\ufffd]/u.test(args.value)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Attachment file path is outside the project workspace",
      { details: { reason: "invalid_file_reference" } },
    );
  }

  const candidate = path.resolve(args.worktreePath, args.value);
  const repoPath = path.resolve(args.projectRepoPath);
  const worktreePath = path.resolve(args.worktreePath);

  const insideRoot = isInside(worktreePath, candidate)
    ? worktreePath
    : isInside(repoPath, candidate)
      ? repoPath
      : null;

  if (insideRoot) {
    const rel = path.relative(insideRoot, candidate);
    const segments = rel.split(path.sep);

    if (segments.some((seg) => seg.toLowerCase() === ".git")) {
      throw new MaisterError(
        "PRECONDITION",
        "Attachment file path is outside the project workspace",
        { details: { reason: "invalid_file_reference" } },
      );
    }

    return candidate;
  }

  throw new MaisterError(
    "PRECONDITION",
    "Attachment file path is outside the project workspace",
    { details: { reason: "invalid_file_reference" } },
  );
}

export function validateScratchAttachments(
  attachments: readonly ScratchAttachmentInput[],
  paths: { projectRepoPath: string | null; worktreePath: string | null },
  opts: Readonly<{ allowWorkspaceFileRef?: boolean }> = {},
): ScratchAttachmentInput[] {
  return attachments.map((attachment) => {
    if (attachment.kind !== "file_path") return { ...attachment };
    if (!paths.projectRepoPath || !paths.worktreePath) {
      if (opts.allowWorkspaceFileRef) {
        const normalized = normalizeWorkspaceRelativeFilePath(attachment.value);

        if (!normalized) {
          throw new MaisterError(
            "PRECONDITION",
            "Attachment file path is invalid or outside the workspace",
            { details: { reason: "invalid_file_reference" } },
          );
        }

        return { ...attachment, value: normalized };
      }

      throw new MaisterError(
        "PRECONDITION",
        "Selected supervisor preparation requires staged workspace attachments",
        { details: { reason: "workspace_protocol_unsupported" } },
      );
    }

    return {
      ...attachment,
      value: resolveScratchAttachmentPath({
        value: attachment.value,
        projectRepoPath: paths.projectRepoPath,
        worktreePath: paths.worktreePath,
      }),
    };
  });
}

export function safeUploadFileName(fileName: string): string {
  return sanitizeScratchUploadFileName(fileName);
}

export function scratchUploadLogicalName(input: {
  scope: string;
  fileName: string;
}): string {
  const scopeDigest = createHash("sha256")
    .update(input.scope, "utf8")
    .digest("hex")
    .slice(0, 16);

  return `scratch-upload-${scopeDigest}-${safeUploadFileName(input.fileName)}`;
}

export function uploadedFileMetadata(args: {
  file: ScratchUploadedFileInput;
  objectId: string;
}): StoredScratchAttachment {
  const safeFileName = safeUploadFileName(args.file.fileName);

  return {
    kind: "uploaded_file",
    label: args.file.fileName,
    // The database records the manager-visible opaque ID. Only the supervisor
    // resolves it to a private ACP file URI at prompt execution time.
    value: args.objectId,
    fileName: safeFileName,
    mimeType: args.file.mimeType || "application/octet-stream",
    byteSize: args.file.byteSize,
    sha256: createHash("sha256").update(args.file.bytes).digest("hex"),
    storagePath: null,
    ...(args.file.sourceProvenance
      ? { sourceProvenance: args.file.sourceProvenance }
      : {}),
  };
}

export function metadataAttachmentRow(
  attachment: ScratchAttachmentInput,
): StoredScratchAttachment {
  return {
    kind: attachment.kind,
    label: attachment.label ?? null,
    value: attachment.value,
    fileName: null,
    mimeType: null,
    byteSize: null,
    sha256: null,
    storagePath: null,
  };
}

// Turn scratch attachments into prompt blocks. Uploaded files are opaque
// execution-object references; their host paths are deliberately unavailable to
// the manager. Repository file-path attachments remain a Stage C workspace
// concern and retain their existing confined file URI contract.
/**
 * Preserve explicit `ordinal` order when present (ADR-245); fall back to the
 * legacy ordering (metadata ahead of uploaded files) for pre-0507 rows whose
 * `ordinal` is null/absent.
 */
export function promptAttachmentOrder<
  T extends { kind: string; ordinal?: number | null },
>(rows: readonly T[]): T[] {
  const hasExplicitOrdinal = rows.some(
    (row) => typeof row.ordinal === "number" && Number.isFinite(row.ordinal),
  );

  if (hasExplicitOrdinal) {
    return rows
      .map((row, index) => ({ row, index }))
      .sort((a, b) => {
        const aOrd =
          typeof a.row.ordinal === "number"
            ? a.row.ordinal
            : Number.POSITIVE_INFINITY;
        const bOrd =
          typeof b.row.ordinal === "number"
            ? b.row.ordinal
            : Number.POSITIVE_INFINITY;

        if (aOrd !== bOrd) return aOrd - bOrd;

        return a.index - b.index;
      })
      .map((entry) => entry.row);
  }

  return [
    ...rows.filter((row) => row.kind !== "uploaded_file"),
    ...rows.filter((row) => row.kind === "uploaded_file"),
  ];
}

export function scratchPromptContentBlocks(
  text: string,
  attachments: readonly StoredScratchAttachment[],
  opts: Readonly<{ useWorkspaceFileRef?: boolean }> = {},
): PromptContentBlock[] | undefined {
  const links: PromptContentBlock[] = [];

  for (let idx = 0; idx < attachments.length; idx += 1) {
    const attachment = attachments[idx]!;

    if (attachment.kind === "uploaded_file") {
      links.push({
        type: "runtime_object",
        objectId: attachment.value,
        name: attachment.fileName ?? attachment.label ?? "file",
        ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
      });
    } else if (attachment.kind === "file_path") {
      if (opts.useWorkspaceFileRef || !path.isAbsolute(attachment.value)) {
        const normalized = normalizeWorkspaceRelativeFilePath(attachment.value);

        if (!normalized) {
          throw new MaisterError(
            "PRECONDITION",
            "Attachment file path is invalid or outside the workspace",
            { details: { reason: "invalid_file_reference" } },
          );
        }
        const ordinal =
          typeof attachment.ordinal === "number" &&
          Number.isInteger(attachment.ordinal) &&
          attachment.ordinal >= 0 &&
          attachment.ordinal <= 29
            ? attachment.ordinal
            : Math.min(idx, 29);

        links.push({
          type: "workspace_file_ref",
          relativePath: normalized,
          ordinal,
          name: attachment.label ?? path.posix.basename(normalized),
        });
      } else {
        links.push({
          type: "resource_link",
          uri: pathToFileURL(attachment.value).href,
          name: attachment.label ?? path.basename(attachment.value),
        });
      }
    }
  }

  if (links.length === 0) return undefined;
  if (text.length === 0) return links;

  return [{ type: "text", text }, ...links];
}
