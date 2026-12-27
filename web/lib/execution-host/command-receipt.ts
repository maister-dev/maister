import type { ExecutionCommand } from "@/lib/db/schema";
import type { CommandReceipt, CreateSessionPayload } from "./contracts";
import type { CommandEnvelope } from "./types";

import { createHash } from "node:crypto";

import { canonicalCommandJson } from "../../../runtime/command-json";

import { readCreateIntent } from "./create-intent-contract";
export {
  legacyReceiptInFlight,
  normalizeCommandReceiptV2,
  readTransportCommandReceipt,
} from "./receipt-primitives";

export function createReceiptRequestDigest(
  envelope: CommandEnvelope<CreateSessionPayload>,
): string {
  const { command, fence, payload } = envelope;

  // The host hashes the v2 receipt form even when a create uses the original
  // command protocol. A create has no target session before it executes.
  return createHash("sha256")
    .update(
      canonicalCommandJson({
        requestVersion: 2,
        command,
        fence,
        target: { hostSessionId: null },
        payload,
      }),
    )
    .digest("hex");
}

/** Legacy receipts predate private request digests. Check every identity the peer supplies. */
export function assertCommandReceipt(
  command: ExecutionCommand,
  hostKey: string,
  receipt: CommandReceipt,
): void {
  const evidence = receipt.evidenceV2;
  const create = command.createIntent
    ? readCreateIntent(command, hostKey)
    : null;

  const expectedDigest =
    create?.intent.isolationIntent && evidence
      ? createReceiptRequestDigest(create.envelope)
      : command.requestSha256;

  if (
    "isolationRetirement" in receipt ||
    receipt.commandId !== command.id ||
    receipt.runId !== command.runId ||
    receipt.kind !== command.kind ||
    receipt.assignmentEpoch !== command.assignmentEpoch ||
    (expectedDigest && evidence?.requestSha256 !== expectedDigest) ||
    (evidence &&
      (evidence.commandId !== command.id ||
        evidence.kind !== command.kind ||
        evidence.runId !== command.runId ||
        evidence.assignmentEpoch !== command.assignmentEpoch ||
        evidence.phase !== receipt.phase ||
        evidence.httpStatus !== receipt.httpStatus ||
        evidence.hostKey !== hostKey ||
        evidence.assignmentId !== command.executionAssignmentId ||
        (evidence.isolationRetirement &&
          (!create?.intent.isolationIntent || evidence.hostSessionId !== null)) ||
        (command.kind === "session.prompt" &&
          evidence.hostSessionId !== command.targetSessionId)))
  )
    throw new Error(
      "The retained command receipt identifies a different request or owner",
    );
}
