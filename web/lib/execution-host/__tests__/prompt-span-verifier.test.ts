// ADR-167 D5 amendment (2026-09-23), D-B4: one verifier walks a command's
// event span whether the canonical feed or the host's span pages it. Each case
// is one refusal cause over synthetic pages; the feeds differ only in where
// the pages come from.
import type { ExecutionCommand, ExecutionEvent } from "@/lib/db/schema";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { SpanRow } from "@/lib/execution-host/prompt-span-pages";
import type { CommandOutputManifestV2 } from "../../../../runtime/command-evidence";

import { createHash, randomUUID } from "node:crypto";

import { describe, expect, it, vi } from "vitest";
import { objectEtag } from "../../../../runtime/object-integrity";

vi.mock("server-only", () => ({}));

const { commandEvents } = await import("@/lib/execution-host/prompt-output");

const STREAM = "stream-row";
const SESSION = "host-session-1";
const command = {
  id: randomUUID(),
  runId: "run-1",
  executionHostId: "host-1",
  executionAssignmentId: "assignment-1",
  assignmentEpoch: 1,
} as ExecutionCommand;
const manifest = {
  hostSessionId: SESSION,
  acceptedSequence: "10",
  terminalSequence: "13",
} as CommandOutputManifestV2;
const TERMINAL = "terminal-event";

function event(
  sequence: number,
  overrides: Partial<ExecutionEvent> = {},
): ExecutionEvent {
  return {
    id: sequence === 13 ? TERMINAL : `event-${sequence}`,
    source: "host",
    runId: command.runId,
    executionHostId: command.executionHostId,
    eventStreamId: STREAM,
    hostSequence: BigInt(sequence),
    executionAssignmentId: command.executionAssignmentId,
    assignmentEpoch: command.assignmentEpoch,
    hostSessionId: SESSION,
    eventType: sequence === 13 ? "session.command" : "session.update",
    payloadSchema: "maister.session.update.v1",
    payload: { sourceCommandId: command.id, sourceMonotonicId: sequence },
    payloadBytes: 64,
    ingestDisposition: "accepted",
    ...overrides,
  } as ExecutionEvent;
}

async function* pages(...batches: SpanRow[][]): AsyncGenerator<SpanRow[]> {
  for (const batch of batches) yield batch;
}

async function verify(
  batches: ExecutionEvent[][],
  transport = {} as ExecutionHostTransport,
): Promise<ExecutionEvent[]> {
  const out: ExecutionEvent[] = [];

  for await (const verified of commandEvents({
    command,
    manifest,
    terminalEventId: TERMINAL,
    pages: pages(...batches),
    streamRowId: STREAM,
    transport,
    signal: AbortSignal.timeout(5_000),
  }))
    out.push(verified);

  return out;
}

function refusal(causeCode: string) {
  return expect.objectContaining({
    details: { reason: "required_output_incomplete", causeCode },
  });
}

describe("prompt span verifier", () => {
  // ADR-182 (C4 pin): a steer inside the parent's span is two
  // `session.command` rows the verifier steps over, and the output the steered
  // agent produces carries the PARENT's sourceCommandId, so the parent settles
  // from its span unchanged. The tamper case proves the pin observes the
  // binding: output stamped with the steer's id refuses the span.
  describe("a steer inside the parent's span", () => {
    const steer = randomUUID();
    const spanManifest = {
      ...manifest,
      terminalSequence: "15",
    } as CommandOutputManifestV2;
    const at = (sequence: number, overrides: Partial<ExecutionEvent> = {}) =>
      event(sequence, {
        id: sequence === 15 ? TERMINAL : `event-${sequence}`,
        eventType: sequence === 15 ? "session.command" : "session.update",
        ...overrides,
      });
    const steerRow = (sequence: number, phase: "accepted" | "completed") =>
      at(sequence, {
        eventType: "session.command",
        payloadSchema: "maister.session.command.v1",
        payload: { commandId: steer, kind: "session.steer", phase },
      });

    async function verifySpan(steeredSource: string): Promise<bigint[]> {
      const out: bigint[] = [];

      for await (const verified of commandEvents({
        command,
        manifest: spanManifest,
        terminalEventId: TERMINAL,
        pages: pages(
          [at(11), steerRow(12, "accepted")],
          [
            at(13, {
              payload: {
                sourceCommandId: steeredSource,
                sourceMonotonicId: 13,
              },
            }),
          ],
          [steerRow(14, "completed"), at(15)],
        ),
        streamRowId: STREAM,
        transport: {} as ExecutionHostTransport,
        signal: AbortSignal.timeout(5_000),
      }))
        out.push(verified.hostSequence as bigint);

      return out;
    }

    it("yields the parent's own output and nothing of the steer's command pair", async () => {
      expect(await verifySpan(command.id)).toEqual([11n, 13n]);
    });

    it("refuses output stamped with the steer's command id", async () => {
      await expect(verifySpan(steer)).rejects.toEqual(
        refusal("source_command_binding"),
      );
    });
  });

  it("yields the command's own session events across pages and consumes the terminal", async () => {
    const other = event(12, {
      hostSessionId: "another-session",
      runId: "another-run",
      executionAssignmentId: null,
      ingestDisposition: "stale_epoch",
      payload: {},
    });
    const verified = await verify([[event(11)], [other, event(13)]]);

    expect(verified.map((row) => row.hostSequence)).toEqual([11n]);
  });

  it.each([
    [
      "an oversized row",
      [[event(11, { payloadBytes: 1_048_577 })]],
      "event_size",
    ],
    ["a hole in the span", [[event(12)]], "event_span_gap"],
    [
      "a row of another stream",
      [[event(11, { eventStreamId: "foreign-stream" })]],
      "event_span_gap",
    ],
    [
      "a row still pending ingest",
      [[event(11, { ingestDisposition: "pending_gap" })]],
      "event_span_gap",
    ],
    [
      "pages ending before the terminal",
      [[event(11), event(12)]],
      "event_span_gap",
    ],
    [
      "a terminal row that is not the receipt's event",
      [[event(11), event(12), event(13, { id: "another-terminal" })]],
      "terminal_identity",
    ],
    [
      "a same-session row of another command",
      [[event(11, { payload: { sourceCommandId: randomUUID() } })]],
      "source_command_binding",
    ],
    [
      "a same-session row of another assignment",
      [[event(11, { executionAssignmentId: "assignment-2" })]],
      "source_command_binding",
    ],
  ] as const)("refuses %s", async (_name, batches, causeCode) => {
    await expect(
      verify(batches as unknown as ExecutionEvent[][]),
    ).rejects.toEqual(refusal(causeCode));
  });

  // ADR-184 D3 (owner decision Q3 = A): the canonical prefix of a span can
  // hold a sequence ingest stepped over (`execution_event_skips`). Another
  // run's skip fills contiguity; the prompt's own run's skip is unverifiable.
  describe("skipped rows", () => {
    const skipped = (sequence: number, runId: string) => ({
      skipped: true as const,
      eventId: `skip-${sequence}`,
      hostSequence: BigInt(sequence),
      runId,
      eventType: "session.update",
      reason: "unknown_run" as const,
    });

    it("accepts another run's skipped row for contiguity and yields nothing for it", async () => {
      const verified: ExecutionEvent[] = [];

      for await (const row of commandEvents({
        command,
        manifest,
        terminalEventId: TERMINAL,
        pages: pages([event(11)], [skipped(12, "unknown-run")], [event(13)]),
        streamRowId: STREAM,
        transport: {} as ExecutionHostTransport,
        signal: AbortSignal.timeout(5_000),
      }))
        verified.push(row);

      expect(verified.map((row) => row.hostSequence)).toEqual([11n]);
    });

    it("refuses a skipped row of the prompt's own run", async () => {
      await expect(
        (async () => {
          for await (const row of commandEvents({
            command,
            manifest,
            terminalEventId: TERMINAL,
            pages: pages([event(11), skipped(12, command.runId), event(13)]),
            streamRowId: STREAM,
            transport: {} as ExecutionHostTransport,
            signal: AbortSignal.timeout(5_000),
          }))
            void row;
        })(),
      ).rejects.toEqual(refusal("event_span_gap"));
    });

    it("refuses a skipped row standing in for the terminal", async () => {
      await expect(
        (async () => {
          for await (const row of commandEvents({
            command,
            manifest,
            terminalEventId: TERMINAL,
            pages: pages([event(11), event(12), skipped(13, "unknown-run")]),
            streamRowId: STREAM,
            transport: {} as ExecutionHostTransport,
            signal: AbortSignal.timeout(5_000),
          }))
            void row;
        })(),
      ).rejects.toEqual(refusal("event_span_gap"));
    });

    it("refuses a skipped row out of order", async () => {
      await expect(
        (async () => {
          for await (const row of commandEvents({
            command,
            manifest,
            terminalEventId: TERMINAL,
            pages: pages([skipped(12, "unknown-run"), event(13)]),
            streamRowId: STREAM,
            transport: {} as ExecutionHostTransport,
            signal: AbortSignal.timeout(5_000),
          }))
            void row;
        })(),
      ).rejects.toEqual(refusal("event_span_gap"));
    });
  });

  // Every row is present and the prefix is valid, so only the order check can
  // refuse: the same rows in order verify.
  it("refuses rows out of order", async () => {
    await expect(verify([[event(11), event(13), event(12)]])).rejects.toEqual(
      refusal("event_span_gap"),
    );
    await expect(
      verify([[event(11), event(12), event(13)]]),
    ).resolves.toHaveLength(2);
  });

  const bytes = new TextEncoder().encode(
    JSON.stringify({
      sourceCommandId: command.id,
      sourceMonotonicId: 11,
      sessionName: "default",
    }),
  );
  const contentRef = (overrides: Record<string, unknown> = {}) => ({
    schema: "maister.session-content.v2",
    commandId: command.id,
    hostSessionId: SESSION,
    source: "session_update",
    firstFrame: 11,
    frameCount: 1,
    objectId: randomUUID(),
    kind: "raw_transcript",
    logicalName: "session-content.json",
    mimeType: "application/json",
    generation: 1,
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    retentionClass: "run",
    state: "available",
    sealedAt: "2026-09-23T12:00:00.000Z",
    expiresAt: null,
    ...overrides,
  });
  const contentEvent = (reference: Record<string, unknown>) =>
    event(11, {
      payloadSchema: "maister.session.content.v2",
      payload: {
        sourceCommandId: command.id,
        sourceMonotonicId: 11,
        sessionName: "default",
        contentRef: reference,
      },
    });
  const storage = (
    served: Uint8Array<ArrayBuffer>,
    reference: Record<string, unknown>,
  ) =>
    ({
      openRuntimeObjectContent: async () => ({
        contentRange: null,
        contentLength: served.byteLength,
        etag: objectEtag(Number(reference.generation), String(reference.sha256)),
        body: new Blob([served]).stream(),
      }),
    }) as unknown as ExecutionHostTransport;

  it("refuses a content reference bound to another command", async () => {
    const reference = contentRef({ commandId: randomUUID() });

    await expect(
      verify([[contentEvent(reference)]], storage(bytes, reference)),
    ).rejects.toEqual(refusal("content_binding"));
  });

  it("refuses content whose bytes do not match the reference digest", async () => {
    const reference = contentRef();
    const tampered = new TextEncoder().encode(
      new TextDecoder().decode(bytes).replace("default", "defaulX"),
    );

    await expect(
      verify([[contentEvent(reference)]], storage(tampered, reference)),
    ).rejects.toEqual(refusal("object_digest"));
  });

  it("refuses identical content from a different object generation", async () => {
    const reference = contentRef();

    await expect(
      verify(
        [[contentEvent(reference)]],
        storage(bytes, { ...reference, generation: Number(reference.generation) + 1 }),
      ),
    ).rejects.toEqual(refusal("object_metadata"));
  });

  it("hydrates verified content in place of the reference", async () => {
    const reference = contentRef();
    const [hydrated] = await verify(
      [[contentEvent(reference), event(12), event(13)]],
      storage(bytes, reference),
    );

    expect(hydrated.payload).toEqual({
      sourceCommandId: command.id,
      sourceMonotonicId: 11,
      sessionName: "default",
    });
  });
});
