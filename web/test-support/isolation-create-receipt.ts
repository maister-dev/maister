import type {
  CommandReceipt,
  ExecutionHostTransport,
} from "@/lib/execution-host/contracts";
import type { IsolationApplied } from "../../runtime/execution-isolation";

import { createHash, randomUUID } from "node:crypto";

import { commandRequestDigest } from "../../supervisor/src/command-receipts";
import { normalizeCommandReceiptV2 } from "@/lib/execution-host/command-receipt";

export function makeIsolationApplied(
  envelope: Parameters<ExecutionHostTransport["createSession"]>[0],
  sessionId: string,
  executionId = randomUUID(),
): IsolationApplied {
  const intent = envelope.payload.isolationIntent;

  if (!intent) throw new Error("Expected protected isolationIntent");

  return {
    version: 1,
    owner: intent.owner,
    target: intent.target,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
    hostSessionId: sessionId,
    executionId,
    driver: "darwin_seatbelt",
    class: "isolated",
    appliedAt: envelope.command.issuedAt,
  };
}

export function makeV2CreateReceipt(input: {
  envelope: Parameters<ExecutionHostTransport["createSession"]>[0];
  hostKey: string;
  sessionId: string;
  acpSessionId: string;
  executionId: `${string}-${string}-${string}-${string}-${string}`;
  streamId: string;
  sequence: string;
  driver?: IsolationApplied["driver"];
  eventId?: string;
  retired?: {
    reason: "scope_empty" | "no_start";
    observedAt: string;
  };
}): CommandReceipt {
  const applied = makeIsolationApplied(
    input.envelope,
    input.sessionId,
    input.executionId,
  );
  const result = {
    sessionId: input.sessionId,
    acpSessionId: input.acpSessionId,
    steeringSupported: true,
    isolationApplied: input.driver
      ? { ...applied, driver: input.driver }
      : applied,
  };
  const intent = input.envelope.payload.isolationIntent!;
  const requestSha256 = commandRequestDigest(input.envelope, null);

  return normalizeCommandReceiptV2({
    receiptVersion: 2,
    commandId: input.envelope.command.id,
    kind: "session.create",
    hostKey: input.hostKey,
    runId: input.envelope.fence.runId,
    assignmentId: input.envelope.fence.assignmentId,
    assignmentEpoch: input.envelope.fence.assignmentEpoch,
    hostSessionId: null,
    requestSchema: "maister.command.request.v2",
    requestSha256,
    phase: "completed",
    httpStatus: 201,
    receivedAt: input.envelope.command.issuedAt,
    terminal: {
      outcomeVersion: 2,
      status: "succeeded",
      eventId: input.eventId ?? randomUUID(),
      streamId: input.streamId,
      sequence: input.sequence,
      result,
      error: null,
    },
    ...(input.retired
      ? {
          isolationRetirement: {
            version: 1,
            owner: intent.owner,
            target: intent.target,
            policyDigest: intent.policyDigest,
            reason: input.retired.reason,
            executionId: input.executionId,
            evidenceDigest: createHash("sha256")
              .update(`${input.envelope.command.id}:${input.retired.reason}`)
              .digest("hex"),
            observedAt: input.retired.observedAt,
          },
        }
      : {}),
  });
}
