import type { FakeExecutionHost } from "./fake-execution-host";
import type { Db } from "@/lib/execution-host/db";
import type { RuntimeEventEnvelope } from "@/lib/execution-host/runtime-events";
import type { CommandEnvelope } from "@/lib/execution-host/types";
import type { SendPromptInput } from "@/lib/supervisor-client";
import type { CommandTerminalEvidenceV2 } from "../../runtime/command-evidence";

import { randomUUID } from "node:crypto";

import { normalizeCommandReceiptV2 } from "@/lib/execution-host/command-receipt";
import { storePromptRequest } from "@/lib/execution-host/command-request";

type CanonicalStreamState = {
  bootId: string;
  streamId: string;
  nextSequence: bigint;
};

const canonicalStreamStates = new WeakMap<
  FakeExecutionHost,
  CanonicalStreamState
>();

// A suite may re-register the same fake host while a prompt is IN FLIGHT (for
// example to obtain a bound client for a HITL response mid-turn). The accepted
// position of that prompt is per host, not per registration: keeping it in the
// helper's closure silently dropped it, and the turn's terminal event could
// then never be published because its accepted event appeared to be missing.
const acceptedPromptPositions = new WeakMap<
  FakeExecutionHost,
  Map<string, { sequence: string; receivedAt: string }>
>();

export function canonicalStreamId(fake: FakeExecutionHost): string | undefined {
  return canonicalStreamStates.get(fake)?.streamId;
}

/**
 * Wire a `FakeExecutionHost`'s canonical event sink directly into Postgres
 * ingestion and prompt/lifecycle/transcript projectors for any already-seeded
 * `execution_hosts` row (including enrolled outbound hosts).
 */
export async function attachFakeCanonicalEventSink(
  db: Db,
  fake: FakeExecutionHost,
  hostId: string,
  opts: Readonly<{
    delivery?: import("@/lib/execution-host/enrollment/session-lease").ActiveDeliveryLease;
  }> = {},
): Promise<void> {
  const { ingestRuntimeEventBatch } =
    await import("@/lib/execution-host/events/ingest");
  const { canonicalTranscriptProjector } =
    await import("@/lib/execution-host/events/transcript-projector");
  const { projectExecutionEvents } =
    await import("@/lib/execution-host/events/projector");
  const { projectCanonicalRuntimeObjects } =
    await import("@/lib/execution-host/events/runtime-object-projector");
  const { projectCanonicalPromptCommands } =
    await import("@/lib/execution-host/events/prompt-projector");
  const { projectCanonicalSessionLifecycle } =
    await import("@/lib/execution-host/events/lifecycle-projector");
  const {
    RUNTIME_EVENT_PAYLOAD_SCHEMAS,
    RUNTIME_EVENT_TYPES,
    redactRuntimeEventPayload,
  } = await import("@/lib/execution-host/runtime-events");
  let canonicalStreamState = canonicalStreamStates.get(fake);

  if (!canonicalStreamState) {
    canonicalStreamState = {
      bootId: fake.identity.bootId,
      streamId: randomUUID(),
      nextSequence: 0n,
    };
    canonicalStreamStates.set(fake, canonicalStreamState);
  }
  const payloadSchemas = new Map(
    RUNTIME_EVENT_TYPES.map((eventType, index) => [
      eventType,
      RUNTIME_EVENT_PAYLOAD_SCHEMAS[index],
    ]),
  );

  let acceptedPrompts = acceptedPromptPositions.get(fake);

  if (!acceptedPrompts) {
    acceptedPrompts = new Map<
      string,
      { sequence: string; receivedAt: string }
    >();
    acceptedPromptPositions.set(fake, acceptedPrompts);
  }

  fake.setCanonicalEventSink(
    async ({ envelope, sessionId, event, eventId }) => {
      // A restarted supervisor retains its SQLite outbox and the stream's next sequence.
      canonicalStreamState.bootId = fake.identity.bootId;
      const eventType = event.type;
      let payloadSchema = payloadSchemas.get(eventType);

      if (!payloadSchema) {
        throw new Error(
          `fake canonical event type is unsupported: ${eventType}`,
        );
      }
      const eventPayload = Object.fromEntries(
        Object.entries(event).filter(
          ([key]) => !["type", "sessionId", "monotonicId"].includes(key),
        ),
      );
      const session = fake.sessions.get(sessionId);
      const wireV2 = envelope.requestVersion === 2;
      let payload: Record<string, unknown> =
        event.type === "runtime_object.available"
          ? eventPayload
          : wireV2
            ? {
                sourceMonotonicId: event.monotonicId,
                sourceCommandId: envelope.command.id,
                sessionName: session?.sessionName ?? "default",
                ...(session?.nodeAttemptId
                  ? { nodeAttemptId: session.nodeAttemptId }
                  : {}),
                ...eventPayload,
              }
            : redactRuntimeEventPayload({
                sourceMonotonicId: event.monotonicId,
                ...eventPayload,
              });
      const currentSequence = canonicalStreamState.nextSequence;

      canonicalStreamState.nextSequence += 1n;
      if (event.type === "session.created" && "isolationApplied" in event) {
        payloadSchema = "maister.session.created.v2";
        payload = eventPayload;
      }
      if (wireV2 && event.type === "session.command") {
        const request = storePromptRequest({
          envelope: envelope as CommandEnvelope<SendPromptInput>,
          targetSessionId: sessionId,
        });
        const position = {
          eventId,
          streamId: canonicalStreamState.streamId,
          sequence: currentSequence.toString(),
        };

        if (event.phase === "accepted")
          acceptedPrompts.set(envelope.command.id, {
            sequence: position.sequence,
            receivedAt: new Date().toISOString(),
          });
        const accepted = acceptedPrompts.get(envelope.command.id);

        if (!accepted) throw new Error("fake prompt has no accepted event");
        let terminal: CommandTerminalEvidenceV2 | null = null;

        if (event.phase === "completed") {
          let result: Record<string, unknown> | null = event.result ?? null;

          if (event.status === "succeeded" && result) {
            const response = fake.sealPromptJson(envelope.fence.runId, {
              schema: "maister.command-response.v2",
              commandId: envelope.command.id,
              hostSessionId: sessionId,
              requestSha256: request.requestSha256,
              response: result,
            });
            const manifest = {
              schema: "maister.command-output.v2",
              commandId: envelope.command.id,
              ...envelope.fence,
              hostSessionId: sessionId,
              requestSha256: request.requestSha256,
              streamId: position.streamId,
              acceptedSequence: accepted.sequence,
              terminalSequence: position.sequence,
              response,
            };
            const output = fake.sealPromptJson(envelope.fence.runId, manifest);

            result = {
              stopReason: result.stopReason,
              ...(result.runtimeObjects
                ? { runtimeObjects: result.runtimeObjects }
                : {}),
              ...(result.runtimeObjectOutcomes
                ? { runtimeObjectOutcomes: result.runtimeObjectOutcomes }
                : {}),
              output: {
                ...output,
                commandId: envelope.command.id,
                hostSessionId: sessionId,
                acceptedSequence: accepted.sequence,
                terminalSequence: position.sequence,
              },
            };
          }
          terminal = {
            outcomeVersion: 2,
            status: event.status ?? "failed",
            ...position,
            result,
            error: event.error ?? null,
          };
        }
        const receiptPhase = !terminal
          ? ("accepted" as const)
          : terminal.status === "succeeded"
            ? ("completed" as const)
            : ("rejected" as const);

        payloadSchema = "maister.session.command.v2";
        payload = {
          sourceMonotonicId: event.monotonicId,
          sessionName: session?.sessionName ?? "default",
          ...(session?.nodeAttemptId
            ? { nodeAttemptId: session.nodeAttemptId }
            : {}),
          commandId: envelope.command.id,
          kind: "session.prompt",
          // Receipt semantics, not the wire event's phase: the evidence parser
          // validates this field as the receipt phase, so a failed or fenced
          // terminal is `rejected` even though the host reports the event as a
          // completed command carrying a non-succeeded status.
          phase: receiptPhase,
          sourceCommandId: envelope.command.id,
          requestSchema: request.requestSchema,
          requestSha256: request.requestSha256,
          terminal,
        };
        fake.publishPromptReceipt(
          normalizeCommandReceiptV2({
            receiptVersion: 2,
            commandId: envelope.command.id,
            kind: "session.prompt",
            ...envelope.fence,
            hostSessionId: sessionId,
            requestSchema: request.requestSchema,
            requestSha256: request.requestSha256,
            phase: receiptPhase,
            httpStatus: !terminal
              ? 202
              : terminal.status === "succeeded"
                ? 200
                : 409,
            receivedAt: accepted.receivedAt,
            terminal,
          }),
        );
      }
      const canonical = {
        envelopeVersion: 1,
        eventId,
        hostKey: fake.identity.hostKey,
        hostBootId: fake.identity.bootId,
        streamId: canonicalStreamState.streamId,
        sequence: currentSequence.toString(),
        runId: envelope.fence.runId,
        assignmentId: envelope.fence.assignmentId,
        assignmentEpoch: envelope.fence.assignmentEpoch,
        hostSessionId:
          event.type === "runtime_object.available" ? null : sessionId,
        eventType,
        occurredAt: new Date().toISOString(),
        payloadSchema,
        payload,
      } as RuntimeEventEnvelope;

      await fake.deliverCanonical(canonical, async (delivered) => {
        const batch = await ingestRuntimeEventBatch({
          db,
          executionHostId: hostId,
          envelopes: [delivered],
          ...(opts.delivery ? { delivery: opts.delivery } : {}),
        });
        const ingested = batch.results[0];

        // The skip ledger holds it; like the real consumer, which projects only
        // the runs a batch promoted, there is no run to project it for.
        if (!ingested || ingested.disposition === "skipped_unknown_run") return;
        if (delivered.eventType === "runtime_object.available")
          await projectCanonicalRuntimeObjects({ db, runId: delivered.runId });
        await projectExecutionEvents({
          db,
          runId: delivered.runId,
          projector: canonicalTranscriptProjector,
        });
        await Promise.all([
          projectCanonicalPromptCommands({ db, runId: delivered.runId }),
          projectCanonicalSessionLifecycle({ db, runId: delivered.runId }),
        ]);
      });
    },
  );
}
