// @vitest-environment jsdom

import type { SpaceDiscussionMessageDTO } from "@/lib/spaces/types";

import { afterEach, describe, expect, it } from "vitest";

import {
  DRAFT_SYNC_EVENT,
  emitThreadSync,
  readStoredSpaceDraft,
  spaceDiscussionDraftKey,
  spaceNewDiscussionDraftKey,
  THREAD_SYNC_EVENT,
  writeStoredSpaceDraft,
} from "@/components/spaces/discussion/space-discussion-draft";
import {
  isRetryableTurnStatus,
  mergeDiscussionMessages,
} from "@/components/spaces/discussion/space-discussion-messages";

afterEach(() => {
  window.localStorage.clear();
});

function makeMsg(
  id: string,
  seq: string,
  body = id,
): SpaceDiscussionMessageDTO {
  return {
    id,
    seq,
    discussionId: "disc-1",
    role: "user",
    body,
    createdAt: "2026-12-25T00:00:00.000Z",
    authorUserId: "user-1",
    authorDisplayName: "User",
    turnId: null,
    restricted: false,
    citations: [],
    injectedMemory: null,
    attachments: [],
    askResponseToId: null,
    structuredAsk: null,
  } as unknown as SpaceDiscussionMessageDTO;
}

describe("space-discussion-messages", () => {
  it("merges and orders messages by BigInt seq including 64-bit values and deduplicates by id", () => {
    const existing = [
      makeMsg("m-2", "9007199254740995", "old-body"),
      makeMsg("m-1", "2", "first"),
    ];
    const incoming = [
      makeMsg("m-3", "9007199254740994", "middle"),
      makeMsg("m-2", "9007199254740995", "updated-body"),
      makeMsg("m-0", "1", "zero"),
    ];

    const merged = mergeDiscussionMessages(existing, incoming);

    expect(merged.map((m) => [m.id, m.seq, m.body])).toEqual([
      ["m-0", "1", "zero"],
      ["m-1", "2", "first"],
      ["m-3", "9007199254740994", "middle"],
      ["m-2", "9007199254740995", "updated-body"],
    ]);
  });

  it("classifies retryable turn statuses accurately", () => {
    expect(isRetryableTurnStatus("failed")).toBe(true);
    expect(isRetryableTurnStatus("cancelled")).toBe(true);
    expect(isRetryableTurnStatus("timed_out")).toBe(true);
    expect(isRetryableTurnStatus("stale_scope")).toBe(true);
    expect(isRetryableTurnStatus("queued")).toBe(false);
    expect(isRetryableTurnStatus("running")).toBe(false);
    expect(isRetryableTurnStatus("completed")).toBe(false);
  });
});

describe("space-discussion-draft", () => {
  it("isolates draft keys per viewer, discussion, and space without cross-context collision", () => {
    const kUserADisc1 = spaceDiscussionDraftKey("user-a", "disc-1");
    const kUserBDisc1 = spaceDiscussionDraftKey("user-b", "disc-1");
    const kUserADisc2 = spaceDiscussionDraftKey("user-a", "disc-2");
    const kUserASpace1 = spaceNewDiscussionDraftKey("user-a", "disc-1");

    expect(new Set([kUserADisc1, kUserBDisc1, kUserADisc2, kUserASpace1]).size).toBe(4);

    const events: Array<{ key: string; value: string }> = [];
    const listener = (ev: Event) => {
      events.push((ev as CustomEvent<{ key: string; value: string }>).detail);
    };

    window.addEventListener(DRAFT_SYNC_EVENT, listener);
    try {
      writeStoredSpaceDraft(kUserADisc1, "hello from A");
      expect(readStoredSpaceDraft(kUserADisc1)).toBe("hello from A");
      expect(readStoredSpaceDraft(kUserBDisc1)).toBe("");
      expect(readStoredSpaceDraft(kUserASpace1)).toBe("");

      writeStoredSpaceDraft(kUserADisc1, "");
      expect(readStoredSpaceDraft(kUserADisc1)).toBe("");
      expect(window.localStorage.getItem(kUserADisc1)).toBeNull();
    } finally {
      window.removeEventListener(DRAFT_SYNC_EVENT, listener);
    }

    expect(events).toEqual([
      { key: kUserADisc1, value: "hello from A" },
      { key: kUserADisc1, value: "" },
    ]);
  });

  it("broadcasts scoped THREAD_SYNC_EVENT payloads", () => {
    const received: unknown[] = [];
    const listener = (ev: Event) => {
      received.push((ev as CustomEvent).detail);
    };
    const origin = {};

    window.addEventListener(THREAD_SYNC_EVENT, listener);
    try {
      emitThreadSync("disc-42");
      emitThreadSync("disc-42", { origin, accessLost: true });
    } finally {
      window.removeEventListener(THREAD_SYNC_EVENT, listener);
    }

    expect(received).toEqual([
      { discussionId: "disc-42" },
      { discussionId: "disc-42", origin, accessLost: true },
    ]);
  });
});
