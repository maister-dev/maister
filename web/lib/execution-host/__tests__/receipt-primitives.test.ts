import { describe, expect, it } from "vitest";

import {
  legacyReceiptInFlight,
  readTransportCommandReceipt,
} from "@/lib/execution-host/receipt-primitives";

describe("receipt-primitives", () => {
  it("treats accepted runtime_object.upload receipts as inflight unless explicitly false", () => {
    expect(
      legacyReceiptInFlight({
        kind: "runtime_object.upload",
        phase: "accepted",
      }),
    ).toBe(true);
    expect(
      legacyReceiptInFlight({
        kind: "runtime_object.upload",
        phase: "accepted",
        inflight: true,
      }),
    ).toBe(true);
    expect(
      legacyReceiptInFlight({
        kind: "runtime_object.upload",
        phase: "accepted",
        inflight: false,
      }),
    ).toBe(false);
    expect(
      legacyReceiptInFlight({
        kind: "runtime_object.upload",
        phase: "completed",
      }),
    ).toBe(false);
  });

  it("treats non-upload kinds as inflight only when explicitly true", () => {
    expect(
      legacyReceiptInFlight({ kind: "session.prompt", phase: "accepted" }),
    ).toBe(false);
    expect(
      legacyReceiptInFlight({
        kind: "session.prompt",
        phase: "accepted",
        inflight: true,
      }),
    ).toBe(true);
  });

  it("parses legacy v1 transport receipts with derived inflight state", () => {
    const parsed = readTransportCommandReceipt({
      commandId: "11111111-1111-4111-8111-111111111111",
      runId: "run-1",
      kind: "runtime_object.upload",
      assignmentEpoch: 1,
      phase: "accepted",
      httpStatus: 202,
      body: {},
      receivedAt: "2026-12-25T10:00:00.000Z",
      eventId: null,
    });

    expect(parsed.inflight).toBe(true);
    expect(parsed.completedAt).toBeNull();
  });
});
