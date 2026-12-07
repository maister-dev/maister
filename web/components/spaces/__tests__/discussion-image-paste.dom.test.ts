// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type { SpaceDiscussionDetail, SpaceDiscussionMessageDTO } from "@/lib/spaces/types";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DiscussionView } from "@/components/spaces/discussion-view";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => {
    const t = (key: string) => key;
    t.has = () => false;
    return t;
  },
}));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }),
}));

class FakeEventSource {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  addEventListener(): void {}
  removeEventListener(): void {}
  close(): void {}
}

let root: Root;
let container: HTMLDivElement;

function makeClipboardPasteEvent(file: File): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      files: [file],
      getData: () => "",
    },
  });
  return event;
}

describe("Space Discussions clipboard image paste UI", () => {
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:space-preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("IT-CLIP-10 pastes PNG into DiscussionView, enables image-only send, mints new Idempotency-Key when pasted file changes, and renders thumbnails", async () => {
    const sentIdemKeys: string[] = [];
    const sentBodies: unknown[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/messages") && init?.method === "POST") {
          const headers = new Headers(init.headers);
          sentIdemKeys.push(headers.get("idempotency-key") ?? "");
          sentBodies.push(init.body);
          // Fail the first attempt so we can change the image and verify a fresh Idempotency-Key is minted!
          if (sentIdemKeys.length === 1) {
            return new Response(
              JSON.stringify({ code: "PRECONDITION", details: { reason: "invalid_media" } }),
              { status: 422, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              message: {
                id: "msg-2",
                discussionId: "disc-1",
                seq: "2",
                role: "user",
                authorUserId: "user-1",
                turnId: null,
                scopeGeneration: 1,
                contextEpoch: 1,
                body: "",
                restricted: false,
                citations: [],
                injectedMemory: null,
                attachments: [
                  {
                    id: "att-new",
                    fileName: "second.png",
                    mediaType: "image/png",
                    byteSize: 128,
                    width: 64,
                    height: 64,
                    previewUrl: "/api/space-discussions/disc-1/attachments/att-new",
                    downloadUrl: "/api/space-discussions/disc-1/attachments/att-new?view=original",
                  },
                ],
                createdAt: "2026-12-06T12:00:00.000Z",
              },
              turn: null,
            }),
            { status: 202, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ items: [], hasMoreBefore: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    const detail: SpaceDiscussionDetail = {
      discussion: {
        id: "disc-1",
        scopeKind: "space",
        spaceId: "space-1",
        projectId: null,
        title: "Design Review",
        status: "open",
        scopeGeneration: 1,
        contextEpoch: 1,
        lastEventSeq: "1",
        archived: false,
        readThroughSeq: "1",
      },
      canSend: true,
      canBind: false,
      activeTurn: null,
      currentProposalId: null,
      currentProposalRevision: null,
    };

    const initialMessages: SpaceDiscussionMessageDTO[] = [
      {
        id: "msg-1",
        discussionId: "disc-1",
        seq: "1",
        role: "user",
        authorUserId: "user-1",
        turnId: null,
        scopeGeneration: 1,
        contextEpoch: 1,
        body: "",
        restricted: false,
        citations: [],
        injectedMemory: null,
        attachments: [
          {
            id: "att-1",
            fileName: "existing.png",
            mediaType: "image/png",
            byteSize: 200,
            width: 100,
            height: 80,
            previewUrl: "/api/space-discussions/disc-1/attachments/att-1",
            downloadUrl: "/api/space-discussions/disc-1/attachments/att-1?view=original",
          },
        ],
        createdAt: "2026-12-06T11:55:00.000Z",
      },
    ];

    await act(async () => {
      root.render(
        createElement(DiscussionView, {
          initialDetail: detail,
          initialMessages,
          initialHasMoreBefore: false,
          initialViewerRevision: 1,
          spaceProjects: [],
          viewerId: "user-1",
        }),
      );
    });

    // Existing image attachment thumbnail renders inside discussion article
    expect(
      container.querySelector('img[src="/api/space-discussions/disc-1/attachments/att-1"]'),
    ).not.toBeNull();

    const composer = container.querySelector('[data-testid="discussion-composer"]') as HTMLTextAreaElement;
    const sendBtn = container.querySelector('[data-testid="discussion-send"]') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    // Paste first PNG -> enables Send with empty text
    const file1 = new File([new Uint8Array([137, 80, 78, 71, 1])], "first.png", {
      type: "image/png",
    });
    await act(async () => {
      composer.dispatchEvent(makeClipboardPasteEvent(file1));
    });
    await vi.waitFor(() => {
      expect(sendBtn.disabled).toBe(false);
    });

    // First send fails (422) -> sends FormData, preserves staged files
    await act(async () => {
      sendBtn.click();
    });
    await vi.waitFor(() => {
      expect(sentIdemKeys).toHaveLength(1);
    });
    expect(sentBodies[0]).toBeInstanceOf(FormData);

    // Paste a second PNG -> changes file fingerprint -> next send MUST mint a fresh Idempotency-Key
    const file2 = new File([new Uint8Array([137, 80, 78, 71, 2, 3])], "second.png", {
      type: "image/png",
    });
    await act(async () => {
      composer.dispatchEvent(makeClipboardPasteEvent(file2));
    });
    await vi.waitFor(() => {
      expect(
        container.querySelectorAll('[data-testid="pasted-image-item"]'),
      ).toHaveLength(2);
    });
    await act(async () => {
      sendBtn.click();
    });
    await vi.waitFor(() => {
      expect(sentIdemKeys).toHaveLength(2);
      expect(container.querySelector('[data-testid="pasted-image-strip"]')).toBeNull();
    });
    expect(sentIdemKeys[1]).not.toBe(sentIdemKeys[0]);
  });
});
