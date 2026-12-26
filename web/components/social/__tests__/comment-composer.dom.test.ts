// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { createTranslator } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  COMMENT_SUBMIT_TIMEOUT_MS,
  CommentComposer,
} from "@/components/social/comment-composer";
import { buildTaskDetailTranslations } from "@/components/tasks/task-detail-labels";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

const { router } = vi.hoisted(() => ({
  router: { refresh: vi.fn() },
}));

vi.mock("next/navigation", () => ({ useRouter: () => router }));

const catalogs = { en, ru };
let locale: keyof typeof catalogs;

vi.mock("next-intl/server", () => ({
  getLocale: async () => locale,
  getTranslations: async (namespace: keyof typeof en | "run.runStatus") =>
    createTranslator({
      locale,
      namespace,
      messages: catalogs[locale],
      onError(error) {
        throw error;
      },
    }),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

async function renderComposer(language: keyof typeof catalogs): Promise<void> {
  locale = language;
  const { composerLabels } = await buildTaskDetailTranslations({
    detail: {
      task: { status: "Backlog", source: null, triageConfidence: null },
      totals: {
        runCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        tokenTotal: 0,
      },
      completionRefusal: null,
    },
    latestPrNumber: null,
    qualification: undefined,
    launchConfig: null,
  });

  act(() =>
    root.render(
      createElement(CommentComposer, {
        slug: "demo",
        taskNumber: 7,
        labels: composerLabels,
      }),
    ),
  );
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function enterComment(value: string): void {
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  const valueSetter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set;

  valueSetter?.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("CommentComposer", () => {
  it("clears the draft and refreshes after a successful post", async () => {
    await renderComposer("en");
    const fetchMock = vi.fn(async () =>
      Response.json({ comment: { id: "comment-1" } }, { status: 201 }),
    );

    vi.stubGlobal("fetch", fetchMock);
    act(() => enterComment("hello"));
    await act(async () => container.querySelector("button")?.click());

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/demo/tasks/7/comments",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ body: "hello" }),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(
      (container.querySelector("textarea") as HTMLTextAreaElement).value,
    ).toBe("");
    expect(router.refresh).toHaveBeenCalledOnce();
  });

  it.each(["en", "ru"] as const)(
    "restores the draft and shows the %s API error",
    async (language) => {
      await renderComposer(language);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ code: "CRASH" }, { status: 500 })),
      );
      act(() => enterComment("keep this draft"));
      await act(async () => container.querySelector("button")?.click());

      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        catalogs[language].taskDetail.errorGeneric,
      );
      expect(
        (container.querySelector("textarea") as HTMLTextAreaElement).value,
      ).toBe("keep this draft");
      expect(container.querySelector("button")?.hasAttribute("disabled")).toBe(
        false,
      );
    },
  );

  it("aborts a hung request and warns about an unknown outcome", async () => {
    await renderComposer("en");
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      ),
    );
    act(() => enterComment("do not lose this"));
    act(() => container.querySelector("button")?.click());

    expect(container.querySelector("button")?.textContent).toContain(
      en.taskDetail.composerSubmitting,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(COMMENT_SUBMIT_TIMEOUT_MS);
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      en.taskDetail.composerErrorTimeout,
    );
    expect(
      (container.querySelector("textarea") as HTMLTextAreaElement).value,
    ).toBe("do not lose this");
    expect(container.querySelector("button")?.hasAttribute("disabled")).toBe(
      false,
    );
  });
});
