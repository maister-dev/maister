import type { IsolationRetirement } from "../../runtime/execution-isolation";
import type { CommandReceiptRow } from "./host-state";
import type { SupervisorErrorBody } from "./types";

import {
  parseCommandReceiptV2,
  type CommandReceiptV2,
} from "../../runtime/command-evidence";

type LegacyCommandReceipt = {
  commandId: string;
  runId: string;
  kind: string;
  assignmentEpoch: number;
  phase: CommandReceiptRow["phase"];
  httpStatus: number;
  body: Record<string, unknown>;
  eventId: string | null;
  receivedAt: string;
  completedAt: string | null;
  inflight: boolean;
};

export function publicReceiptBody(
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (
    !Object.hasOwn(body, "_preLaunchNoStartRetirement") &&
    !Object.hasOwn(body, "_executionWorkspaceId")
  )
    return body;
  const {
    _preLaunchNoStartRetirement: _ignoredRetirement,
    _executionWorkspaceId: _ignoredWorkspaceId,
    ...rest
  } = body;

  return rest;
}

/** V2 evidence is formatted only from durable native fields. Legacy rows keep
 * their original wire protocol until their owners are explicitly migrated.
 */
export function receiptToResponse(
  row: CommandReceiptRow,
  inflight: boolean,
  isolationRetirement?: IsolationRetirement,
): LegacyCommandReceipt | CommandReceiptV2 {
  const cleanBody =
    row.body && typeof row.body === "object"
      ? publicReceiptBody(row.body as Record<string, unknown>)
      : {};

  if (row.requestVersion === 2) {
    const failed = row.phase === "rejected";
    const error = failed && isErrorBody(cleanBody) ? cleanBody : null;

    return parseCommandReceiptV2({
      receiptVersion: 2,
      commandId: row.commandId,
      kind: row.kind,
      hostKey: row.hostKey,
      runId: row.runId,
      assignmentId: row.assignmentId,
      assignmentEpoch: row.epoch,
      hostSessionId: row.hostSessionId,
      requestSchema: row.requestSchema,
      requestSha256: row.requestDigest,
      phase: row.phase,
      httpStatus: row.httpStatus,
      receivedAt: row.receivedAt,
      terminal:
        row.phase === "accepted"
          ? null
          : {
              outcomeVersion: 2,
              status: failed
                ? error?.code === "FENCED"
                  ? "fenced"
                  : "failed"
                : "succeeded",
              eventId: row.eventId,
              streamId: row.terminalStreamId,
              sequence: row.terminalSequence,
              result: failed ? null : cleanBody,
              error,
            },
      ...(isolationRetirement ? { isolationRetirement } : {}),
    });
  }

  return {
    commandId: row.commandId,
    runId: row.runId,
    kind: row.kind,
    assignmentEpoch: row.epoch,
    phase: row.phase,
    httpStatus: row.httpStatus,
    body: cleanBody,
    eventId: row.eventId,
    receivedAt: row.receivedAt,
    completedAt: row.completedAt,
    inflight,
  };
}

export function isErrorBody(body: unknown): body is SupervisorErrorBody {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { code?: unknown }).code === "string" &&
    typeof (body as { message?: unknown }).message === "string"
  );
}
