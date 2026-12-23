import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  MAX_RUNTIME_EVENT_BYTES,
  ProtectedSessionCreatedPayloadSchema,
  RuntimeEventEnvelopeSchema,
  assertRuntimeEventPayloadSafe,
  deterministicRuntimeEventId,
  redactRuntimeEventPayload,
} from "../runtime-events";

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL(
        `../../../contracts/fixtures/runtime-events/${name}`,
        import.meta.url,
      ),
      "utf8",
    ),
  ) as unknown;
}

const envelope = {
  envelopeVersion: 1,
  eventId: "6f63db3b-1843-5475-b293-b4b995a38a5d",
  hostKey: "eh_0f1e2d3c4b5a69788796a5b4c3d2e1f0",
  hostBootId: "e2f7c57a-bb0d-4e78-99f9-70f34f3928ab",
  streamId: "76103277-0889-49d7-87f1-f0fd2f5f5922",
  sequence: "9007199254740993",
  runId: "run-abc",
  assignmentId: "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d",
  assignmentEpoch: 3,
  hostSessionId: "5f3a8a2b-7e34-4f6d-9d2c-1d4e5f6a7b8c",
  eventType: "session.command",
  occurredAt: "2026-09-04T12:00:00.000Z",
  payloadSchema: "maister.session.command.v1",
  payload: { commandId: "3d4e5f6a-7b8c-4d9e-8f0a-1b2c3d4e5f6a" },
};

describe("Stage B runtime event envelope", () => {
  it("accepts bounded stdout segment metadata only on its matching available object", () => {
    const segment = RuntimeEventEnvelopeSchema.parse(
      fixture("envelope.stdout-segment.valid.json"),
    );

    expect(
      RuntimeEventEnvelopeSchema.safeParse({ ...segment, hostSessionId: null })
        .success,
    ).toBe(false);
    expect(
      RuntimeEventEnvelopeSchema.safeParse({
        ...segment,
        payload: { ...segment.payload, sizeBytes: 7 },
      }).success,
    ).toBe(false);
    expect(
      RuntimeEventEnvelopeSchema.safeParse({
        ...segment,
        payload: {
          ...segment.payload,
          stdoutSegment: {
            ...(segment.payload.stdoutSegment as Record<string, unknown>),
            capturedBytes: 2_097_153,
          },
        },
      }).success,
    ).toBe(false);
  });

  it("preserves the bounded routing fields on a referenced context update", () => {
    const content = RuntimeEventEnvelopeSchema.parse(
      fixture("envelope.content-v2.valid.json"),
    );

    const result = RuntimeEventEnvelopeSchema.safeParse({
      ...content,
      payload: {
        ...content.payload,
        contextType: "compaction_update",
        contextReplay: true,
      },
    });

    expect(result.success).toBe(true);
    expect(
      RuntimeEventEnvelopeSchema.safeParse({
        ...content,
        payload: { ...content.payload, contextType: "unbound_vendor_kind" },
      }).success,
    ).toBe(false);
  });

  it("requires the version and exact binding of a referenced session payload", () => {
    const content = RuntimeEventEnvelopeSchema.parse(
      fixture("envelope.content-v2.valid.json"),
    );

    expect(
      RuntimeEventEnvelopeSchema.safeParse({
        ...content,
        payloadSchema: "maister.session.update.v1",
      }).success,
    ).toBe(false);
    expect(
      RuntimeEventEnvelopeSchema.safeParse({
        ...content,
        hostSessionId: "another-session",
      }).success,
    ).toBe(false);
    expect(
      RuntimeEventEnvelopeSchema.safeParse({
        ...content,
        payload: { ...content.payload, sourceMonotonicId: 43 },
      }).success,
    ).toBe(false);
    expect(
      RuntimeEventEnvelopeSchema.safeParse({ ...content, payload: {} }).success,
    ).toBe(false);
  });

  it("preserves a decimal sequence above MAX_SAFE_INTEGER without number coercion", () => {
    const parsed = RuntimeEventEnvelopeSchema.parse(envelope);

    expect(parsed.sequence).toBe("9007199254740993");
    expect(typeof parsed.sequence).toBe("string");
    expect(
      RuntimeEventEnvelopeSchema.safeParse({ ...envelope, sequence: 1 })
        .success,
    ).toBe(false);
    expect(
      RuntimeEventEnvelopeSchema.safeParse({ ...envelope, sequence: "01" })
        .success,
    ).toBe(false);
  });

  it("uses a deterministic UUIDv5 event identity", () => {
    expect(
      deterministicRuntimeEventId({
        hostKey: envelope.hostKey,
        streamId: envelope.streamId,
        sequence: envelope.sequence,
      }),
    ).toBe(
      deterministicRuntimeEventId({
        hostKey: envelope.hostKey,
        streamId: envelope.streamId,
        sequence: envelope.sequence,
      }),
    );
  });

  it("redacts paths and secret-bearing values before payload persistence", () => {
    const payload = redactRuntimeEventPayload({
      token: "never-store",
      nested: { authorization: "Bearer secret", path: "/private/host/file" },
      uri: "file:///private/host/file",
      inputTokens: 12,
      safe: "retained",
    });

    expect(payload).toEqual({
      nested: { path: "[REDACTED_HOST_PATH]" },
      uri: "[REDACTED_HOST_PATH]",
      inputTokens: 12,
      safe: "retained",
    });
    expect(Buffer.byteLength(JSON.stringify(envelope))).toBeLessThan(
      MAX_RUNTIME_EVENT_BYTES,
    );
  });

  it("shares strict wire conformance fixtures with the web boundary", () => {
    expect(
      RuntimeEventEnvelopeSchema.safeParse(fixture("envelope.valid.json"))
        .success,
    ).toBe(true);
    expect(
      RuntimeEventEnvelopeSchema.safeParse(
        fixture("envelope.invalid-number-sequence.json"),
      ).success,
    ).toBe(false);
    expect(
      RuntimeEventEnvelopeSchema.safeParse(
        fixture("envelope.invalid-unsafe-payload.json"),
      ).success,
    ).toBe(false);
  });

  it("allows inline code slash tokens while rejecting real host paths and file URIs", () => {
    const allowedInline = [
      "const x = 1; // inline comment",
      "/* block comment */ const y = 2;",
      "<Button />",
      "return <div className='box' />;",
      "const ratio = a / b;",
      "GET /api HTTP/1.1",
      "redirect to /login",
      "see https://example.com/a/b/c for docs",
      "relative/path/to/file.ts",
    ];

    for (const text of allowedInline) {
      expect(() => assertRuntimeEventPayloadSafe({ text })).not.toThrow();
      expect(redactRuntimeEventPayload({ text })).toEqual({ text });
    }

    const rejectedHostPaths = [
      "/Users/dev/project/src/index.ts",
      "opened /home/alice/repo/main.ts",
      'path="/var/log/maister.log"',
      "(/etc/hosts)",
      "/private/tmp/session.sock",
      "/tmp/a",
      "/opt/maister/config",
      "/usr/local/bin/node",
      "/app/server.js",
      "/repos/demo",
      "/maister/state",
      "/.maister/runs",
      "/foo/bar",
      "file:///Users/dev/secret.txt",
    ];

    for (const text of rejectedHostPaths) {
      expect(() => assertRuntimeEventPayloadSafe({ text })).toThrow(
        /host filesystem path/,
      );
      expect(redactRuntimeEventPayload({ text })).toEqual({
        text: "[REDACTED_HOST_PATH]",
      });
    }
  });

  it("validates ProtectedSessionCreatedPayloadSchema.sessionName against ACP_SLOT_PATTERN", () => {
    const commandId = "6f63db3b-1843-5475-b293-b4b995a38a5d";
    const hostSessionId = "5f3a8a2b-7e34-4f6d-9d2c-1d4e5f6a7b8c";
    const digest = "a".repeat(64);
    const buildPayload = (sessionName: string, ownerSlot = sessionName) => ({
      createdByCommandId: commandId,
      adapter: "codex" as const,
      sessionName,
      acpSessionId: "acp-slot-test",
      steeringSupported: true,
      isolationApplied: {
        version: 1,
        owner: {
          kind: "acp_session",
          commandId,
          runId: "run-abc",
          assignmentId: "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d",
          assignmentEpoch: 1,
          slot: ownerSlot,
        },
        target: {
          hostKey: "eh_0f1e2d3c4b5a69788796a5b4c3d2e1f0",
          storeId: "store-1",
          bootId: "e2f7c57a-bb0d-4e78-99f9-70f34f3928ab",
          capabilityDigest: digest,
          workspace: {
            id: "ws_0123456789abcdef0123456789abcdef",
            generation: 1,
          },
        },
        policyDigest: digest,
        authorityDigest: digest,
        executionId: "11111111-1111-4111-8111-111111111111",
        hostSessionId,
        driver: "darwin_seatbelt",
        class: "isolated",
        appliedAt: "2026-09-04T12:00:00.000Z",
      },
    });

    expect(
      ProtectedSessionCreatedPayloadSchema.safeParse(buildPayload("step:agent"))
        .success,
    ).toBe(true);
    expect(
      ProtectedSessionCreatedPayloadSchema.safeParse(
        buildPayload(`s${"a".repeat(255)}`),
      ).success,
    ).toBe(true);

    for (const invalidSlot of [
      "",
      ".",
      "..",
      "-leading",
      ":leading",
      `s${"a".repeat(256)}`,
    ]) {
      expect(
        ProtectedSessionCreatedPayloadSchema.safeParse(
          buildPayload(invalidSlot),
        ).success,
      ).toBe(false);
    }
  });
});
