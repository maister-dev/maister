import { describe, expect, it } from "vitest";

import { MaisterError } from "@/lib/errors";
import { UNKNOWN_OUTCOME_DETAIL } from "@/lib/execution-host/contracts";
import {
  COMMAND_POLICY,
  errorRecord,
  isFencedError,
  isUnknownOutcome,
} from "@/lib/execution-host/deliverer-policy";

describe("deliverer-policy", () => {
  it("classifies unknown transport outcomes and fenced assignment errors accurately", () => {
    const unknown = new MaisterError("EXECUTOR_UNAVAILABLE", "lost", {
      details: { transport: UNKNOWN_OUTCOME_DETAIL },
    });
    const fenced = new MaisterError("CONFLICT", "fenced", {
      details: { reason: "assignment_fenced" },
    });
    const other = new MaisterError("CONFLICT", "other", {
      details: { reason: "other" },
    });

    expect(isUnknownOutcome(unknown)).toBe(true);
    expect(isUnknownOutcome(fenced)).toBe(false);
    expect(isFencedError(fenced)).toBe(true);
    expect(isFencedError(other)).toBe(false);
    expect(errorRecord(fenced)).toEqual({
      code: "CONFLICT",
      message: "fenced",
      details: { reason: "assignment_fenced" },
    });
    expect(errorRecord(new Error("boom"))).toEqual({
      code: "UNKNOWN",
      message: "boom",
    });
  });

  it("keeps prompt timeout unbounded and stand.dispatch single-attempt", () => {
    expect(COMMAND_POLICY["session.prompt"].timeoutMs).toBeNull();
    expect(COMMAND_POLICY["stand.dispatch"].maxAttempts).toBe(1);
  });
});
