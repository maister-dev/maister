import "server-only";

import type { NextRequest } from "next/server";
import type { ScratchUploadedFileInput } from "@/lib/scratch-runs/types";

import pino from "pino";
import { z, type ZodTypeAny } from "zod";

import { MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import {
  parseMediaType,
  readBoundedFormData,
} from "@/lib/http/bounded-multipart";
import {
  normalizeScratchUploadMimeType,
  SCRATCH_MAX_JSON_BODY_BYTES,
  SCRATCH_MAX_MULTIPART_BODY_BYTES,
  SCRATCH_MAX_UPLOAD_FILE_BYTES,
  SCRATCH_MAX_UPLOAD_FILES,
  SCRATCH_MAX_UPLOAD_TOTAL_BYTES,
  sanitizeScratchUploadFileName,
} from "@/lib/scratch-runs/canonical-input";
import { hasScratchFileReference } from "@/lib/scratch-runs/dialog";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "scratch.request",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ParsedScratchRequest<T> = {
  body: T;
  uploadedFiles: ScratchUploadedFileInput[];
  livePreviewReceipts?: (string | undefined)[];
  contentType: "application/json" | "multipart/form-data";
};

function parsePayloadWithSchema<T>(payload: unknown, schema: ZodTypeAny): T {
  const result = schema.safeParse(payload);

  if (result.success) return result.data as T;

  const mutuallyExclusive = result.error.issues.some(
    (issue) => issue.message === "launchKey_and_requestId_mutually_exclusive",
  );

  if (mutuallyExclusive) {
    throw new MaisterError(
      "CONFIG",
      "launchKey and requestId are mutually exclusive",
      { details: { reason: "validation_error" } },
    );
  }

  log.debug(
    {
      issueCount: result.error.issues.length,
      issueCodes: result.error.issues.slice(0, 5).map((issue) => issue.code),
    },
    "scratch request body failed schema validation",
  );
  // Never echo raw user input values or Zod error detail strings.
  throw new MaisterError("CONFIG", "Invalid request body", {
    details: { reason: "validation_error" },
  });
}

function assertPromptAndMessageRules(parsed: unknown, fileCount: number): void {
  if (!parsed || typeof parsed !== "object") return;

  if (
    fileCount === 0 &&
    "content" in parsed &&
    typeof parsed.content === "string" &&
    parsed.content.trim().length === 0 &&
    !("attachments" in parsed && hasScratchFileReference(parsed.attachments))
  ) {
    throw new MaisterError(
      "CONFIG",
      "A message, uploaded file or workspace file reference is required",
      { details: { reason: "validation_error" } },
    );
  }

  if (
    fileCount > 0 &&
    "prompt" in parsed &&
    typeof (parsed as { prompt?: unknown }).prompt === "string" &&
    (parsed as { prompt: string }).prompt.trim().length === 0
  ) {
    throw new MaisterError(
      "CONFIG",
      "An initial prompt is required when attaching files at launch",
      { details: { reason: "validation_error" } },
    );
  }
}

function assertUploadFileCount(fileCount: number): void {
  if (fileCount > SCRATCH_MAX_UPLOAD_FILES) {
    log.warn(
      { reason: "file_limit_exceeded", fileCount },
      "scratch multipart exceeds max file count",
    );
    throw new MaisterError(
      "PRECONDITION",
      "Uploaded files exceed the maximum allowed count",
      { details: { reason: "file_limit_exceeded" } },
    );
  }
}

async function readAndValidateUploadedFiles(
  files: readonly File[],
): Promise<ScratchUploadedFileInput[]> {
  assertUploadFileCount(files.length);

  const declaredTotal = files.reduce((sum, file) => sum + file.size, 0);

  if (declaredTotal > SCRATCH_MAX_UPLOAD_TOTAL_BYTES) {
    log.warn(
      {
        reason: "file_limit_exceeded",
        fileCount: files.length,
        declaredTotalBytes: declaredTotal,
      },
      "scratch multipart exceeds declared aggregate byte limit",
    );
    throw new MaisterError(
      "PRECONDITION",
      "Uploaded files exceed the maximum aggregate size",
      { details: { reason: "file_limit_exceeded" } },
    );
  }

  const uploaded: ScratchUploadedFileInput[] = [];
  let actualTotalBytes = 0;

  for (const file of files) {
    if (file.size > SCRATCH_MAX_UPLOAD_FILE_BYTES) {
      log.warn(
        { reason: "file_limit_exceeded", declaredByteSize: file.size },
        "scratch upload exceeds declared per-file limit",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Uploaded file exceeds the maximum allowed size",
        { details: { reason: "file_limit_exceeded" } },
      );
    }

    // Validate filename and media type before buffering bytes; never echo raw values.
    sanitizeScratchUploadFileName(file.name);
    const mimeType = normalizeScratchUploadMimeType(file.type);

    const bytes = new Uint8Array(await file.arrayBuffer());
    const actualByteSize = bytes.byteLength;

    if (actualByteSize > SCRATCH_MAX_UPLOAD_FILE_BYTES) {
      log.warn(
        { reason: "file_limit_exceeded", actualByteSize },
        "scratch upload exceeds actual per-file byte limit",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Uploaded file exceeds the maximum allowed size",
        { details: { reason: "file_limit_exceeded" } },
      );
    }

    actualTotalBytes += actualByteSize;
    if (actualTotalBytes > SCRATCH_MAX_UPLOAD_TOTAL_BYTES) {
      log.warn(
        {
          reason: "file_limit_exceeded",
          fileCount: files.length,
          actualTotalBytes,
        },
        "scratch upload exceeds actual aggregate byte limit",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Uploaded files exceed the maximum aggregate size",
        { details: { reason: "file_limit_exceeded" } },
      );
    }

    uploaded.push({
      fileName: file.name,
      mimeType,
      byteSize: actualByteSize,
      bytes,
    });
  }

  return uploaded;
}

export async function parseScratchRequest<TSchema extends ZodTypeAny>(
  req: NextRequest,
  schema: TSchema,
): Promise<ParsedScratchRequest<z.infer<TSchema>>> {
  const type = parseMediaType(req.headers.get("content-type"));

  if (type === "application/json") {
    try {
      assertInteractiveLaunchOrigin(req);
    } catch (err) {
      log.warn(
        { reason: "cross_site_json_refused" },
        "scratch json origin check refused request",
      );
      throw err;
    }

    const payload = await readBoundedJson(req, SCRATCH_MAX_JSON_BODY_BYTES, {
      contentType: "Unsupported content type: expected application/json",
      missing: "Malformed JSON body: empty body",
      tooLarge: "JSON body exceeds its byte limit",
      tooLargeReason: "json_body_too_large",
      invalid: "Malformed JSON body",
    });

    const body = parsePayloadWithSchema<z.infer<TSchema>>(payload, schema);

    assertPromptAndMessageRules(body, 0);

    return {
      body,
      uploadedFiles: [],
      contentType: "application/json",
    };
  }

  if (type !== "multipart/form-data") {
    throw new MaisterError("CONFIG", "Unsupported content type", {
      details: { reason: "validation_error" },
    });
  }

  // Strictly enforce same-origin check before reading or parsing multipart data.
  try {
    assertInteractiveLaunchOrigin(req);
  } catch (err) {
    log.warn(
      { reason: "cross_site_multipart_refused" },
      "scratch multipart origin check refused request",
    );
    throw err;
  }

  const formData = await readBoundedFormData(
    req,
    SCRATCH_MAX_MULTIPART_BODY_BYTES,
    {
      tooLargeReason: "payload_too_large",
      tooLargeMessage: "Multipart request body exceeds byte limit",
      invalidMessage: "Malformed multipart body",
    },
  );

  const payloadEntries = formData.getAll("payload");

  if (payloadEntries.length > 1) {
    throw new MaisterError(
      "CONFIG",
      "Multipart request must contain only one payload field",
      { details: { reason: "validation_error" } },
    );
  }

  const payloadEntry = payloadEntries[0] ?? null;

  if (typeof payloadEntry !== "string") {
    throw new MaisterError("CONFIG", "Multipart payload field is required", {
      details: { reason: "validation_error" },
    });
  }

  if (Buffer.byteLength(payloadEntry, "utf8") > SCRATCH_MAX_JSON_BODY_BYTES) {
    throw new MaisterError(
      "CONFIG",
      "Multipart payload JSON exceeds byte limit",
      {
        details: { reason: "json_body_too_large" },
      },
    );
  }

  let payload: unknown;

  try {
    payload = JSON.parse(payloadEntry);
  } catch {
    throw new MaisterError("CONFIG", "Malformed multipart payload JSON", {
      details: { reason: "validation_error" },
    });
  }

  const rawFileEntries = formData.getAll("files");
  const fileEntries: File[] = [];

  for (const entry of rawFileEntries) {
    if (typeof entry === "string") {
      if (entry.length === 0) continue;
      throw new MaisterError(
        "CONFIG",
        "Multipart files entries must be binary files",
        { details: { reason: "validation_error" } },
      );
    }
    fileEntries.push(entry);
  }

  const body = parsePayloadWithSchema<z.infer<TSchema>>(payload, schema);

  assertPromptAndMessageRules(body, fileEntries.length);
  // Enforce the upload count ceiling before scanning `livePreviewCapture.${index}`
  // so repeated `FormData.getAll` scans stay bounded at O(N).
  assertUploadFileCount(fileEntries.length);

  const livePreviewReceipts = fileEntries.map((_, index) => {
    const parts = formData.getAll(`livePreviewCapture.${index}`);

    if (parts.length === 0) return undefined;
    if (
      parts.length !== 1 ||
      typeof parts[0] !== "string" ||
      parts[0].length > 1070
    ) {
      throw new MaisterError("CONFIG", "Invalid live preview part receipt", {
        details: { reason: "validation_error" },
      });
    }

    return parts[0];
  });

  const uploadedFiles = await readAndValidateUploadedFiles(fileEntries);
  const actualTotalBytes = uploadedFiles.reduce(
    (sum, file) => sum + file.byteSize,
    0,
  );

  log.debug(
    {
      fileCount: uploadedFiles.length,
      totalBytes: actualTotalBytes,
      hasContent:
        Boolean(body && typeof body === "object" && "content" in body) &&
        String((body as { content?: string }).content ?? "").trim().length > 0,
    },
    "parsed scratch multipart request",
  );

  return {
    body,
    uploadedFiles,
    ...(livePreviewReceipts.some(Boolean) ? { livePreviewReceipts } : {}),
    contentType: "multipart/form-data",
  };
}
