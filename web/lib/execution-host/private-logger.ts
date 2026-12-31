import "server-only";

import type { Logger } from "pino";

import { isMaisterError } from "@/lib/errors";

// Exclude entire identifying subtrees even when they contain a safe-looking key.
const PRIVATE_LOG_KEYS = new Set([
  "runId",
  "commandId",
  "assignmentId",
  "sessionId",
  "hostSessionId",
  "targetSessionId",
  "conversationId",
  "turnId",
  "workspaceId",
  "executionWorkspaceId",
  "acpSessionId",
  "incarnationId",
  "objectId",
  "liveRunIds",
  "eventId",
  "claimId",
  "requestSha256",
  "terminalEvidenceSha256",
  "digest",
  "workloads",
  "payload",
  "message",
  "stack",
  "details",
  "token",
  "prompt",
  "input",
  "output",
  "response",
]);

const DIAGNOSTIC_CODES = new Set([
  "type",
  "code",
  "reason",
  "causeCode",
  "phase",
  "status",
  "kind",
  "commandKind",
  "state",
  "ownerKind",
  "ownerVariant",
  "receiptFamily",
  "disposition",
  "invariant",
  "eventType",
  "feed",
  "settledFrom",
  "transportState",
  "hostKind",
]);
const DIAGNOSTIC_MEASURES = new Set([
  "attempt",
  "attempts",
  "maxAttempts",
  "retryable",
  "written",
  "retired",
  "steeringSupported",
  "rows",
  "lagMs",
  "elapsedMs",
  "durationMs",
  "backoffMs",
  "errorCount",
  "count",
  "scanned",
]);
const DIAGNOSTIC_GROUPS = new Set([
  "err",
  "error",
  "errors",
  "cause",
  "causeChain",
  "fields",
  "candidates",
]);

function diagnosticCode(value: unknown): string | undefined {
  return typeof value === "string" &&
    /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(value) &&
    !/^(?:[a-f0-9]{24,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(
      value,
    )
    ? value
    : undefined;
}

function scrubPrivateFields(
  value: unknown,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || typeof value !== "object") return undefined;
  if (seen.has(value)) return "[Circular]";
  if (isMaisterError(value)) {
    return {
      type: "MaisterError",
      code: value.code,
      reason: diagnosticCode(value.details?.reason),
    };
  }
  if (value instanceof Error) return { type: "Error" };

  seen.add(value);
  if (Array.isArray(value))
    return value.map((entry) => scrubPrivateFields(entry, seen));

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (PRIVATE_LOG_KEYS.has(key)) continue;
    if (DIAGNOSTIC_CODES.has(key)) out[key] = diagnosticCode(entry);
    else if (
      DIAGNOSTIC_MEASURES.has(key) &&
      (typeof entry === "number" || typeof entry === "boolean")
    )
      out[key] = entry;
    else if (DIAGNOSTIC_GROUPS.has(key))
      out[key] = scrubPrivateFields(entry, seen);
  }
  return out;
}

const LOG_METHODS = new Set([
  "trace",
  "debug",
  "info",
  "warn",
  "error",
  "fatal",
]);

/** Wrap any Pino-compatible logger so private conversation IDs never leak into shared host logs. */
export function redactPrivateLogger(logger: Logger): Logger {
  return new Proxy(logger, {
    get(target, prop, receiver) {
      if (prop === "child") {
        return (bindings: Record<string, unknown>, ...rest: unknown[]) =>
          redactPrivateLogger(
            (target.child as unknown as (...args: unknown[]) => Logger)(
              scrubPrivateFields(bindings),
              ...rest,
            ),
          );
      }
      const value = Reflect.get(target, prop, receiver);

      if (
        typeof prop === "string" &&
        LOG_METHODS.has(prop) &&
        typeof value === "function"
      ) {
        return (...args: unknown[]) => {
          if (
            args.length > 0 &&
            args[0] !== null &&
            typeof args[0] === "object"
          ) {
            return value.call(
              target,
              scrubPrivateFields(args[0]),
              typeof args[1] === "string" ? args[1] : undefined,
            );
          }

          return value.call(target, args[0]);
        };
      }

      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
