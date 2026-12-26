import { describe, expect, it } from "vitest";

import {
  buildSchedulePatch,
  evaluateOneTimeLaunchOptions,
  formatQuotedEtag,
  resolveStaleConflictFeedback,
} from "@/components/schedules/automation-modal/automation-schedule-pure";

describe("automation-schedule-pure edge cases", () => {
  it("quotes bare ETags and preserves already-quoted or weak ETags", () => {
    expect(formatQuotedEtag(undefined, 4)).toBe('"4"');
    expect(formatQuotedEtag("   ", 4)).toBe('"4"');
    expect(formatQuotedEtag("7", 4)).toBe('"7"');
    expect(formatQuotedEtag('"7"', 4)).toBe('"7"');
    expect(formatQuotedEtag('W/"7"', 4)).toBe('W/"7"');
  });

  it("evaluates one-time launch preflight blockers deterministically", () => {
    expect(
      evaluateOneTimeLaunchOptions(null, { fetchFailed: true }),
    ).toEqual({ ready: false, kind: "fetchFailed" });
    expect(evaluateOneTimeLaunchOptions(null)).toEqual({
      ready: false,
      kind: "notReady",
      reason: "unconfigured",
    });
    expect(
      evaluateOneTimeLaunchOptions({ flowPublicationRequired: true }),
    ).toEqual({ ready: false, kind: "flowPublicationRequired" });
    expect(
      evaluateOneTimeLaunchOptions({
        launchability: { launchable: false, reason: "queue_paused" },
      }),
    ).toEqual({ ready: false, kind: "notReady", reason: "queue_paused" });
    expect(
      evaluateOneTimeLaunchOptions({
        launchability: { launchable: true },
        selectedFlowId: null,
        flows: [],
      }),
    ).toEqual({ ready: false, kind: "notReady", reason: "unconfigured" });
    expect(
      evaluateOneTimeLaunchOptions({
        launchability: { launchable: true },
        selectedFlowId: "flow-1",
      }),
    ).toEqual({ ready: true });
  });

  it("classifies stale 409 refresh outcomes cleanly", () => {
    expect(resolveStaleConflictFeedback({ outcome: "failed" })).toEqual({
      key: "modal.staleConflictRefreshFailed",
    });
    expect(resolveStaleConflictFeedback({ outcome: "in_flight" })).toEqual({
      key: "modal.staleConflictInFlight",
    });
    expect(resolveStaleConflictFeedback({ outcome: "refreshed" })).toEqual({
      key: "modal.staleConflict",
    });
    expect(
      resolveStaleConflictFeedback({ outcome: "terminal", state: "Cancelled" }),
    ).toEqual({
      key: "modal.staleConflictTerminal",
      state: "Cancelled",
      knownStateKey: true,
    });
    expect(
      resolveStaleConflictFeedback({ outcome: "terminal", state: "Custom" }),
    ).toEqual({
      key: "modal.staleConflictTerminal",
      state: "Custom",
      knownStateKey: false,
    });
  });

  it("builds minimal recurring schedule patches without unchanged fields", () => {
    const patch = buildSchedulePatch(
      {
        name: "Nightly",
        cronExpr: "0 3 * * *",
        timezone: "UTC",
        overlapPolicy: "skip",
        runnerId: null,
        enabled: true,
      },
      {
        name: "Nightly",
        cronExpr: "0 3 * * *",
        timezone: "UTC",
        overlapPolicy: "skip",
        runnerId: null,
        enabled: false,
      },
    );

    expect(patch).toEqual({ enabled: false });
  });
});
