// @vitest-environment jsdom

import type { Root } from "react-dom/client";
import type { TranscriptMessage } from "../transcript-view";

import { act, createElement, useInsertionEffect } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

import { TranscriptView } from "../transcript-view";
import { replaceTranscriptUrl, useTranscriptRefresh } from "../transcript-url";
import { writeDisclosure } from "../use-user-message-expansion";

const labels = {
  thinking: "Thinking",
  rawEvent: "Raw",
  input: "Input",
  result: "Result",
  copy: "Copy",
  copied: "Copied",
  toolCount: (name: string, count: number) => `${name} ${count}`,
};
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.history.replaceState({ retained: true }, "", "/run?tab=trace#anchor");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function render(
  messages: TranscriptMessage[],
  locale = "en",
): Promise<void> {
  await act(async () =>
    root.render(
      createElement(NextIntlClientProvider, {
        locale,
        messages: locale === "en" ? en : ru,
        timeZone: "UTC",
        // eslint-disable-next-line react-jsx/no-children-prop -- Non-JSX renderer.
        children: createElement(TranscriptView, { messages, labels }),
      }),
    ),
  );
}
function message(id = "a", bounded = false): TranscriptMessage {
  return {
    id,
    role: "user",
    content: "Retained prompt ".repeat(200),
    createdAt: "",
    ...(bounded
      ? { preview: { originalBytes: 900_000, fullContentHref: "/full" } }
      : {}),
  };
}
async function click(element: Element): Promise<void> {
  await act(async () => (element as HTMLElement).click());
}

it("copies exact short user text and assistant Markdown after a clipboard refusal", async () => {
  const userText = "  First line\r\nsecond line  ";
  const assistantText = "Use **bold** or `code`.";
  const write = vi.fn().mockResolvedValue(undefined);

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: write },
  });
  await render([
    { id: "user", role: "user", content: userText, createdAt: "" },
    { id: "reply", role: "assistant", content: assistantText, createdAt: "" },
  ]);
  const buttons = host.querySelectorAll('button[aria-label="Copy"]');

  expect(buttons).toHaveLength(2);
  await click(buttons[0]);
  expect(write).toHaveBeenLastCalledWith(userText);
  write.mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
  await click(buttons[1]);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not copy",
  );
  await click(buttons[1]);
  expect(write).toHaveBeenCalledTimes(3);
  expect(write).toHaveBeenLastCalledWith(assistantText);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("copies the complete displayed Markdown from a bounded assistant reply on demand", async () => {
  const markdown = "**Answer**\n\nWith the complete explanation.";
  const stored = markdown + '\n```maister-flow-assistant-action\n{"v":1}\n```';
  const fetcher = vi.fn().mockResolvedValue(new Response(stored));
  const write = vi.fn().mockResolvedValue(undefined);

  vi.stubGlobal("fetch", fetcher);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: write },
  });
  await render([
    {
      id: "reply",
      role: "assistant",
      content: "**Answer**",
      createdAt: "",
      preview: { originalBytes: stored.length, fullContentHref: "/full" },
    },
  ]);
  expect(fetcher).not.toHaveBeenCalled();
  await click(host.querySelector("article button")!);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith(markdown);
});

it("submits bounded text to the clipboard in the click, before the full message arrives", async () => {
  const response = Promise.withResolvers<Response>();
  const original = "**Full answer** with a second line.\n";

  class TestClipboardItem {
    constructor(readonly data: Record<string, Promise<Blob>>) {}
  }
  const write = vi.fn(async ([item]: TestClipboardItem[]) => {
    await item.data["text/plain"];
  });

  vi.stubGlobal("ClipboardItem", TestClipboardItem);
  vi.stubGlobal("fetch", () => response.promise);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { write, writeText: vi.fn() },
  });
  await render([
    {
      id: "reply",
      role: "assistant",
      content: "**Full",
      createdAt: "",
      preview: { originalBytes: 128, fullContentHref: "/full" },
    },
  ]);

  await act(async () => {
    host.querySelector<HTMLButtonElement>("article button")!.click();
    expect(write).toHaveBeenCalledTimes(1);
    response.resolve(new Response(original));
  });

  const blob = await write.mock.calls[0][0][0].data["text/plain"];
  const reader = new FileReader();
  const read = new Promise<string>((resolve) => {
    reader.onload = () => resolve(String(reader.result));
  });

  reader.readAsText(blob);
  expect(blob.type).toBe("text/plain");
  expect(await read).toBe(original);
  expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
});

it("synchronizes independent scopes, nested disclosure, URL restoration and history state without writes on restoration", async () => {
  const source = message();

  source.content +=
    "\n## Packaged skills\nWhen the task or agent instructions require a packaged skill, read its SKILL.md using the workspace-relative path below. Use this copy for the packaged instructions and resolve its companion files relative to SKILL.md.\n- a: `workspace/a/SKILL.md`";
  await render([source, message("b")]);
  await click(host.querySelector("summary")!);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  await click(host.querySelectorAll("summary")[1]);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  expect(
    new URLSearchParams(window.location.search).getAll("transcript-open"),
  ).toHaveLength(2);
  await click(host.querySelectorAll("summary")[2]);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  expect(
    new URLSearchParams(window.location.search).getAll("transcript-open"),
  ).toHaveLength(3);
  expect(window.history.state).toEqual({ retained: true });
  expect(window.location.hash).toBe("#anchor");
  expect(new URLSearchParams(window.location.search).get("tab")).toBe("trace");
  const saved = window.location.href;

  await act(async () => {
    window.history.replaceState(window.history.state, "", "/run?tab=other");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  const replace = vi.spyOn(window.history, "replaceState");

  await act(async () => {
    window.history.replaceState(window.history.state, "", saved);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(host.querySelectorAll("details[open]")).toHaveLength(3);
  expect(replace).toHaveBeenCalledTimes(1);
});

it("keeps local disclosures across other route refreshes but honors history traversal", async () => {
  const canonical = window.location.href;

  function RunView({ revision }: { revision: number }): null {
    useTranscriptRefresh(() => {});

    // A sibling refresh can commit a canonical URL without starting the
    // Run's own transition. Next writes history before layout effects.
    useInsertionEffect(() => {
      if (revision) window.history.replaceState({ revision }, "", canonical);
    }, [revision]);

    return null;
  }

  await act(() => root.render(createElement(RunView, { revision: 0 })));
  const open = writeDisclosure(canonical, "a", "message", true);

  replaceTranscriptUrl(open);
  for (const revision of [1, 2]) {
    await act(() => root.render(createElement(RunView, { revision })));
    expect(window.location.href).toBe(open.href);
    expect(window.history.state).toEqual({ revision, retained: true });
  }

  window.history.replaceState({ revision: 3 }, "", canonical);
  window.dispatchEvent(new PopStateEvent("popstate"));
  await act(() => root.render(createElement(RunView, { revision: 3 })));
  expect(window.location.href).toBe(canonical);
  expect(window.history.state).toEqual({ revision: 3 });
});

it("restored bounded rows wait for explicit intent, share one load and copy full original text", async () => {
  window.history.replaceState(
    {},
    "",
    "/run?transcript-open=" +
      encodeURIComponent(JSON.stringify([1, "a", "message"])),
  );
  let release: (response: Response) => void = () => {};
  const fetcher = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
  );
  const copied: string[] = [];

  vi.stubGlobal("fetch", fetcher);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text);
      },
    },
  });
  await render([message("a", true)]);
  expect(fetcher).not.toHaveBeenCalled();
  const buttons = host.querySelectorAll("button");

  await click(buttons[1]);
  await click(buttons[0]);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await act(async () => release(new Response("Full original\r\ntext")));
  expect(copied).toEqual(["Full original\r\ntext"]);
  expect(host.textContent).toContain("Full original");
});

it("retries transient body-read failures and fails immediately on authorization denial", async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      text: async () => {
        throw new TypeError("connection reset");
      },
    })
    .mockResolvedValueOnce(new Response("Original"));

  vi.stubGlobal("fetch", fetcher);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => {} },
  });
  await render([message("a", true)]);
  await click(host.querySelector("button")!);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  await render([message("b", true)]);
  fetcher
    .mockReset()
    .mockResolvedValue(new Response("Denied", { status: 403 }));
  await click(host.querySelector("button")!);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Could not load",
  );
});

it("reports unavailable/rejected clipboard in Russian and permits retry", async () => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: undefined,
  });
  await render([message()], "ru");
  await click(host.querySelector("button")!);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Не удалось скопировать",
  );
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async () => {
        throw new DOMException("denied");
      },
    },
  });
  await click(host.querySelector("button")!);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(
    "Не удалось скопировать",
  );
  const write = vi.fn().mockResolvedValue(undefined);

  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: write },
  });
  await click(host.querySelector("button")!);
  expect(write).toHaveBeenCalledWith(message().content);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("aborts stale loads without copying or publishing the old result", async () => {
  let release: (response: Response) => void = () => {};
  let signal: AbortSignal | undefined;
  const write = vi.fn().mockResolvedValue(undefined);

  vi.stubGlobal("fetch", (_href: URL, options: RequestInit) => {
    signal = options.signal as AbortSignal;

    return new Promise<Response>((resolve) => {
      release = resolve;
    });
  });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: write },
  });
  await render([message("a", true)]);
  await click(host.querySelector("button")!);
  await render([message("b")]);
  expect(signal?.aborted).toBe(true);
  await act(async () => release(new Response("Stale content")));
  expect(write).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("Stale content");
});
