import "server-only";

import type { Logger } from "pino";
import type { ExecutionCommand, ExecutionHost } from "@/lib/db/schema";
import type { CommandReceipt } from "./contracts";
import type { Db } from "./db";

import { and, eq, isNull } from "drizzle-orm";

import { normalizeCommandReceiptV2 } from "./receipt-primitives";
import { isTerminalCommandState, markFailed, markFenced } from "./commands";
import { settleOwnedCreateReceipt } from "./create-ack";
import { matchesCreateRejectionReceipt } from "./events/create-rejection";
import { getHostById } from "./hosts";
import {
  boundClaimedIsolationRetirementLocks,
  foldSessionIsolationRetirement,
  readIsolationReceiptStore,
} from "./isolation-retirement";

import { executionCommands, executionEvents, runs } from "@/lib/db/schema";

type ProtectedReceiptFold = "retired" | "held" | "unowned" | "superseded";

/** Retirement can settle a historical create and never creates a live session. */
export async function foldProtectedCreateReceipt(
  db: Db,
  command: ExecutionCommand,
  host: ExecutionHost,
  receipt: CommandReceipt | null,
  options: { logger: Logger; now: Date; claimToken?: string },
): Promise<ProtectedReceiptFold> {
  if (!command.createIntent?.isolationIntent) return "unowned";
  const currentHost = await getHostById(db, host.id);

  if (
    command.executionHostId !== host.id ||
    !currentHost ||
    currentHost.hostKey !== host.hostKey
  )
    return "superseded";
  const storeId = await readIsolationReceiptStore(db, currentHost);

  if (!storeId) return "superseded";

  return db.transaction(async (tx) => {
    if (options.claimToken) await boundClaimedIsolationRetirementLocks(tx);
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, command.runId))
      // Match host ingest and manager event writers: serialize run writers
      // without blocking concurrent projectors' FK KEY SHARE checks while
      // publishRunIsolationChanged seeds their cursors.
      .for("no key update");
    const [current] = await tx
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, command.id))
      .for("update");

    if (!current) return "unowned";
    if (current.terminalEventId && receipt?.evidenceV2?.isolationRetirement) {
      const [event] = await tx.select().from(executionEvents)
        .where(eq(executionEvents.id, current.terminalEventId));
      if (!event || !matchesCreateRejectionReceipt(event, receipt.evidenceV2)) {
        options.logger.warn({ commandId: command.id }, "create-receipt-rejection-mismatch");
        return "superseded";
      }
    }
    const retired = await foldSessionIsolationRetirement(tx, {
      commandId: command.id,
      host: { id: host.id, hostKey: host.hostKey, storeId },
      receipt,
      now: options.now,
      claimToken: options.claimToken,
    });

    if (retired !== "retired" || !receipt?.evidenceV2?.isolationRetirement)
      return retired;

    if (current.attempts < 1) return retired;
    const observed = normalizeCommandReceiptV2(receipt.evidenceV2);

    if (
      observed.phase === "completed" &&
      observed.body.retired !== true &&
      !isTerminalCommandState(current.state)
    )
      await settleOwnedCreateReceipt(tx, current, observed, options);
    if (observed.phase === "rejected") {
      const reject = observed.body.code === "FENCED" ? markFenced : markFailed;
      const state = observed.body.code === "FENCED" ? "fenced" : "failed";

      if (!isTerminalCommandState(current.state))
        await reject(tx, command.id, current.attempts, observed.body, {
          ...options,
          transportState: "acknowledged",
        });
      if (!current.receiptEvidence)
        await tx
          .update(executionCommands)
          .set({ receiptEvidence: observed })
          .where(
            and(
              eq(executionCommands.id, command.id),
              eq(executionCommands.state, state),
              isNull(executionCommands.receiptEvidence),
            ),
          );
    }

    return retired;
  });
}
