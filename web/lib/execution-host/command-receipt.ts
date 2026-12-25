import type { ExecutionCommand } from "@/lib/db/schema";
import type { CommandReceipt } from "./contracts";

import { readCreateIntent } from "./create-intent";
export {
  legacyReceiptInFlight,
  normalizeCommandReceiptV2,
  readTransportCommandReceipt,
} from "./receipt-primitives";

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
