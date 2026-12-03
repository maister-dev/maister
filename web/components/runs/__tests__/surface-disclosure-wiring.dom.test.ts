// @vitest-environment jsdom

import type { ComponentProps } from "react";
import type { InjectedMemoryBlock } from "@/lib/brain/injected-memory-read";
import type {
  SpaceDiscussionDetail,
  SpaceDiscussionMessageDTO,
} from "@/lib/spaces/types";
import type { ScratchDetail } from "@/lib/scratch-runs/dialog";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LibrarianPanel } from "@/components/librarian/librarian-panel";
import { LibrarianProvider } from "@/components/librarian/librarian-provider";
import { LibrarianTrigger } from "@/components/librarian/librarian-trigger";
import { TranscriptView } from "@/components/run-transcript/transcript-view";
import { ScratchConversation } from "@/components/scratch/scratch-conversation";
import { DiscussionView } from "@/components/spaces/discussion-view";

const { pathnameRef, spaceThreadState } = vi.hoisted(() => ({
  pathnameRef: { value: "/" },
  spaceThreadState: {
    detail: null as SpaceDiscussionDetail | null,
    messages: [] as SpaceDiscussionMessageDTO[],
  },
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useFormatter: () => ({
    number: (n: number) => String(n),
  }),
  useTranslations: (ns?: string) => {
    const t = (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${JSON.stringify(values)}` : key;

    t.has = (key: string) => ns === "run.runStatus" && key === "Running";
    t.raw = () => ({ codes: {} });

    return t;
  },
}));
vi.mock("next/navigation", () => ({
  usePathname: () => pathnameRef.value,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/components/runs/run-stream-provider", () => ({
  useRunPageStream: () => ({
    eventCount: 0,
    context: null,
    liveness: "live",
    reconnect: vi.fn(),
  }),
}));
vi.mock("@/components/spaces/use-space-discussion", () => ({
  readStoredSpaceDraft: () => "",
  writeStoredSpaceDraft: () => {},
  spaceNewDiscussionDraftKey: () => "draft-key",
  useSpaceDiscussion: () => ({
    detail: spaceThreadState.detail,
    messages: spaceThreadState.messages,
    hasMoreBefore: false,
    loading: false,
    loadingOlder: false,
    accessLost: false,
    sending: false,
    turnBusy: false,
    draft: "",
    errorKey: null,
    streamState: "live",
    selectedProjectIds: [],
    proposalAccessEpoch: 0,
    retryableTurn: null,
    setDraft: vi.fn(),
    clearError: vi.fn(),
    sendMessage: vi.fn(),
    loadOlder: vi.fn(),
    cancelTurn: vi.fn(),
    retryTurn: vi.fn(),
    toggleArchive: vi.fn(),
    toggleProjectSelection: vi.fn(),
    markReadThrough: vi.fn(),
    previewBind: vi.fn(),
    confirmBind: vi.fn(),
  }),
}));
vi.mock("@/components/scratch/scratch-composer", () => ({
  ScratchComposer: () =>
    createElement("div", { "data-testid": "mock-composer" }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function makeBlock(
  surface: InjectedMemoryBlock["surface"],
  title = "Surface Fact",
): InjectedMemoryBlock {
  return {
    evidenceKind: "ambient",
    snapshotId: `snap-${surface}`,
    surface,
    nodeAttemptId: null,
    retrievalMode: "hybrid",
    totalFacts: 1,
    renderedChars: 80,
    scopeCounts: { personal: 0, project: 1, company: 0, vault: 0 },
    items: [
      {
        itemKey: `project:owned:${surface}`,
        scope: "project",
        masked: false,
        title,
        excerpt: "Excerpt text",
        statusBadge: "note",
        sourceHref: "/knowledge/rec-1",
        recordId: "rec-1",
        recordRevision: 1,
        canMarkStale: true,
        canEdit: false,
        canForget: false,
        canDismiss: true,
      },
    ],
  };
}

let container: HTMLDivElement;

beforeEach(() => {
  pathnameRef.value = "/";
  container = document.createElement("div");
  document.body.append(container);
  vi.stubGlobal(
    "EventSource",
    class {
      close(): void {}
    },
  );
});

afterEach(() => {
  container.remove();
  vi.unstubAllGlobals();
});

describe("5-surface InjectedMemoryDisclosure UI wiring", () => {
  it("TranscriptView attaches disclosure to the message that carries it", async () => {
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(TranscriptView, {
            labels: {
              thinking: "Thinking",
              rawEvent: "Raw",
              input: "Input",
              result: "Result",
              copy: "Copy",
              copied: "Copied",
              toolCount: (n, c) => `${n}:${c}`,
            },
            messages: [
              {
                id: "m0",
                role: "user",
                content: "Prompt text",
                createdAt: "2026-12-01T00:00:00.000Z",
              },
              {
                id: "m1",
                role: "assistant",
                content: "Reply text",
                createdAt: "2026-12-01T00:00:00.000Z",
                injectedMemory: makeBlock("flow", "Flow Fact"),
              },
            ],
          }),
        );
      });

      const disclosures = container.querySelectorAll(
        '[data-testid="injected-memory-disclosure"]',
      );

      expect(disclosures).toHaveLength(1);
      expect(
        disclosures[0]
          ?.closest("[data-transcript-message-id]")
          ?.getAttribute("data-transcript-message-id"),
      ).toBe("m1");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("Space restores an expanded disclosure after a live reset only for its original viewer and visible message", async () => {
    const detail: SpaceDiscussionDetail = {
      discussion: {
        id: "disc-1",
        scopeKind: "space",
        spaceId: "space-1",
        projectId: null,
        title: "Space Thread",
        status: "open",
        scopeGeneration: 1,
        contextEpoch: 1,
        lastEventSeq: "2",
        archived: false,
        readThroughSeq: "2",
      },
      activeTurn: null,
      currentProposalId: null,
      currentProposalRevision: null,
      canSend: true,
      canBind: false,
    };

    spaceThreadState.detail = detail;
    spaceThreadState.messages = [
      {
        id: "sm-1",
        discussionId: "disc-1",
        seq: "1",
        role: "assistant",
        authorUserId: null,
        turnId: "t-1",
        scopeGeneration: 1,
        contextEpoch: 1,
        body: "Visible assistant reply",
        restricted: false,
        citations: [],
        injectedMemory: makeBlock("space_discussion", "Space Fact"),
        createdAt: "2026-12-01T00:00:00.000Z",
      },
      {
        id: "sm-2",
        discussionId: "disc-1",
        seq: "2",
        role: "assistant",
        authorUserId: null,
        turnId: "t-2",
        scopeGeneration: 1,
        contextEpoch: 1,
        body: "",
        restricted: true,
        citations: [],
        injectedMemory: makeBlock("space_discussion", "Leaked Space Fact"),
        createdAt: "2026-12-01T00:01:00.000Z",
      },
    ];

    const root = createRoot(container);
    const originalMessages = spaceThreadState.messages;
    const renderThread = async (viewerId: string) => {
      await act(async () =>
        root.render(
          createElement(DiscussionView, {
            viewerId,
            initialDetail: detail,
            initialMessages: originalMessages,
            initialHasMoreBefore: false,
            initialViewerRevision: 1,
          }),
        ),
      );
    };
    const toggle = () =>
      container.querySelector<HTMLButtonElement>(
        '[data-testid="injected-memory-disclosure"] button[aria-expanded]',
      );

    try {
      await renderThread("user-1");

      const disclosures = container.querySelectorAll(
        '[data-testid="injected-memory-disclosure"]',
      );

      expect(disclosures).toHaveLength(1);
      await act(async () => toggle()!.click());
      expect(container.textContent).toContain("Space Fact");
      expect(container.textContent).not.toContain("Leaked Space Fact");
      spaceThreadState.messages = [];
      await renderThread("user-1");
      expect(toggle()).toBeNull();
      expect(container.textContent).not.toContain("Space Fact");
      spaceThreadState.messages = originalMessages;
      await renderThread("user-1");
      expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
      await renderThread("user-2");
      expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("ScratchConversation renders disclosure from detail.messages", async () => {
    const scratchDetail: ScratchDetail = {
      run: {
        id: "scr-1",
        projectId: "proj-1",
        projectSlug: "proj",
        capabilityAgent: "claude",
        runnerSnapshot: null,
        status: "NeedsInput",
        currentStepId: null,
        startedAt: "2026-12-01T00:00:00.000Z",
        endedAt: null,
        createdByDisplayName: "Operator",
      },
      scratch: {
        name: null,
        workMode: "auto",
        reasoningEffort: "high",
        planMode: "off",
        linkedIssueUrl: null,
        baseBranch: "main",
        baseCommit: "deadbeef",
        targetBranch: null,
        dialogStatus: "WaitingForUser",
        errorCode: null,
        errorMessage: null,
      },
      workspace: null,
      messages: [
        {
          id: "u1",
          runId: "scr-1",
          sequence: 1,
          role: "user",
          content: "Explain the pool",
          createdAt: "2026-12-01T00:00:00.000Z",
          delivery: "prompted",
          injectedMemory: makeBlock("scratch", "Scratch Fact"),
        },
      ],
      attachments: [],
      pendingHitl: null,
      terminalCause: null,
      capabilityProfile: null,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(scratchDetail, { status: 200 })),
    );

    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(ScratchConversation, { runId: "scr-1", canAct: true }),
        );
      });
      await act(async () => {});

      expect(
        container.querySelector('[data-testid="injected-memory-disclosure"]'),
      ).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("Personal Librarian renders InjectedMemoryDisclosure and sends includeWorkspaceKnowledge: false when toggled off", async () => {
    const postCalls: Array<{ url: string; body: unknown }> = [];
    let stream!: EventSource;

    vi.stubGlobal(
      "EventSource",
      class {
        constructor() {
          stream = this as unknown as EventSource;
        }
        close(): void {}
      },
    );
    let pausePageRead: Promise<void> | undefined;
    let messageReads = 0;
    let forgotten = false;
    let markedStale = false;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);

        if (
          init?.method === "DELETE" &&
          url === "/api/librarian/memory/personal-1"
        ) {
          forgotten = true;

          return new Response(null, { status: 204 });
        }
        if (
          init?.method === "POST" &&
          url === "/api/knowledge/rec-1/freshness"
        ) {
          markedStale = true;

          return Response.json({ state: "stale" });
        }
        if (init?.method === "POST" && url === "/api/librarian/messages") {
          postCalls.push({ url, body: JSON.parse(String(init.body)) });

          return Response.json({ message: {}, turn: null }, { status: 202 });
        }
        if (url.startsWith("/api/librarian/conversation")) {
          return Response.json({
            conversation: {
              id: "c1",
              runId: null,
              resetState: "none",
              readThroughSeq: "2",
              lastSeq: "2",
              historyGeneration: 1,
              memoryEnabledNextSegment: true,
              createdAt: "2026-12-01T00:00:00.000Z",
            },
            segment: {
              id: "s1",
              ordinal: 1,
              startedAt: "2026-12-01T00:00:00.000Z",
            },
            indicator: { state: "none" },
            availability: { state: "ready" },
            currentWork: [],
            attention: { count: 0, items: [] },
            queuedMessages: [],
            activeTurn: null,
            pendingOperations: [],
          });
        }
        if (url.startsWith("/api/librarian/messages")) {
          messageReads++;
          const block = makeBlock("librarian", "Librarian Fact");
          const personal: InjectedMemoryBlock["items"][number] = {
            itemKey: "personal:personal-1",
            scope: "personal",
            masked: false,
            title: "Personal fact",
            excerpt: "Private excerpt",
            statusBadge: "note",
            sourceHref: null,
            recordId: "personal-1",
            recordRevision: 1,
            canMarkStale: false,
            canEdit: false,
            canForget: true,
            canDismiss: true,
          };
          const items = block.items.map((item) =>
            !item.masked && markedStale
              ? { ...item, statusBadge: "stale" as const }
              : item,
          );

          if (!forgotten) items.push(personal);
          await pausePageRead;

          return Response.json({
            historyGeneration: 1,
            currentSegmentId: "s1",
            hasMore: false,
            receiptAttachments: {},
            messages: [
              {
                id: "lm-1",
                seq: "1",
                segmentId: "s1",
                authorKind: "librarian",
                body: "Here is the answer.",
                masked: false,
                deliveryState: "processed",
                subject: null,
                turnId: "lt-1",
                card: null,
                update: null,
                taskChips: [],
                usedMemoryItemIds: [],
                injectedMemory: { ...block, items },
                createdAt: "2026-12-01T00:00:00.000Z",
              },
            ],
          });
        }

        return new Response(null, { status: 204 });
      },
    );

    vi.stubGlobal("fetch", fetchMock);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(
            LibrarianProvider,
            {
              ownerId: "owner-1",
              initialIndicator: "none",
            } as ComponentProps<typeof LibrarianProvider>,
            createElement(LibrarianTrigger),
            createElement(LibrarianPanel),
          ),
        );
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="librarian-trigger"]')
          ?.click();
      });
      for (let i = 0; i < 6; i += 1) {
        await act(async () => {});
      }

      expect(
        container.querySelector('[data-testid="injected-memory-disclosure"]'),
      ).not.toBeNull();

      const memoryToggle = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-testid="injected-memory-disclosure"] button[aria-expanded]',
        );

      await act(async () => memoryToggle()!.click());
      const beforeStale = messageReads;

      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-action="mark-stale"]')!
          .click(),
      );
      expect(markedStale).toBe(true);
      expect(messageReads).toBeGreaterThan(beforeStale);
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>('[data-action="forget"]')!
          .click(),
      );
      let resumePageRead!: () => void;

      pausePageRead = new Promise<void>((resolve) => {
        resumePageRead = resolve;
      });
      await act(async () => {
        stream.onmessage!(
          new MessageEvent("message", {
            data: JSON.stringify({ type: "librarian.work", reason: "access" }),
          }),
        );
      });
      expect(memoryToggle()).toBeNull();
      expect(container.textContent).not.toContain("Librarian Fact");
      const forgetDialog = document.querySelector<HTMLElement>(
        '[data-testid="memory-disclosure-confirm-forget"]',
      );

      expect(forgetDialog).not.toBeNull();
      expect(document.body.textContent).not.toContain("Private excerpt");
      const beforeForget = messageReads;

      await act(async () =>
        forgetDialog!
          .querySelector<HTMLButtonElement>('[data-action="confirm"]')!
          .click(),
      );
      expect(forgotten).toBe(true);
      expect(messageReads).toBeGreaterThan(beforeForget);
      await act(async () => resumePageRead());
      expect(memoryToggle()?.getAttribute("aria-expanded")).toBe("true");
      expect(container.textContent).not.toContain("Private excerpt");
      expect(container.textContent).toContain("disclosure.badge.stale");

      const toggle = container.querySelector<HTMLElement>(
        '[data-testid="librarian-include-workspace-knowledge"]',
      );

      expect(toggle).not.toBeNull();
      const checkboxInput = toggle!.querySelector<HTMLInputElement>(
        'input[type="checkbox"]',
      );

      expect(checkboxInput).not.toBeNull();
      expect(checkboxInput!.checked).toBe(true);

      await act(async () => {
        checkboxInput!.click();
      });
      expect(checkboxInput!.checked).toBe(false);

      const composer = container.querySelector<HTMLTextAreaElement>(
        '[data-testid="librarian-composer"]',
      )!;
      const setValue = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!;

      await act(async () => {
        setValue.call(composer, "Remember my preference");
        composer.dispatchEvent(new Event("input", { bubbles: true }));
      });

      const sendBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="librarian-send"]',
      )!;

      await act(async () => {
        sendBtn.click();
      });
      for (let i = 0; i < 4; i += 1) {
        await act(async () => {});
      }

      expect(postCalls).toHaveLength(1);
      expect(postCalls[0]!.body).toMatchObject({
        body: "Remember my preference",
        subject: { includeWorkspaceKnowledge: false },
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
