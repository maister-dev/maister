import { describe, expect, it } from "vitest";

import { effectiveLimit, isSetLimit } from "@/lib/runs/keepalive-limits";

describe("keepalive limits", () => {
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
});
