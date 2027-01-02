import "server-only";

import type { ExecutionEvent } from "@/lib/db/schema";
import type { CommandReceiptV2 } from "../../../../runtime/command-evidence";
import type { Db } from "../db";

import { eq } from "drizzle-orm";
import pino from "pino";

import { runLogger } from "../run-logger";

import { parseCommandEventPayloadV2 } from "../../../../runtime/command-evidence";
import { canonicalCommandJson } from "../../../../runtime/command-json";
import { createReceiptRequestDigest } from "../command-receipt";
import { casTransition, isTerminalCommandState } from "../commands";
import { readCreateIntent } from "../create-intent";
import { OPEN_COMMAND_STATES } from "../types";

import { executionCommands, executionEventStreams } from "@/lib/db/schema";

const log = pino({
  name: "create-rejection-projector",
  level: process.env.LOG_LEVEL ?? "info",
});

export function isCreateRejectionEvent(event: ExecutionEvent): boolean {
  return (
    event.eventType === "session.command" &&
    event.payloadSchema === "maister.session.command.v2" &&
    event.payload?.kind === "session.create" &&
    event.payload.phase === "rejected"
  );
}

export function matchesCreateRejectionReceipt(
  event: ExecutionEvent,
  receipt: CommandReceiptV2,
): boolean {
  return (
    isCreateRejectionEvent(event) &&
    receipt.phase === "rejected" &&
    receipt.terminal?.eventId === event.id &&
    event.payload?.requestSha256 === receipt.requestSha256 &&
    canonicalCommandJson(event.payload.terminal) ===
      canonicalCommandJson(receipt.terminal)
  );
}

/** Reconcile a pre-session failure from its exact retained create. The native
 * scope stays held until receipt recovery matches physical retirement.
 */
export async function projectCreateRejection(
  tx: Db,
  event: ExecutionEvent,
): Promise<void> {
  const commandId = event.payload?.commandId;

  if (
    event.source !== "host" ||
    event.ingestDisposition !== "accepted" ||
    event.hostSessionId !== null ||
    event.runSessionIncarnationId !== null ||
    event.hostSequence === null ||
    !event.eventStreamId ||
    typeof commandId !== "string"
  )
    return;

  const [command] = await tx
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.id, commandId))
    .for("update");
  const intent = command?.createIntent?.isolationIntent;

  if (
    !command ||
    !intent ||
    command.kind !== "session.create" ||
    command.attempts < 1 ||
    command.retiredAt ||
    command.runId !== event.runId ||
    command.executionHostId !== event.executionHostId ||
    command.executionAssignmentId !== event.executionAssignmentId ||
    command.assignmentEpoch !== event.assignmentEpoch ||
    (command.terminalEventId !== null && command.terminalEventId !== event.id)
  )
    return;

  const [stream] = await tx
    .select()
    .from(executionEventStreams)
    .where(eq(executionEventStreams.id, event.eventStreamId));

  if (!stream || stream.executionHostId !== command.executionHostId) return;
  const payload = parseCommandEventPayloadV2(event.payload, {
    eventId: event.id,
    streamId: stream.streamId,
    sequence: event.hostSequence.toString(),
    hostSessionId: event.hostSessionId,
  });
  const { envelope } = readCreateIntent(command, intent.target.hostKey);
  const terminal = payload.terminal;
  const logger = await runLogger(tx, command.runId, log);

  if (
    !terminal?.error ||
    payload.requestSha256 !== createReceiptRequestDigest(envelope)
  ) {
    logger.warn(
      { commandId, eventId: event.id },
      "create-rejection-request-mismatch",
    );

    return;
  }
  if (
    command.receiptEvidence?.evidenceV2 &&
    !matchesCreateRejectionReceipt(event, command.receiptEvidence.evidenceV2)
  ) {
    logger.warn(
      { commandId, eventId: event.id },
      "create-rejection-receipt-mismatch",
    );

    return;
  }

  const state = terminal.status === "fenced" ? "fenced" : "failed";

  if (isTerminalCommandState(command.state)) {
    if (
      command.state === state &&
      canonicalCommandJson(command.lastError) ===
        canonicalCommandJson(terminal.error)
    )
      await tx
        .update(executionCommands)
        .set({ terminalEventId: event.id })
        .where(eq(executionCommands.id, command.id));

    return;
  }

  await casTransition(
    tx,
    command.id,
    OPEN_COMMAND_STATES,
    command.attempts,
    {
      state,
      lastError: terminal.error,
      completedAt: event.occurredAt,
      terminalEventId: event.id,
      transportState: "acknowledged",
    },
    { logger, now: event.occurredAt },
  );
}
