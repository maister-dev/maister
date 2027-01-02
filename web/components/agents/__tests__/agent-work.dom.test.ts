// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type { ProjectAgentWorkPage } from "@/lib/agents/work-history-contract";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AgentWork } from "@/components/agents/agent-work";
import { useAgentWorkVisit } from "@/components/agents/agent-work-visit";

const attention = vi.hoisted(() => ({ pageTick: 0 }));

vi.mock("@/components/attention/attention-stream-provider", () => ({
  useSharedAttentionStream: () => attention,
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, params?: { run?: string }) =>
    params?.run ? key + " " + params.run : key,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const base = "/projects/project/agents/fixture%3Adeveloper";
const page: ProjectAgentWorkPage = {
  items: [
    {
      taskId: "task",
      taskNumber: 42,
      title: "Visible task",
      status: "Done",
      roles: ["primary"],
      outcomes: ["completed"],
      deliveries: ["report"],
      lastActivityAt: null,
      estimated: false,
      attribution: "proven",
      latestPrimaryRunId: "primary",
      resolvingRunId: "primary",
      canInspect: true,
    },
  ],
  nextCursor: "next",
  limitation: null,
};
let root: Root;
const read = vi.fn<typeof fetch>();

async function render(options: { canStart?: boolean } = {}): Promise<void> {
  await act(async () => {
    root.render(
      createElement(AgentWork, {
        base,
        ...options,
        slug: "project",
        viewerId: "member",
        projectId: "project",
        taskKey: "MAI",
        initial: {
          query: "Visible",
          cursor: { present: false, malformed: false },
        },
      }),
    );
  });
}

beforeEach(async () => {
  attention.pageTick = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    read.mockReset().mockImplementation(async () => Response.json(page)),
  );
  // Existing agent links also use the literal namespace separator.
  window.history.replaceState({}, "", decodeURIComponent(base));
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await render();
});

function detail(task: ProjectAgentWorkPage["items"][number]) {
  const moment = new Date(Date.now() - 600_000).toISOString();
  const attempt = {
    runId: task.taskId + "-attempt",
    role: "primary",
    status: "Done",
    primaryAttemptNumber: 1,
    launchedAt: moment,
    endedAt: moment,
    estimated: false,
    outcomes: ["completed"],
    delivery: "report",
    branch: null,
    resultRevision: 1,
    resultValidity: "valid",
    samePullRequest: {
      prNumber: 5, predecessorRunId: "prior", predecessorAttemptNumber: 1,
      predecessorGeneration: 1, priorHead: "before", head: "after",
    },
    corrections: [],
    evidence: [],
    canDiscuss: true,
  };
  const empty = { items: [], nextCursor: null, limitation: null };

  return {
    task,
    assignments: empty,
    closures: empty,
    attempts: { ...empty, items: [attempt] },
  };
}

it("carries only explicitly selected task and Run pairs across work pages and discards them on an authority wake", async () => {
  const click = async (id: string) => {
    const node = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

    expect(node, id).toBeTruthy();
    await act(async () => (node!.querySelector("input") ?? node!).click());
  };

  async function choose(id: string) {
    const task = {
      ...page.items[0],
      taskId: id,
      taskNumber: id === "task" ? 42 : 43,
    };

    read.mockResolvedValueOnce(Response.json(detail(task)));
    await click("agent-work-expand");
    await click("comparison-pick");
  }
  await render({ canStart: true });
  await click("comparison-start");
  await choose("task");
  read.mockResolvedValueOnce(
    Response.json({
      ...page,
      items: [{ ...page.items[0], taskId: "other", taskNumber: 43 }],
      nextCursor: null,
    }),
  );
  const next = [...document.querySelectorAll("button")].find(
    (node) => node.textContent === "nextPage",
  );

  expect(next).toBeTruthy();
  await act(async () => next!.click());
  await choose("other");
  expect(
    document.querySelector('[data-testid="conversation-entry-comparison"]'),
  ).toBeNull();
  await click("comparison-confirm");
  await click("conversation-entry-comparison");
  const composer = document.querySelector(
    '[data-testid="conversation-composer"]',
  );

  expect(composer?.textContent).toContain("task-attempt");
  expect(composer?.textContent).toContain("other-attempt");
  expect(JSON.stringify(history.state)).not.toContain("other-attempt");
  expect(window.location.href).not.toContain("other-attempt");

  // A routine refresh must keep the same open modal and draft.
  const pendingRefresh = Promise.withResolvers<Response>();

  const field = composer!.querySelector("textarea")!;

  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )!.set!.call(field, "Investigate these attempts");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  read.mockImplementation(async (url) =>
    String(url).endsWith("/search")
      ? pendingRefresh.promise
      : Response.json(
          detail({ ...page.items[0], taskId: "other", taskNumber: 43 }),
        ),
  );
  attention.pageTick++;
  await render({ canStart: true });
  expect(document.querySelector('[data-testid="conversation-composer"]')).toBe(
    composer,
  );
  await act(async () => pendingRefresh.resolve(Response.json(page)));
  expect(
    document.querySelector('[data-testid="conversation-composer"] textarea'),
  ).toBe(field);
  expect(field.value).toBe("Investigate these attempts");
  expect(
    document.querySelector('[data-testid="comparison-selection"]'),
  ).not.toBeNull();
  expect(document.body.textContent).toContain("task-attempt");

  // Revocation (404) clears the comparison selection immediately.
  read.mockResolvedValueOnce(new Response(null, { status: 404 }));
  attention.pageTick++;
  await render({ canStart: true });
  expect(document.body.textContent).not.toContain("task-attempt");
  expect(
    document.querySelector('[data-testid="comparison-selection"]'),
  ).toBeNull();
});

it("cascades AgentWorkDetail 404 revocation to AgentWork and hides null human assignee", async () => {
  await render({ canStart: true });
  const detailWithoutHuman = {
    ...detail(page.items[0]),
    currentAgentId: "fixture:developer",
    humanAssigneeId: null,
  };

  read.mockResolvedValueOnce(Response.json(detailWithoutHuman));
  const expandBtn = document.querySelector<HTMLButtonElement>(
    '[data-testid="agent-work-expand"]',
  )!;

  await act(async () => expandBtn.click());
  expect(document.body.textContent).toContain("currentAgent");
  expect(document.body.textContent).not.toContain("humanAssignee");

  // Now detail read returns 404 on refresh -> whole Work view revokes and forgets state.
  read.mockImplementation(async (url) =>
    String(url).endsWith("/search")
      ? Response.json(page)
      : new Response(null, { status: 404 }),
  );
  attention.pageTick++;
  await render({ canStart: true });
  expect(document.body.textContent).toContain("permissionChanged");
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("restores the comparison opener on Back after all task rows were collapsed", async () => {
  const saved = window.history.state;
  const scroll = vi.fn();

  vi.stubGlobal("scrollTo", scroll);
  window.history.replaceState(
    {
      ...saved,
      maisterAgentWork: {
        ...saved.maisterAgentWork,
        back: { focus: "work-comparison-start", scroll: 125 },
      },
    },
    "",
  );
  await act(async () => {
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await render({ canStart: true });
  expect(document.activeElement).toBe(
    document.querySelector('[data-testid="comparison-start"]'),
  );
  expect(scroll).toHaveBeenCalledWith(0, 125);
});

it("keeps the returned attempt focused across authority checks unless the user moves focus", async () => {
  const nextFrame = () =>
    act(
      async () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
  const focus = "work-attempt-task-attempt-predecessor";
  const saved = history.state.maisterAgentWork;
  const selection = {
    ...saved.selection,
    expanded: { taskId: "task", cursors: {} },
  };
  const scroll = vi.fn();
  const list = {
    ...page,
    items: [
      { ...page.items[0], taskId: "preceding", taskNumber: 43 },
      page.items[0],
    ],
  };

  vi.stubGlobal("scrollTo", scroll);
  // The browser clamps scroll as soon as the rows above the attempt disappear.
  vi.stubGlobal("scrollY", 1126);
  Object.defineProperty(window, "scrollY", {
    configurable: true,
    get: () =>
      document.querySelectorAll('[data-testid="agent-work-row"]').length === 2
        ? 1126
        : 448,
  });
  read.mockImplementation(async (url) =>
    Response.json(
      String(url).endsWith("/search") ? list : detail(page.items[0]),
    ),
  );
  attention.pageTick++;
  await render();
  window.history.replaceState(
    { maisterAgentWork: { ...saved, selection, back: { focus, scroll: 125 } } },
    "",
  );
  await act(async () => {
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await nextFrame();
  expect(document.activeElement?.id).toBe(focus);
  expect(document.activeElement?.closest("details")?.open).toBe(true);
  for (const moveFocus of [false, true]) {
    const response = Promise.withResolvers<Response>();
    const query = document.querySelector<HTMLInputElement>(
      'input[name="query"]',
    )!;

    const attempt = document.getElementById(focus);
    read.mockImplementation(async (url) =>
      String(url).endsWith("/search")
        ? response.promise
        : Response.json(detail(page.items[0])),
    );
    attention.pageTick++;
    await render();
    expect(document.getElementById(focus)).toBe(attempt);
    if (moveFocus) act(() => query.focus());
    await act(async () => response.resolve(Response.json(list)));
    await nextFrame();
    expect(document.activeElement).toBe(
      moveFocus ? query : document.getElementById(focus),
    );
  }
  expect(scroll).toHaveBeenCalledTimes(1);
  expect(scroll).toHaveBeenLastCalledWith(0, 125);
});

it("shows the last authorized page only until revalidation refuses access", async () => {
  const deferred = Promise.withResolvers<Response>();

  expect(document.body.textContent).toContain("Visible task");
  read.mockReturnValueOnce(deferred.promise);
  attention.pageTick++;
  await render();
  expect(document.body.textContent).toContain("Visible task");
  await act(async () => deferred.resolve(new Response(null, { status: 404 })));
  expect(document.body.textContent).toContain("permissionChanged");
  expect(document.querySelector("form")).toBeNull();
  expect(JSON.stringify(history.state)).not.toContain("Visible");
});

it("does not write the previous agent's search into a different Back destination", () => {
  window.history.replaceState(
    { retained: "other" },
    "",
    "/projects/project/agents/other",
  );
  act(() => window.dispatchEvent(new PopStateEvent("popstate")));
  expect(history.state).toEqual({ retained: "other" });
});

it.each([
  { key: "original", viewer: "member", restored: true },
  { key: "duplicate", viewer: "member", restored: false },
  { key: "original", viewer: "other", restored: false },
])(
  "recovers the exact Work visit after shell replacement only for the same history entry and viewer ($key, $viewer)",
  async ({ key, viewer, restored }) => {
    const currentEntry = { key: "original" };
    const scope = JSON.stringify([base, "project", viewer]);
    const selection = {
      filters: { query: "Restricted search", role: "previously_assigned" },
      cursor: "signed-for-search",
      expanded: { taskId: "task", cursors: {} },
    };
    const origin =
      base + "?tab=work&role=previously_assigned&workCursor=signed-for-search";

    function Departure() {
      const { beforeLeaving } = useAgentWorkVisit(base, scope, {
        cursor: { present: false, malformed: false },
      });

      return createElement("button", {
        onClick: () => beforeLeaving("work-attempt-task-attempt"),
      });
    }

    vi.stubGlobal("navigation", { currentEntry });
    history.replaceState(
      { maisterAgentWork: { scope, selection } },
      "",
      origin,
    );
    await act(async () => root.render(createElement(Departure)));
    act(() => document.querySelector("button")!.click());
    await act(async () => root.render(null));
    // A route refresh replaced application metadata before the Work view remounted.
    currentEntry.key = key;
    history.replaceState({ otherState: true }, "", origin);
    read.mockResolvedValueOnce(Response.json({ ...page, items: [] }));
    await render();
    const request = JSON.parse(String(read.mock.calls.at(-1)?.[1]?.body));

    expect(request).toEqual(
      restored
        ? { ...selection.filters, cursor: selection.cursor }
        : { query: "Visible" },
    );
    expect(history.state.otherState).toBe(true);
    expect(window.location.href).not.toContain("Restricted");
    if (restored)
      expect(history.state.maisterAgentWork).toMatchObject({
        scope,
        selection,
        back: { focus: "work-attempt-task-attempt" },
      });
    else expect(JSON.stringify(history.state)).not.toContain("Restricted");
  },
);

it("pages using only submitted filters and removes the discarded draft", async () => {
  const input = document.querySelector<HTMLInputElement>(
    'input[name="query"]',
  )!;
  const older = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "nextPage",
  )!;

  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, "Unsubmitted");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(input.value).toBe("Unsubmitted");
  await act(async () => older.click());
  expect(JSON.parse(String(read.mock.calls.at(-1)?.[1]?.body))).toEqual({
    query: "Visible",
    cursor: "next",
  });
  expect(
    document.querySelector<HTMLInputElement>('input[name="query"]')!.value,
  ).toBe("Visible");
});

it("submits private title and public responsibility through an app-router-visible history push, including pagination", async () => {
  history.replaceState(
    {
      ...history.state,
      __NA: true,
      __PRIVATE_NEXTJS_INTERNALS_TREE: {},
      viewerState: "retained",
    },
    "",
    base + "?tab=work",
  );
  const push = vi.spyOn(history, "pushState");
  const form = document.querySelector("form")!;
  const trigger = form.querySelector<HTMLButtonElement>(
    '[aria-haspopup="listbox"]',
  )!;
  await act(async () => trigger.click());
  const option = document.querySelector<HTMLElement>(
    '[role="option"][data-key="v:previously_assigned"]',
  )!;
  await act(async () => option.click());
  await act(async () => form.requestSubmit());
  const filters = { query: "Visible", role: "previously_assigned" };
  expect(JSON.parse(String(read.mock.calls.at(-1)?.[1]?.body))).toEqual(
    filters,
  );
  expect(location.search).toBe("?tab=work&role=previously_assigned");
  const older = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "nextPage",
  )!;
  await act(async () => older.click());
  expect(location.search).toBe(
    "?tab=work&role=previously_assigned&workCursor=next",
  );
  expect(push).toHaveBeenCalledTimes(2);
  for (const [payload] of push.mock.calls) {
    // Next treats a caller-supplied router marker as an internal write and skips updating its URL.
    expect(payload).not.toHaveProperty("__NA");
    expect(payload).toMatchObject({
      viewerState: "retained",
      maisterAgentWork: { selection: { filters } },
    });
  }
  await act(async () => root.render(null));
  await render();
  expect(JSON.parse(String(read.mock.calls.at(-1)?.[1]?.body))).toEqual({
    ...filters,
    cursor: "next",
  });
});
