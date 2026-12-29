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
  useTranslations: () => (key: string) => key,
}));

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

async function render(): Promise<void> {
  await act(async () => {
    root.render(
      createElement(AgentWork, {
        base,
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

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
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
