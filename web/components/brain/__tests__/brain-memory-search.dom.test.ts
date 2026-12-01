// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ replace: vi.fn() }));

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/projects/demo%20project",
  useSearchParams: () =>
    new URLSearchParams(
      "tab=brain&sourceQuery=reference&sourcePage=2&brainItem=selected",
    ),
}));

import { BrainMemorySearch } from "@/components/brain/brain-memory-search";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mount(): HTMLDivElement {
  const container = document.createElement("div");
  const root = createRoot(container);

  document.body.appendChild(container);
  roots.push(root);

  act(() => {
    root.render(
      createElement(BrainMemorySearch, {
        placeholder: "Search memory",
        query: "",
      }),
    );
  });

  return container;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;

  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(async () => {
  router.replace.mockReset();
  vi.useRealTimers();

  for (const root of roots.splice(0)) {
    await act(async () => root.unmount());
  }
});

describe("BrainMemorySearch", () => {
  it("debounces memory search, resets the selected memory and preserves sources", async () => {
    vi.useFakeTimers();
    const container = mount();
    const input = container.querySelector<HTMLInputElement>(
      'input[name="brain_query"]',
    );

    expect(input).not.toBeNull();
    setInputValue(input!, "architecture & memory");

    await act(() => vi.advanceTimersByTimeAsync(299));
    expect(router.replace).not.toHaveBeenCalled();

    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(router.replace).toHaveBeenCalledWith(
      "/projects/demo%20project?brain_query=architecture+%26+memory&sourcePage=2&sourceQuery=reference&tab=brain",
      { scroll: false },
    );
  });
});
