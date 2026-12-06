import "server-only";

import type { NextRequest } from "next/server";
import type { z, ZodTypeAny } from "zod";
import type { ScratchUploadedFileInput } from "@/lib/scratch-runs/types";

import pino from "pino";

import { MaisterError } from "@/lib/errors";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "scratch.request",
  level: process.env.LOG_LEVEL ?? "info",
});

const MAX_UPLOAD_FILES = 10;
const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;

export type ParsedScratchRequest<T> = {
  body: T;
  uploadedFiles: ScratchUploadedFileInput[];
  livePreviewReceipts?: (string | undefined)[];
  contentType: "application/json" | "multipart/form-data";
};

function mediaType(req: NextRequest): string {
  return req.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
}

async function parseJsonPayload<T>(
  payload: unknown,
  schema: ZodTypeAny,
): Promise<T> {
  try {
    return schema.parse(payload) as T;
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `invalid POST body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function assertMessageNotEmptyWhenNoFiles(
  parsed: unknown,
  fileCount: number,
): void {
  if (fileCount > 0) return;
  if (
    parsed &&
    typeof parsed === "object" &&
    "content" in parsed &&
    typeof (parsed as { content?: unknown }).content === "string" &&
    (parsed as { content: string }).content.trim().length === 0
  ) {
    throw new MaisterError(
      "CONFIG",
      "invalid POST body: message content or at least one file is required",
    );
  }
}

async function uploadedFileInput(
  file: File,
): Promise<ScratchUploadedFileInput> {
  if (file.size > MAX_UPLOAD_FILE_BYTES) {
    log.warn(
      { reason: "file_too_large", byteSize: file.size },
      "scratch upload exceeds per-file limit",
    );
    throw new MaisterError(
      "PRECONDITION",
      `uploaded file is too large: ${file.name} (${file.size} bytes)`,
    );
  }

  return {
    fileName: file.name,
    mimeType: file.type || "application/octet-stream",
    byteSize: file.size,
    bytes: new Uint8Array(await file.arrayBuffer()),
  };
}

export async function parseScratchRequest<TSchema extends ZodTypeAny>(
  req: NextRequest,
  schema: TSchema,
): Promise<ParsedScratchRequest<z.infer<TSchema>>> {
  const type = mediaType(req);

  if (type === "" || type === "application/json" || type === "text/plain") {
    let payload: unknown;

    try {
      payload = await req.json();
    } catch (err) {
      throw new MaisterError(
        "CONFIG",
        `malformed JSON body: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const body = await parseJsonPayload<z.infer<TSchema>>(payload, schema);

    assertMessageNotEmptyWhenNoFiles(body, 0);

    return {
      body,
      uploadedFiles: [],
      contentType: "application/json",
    };
  }

  if (type !== "multipart/form-data") {
    throw new MaisterError("CONFIG", `unsupported content type: ${type}`);
  }

  try {
    assertInteractiveLaunchOrigin(req);
  } catch (err) {
    log.warn(
      { reason: "cross_site_multipart_refused" },
      "scratch multipart origin check refused request",
    );
    throw err;
  }

  let formData: FormData;

  try {
    formData = await req.formData();
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `malformed multipart body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const payloadEntry = formData.get("payload");

  if (typeof payloadEntry !== "string") {
    throw new MaisterError("CONFIG", "multipart payload field is required");
  }

  let payload: unknown;

  try {
    payload = JSON.parse(payloadEntry);
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `malformed multipart payload JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const fileEntries = formData
    .getAll("files")
    .filter((entry): entry is File => entry instanceof File);

  if (fileEntries.length > MAX_UPLOAD_FILES) {
    log.warn(
      { reason: "too_many_files", fileCount: fileEntries.length },
      "scratch multipart exceeds max file count",
    );
    throw new MaisterError(
      "PRECONDITION",
      `too many uploaded files: ${fileEntries.length}`,
    );
  }

  const totalBytes = fileEntries.reduce((sum, file) => sum + file.size, 0);

  if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
    log.warn(
      { reason: "total_too_large", fileCount: fileEntries.length, totalBytes },
      "scratch multipart exceeds aggregate byte limit",
    );
    throw new MaisterError(
      "PRECONDITION",
      `uploaded files are too large in total: ${totalBytes} bytes`,
    );
  }

  const livePreviewReceipts = fileEntries.map((_, index) => {
    const parts = formData.getAll(`livePreviewCapture.${index}`);
    if (parts.length === 0) return undefined;
    if (
      parts.length !== 1 ||
      typeof parts[0] !== "string" ||
      parts[0].length > 1070
    )
      throw new MaisterError("CONFIG", "Invalid live preview part receipt");
    return parts[0];
  });
  const body = await parseJsonPayload<z.infer<TSchema>>(payload, schema);

  assertMessageNotEmptyWhenNoFiles(body, fileEntries.length);

  log.debug(
    {
      fileCount: fileEntries.length,
      totalBytes,
      hasContent:
        Boolean(body && typeof body === "object" && "content" in body) &&
        String((body as { content?: string }).content ?? "").trim().length > 0,
    },
    "parsed scratch multipart request",
  );

  return {
    body,
    uploadedFiles: await Promise.all(fileEntries.map(uploadedFileInput)),
    ...(livePreviewReceipts.some(Boolean) ? { livePreviewReceipts } : {}),
    contentType: "multipart/form-data",
  };
}
