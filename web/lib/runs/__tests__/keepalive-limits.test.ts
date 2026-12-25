import { describe, expect, it } from "vitest";

import {
  effectiveLimit,
  isSetLimit,
} from "@/lib/runs/keepalive-limits";
import { launchRefusal } from "@/lib/tasks/launch-refusal";

describe("Wave A pure leaves (keepalive-limits & launch-refusal)", () => {
  it("resolves override over snapshot limits and treats non-positive limits as unset", () => {
    const snapshot = { run: { maxTokens: 1000 } };
    const override = { run: { maxTokens: 2500 } };

    expect(effectiveLimit(snapshot, override, "run", "maxTokens")).toBe(2500);
    expect(effectiveLimit(snapshot, undefined, "run", "maxTokens")).toBe(1000);
    expect(effectiveLimit(snapshot, undefined, "task", "maxTokens")).toBeNull();
    expect(isSetLimit(100)).toBe(true);
    expect(isSetLimit(0)).toBe(false);
    expect(isSetLimit(-5)).toBe(false);
    expect(isSetLimit(null)).toBe(false);
    expect(isSetLimit(Number.NaN)).toBe(false);
  });

  it("builds typed task launch refusal errors with reason detail", () => {
    const err = launchRefusal("flow_unavailable", "PRECONDITION");

    expect(err.code).toBe("PRECONDITION");
    expect(err.details).toEqual({ reason: "flow_unavailable" });
  });
});
