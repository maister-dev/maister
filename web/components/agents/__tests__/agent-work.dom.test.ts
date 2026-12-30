// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type { ProjectAgentWorkPage } from "@/lib/agents/work-history-contract";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AgentWork } from "@/components/agents/agent-work";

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

it("carries only explicitly selected task and Run pairs across work pages and discards them on an authority wake", async () => {
  const moment = new Date(Date.now() - 600_000).toISOString();
  const attempt = {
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
    corrections: [],
    evidence: [],
    canDiscuss: true,
  };
  const empty = { items: [], nextCursor: null, limitation: null };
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

    read.mockResolvedValueOnce(
      Response.json({
        task,
        assignments: empty,
        closures: empty,
        attempts: { ...empty, items: [{ ...attempt, runId: id + "-attempt" }] },
      }),
    );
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
  attention.pageTick++;
  await render({ canStart: true });
  expect(document.body.textContent).not.toContain("task-attempt");
  expect(
    document.querySelector('[data-testid="comparison-selection"]'),
  ).toBeNull();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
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

it("conceals prior work on invalidation while the authority check is still pending", async () => {
  const deferred = Promise.withResolvers<Response>();

  expect(document.body.textContent).toContain("Visible task");
  read.mockReturnValueOnce(deferred.promise);
  attention.pageTick++;
  await render();
  expect(document.body.textContent).not.toContain("Visible task");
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
