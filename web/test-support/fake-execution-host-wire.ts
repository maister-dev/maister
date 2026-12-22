import type { TransportMethod } from "./fake-execution-host";

import { MaisterError, type MaisterErrorCode } from "@/lib/errors";
import { UNKNOWN_OUTCOME_DETAIL } from "@/lib/execution-host/contracts";

export function unknownOutcomeError(message = "ECONNREFUSED"): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", `fake: ${message}`, {
    details: { transport: UNKNOWN_OUTCOME_DETAIL, reason: "network" },
  });
}

export function definitiveUnavailableError(
  message = "supervisor 503",
): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", `fake: ${message}`, {
    details: { httpStatus: 503 },
  });
}

export function fencedError(
  runId: string,
  commandEpoch: number,
  hostEpoch?: number,
): MaisterError {
  return new MaisterError("CONFLICT", "fake: assignment fenced", {
    details: {
      reason: "assignment_fenced",
      runId,
      commandEpoch,
      ...(hostEpoch !== undefined ? { hostEpoch } : {}),
      httpStatus: 409,
    },
  });
}

export function unknownWorkspaceError(): MaisterError {
  return new MaisterError("PRECONDITION", "fake: unknown execution workspace", {
    details: { reason: "unknown_workspace", httpStatus: 409 },
  });
}

export function workspaceReleasedError(runId: string): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "fake: execution workspace has been released",
    { details: { reason: "workspace_released", runId, httpStatus: 409 } },
  );
}

export function precondition(
  message: string,
  details: Record<string, unknown>,
): MaisterError {
  return new MaisterError("PRECONDITION", `fake: ${message}`, {
    details: { ...details, httpStatus: 409 },
  });
}

// `POST /sessions/:id/{prompt,cancel,checkpoint}` on an unknown session.
export function unknownSessionError(sessionId: string): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    `fake: unknown session ${sessionId}`,
    {
      details: { httpStatus: 404 },
    },
  );
}

// `POST /sessions/:id/input` on an unknown session: the host classifies it
// as a restart (retryable, definitive — no unknown-outcome marker).
export function inputUnknownSessionError(sessionId: string): MaisterError {
  return new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    `fake: unknown session ${sessionId} — supervisor may have restarted`,
    { details: { httpStatus: 503 } },
  );
}

export function steerRefusal(
  reason: "steer_unsupported" | "steer_no_active_turn" | "steer_timeout",
  parentCommandId: string,
  extra: Record<string, unknown> = {},
): MaisterError {
  return new MaisterError("CONFLICT", `fake: steer refused (${reason})`, {
    details: { reason, parentCommandId, ...extra, httpStatus: 409 },
  });
}

// ADR-177 2026-09-26 amendment: like the host, the 410 names why no deferred
// exists — a live session holds no such request, a parked one cancelled its
// deferreds for the resume, any other ended one holds none.
export function hitlTimeoutError(
  reason: "permission_not_pending" | "session_checkpointed" | "session_ended",
): MaisterError {
  return new MaisterError(
    "HITL_TIMEOUT",
    reason === "session_ended"
      ? "fake: session ended before the answer arrived"
      : reason === "session_checkpointed"
        ? "fake: session was checkpointed — resume and re-deliver"
        : "fake: no pending permission with that requestId",
    { details: { reason, httpStatus: 410 } },
  );
}

export function httpStatusOf(err: unknown): number | null {
  const status =
    err instanceof MaisterError ? err.details?.httpStatus : undefined;

  return typeof status === "number" ? status : null;
}

// The wire body a refusal is stored under in the receipt (what the real
// host's `errorBody` writes).
export function errorBodyOf(err: MaisterError): Record<string, unknown> {
  const details: Record<string, unknown> = { ...(err.details ?? {}) };

  delete details.httpStatus;
  const code =
    err.code === "CONFLICT" && details.reason === "assignment_fenced"
      ? "FENCED"
      : err.code;

  return {
    code,
    message: err.message,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}

const KNOWN_WIRE_CODES: ReadonlySet<string> = new Set([
  "CONFLICT",
  "PRECONDITION",
  "SPAWN",
  "NEEDS_INPUT",
  "EXECUTOR_UNAVAILABLE",
  "ACP_PROTOCOL",
  "CHECKPOINT",
  "CRASH",
]);

// Mirrors `supervisorErrorToMaister` + the per-endpoint status rules of the
// local-direct wire for a replayed error receipt.
export function wireError(
  method: TransportMethod,
  status: number,
  body: Record<string, unknown>,
): MaisterError {
  const wireCode = typeof body.code === "string" ? body.code : null;
  const details =
    body.details && typeof body.details === "object"
      ? (body.details as Record<string, unknown>)
      : {};
  const message =
    typeof body.message === "string" ? body.message : `supervisor ${status}`;

  if (wireCode === "FENCED") {
    return new MaisterError("CONFLICT", message, {
      details: { ...details, reason: "assignment_fenced", httpStatus: status },
    });
  }
  if (method === "deliverInput" && (status === 410 || status === 404)) {
    return new MaisterError("HITL_TIMEOUT", message, {
      details: { ...details, httpStatus: status },
    });
  }
  if (status >= 500) {
    return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
      details: { ...details, httpStatus: status },
    });
  }

  return new MaisterError(
    (wireCode && KNOWN_WIRE_CODES.has(wireCode)
      ? wireCode
      : "ACP_PROTOCOL") as MaisterErrorCode,
    message,
    { details: { ...details, httpStatus: status } },
  );
}

export type Outcome<T> = { status: number; body: T };

// The wire surfaces the replay header only where its result carries a
// `replayed` flag (adopt, input); every other result is the body verbatim.
const REPLAY_FLAGGED: ReadonlySet<TransportMethod> = new Set([
  "adoptWorkspace",
  "deliverInput",
  "steer",
]);

export function replayed<T>(method: TransportMethod, body: T): T {
  return REPLAY_FLAGGED.has(method)
    ? ({ ...(body as Record<string, unknown>), replayed: true } as T)
    : body;
}
