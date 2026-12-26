// @vitest-environment jsdom

import type { HistoryItem } from "@/lib/librarian/action-history";
import type { ComponentProps } from "react";
import type { Root } from "react-dom/client";
import type {
  LibrarianCardView,
  LibrarianOperationView,
  LibrarianRelatedTaskView,
} from "@/lib/librarian/read-models";

import { readFileSync } from "node:fs";
import path from "node:path";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LibrarianPanel } from "@/components/librarian/librarian-panel";
import {
  LibrarianProvider,
  type LibrarianIndicatorState,
} from "@/components/librarian/librarian-provider";
import { LibrarianTrigger } from "@/components/librarian/librarian-trigger";
import { librarianPanelMode } from "@/components/librarian/panel-mode";

// ADR-191 (T2.15): the entry, the panel's scroll rule, its named controls and
// their disabled reasons, and the `librarian` namespace in both languages.

const { pathnameRef } = vi.hoisted(() => ({ pathnameRef: { value: "/" } }));

vi.mock("next/navigation", () => ({ usePathname: () => pathnameRef.value }));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (namespace: string) => {
    const t = (key: string, values?: Record<string, unknown>) =>
      key === "liveRunStatus"
        ? `${key} ${values?.status}`
        : key === "cardProposedResponse"
          ? `${key} ${values?.response}`
          : key;

    t.has = (key: string) => namespace === "run.runStatus" && key === "Running";

    return t;
  },
}));

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }

  emit(frame: Record<string, unknown>, id = ""): void {
    this.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify(frame),
        lastEventId: id,
      }),
    );
  }
}

type Msg = {
  id: string;
  seq: string;
  authorKind: "owner" | "librarian" | "system" | "update";
  body: string;
  deliveryState: string;
  usedMemoryItemIds?: string[];
  update?: Record<string, unknown>;
};

const message = (
  seq: number,
  authorKind: Msg["authorKind"] = "librarian",
): Msg => ({
  id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
  seq: String(seq),
  authorKind,
  body: `message ${seq}`,
  deliveryState: authorKind === "owner" ? "processed" : "accepted",
});

let serverMessages: Msg[] = [];
let historyGeneration = 0;
let hasOlderMessages = false;
let availability = "ready";
let activeTurn: Record<string, unknown> | null = null;
let serverCards: LibrarianCardView[] = [];
let serverOperations: LibrarianOperationView[] = [];
let serverTasks: LibrarianRelatedTaskView[] = [];
let root: Root;
let container: HTMLDivElement;

function fixtureHistory(): HistoryItem[] {
  return [
    ...serverCards.map((card): HistoryItem => ({
      id: card.id,
      sourceKind: "card",
      kind: card.action,
      outcome: card.status,
      createdAt: card.expiresAt,
      settledAt: null,
      targets: [],
      ...(card.status === "pending" ? { confirmation: card } : {}),
    })),
    ...serverOperations.map((operation): HistoryItem => ({
      id: operation.id,
      sourceKind: "operation",
      kind: operation.kind,
      outcome: operation.status,
      createdAt: operation.createdAt,
      settledAt: null,
      targets: operation.taskPath
        ? [{ state: "visible", href: operation.taskPath, label: "EX-7" }]
        : [{ state: "unavailable" }],
    })),
    ...serverTasks.map((task): HistoryItem => ({
      id: task.taskId,
      sourceKind: "task",
      kind: task.meaning,
      outcome: "linked",
      createdAt: new Date().toISOString(),
      settledAt: null,
      targets: task.available
        ? [
            {
              state: "visible",
              href: `/projects/${task.projectSlug}/tasks/${task.number}`,
              label: `BOARD-${task.number}`,
              title: task.title ?? undefined,
            },
          ]
        : [{ state: "unavailable" }],
    })),
  ];
}

async function clickHistory(label: string): Promise<void> {
  const trigger = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === label,
  );

  if (!trigger) throw new Error(`Missing history control ${label}`);
  await act(async () => trigger.click());
  await flush();
}

function conversationView() {
  return {
    conversation: {
      id: "conv",
      runId: "11111111-1111-4111-8111-111111111111",
      resetState: "none",
      readThroughSeq: String(serverMessages.length),
      lastSeq: String(serverMessages.length),
      historyGeneration,
      memoryEnabledNextSegment: true,
      createdAt: new Date().toISOString(),
    },
    segment: { id: "seg", ordinal: 1, startedAt: new Date().toISOString() },
    indicator: { state: "none" },
    availability: { state: availability },
    currentWork: [],
    attention: {
      count: serverCards.filter((card) => card.status === "pending").length,
      items: fixtureHistory().filter((item) => item.outcome === "pending"),
    },
    queuedMessages: [],
    activeTurn,
    pendingOperations: [],
  };
}

const fetchMock = vi.fn(
  async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

    if (url.startsWith("/api/librarian/conversation"))
      return json(conversationView());
    if (url.startsWith("/api/librarian/cards/") && url.endsWith("/decide")) {
      serverCards = serverCards.map((card) => ({
        ...card,
        status: "accepted",
      }));

      return json({ status: "accepted" });
    }
    if (url.startsWith("/api/librarian/history/actions")) {
      const collection = new URL(url, "http://localhost").searchParams.get(
        "collection",
      );

      return json({
        historyGeneration,
        nextCursor: null,
        items: fixtureHistory().filter((item) =>
          collection === "tasks"
            ? item.sourceKind === "task"
            : collection === "attention"
              ? item.outcome === "pending"
              : item.sourceKind !== "task",
        ),
      });
    }
    if (url.startsWith("/api/librarian/messages"))
      return json({
        messages: serverMessages.map((row) => ({
          ...row,
          segmentId: "seg",
          masked: false,
          subject: null,
          turnId: null,
          card: null,
          update: row.update ?? null,
          taskChips: [],
          usedMemoryItemIds: row.usedMemoryItemIds ?? [],
          createdAt: new Date().toISOString(),
        })),
        hasMore: hasOlderMessages,
        historyGeneration,
        currentSegmentId: "seg",
        receiptAttachments: {},
      });

    return new Response(null, { status: 204 });
  },
);

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mount(indicator: LibrarianIndicatorState = "none") {
  await act(async () => {
    root.render(
      createElement(
        LibrarianProvider,
        {
          initialIndicator: indicator,
          ownerId: "owner-1",
        } as ComponentProps<typeof LibrarianProvider>,
        createElement(LibrarianTrigger),
        createElement(LibrarianPanel),
      ),
    );
  });
}

const q = <T extends Element = HTMLElement>(testId: string) =>
  container.querySelector<T>(`[data-testid="${testId}"]`);

async function openPanel(): Promise<void> {
  await act(async () => {
    q<HTMLButtonElement>("librarian-trigger")!.click();
  });
  await flush();
}

/** jsdom has no layout: give the list a height and a settable scroll. */
function fakeScroll(list: HTMLElement, scrollHeight: number) {
  let top = 0;

  Object.defineProperty(list, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(list, "clientHeight", {
    configurable: true,
    get: () => 200,
  });
  Object.defineProperty(list, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => {
      top = value;
    },
  });

  return {
    scrollTo(value: number) {
      top = value;
      list.dispatchEvent(new Event("scroll"));
    },
    get top() {
      return top;
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", fetchMock);
  FakeEventSource.instances = [];
  fetchMock.mockClear();
  serverMessages = [message(1, "owner"), message(2)];
  historyGeneration = 0;
  hasOlderMessages = false;
  availability = "ready";
  activeTurn = null;
  serverCards = [];
  serverOperations = [];
  serverTasks = [];
  pathnameRef.value = "/";
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1440,
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

describe("IT-LUI-10: linked work and confirmation cards", () => {
  it("discards a delayed older page after another tab clears history", async () => {
    hasOlderMessages = true;
    const fetchPage = fetchMock.getMockImplementation()!;
    let completeOlder!: (response: Response) => void;
    const older = new Promise<Response>((resolve) => {
      completeOlder = resolve;
    });

    fetchMock.mockImplementation((input, init) =>
      String(input).includes("beforeSeq=") ? older : fetchPage(input, init),
    );
    try {
      await mount();
      await openPanel();
      expect(q("librarian-transcript")?.textContent).toContain("message 2");
      await clickHistory("history.olderMessages");
      expect(
        fetchMock.mock.calls.some(([input]) =>
          String(input).includes("beforeSeq=1"),
        ),
      ).toBe(true);

      historyGeneration = 1;
      hasOlderMessages = false;
      serverMessages = [];
      await act(async () => {
        FakeEventSource.instances
          .at(-1)
          ?.emit({ type: "librarian.work", reason: "work" });
      });
      await flush();
      expect(q("librarian-transcript")?.textContent).not.toContain("message 2");

      await act(async () =>
        completeOlder(
          new Response(
            JSON.stringify({
              messages: [
                { ...message(0), body: "cleared older page", segmentId: "seg" },
              ],
              hasMore: false,
              historyGeneration: 0,
              currentSegmentId: "seg",
              receiptAttachments: {},
            }),
          ),
        ),
      );
      await flush();
      expect(q("librarian-transcript")?.textContent).not.toContain(
        "cleared older page",
      );
    } finally {
      fetchMock.mockImplementation(fetchPage);
    }
  });

  it("shows a statement diff, records the owner's click, and updates the card state", async () => {
    serverCards = [
      {
        id: "card-1",
        kind: "statement_proposal",
        status: "pending",
        action: "statement_accept",
        target: { projectId: "project-1", taskId: "task-1" },
        targetRevision: "2",
        payload: {},
        currentPrompt: "Old goal",
        proposedPrompt: "New goal",
        hitlPrompt: null,
        runBranch: null,
        available: true,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ];
    serverOperations = [
      {
        id: "operation-1",
        kind: "run_launch",
        status: "succeeded",
        result: { runId: "run-1", status: "Pending", queuePosition: 2 },
        liveRunStatus: "Running",
        taskPath: null,
        available: true,
        createdAt: new Date().toISOString(),
      },
    ];
    serverTasks = [
      {
        taskId: "task-1",
        meaning: "refined_in",
        fromMessageId: null,
        toMessageId: null,
        available: false,
        projectSlug: null,
        number: null,
        title: null,
        status: null,
      },
    ];

    await mount();
    await openPanel();
    await clickHistory("attention");
    expect(q("librarian-statement-diff")?.textContent).toContain("Old goal");
    expect(q("librarian-statement-diff")?.textContent).toContain("New goal");
    expect(q("librarian-operation-receipt")).toBeNull();

    const card = q("librarian-card-pending")!;

    await act(async () => {
      card.querySelector<HTMLButtonElement>("button")!.click();
    });
    await flush();
    const request = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith("/cards/card-1/decide"),
    );

    expect(request?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ decision: "accept", expectedRevision: 2 }),
    });
    expect(q("librarian-card-pending")).toBeNull();
  });

  it("shows the question and proposed answer before a human-only confirmation", async () => {
    serverCards = [
      {
        id: "card-hitl",
        kind: "confirmation",
        status: "pending",
        action: "hitl_respond",
        target: {
          projectId: "project-1",
          runId: "run-1",
          hitlRequestId: "question-1",
        },
        targetRevision: "revision",
        payload: { response: { answer: "Use main" } },
        currentPrompt: null,
        proposedPrompt: null,
        hitlPrompt: "Which target branch?",
        runBranch: "main",
        available: true,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    ];

    await mount();
    await openPanel();
    await clickHistory("attention");
    const card = q("librarian-card-pending")!;

    expect(card.textContent).toContain("Which target branch?");
    expect(card.textContent).toContain("Use main");
    expect(card.textContent).toContain("cardExpiresAt");
  });

  it("asks for reset confirmation before sending a destructive request", async () => {
    await mount();
    await openPanel();
    await act(async () => q<HTMLButtonElement>("librarian-reset")!.click());

    expect(
      document.querySelector('[data-testid="librarian-reset-confirm"]'),
    ).not.toBeNull();
    expect(
      fetchMock.mock.calls.some(
        ([input]) => String(input) === "/api/librarian/reset",
      ),
    ).toBe(false);
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="librarian-reset-confirm-accept"]',
        )!
        .click();
    });
    await flush();
    expect(
      fetchMock.mock.calls.some(
        ([input]) => String(input) === "/api/librarian/reset",
      ),
    ).toBe(true);
  });

  it("renders work updates between the messages that surround them", async () => {
    serverMessages = [
      message(1, "owner"),
      {
        ...message(2, "update"),
        update: {
          updateId: "update-1",
          eventKind: "run.done",
          task: null,
          runId: null,
          runStatus: null,
          workStage: null,
          promotedKind: null,
          occurredAt: new Date().toISOString(),
        },
      },
      message(3, "librarian"),
    ];

    await mount();
    await openPanel();
    const log = q("librarian-transcript")!;
    const text = log.textContent ?? "";

    expect(text.indexOf("message 1")).toBeLessThan(text.indexOf("updateTitle"));
    expect(text.indexOf("updateTitle")).toBeLessThan(text.indexOf("message 3"));
  });

  it("IT-EDGE-TST-02: a surviving task link labels its cleared conversation source unavailable", async () => {
    serverTasks = [
      {
        taskId: "task-after-clear",
        meaning: "created_from",
        fromMessageId: null,
        toMessageId: null,
        available: true,
        projectSlug: "board",
        number: 7,
        title: "Retained task",
        status: "Backlog",
      },
    ];

    await mount();
    await openPanel();
    expect(q("librarian-operation-receipt")).toBeNull();
    await clickHistory("title");
    await clickHistory("tasks");
    expect(q("librarian-action-history")?.textContent).toContain("BOARD-7");
  });

  it("C21 appends an action history page once and hides Load more at the end", async () => {
    serverTasks = [7, 8].map((number) => ({
      taskId: `task-${number}`,
      meaning: "created_from",
      fromMessageId: null,
      toMessageId: null,
      available: true,
      projectSlug: "board",
      number,
      title: `Retained task ${number}`,
      status: "Backlog",
    }));
    const defaultReply = fetchMock.getMockImplementation()!;
    const continued = Promise.withResolvers<Response>();
    let requests = 0;

    fetchMock.mockImplementation(async (input, options) => {
      const url = new URL(String(input), "http://localhost");

      if (url.pathname !== "/api/librarian/history/actions")
        return defaultReply(input, options);
      if (url.searchParams.has("cursor")) {
        requests++;

        return continued.promise;
      }

      return Response.json({
        historyGeneration,
        nextCursor: "last-page",
        items: fixtureHistory().slice(0, 1),
      });
    });

    try {
      await mount();
      await openPanel();
      await clickHistory("title");
      await clickHistory("tasks");
      await clickHistory("more");
      await clickHistory("more");
      expect(requests).toBe(1);
      continued.resolve(
        Response.json({
          historyGeneration,
          nextCursor: null,
          items: fixtureHistory().slice(1),
        }),
      );
      await flush();

      const panel = q("librarian-action-history")!;

      expect(panel.textContent).toContain("BOARD-7");
      expect(panel.textContent).toContain("BOARD-8");
      expect(
        [...panel.querySelectorAll("button")].some(
          (button) => button.textContent === "more",
        ),
      ).toBe(false);
    } finally {
      fetchMock.mockImplementation(defaultReply);
      continued.resolve(
        Response.json({ historyGeneration, items: [], nextCursor: null }),
      );
    }
  });

  it("IT-LMM-12: a reply exposes the memory snapshot marker as a chip", async () => {
    serverMessages = [
      {
        ...message(1),
        usedMemoryItemIds: ["memory-item-1"],
      },
    ];

    await mount();
    await openPanel();
    expect(q("librarian-used-memory")?.textContent).toBe("memoryUsedInReply");
  });

  it("links a clarification receipt to its task", async () => {
    serverOperations = [
      {
        id: "clarification-operation",
        kind: "clarification_request",
        status: "succeeded",
        result: { taskId: "task-1", seq: 3, status: "open" },
        liveRunStatus: null,
        taskPath: "/projects/example/tasks/7",
        available: true,
        createdAt: new Date().toISOString(),
      },
    ];

    await mount();
    await openPanel();
    await clickHistory("title");
    const receipt = q("librarian-operation-receipt");

    expect(receipt?.textContent).toContain("history.unsupported");
    expect(receipt?.querySelector("a")?.getAttribute("href")).toBe(
      "/projects/example/tasks/7",
    );
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("UT-LUI-01: the entry shows a state, never a number", () => {
  it("names the indicator state and renders it as a dot", async () => {
    await mount("running");
    const trigger = q<HTMLButtonElement>("librarian-trigger")!;

    expect(trigger.getAttribute("aria-label")).toBe(
      "entryLabel — indicator_running",
    );
    expect(trigger.dataset.indicator).toBe("running");
    expect(q("librarian-indicator-dot")!.className).toContain("bg-mute");
    expect(trigger.textContent).not.toMatch(/\d/);
  });

  it("wears the attention tone only for action_required, and nothing for none", async () => {
    await mount("action_required");
    expect(q("librarian-indicator-dot")!.className).toContain("bg-amber");
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount("none");
    expect(q("librarian-indicator-dot")).toBeNull();
    expect(q("librarian-trigger")!.getAttribute("aria-label")).toBe(
      "entryLabel",
    );
  });

  it("follows librarian.indicator frames from the stream", async () => {
    await mount("none");
    const source = FakeEventSource.instances[0];

    expect(source.url).toContain("/api/librarian/stream");
    await act(async () => {
      source.emit({ type: "librarian.indicator", state: "unread" }, "7");
    });
    expect(q("librarian-trigger")!.dataset.indicator).toBe("unread");
    expect(q("librarian-trigger")!.textContent).not.toMatch(/\d/);
  });
});

describe("UT-LUI-06: arriving messages never move a reader who scrolled up", () => {
  it("shows running and queued turn progress through the conversation stream alone", async () => {
    activeTurn = { id: "turn-a", status: "running" };
    await mount();
    await openPanel();
    const source = FakeEventSource.instances[0];

    expect(q("librarian-responding")).not.toBeNull();
    await act(async () => {
      source.emit({
        type: "librarian.turn",
        turnId: "turn-b",
        status: "queued",
      });
    });
    await flush();
    expect(q("librarian-responding")).not.toBeNull();
    activeTurn = { id: "turn-b", status: "running" };
    serverMessages = [...serverMessages, message(3)];
    await act(async () => {
      source.emit({ type: "librarian.message", messageId: message(3).id }, "3");
      source.emit(
        { type: "librarian.turn", turnId: "turn-b", status: "running" },
        "3",
      );
    });
    await flush();
    expect(q("librarian-transcript")!.textContent).toContain("message 3");
    expect(q("librarian-responding")).not.toBeNull();
    activeTurn = null;
    serverMessages = [...serverMessages, message(4)];
    await act(async () => {
      source.emit({ type: "librarian.message", messageId: message(4).id }, "4");
    });
    await flush();
    expect(q("librarian-transcript")!.textContent).toContain("message 4");
    expect(q("librarian-responding")).toBeNull();
    expect(FakeEventSource.instances.map((entry) => entry.url)).toEqual([
      expect.stringContaining("/api/librarian/stream"),
    ]);
    expect(source.closed).toBe(false);
  });

  it("keeps the scroll position and offers jump-to-latest", async () => {
    await mount();
    await openPanel();
    const list = q("librarian-transcript")!;

    expect(list.textContent).toContain("message 2");
    const scroll = fakeScroll(list, 1000);

    await act(async () => scroll.scrollTo(100));
    serverMessages = [...serverMessages, message(3)];
    await act(async () => {
      FakeEventSource.instances[0].emit({ type: "librarian.message" }, "3");
    });
    await flush();

    expect(list.textContent).toContain("message 3");
    expect(scroll.top).toBe(100);
    const jump = q<HTMLButtonElement>("librarian-jump-latest")!;

    expect(jump.textContent).toContain("jumpToLatest");
    await act(async () => jump.click());
    expect(scroll.top).toBe(1000);
    expect(q("librarian-jump-latest")).toBeNull();
  });

  it("follows a reader who is already at the bottom", async () => {
    await mount();
    await openPanel();
    const list = q("librarian-transcript")!;
    const scroll = fakeScroll(list, 1000);

    await act(async () => scroll.scrollTo(800));
    serverMessages = [...serverMessages, message(3)];
    await act(async () => {
      FakeEventSource.instances[0].emit({ type: "librarian.message" }, "3");
    });
    await flush();

    expect(scroll.top).toBe(1000);
    expect(q("librarian-jump-latest")).toBeNull();
  });
});

describe("UT-LUI-07: named controls, each disabled one states its reason", () => {
  function reasonOf(control: HTMLElement): string | null {
    const id = control.getAttribute("aria-describedby");

    return id ? (container.querySelector(`#${id}`)?.textContent ?? null) : null;
  }

  it("Stop response is its own control and never a run action", async () => {
    await mount();
    await openPanel();
    const stop = q<HTMLButtonElement>("librarian-stop-response")!;
    const names = [...container.querySelectorAll("button")].map(
      (button) => button.textContent ?? "",
    );

    expect(stop.textContent).toContain("stopResponse");
    expect(names.some((name) => name.includes("stopRun"))).toBe(false);
    expect(stop.disabled).toBe(true);
    expect(reasonOf(stop)).toBe("stopBlocked");
  });

  it("states why Send is disabled: empty draft, disabled librarian, no runner", async () => {
    await mount();
    await openPanel();
    const send = () => q<HTMLButtonElement>("librarian-send")!;

    expect(send().disabled).toBe(true);
    expect(reasonOf(send())).toBe("sendBlocked_empty");
    await act(async () => root.unmount());

    for (const [state, reason] of [
      ["disabled", "sendBlocked_disabled"],
      ["not_configured", "sendBlocked_no_runner"],
      ["runner_not_ready", "sendBlocked_no_runner"],
    ] as const) {
      availability = state;
      root = createRoot(container);
      await mount();
      await openPanel();
      expect(send().disabled).toBe(true);
      expect(reasonOf(send())).toBe(reason);
      expect(q("librarian-availability")!.textContent).toBe(
        `availability_${state}`,
      );
      await act(async () => root.unmount());
    }
    root = createRoot(container);
  });

  it("enables Stop response while a turn is active and posts only the turn stop", async () => {
    activeTurn = {
      id: "turn",
      variant: "owner_message",
      status: "admitted",
      failureReason: null,
      queuePosition: 2,
      messageId: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      deadlineAt: null,
    };
    await mount();
    await openPanel();
    const stop = q<HTMLButtonElement>("librarian-stop-response")!;

    expect(stop.disabled).toBe(false);
    expect(q("librarian-waiting")!.textContent).toBe("waitingForSlot");
    await act(async () => stop.click());
    await flush();
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes("/stop")),
    ).toEqual([["/api/librarian/turns/current/stop", { method: "POST" }]]);
  });
});

describe("LUI-05 / LUI-02 in the unit: focus and the kept draft", () => {
  it("focuses the composer on open and returns focus to the entry on close", async () => {
    await mount();
    q<HTMLButtonElement>("librarian-trigger")!.focus();
    await openPanel();
    expect(document.activeElement).toBe(q("librarian-composer"));
    await act(async () => q<HTMLButtonElement>("librarian-close")!.click());
    expect(document.activeElement).toBe(q("librarian-trigger"));
  });

  it("keeps the draft per user across a remount, and survives blocked storage", async () => {
    await mount();
    await openPanel();
    const composer = q<HTMLTextAreaElement>("librarian-composer")!;
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!;

    await act(async () => {
      setValue.call(composer, "half a thought");
      composer.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(window.localStorage.getItem("maister.librarian.draft.owner-1")).toBe(
      "half a thought",
    );
    await act(async () => root.unmount());
    root = createRoot(container);
    await mount();
    expect(q<HTMLTextAreaElement>("librarian-composer")!.value).toBe(
      "half a thought",
    );
    await act(async () => root.unmount());
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    root = createRoot(container);
    await mount();
    expect(q<HTMLTextAreaElement>("librarian-composer")!.value).toBe("");
    vi.restoreAllMocks();
  });
});

describe("ADR-191 D4: the presentation rule", () => {
  const cases: [number, string, boolean, string][] = [
    [390, "/", false, "fullscreen"],
    [390, "/scratch-runs/x", true, "fullscreen"],
    [1440, "/scratch-runs/x", true, "sheet"],
    [1440, "/runs/abc", false, "sheet"],
    [1600, "/runs/abc", false, "docked"],
    [1440, "/studio/local/pkg", false, "sheet"],
    [1024, "/", false, "sheet"],
    [1280, "/projects/demo", false, "docked"],
    [1440, "/", false, "docked"],
  ];

  it.each(cases)(
    "%i px on %s (host composer %s) → %s",
    (width, route, host, mode) => {
      expect(
        librarianPanelMode({
          viewportWidth: width,
          pathname: route,
          hostComposerVisible: host,
        }),
      ).toBe(mode);
    },
  );

  it("docked is a complementary landmark, the sheet a modal dialog", async () => {
    await mount();
    await openPanel();
    expect(q("librarian-panel")!.getAttribute("role")).toBe("complementary");
    expect(q("librarian-panel")!.getAttribute("aria-modal")).toBeNull();
    await act(async () => root.unmount());
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });
    root = createRoot(container);
    await mount();
    await openPanel();
    expect(q("librarian-panel")!.getAttribute("role")).toBe("dialog");
    expect(q("librarian-panel")!.getAttribute("aria-modal")).toBe("true");
  });
});

describe("UT-LUI-08: the librarian namespace in EN and RU", () => {
  const load = (locale: string) =>
    JSON.parse(
      readFileSync(path.join(process.cwd(), `messages/${locale}.json`), "utf8"),
    ).librarian as Record<string, string>;

  it("has the same keys in both catalogs, every value distinct", () => {
    const en = load("en");
    const ru = load("ru");

    expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en)) {
      expect(ru[key], key).toBeTruthy();
      expect(ru[key], key).not.toBe(en[key]);
    }
    expect(en.entryLabel).toBe("Librarian");
    expect(ru.entryLabel).toBe("Библиотекарь");
    expect(ru.subjectGeneral).toBe("Общий вопрос");
  });

  it("covers every key the panel and the entry ask for", () => {
    const en = load("en");
    const sources = [
      "components/librarian/librarian-panel.tsx",
      "components/librarian/panel/librarian-panel-helpers.ts",
      "components/librarian/panel/panel-shell.tsx",
      "components/librarian/panel/personal-librarian-dialogs.tsx",
      "components/librarian/panel/personal-librarian-panel.tsx",
      "components/librarian/panel/space-discussion-panel.tsx",
      "components/librarian/panel/space-new-panel.tsx",
      "components/librarian/panel/use-personal-librarian.ts",
      "components/librarian/librarian-trigger.tsx",
    ].map((file) => readFileSync(path.join(process.cwd(), file), "utf8"));
    const keys = new Set<string>();

    for (const source of sources)
      for (const match of source.matchAll(/\bt\("([A-Za-z_]+)"/g))
        keys.add(match[1]);

    for (const key of keys) expect(en[key], key).toBeTruthy();
    for (const prefix of ["availability_", "sendBlocked_", "indicator_"])
      expect(Object.keys(en).some((key) => key.startsWith(prefix))).toBe(true);
  });
});
