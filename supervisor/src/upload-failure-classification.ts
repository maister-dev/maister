import { HostRuntimeEventError } from "./host-runtime-errors";
import { isSupervisorError, SupervisorError } from "./types";

/**
 * Thrown when a runtime-object upload stream is aborted or truncated before
 * receiving its declared byte length. The partial spool is unlinked and the
 * writer lock is released while keeping the command receipt in `accepted` so
 * restart-from-zero under the original commandId succeeds (ADR-245 Decision B).
 */
export class RetryableUploadInterruptedError extends SupervisorError {
  constructor(message = "runtime object upload stream was interrupted before completion") {
    super("EXECUTOR_UNAVAILABLE", message, {
      details: { reason: "runtime_object_upload_interrupted" },
    });
    this.name = "RetryableUploadInterruptedError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const STREAM_ABORT_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ERR_STREAM_DESTROYED",
  "ABORT_ERR",
]);

export function isStreamAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (isSupervisorError(err) || err instanceof HostRuntimeEventError) {
    return false;
  }
  const candidate = err as { code?: unknown; name?: unknown; message?: unknown };
  if (candidate.code === "ERR_SQLITE_ERROR") return false;
  if (typeof candidate.code === "string" && STREAM_ABORT_CODES.has(candidate.code)) {
    return true;
  }
  if (candidate.name === "AbortError") return true;
  if (
    typeof candidate.message === "string" &&
    /\b(aborted|premature close|socket hang up|ECONNRESET)\b/iu.test(candidate.message)
  ) {
    return true;
  }
  return false;
}

export type UploadFailureClass =
  | "retryable_interrupted"
  | "terminal_rejected"
  | "storage_or_unexpected";

export function classifyUploadFailure(err: unknown): UploadFailureClass {
  if (err instanceof RetryableUploadInterruptedError || isStreamAbortError(err)) {
    return "retryable_interrupted";
  }
  if (isSupervisorError(err)) {
    return "terminal_rejected";
  }
  return "storage_or_unexpected";
}
