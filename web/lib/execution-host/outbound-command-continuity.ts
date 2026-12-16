import "server-only";

import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "./db";

import type { MaisterError } from "@/lib/errors";
import { casTransition } from "./commands";

export const OUTBOUND_RECEIPT_UNPROVEN = "command_receipt_continuity_unproven";

export function wasProvenUnsent(command: ExecutionCommand): boolean {
  if (command.attempts === 0) return true;
  if (command.transportState !== "not_sent" || command.acceptedAt) return false;

  const details = command.lastError?.details;
  return !!details && typeof details === "object" && "transport" in details &&
    details.transport === "not_sent";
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
  }, { now: at });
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
    lastError: { code: error.code, message: error.message, details: error.details },
  });
}
