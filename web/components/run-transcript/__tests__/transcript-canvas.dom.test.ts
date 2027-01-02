// @vitest-environment jsdom

import type { TranscriptMessage } from "../transcript-view";
import type { ComponentProps } from "react";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { TranscriptCanvas } from "../transcript-canvas";

import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

const labels = {
  thinking: "Thinking",
  rawEvent: "Raw event",
  input: "Input",
  result: "Result",
  copied: "Copied",
  copy: "Copy",
  toolCount: (name: string, count: number) => `${name} ×${count}`,
};
const instruction =
  "When the task or agent instructions require a packaged skill, read its SKILL.md using the workspace-relative path below. Use this copy for the packaged instructions and resolve its companion files relative to SKILL.md.";
const userText = `Check this change.\n## Packaged skills\n${instruction}\n- lint: \`workspace/lint/SKILL.md\`\nKeep the diff small.`;

function row(
  id: string,
  role: TranscriptMessage["role"],
  content: string,
): TranscriptMessage {
  return { id, role, content, createdAt: "" };
}
function tool(
  id: string,
  name: string,
  status: "completed" | "failed",
): TranscriptMessage {
  return row(
    id,
    "tool",
    JSON.stringify({
      v: 1,
      kind: "tool",
      toolKind: "other",
      name,
      arg: "target",
      status,
      rawInput: "inputs",
      result: "result",
    }),
  );
}
const artifact = "?artifact=8bac37de-e041-49de-a6bd-756d2a40d5d3";
const messages: TranscriptMessage[] = [
  row("user", "user", userText),
  tool("scan", "Search records", "completed"),
  row(
    "thought",
    "system",
    JSON.stringify({ v: 1, kind: "thought", text: "Inspecting fields" }),
  ),
  row("legacy", "system", '{"jsonrpc":"2.0","id":42}'),
  tool("error", "Build project", "failed"),
  row(
    "ask",
    "system",
    JSON.stringify({ v: 1, kind: "permission", prompt: "Approve changes?" }),
  ),
  {
    ...row("question", "system", "structured-ask:scope"),
    structuredAsk: {
      id: "scope",
      prompt: "Which files should I review?",
      closed: false,
      pendingDelivery: false,
      schema: {
        kind: "structured_ask",
        version: 1,
        sections: [
          {
            title: "Scope",
            questions: [
              { id: "files", label: "Files", type: "text", required: true },
            ],
          },
        ],
      },
    },
  },
  row(
    "answer",
    "assistant",
    `Here is the **result**. [Review report](${artifact})`,
  ),
];
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  window.history.replaceState({ kept: true }, "", "/run?wb=timeline#read");
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
async function render(
  locale: "en" | "ru" = "en",
  rows = messages,
  structuredAskActor?: ComponentProps<typeof TranscriptCanvas>["structuredAskActor"],
): Promise<void> {
  await act(async () =>
    root.render(
      createElement(NextIntlClientProvider, {
        locale,
        messages: locale === "en" ? en : ru,
        timeZone: "UTC",
        // eslint-disable-next-line react-jsx/no-children-prop -- Non-JSX renderer.
        children: createElement(TranscriptCanvas, {
          labels,
          messages: rows,
          structuredAskActor,
        }),
      }),
    ),
  );
}
function button(label: string): HTMLButtonElement {
  const item = Array.from(host.querySelectorAll("button")).find((element) =>
    element.textContent?.includes(label),
  );

  if (!item) throw new Error(`Button not found: ${label}`);

  return item;
}

it("switches the whole transcript including new rows, retaining actionable content and grouped anchors", async () => {
  await render();
  expect(button("Detailed").getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain("workspace/lint/SKILL.md");
  await act(async () => button("Compact").click());
  expect(button("Compact").getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelectorAll("button[aria-pressed]")).toHaveLength(2);
  expect(host.textContent).not.toContain("Search records");
  expect(host.textContent).not.toContain("Thinking");
  expect(host.textContent).not.toContain("Raw event");
  expect(host.textContent).not.toContain("workspace/lint/SKILL.md");
  expect(host.textContent).toContain("Keep the diff small.");
  expect(host.textContent).toContain("Build project");
  expect(host.textContent).toContain("Approve changes?");
  expect(host.textContent).toContain("Which files should I review?");
  const answer = host.querySelector('[data-transcript-message-id="answer"]');

  expect(answer?.querySelector("strong")?.textContent).toBe("result");
  expect(answer?.querySelector("a")?.getAttribute("href")).toBe(artifact);
  expect(host.querySelectorAll("[data-transcript-message-id]")).toHaveLength(
    messages.length,
  );
  await act(async () => button("Agent activity · 3").click());
  expect(host.textContent).toContain("Search records");
  expect(host.textContent).toContain("Thinking");
  expect(host.querySelectorAll("[data-transcript-message-id]")).toHaveLength(
    messages.length,
  );
  await render("en", [...messages, tool("next", "New search", "completed")]);
  expect(host.textContent).not.toContain("New search");
  await act(async () => button("Detailed").click());
  expect(host.textContent).toContain("New search");
  expect(host.textContent).toContain("workspace/lint/SKILL.md");
  expect(window.history.state.kept).toBe(true);
  expect(window.location.search).toContain("wb=timeline");
  expect(window.location.hash).toBe("#read");
});

it("shows only feasible assigned continuations without enabling a read-only transcript viewer to respond", async () => {
  const question = messages.find((message) => message.structuredAsk);

  if (!question?.structuredAsk) throw new Error("Missing structured ask fixture");
  await render(
    "en",
    [
      {
        ...question,
        structuredAsk: {
          ...question.structuredAsk,
          assignedDisposition: {
            requestedDisposition: "human_choice",
            feasibleDispositions: ["new_attempt", "record_only"],
            blockerReason: "writable_adapter_resume_unsupported",
          },
        },
      },
    ],
    { userId: "viewer", runId: "run", canAct: false, refresh: vi.fn() },
  );
  const picker = host.querySelector<HTMLElement>(
    '[data-testid="assigned-question-disposition-picker"]',
  );

  const group = picker?.querySelector('[role="radiogroup"]');

  expect(group?.getAttribute("aria-disabled")).toBe("true");
  expect(
    Array.from(
      host.querySelectorAll<HTMLElement>("[data-disposition]"),
      (element) => element.dataset.disposition,
    ),
  ).toEqual(["new_attempt", "record_only"]);
  expect(picker?.querySelectorAll("input:disabled")).toHaveLength(2);
  expect(host.querySelector('button[type="submit"]')).toBeNull();
});

it("restores the selected mode and responds to browser history in Russian", async () => {
  window.history.replaceState({}, "", "/run?transcriptView=compact");
  await render("ru");
  expect(button("Кратко").getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain("Действия агента · 3");
  await act(async () => {
    window.history.replaceState({}, "", "/run?transcriptView=detailed");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  expect(button("Подробно").getAttribute("aria-pressed")).toBe("true");
  expect(host.textContent).toContain("Search records");
});

it("keeps an inspected activity open across a page boundary and exposes a live failure in order", async () => {
  const firstPage = [tool("second", "Second call", "completed"), ...messages];

  window.history.replaceState({}, "", "/run?transcriptView=compact");
  await render("en", firstPage);
  await act(async () => button("Agent activity · 1").click());
  await act(async () => button("Second call").click());
  const first = tool("first", "Earlier call", "completed");

  await render("en", [first, ...firstPage]);
  expect(button("Agent activity · 2").getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(button("Second call").getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector("pre")?.textContent).toBe("inputs");
  await render("en", [
    first,
    tool("second", "Second call", "failed"),
    ...messages,
  ]);
  expect(button("Second call").textContent).toContain("Failed");
  expect(button("Second call").getAttribute("aria-expanded")).toBe("true");
  const anchors = Array.from(
    host.querySelectorAll<HTMLElement>("[data-transcript-message-id]"),
  );

  expect(anchors.map((anchor) => anchor.dataset.transcriptMessageId)).toEqual([
    "first",
    "second",
    ...messages.map((message) => message.id),
  ]);
});
