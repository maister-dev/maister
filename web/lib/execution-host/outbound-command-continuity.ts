import "server-only";

import type { ExecutionCommand } from "@/lib/db/schema";
import type { MaisterError } from "@/lib/errors";
import type { Db } from "./db";

import { sql } from "drizzle-orm";

import { casTransition } from "./commands";

import { executionCommands } from "@/lib/db/schema";

export const OUTBOUND_RECEIPT_UNPROVEN = "command_receipt_continuity_unproven";

function recordsNonDelivery(command: ExecutionCommand): boolean {
  const details = command.lastError?.details;
  return !!details && typeof details === "object" && "transport" in details &&
    details.transport === "not_sent";
}

export function wasProvenUnsent(command: ExecutionCommand): boolean {
  return command.attempts === 0 || (
    command.transportState === "not_sent" && !command.acceptedAt && recordsNonDelivery(command)
  );
}

// A fresh claim changes not_sent to dispatching before crossing the wire.
// Only earlier attempts are proven unsent. Reclaiming an interrupted dispatch
// preserves uncertainty, and prompt claims can dispatch after an unknown send.
export function claimedAfterNonDelivery(command: ExecutionCommand): boolean {
  return command.state === "delivering" && command.transportState === "dispatching" &&
    command.kind !== "session.prompt" && command.attempts > 1 &&
    !command.acceptedAt && !command.receiptEvidence && !command.terminalEventId &&
    recordsNonDelivery(command);
}

export async function holdOutboundCommandForReceipt(
  db: Db,
  command: ExecutionCommand,
  at: Date,
): Promise<void> {
  if (command.transportState === "reconciliation_required" &&
      command.nextAttemptAt && command.nextAttemptAt > at) return;

  await casTransition(db, command.id, [command.state], command.attempts, {
    transportState: "reconciliation_required",
    nextAttemptAt: new Date(at.getTime() + 30_000),
    lastError: { details: { reason: OUTBOUND_RECEIPT_UNPROVEN } },
  }, {
    now: at,
    // Never overwrite a concurrent preflight refusal that already proved this
    // attempt never reached the host (NULL-safe for rows whose last_error is NULL).
    where: sql`(${executionCommands.transportState} <> 'not_sent' OR ${executionCommands.lastError}->'details'->>'transport' IS DISTINCT FROM 'not_sent')`,
  });
}

export async function recordOutboundPreflightRefusal(
  db: Db,
  command: ExecutionCommand | undefined,
  error: MaisterError,
): Promise<void> {
  if (!command || command.state !== "delivering" || command.acceptedAt ||
    !["not_sent", "dispatching"].includes(command.transportState)) return;
  // Prompt dispatch also uses this state after an uncertain send. Only Stage C
  // enters a new dispatch after all earlier attempts were proven unsent.
  const freshRetry = command.transportState === "dispatching" && command.kind !== "session.prompt";
  if (command.attempts !== 1 && !freshRetry && !wasProvenUnsent(command)) return;

  await casTransition(db, command.id, ["delivering"], command.attempts, {
    transportState: "not_sent",
    nextAttemptAt: null,
    lastError: { code: error.code, message: error.message, details: error.details },
  });
}
