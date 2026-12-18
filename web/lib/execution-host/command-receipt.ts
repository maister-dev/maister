import type { ExecutionCommand } from "@/lib/db/schema";
import type { CommandReceipt } from "./contracts";

import { z } from "zod";

import { parseCommandReceiptV2 } from "../../../runtime/command-evidence";
import { COMMAND_KINDS } from "../../../runtime/command-kinds";

import { readCreateIntent } from "./create-intent";
const legacyReceipt = z.object({
  commandId: z.guid(),
  runId: z.string().min(1).max(128),
  kind: z.enum(COMMAND_KINDS),
  assignmentEpoch: z.int().min(0),
  phase: z.enum(["accepted", "completed", "rejected"]),
  httpStatus: z.int().min(100).max(599),
  body: z.record(z.string(), z.unknown()),
  receivedAt: z.iso.datetime({ offset: true }),
  completedAt: z.iso.datetime({ offset: true }).nullish(),
  eventId: z.string().nullable(),
  inflight: z.boolean().optional(),
});

/** Older peers can omit liveness. Only explicit inactivity releases an upload writer. */
export function legacyReceiptInFlight(receipt: {
  kind: string;
  phase: string;
  inflight?: boolean;
}): boolean {
  return receipt.kind === "runtime_object.upload" && receipt.phase === "accepted"
    ? receipt.inflight !== false
    : receipt.inflight === true;
}

export function readTransportCommandReceipt(value: unknown): CommandReceipt {
  if (value && typeof value === "object" && "receiptVersion" in value)
    return normalizeCommandReceiptV2(value);
  const receipt = legacyReceipt.parse(value);
  return {
    ...receipt,
    completedAt: receipt.completedAt ?? null,
    inflight: legacyReceiptInFlight(receipt),
  };
}

/** Preserve the complete wire evidence alongside the common internal view. */
export function normalizeCommandReceiptV2(value: unknown): CommandReceipt {
  const receipt = parseCommandReceiptV2(value);

  return {
    evidenceV2: receipt,
    commandId: receipt.commandId,
    kind: receipt.kind,
    runId: receipt.runId,
    assignmentEpoch: receipt.assignmentEpoch,
    phase: receipt.phase,
    httpStatus: receipt.httpStatus,
    body: receipt.terminal?.result ?? receipt.terminal?.error ?? {},
    eventId: receipt.terminal?.eventId ?? null,
    receivedAt: receipt.receivedAt,
    completedAt: null,
    inflight: false,
  };
}

/** Legacy receipts predate private request digests. Check every identity the peer supplies. */
export function assertCommandReceipt(
  command: ExecutionCommand,
  hostKey: string,
  receipt: CommandReceipt,
): void {
  const evidence = receipt.evidenceV2;

  if (command.createIntent) readCreateIntent(command, hostKey);
  const expectedDigest = command.requestSha256;

  if (
    receipt.commandId !== command.id ||
    receipt.runId !== command.runId ||
    receipt.kind !== command.kind ||
    receipt.assignmentEpoch !== command.assignmentEpoch ||
    (expectedDigest && evidence?.requestSha256 !== expectedDigest) ||
    (evidence &&
      (evidence.hostKey !== hostKey ||
        evidence.assignmentId !== command.executionAssignmentId ||
        (command.kind === "session.prompt" &&
          evidence.hostSessionId !== command.targetSessionId)))
  )
    throw new Error(
      "The retained command receipt identifies a different request or owner",
    );
}
