// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LibrarianPanel } from "@/components/librarian/librarian-panel";
import { LibrarianProvider } from "@/components/librarian/librarian-provider";
import { LibrarianTrigger } from "@/components/librarian/librarian-trigger";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const { pathnameRef } = vi.hoisted(() => ({ pathnameRef: { value: "/projects/alpha" } }));

vi.mock("next/navigation", () => ({ usePathname: () => pathnameRef.value }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => {
    const t = (key: string) => key;
    t.has = () => false;
    return t;
  },
}));

class FakeEventSource {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  close(): void {}
}

let root: Root;
let container: HTMLDivElement;

function makeClipboardPasteEvent(file: File): Event {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: [
        {
          kind: "file",
          type: file.type,
          getAsFile: () => file,
        },
      ],
      files: [file],
      getData: () => "",
    },
  });
  return event;
}

describe("LibrarianPanelBody clipboard image paste", () => {
  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 1440,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-preview-url");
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

  it("IT-CLIP-09 pastes PNG into Librarian composer, enables image-only send via FormData, preserves files on failure, and renders history & queued thumbnails", async () => {
    const sentRequests: Array<{ url: string; body: unknown }> = [];
    let shouldFailPost = true;

    const historyMessages = [
      {
        id: "00000000-0000-4000-8000-000000000001",
        seq: "1",
        segmentId: "seg-1",
        authorKind: "owner",
        body: "",
        masked: false,
        deliveryState: "processed",
        subject: null,
        turnId: "turn-1",
        card: null,
        update: null,
        taskChips: [],
        attachments: [
          {
            id: "att-hist-1",
            fileName: "history-shot.png",
            mediaType: "image/png",
            byteSize: 512,
            width: 320,
            height: 200,
            previewUrl: "/api/librarian/attachments/att-hist-1",
            downloadUrl: "/api/librarian/attachments/att-hist-1?view=original",
          },
        ],
        usedMemoryItemIds: [],
        injectedMemory: null,
        createdAt: "2026-12-06T12:00:00.000Z",
      },
    ];

    const queuedMessages = [
      {
        id: "00000000-0000-4000-8000-000000000002",
        seq: "2",
        segmentId: "seg-1",
        authorKind: "owner",
        body: "",
        masked: false,
        deliveryState: "queued",
        subject: null,
        turnId: "turn-2",
        card: null,
        update: null,
        taskChips: [],
        attachments: [
          {
            id: "att-queued-1",
            fileName: "queued-shot.png",
            mediaType: "image/png",
            byteSize: 256,
            width: 100,
            height: 100,
            previewUrl: "/api/librarian/attachments/att-queued-1",
            downloadUrl: "/api/librarian/attachments/att-queued-1?view=original",
          },
        ],
        usedMemoryItemIds: [],
        injectedMemory: null,
        createdAt: "2026-12-06T12:01:00.000Z",
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("/api/librarian/conversation")) {
          return new Response(
            JSON.stringify({
              conversation: {
                id: "conv-1",
                runId: "run-1",
                resetState: "none",
                readThroughSeq: "2",
                lastSeq: "2",
                historyGeneration: 1,
                memoryEnabledNextSegment: true,
                createdAt: "2026-12-06T12:00:00.000Z",
              },
              segment: { id: "seg-1", ordinal: 1, startedAt: "2026-12-06T12:00:00.000Z" },
              indicator: { state: "none" },
              availability: { state: "ready" },
              queuedMessages,
              activeTurn: null,
              currentWork: [],
              attention: { count: 0, items: [] },
              pendingOperations: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("/api/librarian/messages") && (!init?.method || init.method === "GET")) {
          return new Response(
            JSON.stringify({
              historyGeneration: 1,
              currentSegmentId: "seg-1",
              messages: historyMessages,
              hasMore: false,
              receiptAttachments: {},
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "/api/librarian/messages" && init?.method === "POST") {
          sentRequests.push({ url, body: init.body });
          if (shouldFailPost) {
            return new Response(
              JSON.stringify({ code: "PRECONDITION", details: { reason: "invalid_media" } }),
              { status: 422, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({ message: historyMessages[0], turn: null }),
            { status: 202, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    await act(async () => {
      root.render(
        createElement(
          LibrarianProvider,
          { ownerId: "user-1", initialIndicator: "none", children: null },
          createElement(LibrarianTrigger, null),
          createElement(LibrarianPanel, null),
        ),
      );
    });
    const trigger = container.querySelector('[data-testid="librarian-trigger"]') as HTMLButtonElement;
    await act(async () => {
      trigger.click();
    });
    await vi.waitFor(() => {
      expect(
        container.querySelector('img[src="/api/librarian/attachments/att-hist-1"]'),
      ).not.toBeNull();
    });

    // Existing page-subject Paperclip button AND new image attach button coexist
    expect(container.querySelector('[data-testid="librarian-attach-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="attach-image-button"]')).not.toBeNull();

    // Persisted history & queued image thumbnails both render
    const imgs = Array.from(container.querySelectorAll("img"));
    expect(imgs.some((img) => img.getAttribute("src") === "/api/librarian/attachments/att-hist-1")).toBe(true);
    expect(imgs.some((img) => img.getAttribute("src") === "/api/librarian/attachments/att-queued-1")).toBe(true);

    // Opening lightbox inside docked LibrarianPanel and pressing Escape on focused Close button
    // MUST close only the lightbox and keep the docked LibrarianPanel open (no synthetic portal bubble)
    const histThumb = container.querySelector<HTMLButtonElement>(
      '[data-testid="message-image-thumb"]',
    )!;
    await act(async () => {
      histThumb.click();
    });
    const lightboxClose = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="message-image-lightbox"] button[aria-label="closePreview"]',
    )!;
    expect(lightboxClose).not.toBeNull();
    expect(document.activeElement).toBe(lightboxClose);
    await act(async () => {
      lightboxClose.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(
      document.body.querySelector('[data-testid="message-image-lightbox"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="librarian-panel"]'),
    ).not.toBeNull();

    // Send button starts disabled when draft is empty and no files staged
    const sendBtn = container.querySelector('[data-testid="librarian-send"]') as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    // Paste PNG into composer textarea
    const composer = container.querySelector('[data-testid="librarian-composer"]') as HTMLTextAreaElement;
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "pasted.png", {
      type: "image/png",
    });
    await act(async () => {
      composer.dispatchEvent(makeClipboardPasteEvent(pngFile));
    });
    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="pasted-image-strip"]')).not.toBeNull();
    });

    // Thumbnail preview renders & Send button becomes enabled even with empty text
    expect(sendBtn.disabled).toBe(false);

    // Submit when server fails -> FormData sent AND staged files preserved
    await act(async () => {
      sendBtn.click();
    });
    await vi.waitFor(() => {
      expect(sentRequests).toHaveLength(1);
    });
    expect(sentRequests[0]?.body).toBeInstanceOf(FormData);
    const fd = sentRequests[0]?.body as FormData;
    expect(fd.getAll("files")).toHaveLength(1);
    expect(container.querySelector('[data-testid="pasted-image-strip"]')).not.toBeNull();

    // Retry when server succeeds -> staged files cleared
    shouldFailPost = false;
    await act(async () => {
      sendBtn.click();
    });
    await vi.waitFor(() => {
      expect(sentRequests).toHaveLength(2);
      expect(container.querySelector('[data-testid="pasted-image-strip"]')).toBeNull();
    });
  });

  it("SpaceDiscussionLibrarianPanel switches to personal mode and back without React hook-order crashes", async () => {
    const prevPath = pathnameRef.value;
    pathnameRef.value = "/product/discussions/00000000-0000-4000-8000-000000000020";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/space-discussions/")) {
          if (url.includes("/messages")) {
            return new Response(
              JSON.stringify({ items: [], hasMoreBefore: false }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              discussion: {
                id: "00000000-0000-4000-8000-000000000020",
                scopeKind: "space",
                spaceId: "00000000-0000-4000-8000-000000000010",
                projectId: null,
                title: "Space Thread",
                status: "open",
                scopeGeneration: 1,
                contextEpoch: 1,
                selectedProjectIds: [],
                lastSeq: "0",
                createdAt: "2026-12-06T12:00:00.000Z",
                updatedAt: "2026-12-06T12:00:00.000Z",
                archivedAt: null,
              },
              canSend: true,
              canBind: false,
              activeTurn: null,
              proposals: [],
              participants: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.startsWith("/api/librarian/conversation")) {
          return new Response(
            JSON.stringify({
              conversation: {
                id: "conv-1",
                runId: "run-1",
                resetState: "none",
                readThroughSeq: "0",
                lastSeq: "0",
                historyGeneration: 1,
                memoryEnabledNextSegment: true,
                createdAt: "2026-12-06T12:00:00.000Z",
              },
              segment: { id: "seg-1", ordinal: 1, startedAt: "2026-12-06T12:00:00.000Z" },
              indicator: { state: "none" },
              availability: { state: "ready" },
              queuedMessages: [],
              activeTurn: null,
              currentWork: [],
              attention: { count: 0, items: [] },
              pendingOperations: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            historyGeneration: 1,
            currentSegmentId: "seg-1",
            messages: [],
            hasMore: false,
            receiptAttachments: {},
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    try {
      await act(async () => {
        root.render(
          createElement(
            LibrarianProvider,
            { ownerId: "user-1", initialIndicator: "none", children: null },
            createElement(LibrarianTrigger, null),
            createElement(LibrarianPanel, null),
          ),
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-testid="librarian-trigger"]',
      )!;
      await act(async () => {
        trigger.click();
      });
      await vi.waitFor(() => {
        expect(
          container.querySelector('[data-testid="librarian-switch-personal"]'),
        ).not.toBeNull();
      });

      const switchPersonal = container.querySelector<HTMLButtonElement>(
        '[data-testid="librarian-switch-personal"]',
      )!;
      await act(async () => {
        switchPersonal.click();
      });
      const findReturnToSpace = () =>
        Array.from(container.querySelectorAll("button")).find((btn) =>
          btn.textContent?.includes("switchToSpace"),
        ) ?? null;

      await vi.waitFor(() => {
        expect(findReturnToSpace()).not.toBeNull();
      });

      const returnSpace = findReturnToSpace()!;
      await act(async () => {
        returnSpace.click();
      });
      await vi.waitFor(() => {
        expect(
          container.querySelector('[data-testid="librarian-panel"]')?.getAttribute("data-context"),
        ).toBe("space_discussion");
      });
    } finally {
      pathnameRef.value = prevPath;
    }
  });
});
