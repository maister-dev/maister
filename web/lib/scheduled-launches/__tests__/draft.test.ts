import { describe, expect, it } from "vitest";

import {
  buildScheduledLaunchBody,
  buildScheduledLaunchPatchBody,
  stableDraftIdempotencyKey,
} from "@/lib/scheduled-launches/draft";

describe("scheduled launch draft helpers", () => {
  it("normalizes launchRequest and omits disambiguation when unambiguous", () => {
    const body = buildScheduledLaunchBody({
      taskId: "00000000-0000-4000-8000-000000000001",
      flowId: "flow-dev",
      runnerId: "runner-1",
      initialRunnerId: "runner-1",
      baseBranch: "main",
      targetBranch: "",
      packageVersions: { pkgA: "keep", pkgB: "adopt" },
      scheduledLocalTime: "2026-06-15T09:30",
      timezone: "Europe/Moscow",
      disambiguation: "later",
      isAmbiguous: false,
    });

    expect(body).toEqual({
      taskId: "00000000-0000-4000-8000-000000000001",
      scheduledLocalTime: "2026-06-15T09:30",
      timezone: "Europe/Moscow",
      launchRequest: {
        flowId: "flow-dev",
        baseBranch: "main",
        packageVersions: { pkgB: "adopt" },
      },
    });
    expect("disambiguation" in body).toBe(false);
  });

  it("includes disambiguation when ambiguous and includes runnerId override when changed", () => {
    const patch = buildScheduledLaunchPatchBody({
      flowId: "flow-dev",
      runnerId: "runner-2",
      initialRunnerId: "runner-1",
      scheduledLocalTime: "2026-10-25T02:30",
      timezone: "Europe/Berlin",
      disambiguation: "earlier",
      isAmbiguous: true,
    });

    expect(patch).toEqual({
      scheduledLocalTime: "2026-10-25T02:30",
      timezone: "Europe/Berlin",
      disambiguation: "earlier",
      launchRequest: {
        flowId: "flow-dev",
        runnerId: "runner-2",
      },
    });
  });

  it("returns the same Idempotency-Key across retries of identical drafts and rotates on change", () => {
    const cache = new Map<string, string>();
    const draftA = buildScheduledLaunchBody({
      taskId: "00000000-0000-4000-8000-000000000001",
      flowId: "flow-dev",
      scheduledLocalTime: "2026-06-15T09:30",
      timezone: "UTC",
      isAmbiguous: false,
    });
    const draftASame = buildScheduledLaunchBody({
      taskId: "00000000-0000-4000-8000-000000000001",
      flowId: "flow-dev",
      scheduledLocalTime: "2026-06-15T09:30",
      timezone: "UTC",
      isAmbiguous: false,
    });
    const draftB = buildScheduledLaunchBody({
      taskId: "00000000-0000-4000-8000-000000000001",
      flowId: "flow-dev",
      scheduledLocalTime: "2026-06-15T10:30",
      timezone: "UTC",
      isAmbiguous: false,
    });

    const key1 = stableDraftIdempotencyKey(draftA, cache);
    const key2 = stableDraftIdempotencyKey(draftASame, cache);
    const key3 = stableDraftIdempotencyKey(draftB, cache);

    expect(key1).toBe(key2);
    expect(key3).not.toBe(key1);
    expect(key1.length).toBeGreaterThan(8);
    expect(key1.length).toBeLessThanOrEqual(128);

    // Key-order invariance for canonicalStringify (nested objects with reordered keys)
    const keyReordered = stableDraftIdempotencyKey(
      {
        timezone: "UTC",
        scheduledLocalTime: "2026-06-15T09:30",
        launchRequest: { flowId: "flow-dev" },
        taskId: "00000000-0000-4000-8000-000000000001",
      },
      cache,
    );

    expect(keyReordered).toBe(key1);
  });

  it("preserves explicit false booleans and omits all-keep packageVersions", () => {
    const body = buildScheduledLaunchBody({
      taskId: "00000000-0000-4000-8000-000000000001",
      flowId: "flow-dev",
      brainContext: false,
      autoPromote: false,
      baseCommit: "abc1234",
      packageVersions: { pkgA: "keep", pkgB: "keep" },
      scheduledLocalTime: "2026-06-15T09:30",
      timezone: "UTC",
      isAmbiguous: false,
    });

    expect(body.launchRequest).toEqual({
      flowId: "flow-dev",
      brainContext: false,
      autoPromote: false,
      baseCommit: "abc1234",
    });
    expect("packageVersions" in body.launchRequest).toBe(false);
  });
});
