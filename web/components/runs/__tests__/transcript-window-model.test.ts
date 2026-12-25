import type { TranscriptPage } from "@/lib/runs/transcript-page";

import { beforeEach, describe, expect, it } from "vitest";

import {
  appendPortion,
  clearProductReadingPositions,
  dedupeTranscriptMessages,
  getProductReadingPosition,
  MAX_PORTION_BYTES,
  mergeRefresh,
  mergeRefreshedWindows,
  rememberProductReadingPosition,
  retainedRecordCount,
  updateLastPage,
} from "@/components/runs/transcript-history/transcript-window-model";

function makeMessage(id: string, content = id): TranscriptPage["messages"][number] {
  return {
    id,
    role: "assistant",
    content,
    createdAt: "2026-12-25T00:00:00.000Z",
  } as TranscriptPage["messages"][number];
}

function makePage(
  ids: string[],
  over: Partial<TranscriptPage> = {},
): TranscriptPage {
  return {
    attemptId: "att-1",
    messages: ids.map((id) => makeMessage(id)),
    beforeCursor: ids[0] ? `before:${ids[0]}` : null,
    afterCursor: ids.at(-1) ? `after:${ids.at(-1)}` : null,
    hasEarlier: false,
    hasLater: false,
    usage: null,
    context: null,
    projection: { state: "caught_up" },
    window: {
      before: ids[0] ?? null,
      after: ids.at(-1) ?? null,
    },
    ...over,
  } as TranscriptPage;
}

beforeEach(() => {
  clearProductReadingPositions();
});

describe("transcript-window-model", () => {
  it("merges a refreshed interior range while preserving unreturned prefix and suffix", () => {
    const cached = makePage(["m1", "m2", "m3", "m4"], {
      hasEarlier: true,
      hasLater: true,
    });
    const refreshed = makePage(["m2", "m2b", "m3"], {
      messages: [
        makeMessage("m2", "m2-updated"),
        makeMessage("m2b", "inserted"),
        makeMessage("m3", "m3-updated"),
      ],
      hasEarlier: false,
      hasLater: false,
    });

    const merged = mergeRefresh(cached, refreshed);

    expect(merged.messages.map((m) => [m.id, m.content])).toEqual([
      ["m1", "m1"],
      ["m2", "m2-updated"],
      ["m2b", "inserted"],
      ["m3", "m3-updated"],
      ["m4", "m4"],
    ]);
    expect(merged.hasEarlier).toBe(true);
    expect(merged.hasLater).toBe(true);
    expect(merged.window).toEqual({ before: "m1", after: "m4" });
  });

  it("consolidates overlapping pages in mergeRefreshedWindows without dropping non-overlapping pages", () => {
    const p1 = makePage(["m1", "m2"], { hasEarlier: true });
    const p2 = makePage(["m3", "m4"]);
    const p3 = makePage(["m5", "m6"], { hasLater: true });
    const refreshed = makePage(["m2", "m3", "m3b"], {
      messages: [
        makeMessage("m2", "m2-new"),
        makeMessage("m3", "m3-new"),
        makeMessage("m3b", "gap-filled"),
      ],
    });

    const combined = mergeRefreshedWindows([p1, p2, p3], refreshed);

    expect(combined).toHaveLength(2);
    expect(combined[0].messages.map((m) => m.id)).toEqual([
      "m1",
      "m2",
      "m3",
      "m3b",
      "m4",
    ]);
    expect(combined[0].hasEarlier).toBe(true);
    expect(combined[1].messages.map((m) => m.id)).toEqual(["m5", "m6"]);

    // Non-overlapping refresh leaves pages unchanged
    const unrelated = makePage(["z1"]);

    expect(mergeRefreshedWindows([p1, p2], unrelated)).toEqual([p1, p2]);
  });

  it("appends into the tail portion under caps and splits when exceeding 100 messages or MAX_PORTION_BYTES", () => {
    // Empty pages / empty append safety
    expect(appendPortion([], makePage([]))).toEqual([]);
    const single = makePage(["a1"]);

    expect(appendPortion([], single)).toEqual([single]);
    expect(appendPortion([single], makePage([]))).toEqual([single]);

    // Small append merges in place and deduplicates overlapping id
    const merged = appendPortion(
      [makePage(["a1", "a2"])],
      makePage(["a2", "a3"], {
        messages: [makeMessage("a2", "a2-fresh"), makeMessage("a3", "a3")],
      }),
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].messages.map((m) => [m.id, m.content])).toEqual([
      ["a1", "a1"],
      ["a2", "a2-fresh"],
      ["a3", "a3"],
    ]);

    // >100 records splits into second portion
    const full100 = makePage(
      Array.from({ length: 100 }, (_, i) => `k${i}`),
    );
    const splitByCount = appendPortion([full100], makePage(["k100"]));

    expect(splitByCount).toHaveLength(2);

    // >MAX_PORTION_BYTES splits into second portion
    const huge = makePage(["h1"], {
      messages: [makeMessage("h1", "x".repeat(MAX_PORTION_BYTES))],
    });
    const splitByBytes = appendPortion([huge], makePage(["h2"]));

    expect(splitByBytes).toHaveLength(2);
  });

  it("counts retained unique records and deduplicates keeping latest payload safely", () => {
    const pages = [
      makePage(["m1", "m2"], {
        messages: [makeMessage("m1", "old"), makeMessage("m2", "two")],
      }),
      makePage(["m1", "m3"], {
        messages: [makeMessage("m1", "new"), makeMessage("m3", "three")],
      }),
    ];

    expect(retainedRecordCount(pages)).toBe(3);
    expect(
      dedupeTranscriptMessages(pages).map((m) => [m.id, m.content]),
    ).toEqual([
      ["m1", "new"],
      ["m2", "two"],
      ["m3", "three"],
    ]);
    expect(updateLastPage([], (p) => p)).toEqual([]);
  });

  it("evicts the least-recently-used product reading position beyond cap 20", () => {
    for (let i = 1; i <= 20; i++) {
      rememberProductReadingPosition(`k${i}`, { id: `m${i}`, top: i });
    }
    // Touch k1 so k2 becomes the oldest
    rememberProductReadingPosition("k1", { id: "m1-updated", top: 99 });
    rememberProductReadingPosition("k21", { id: "m21", top: 21 });

    expect(getProductReadingPosition("k2")).toBeUndefined();
    expect(getProductReadingPosition("k1")).toEqual({
      id: "m1-updated",
      top: 99,
    });
    expect(getProductReadingPosition("k21")).toEqual({ id: "m21", top: 21 });

    rememberProductReadingPosition("k1", null);
    expect(getProductReadingPosition("k1")).toBeUndefined();
  });
});
