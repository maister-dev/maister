// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CursorPager } from "@/components/navigation/cursor-pager";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS = {
  ariaLabel: "Pagination",
  first: "First page",
  next: "Next",
  previous: "Previous",
};

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

function mount(props: Parameters<typeof CursorPager>[0]): HTMLButtonElement[] {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(createElement(CursorPager, props)));

  return [...host.querySelectorAll<HTMLButtonElement>("button")];
}

describe("CursorPager callback mode", () => {
  it("each control fires only its own callback", () => {
    const onFirst = vi.fn();
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const [first, prev, next] = mount({
      labels: LABELS,
      onFirst,
      onNext,
      onPrev,
    });

    act(() => next!.click());
    act(() => prev!.click());
    act(() => first!.click());

    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onFirst).toHaveBeenCalledTimes(1);
    expect(first!.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  it("gives compact icons their action names and blocks unavailable actions", () => {
    const onFirst = vi.fn();
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const buttons = mount({
      compact: true,
      firstDisabled: true,
      prevDisabled: true,
      labels: LABELS,
      onFirst,
      onPrev,
      onNext,
    });

    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "First page",
      "Previous",
      "Next",
    ]);
    act(() => buttons.forEach((button) => button.click()));
    expect(onFirst).not.toHaveBeenCalled();
    expect(onPrev).not.toHaveBeenCalled();
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it("disabled blocks every callback while a page loads", () => {
    const onNext = vi.fn();
    const buttons = mount({
      disabled: true,
      labels: LABELS,
      onFirst: vi.fn(),
      onNext,
    });

    expect(buttons.every((button) => button.disabled)).toBe(true);
    act(() => buttons.at(-1)!.click());
    expect(onNext).not.toHaveBeenCalled();
  });
});
