import { describe, expect, it } from "vitest";

import {
  offersTakeover,
  staleSummaryText,
  unavailableChangeSummary,
  workbenchRunStatus,
} from "@/components/runs/detail/run-detail-labels";

describe("run-detail-labels pure helpers", () => {
  it("offersTakeover requires review=true and takeover in allowedDecisions", () => {
    expect(offersTakeover(null)).toBe(false);
    expect(offersTakeover({ review: false, allowedDecisions: ["takeover"] })).toBe(
      false,
    );
    expect(offersTakeover({ review: true, allowedDecisions: ["approve"] })).toBe(
      false,
    );
    expect(
      offersTakeover({ review: true, allowedDecisions: ["approve", "takeover"] }),
    ).toBe(true);
  });

  it("staleSummaryText formats positive counts and falls back to ! for non-positive summaries", () => {
    expect(staleSummaryText(null)).toBeNull();
    expect(staleSummaryText({ count: 3 })).toBe("3");
    expect(staleSummaryText({ count: 0 })).toBe("!");
    expect(staleSummaryText({})).toBe("!");
  });

  it("workbenchRunStatus passes valid statuses and maps unknown strings to Failed", () => {
    expect(workbenchRunStatus("Review")).toBe("Review");
    expect(workbenchRunStatus("NeedsInputIdle")).toBe("NeedsInputIdle");
    expect(workbenchRunStatus("UnknownStatus")).toBe("Failed");
  });

  it("unavailableChangeSummary returns zeroed unavailable shape", () => {
    expect(unavailableChangeSummary("offline")).toEqual({
      fileCount: 0,
      additions: 0,
      deletions: 0,
      unavailable: true,
      unavailableReason: "offline",
      files: [],
    });
  });
});
