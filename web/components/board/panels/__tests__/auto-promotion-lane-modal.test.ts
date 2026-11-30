// @vitest-environment jsdom

import type { AutoPromotionLane } from "@/lib/auto-promotion/config";

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));

import { AutoPromotionLaneModal } from "@/components/board/panels/auto-promotion-lane-modal";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function render(lane: AutoPromotionLane): HTMLElement {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(AutoPromotionLaneModal, {
        lane,
        onApply: vi.fn(),
        onClose: vi.fn(),
      }),
    ),
  );

  return document.querySelector<HTMLElement>(
    '[data-testid="auto-promotion-lane-modal"]',
  )!;
}

describe("AutoPromotionLaneModal", () => {
  it("is a labelled dialog with the lane class in the title", () => {
    const dialog = render({ class: "deps", enabled: true, delayMinutes: 10 });

    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe(
      "auto-promotion-lane-title",
    );
    expect(dialog.querySelector("h2")?.textContent).toBe(
      "settings.autoPromotion.editLaneTitle",
    );
  });

  it("pre-fills every field from the lane", () => {
    const dialog = render({
      class: "deps",
      enabled: true,
      delayMinutes: 30,
      mode: "pull_request",
      requireExternalCheckId: "ci/build",
      excludeGlobs: ["vendor/**", "third_party/**"],
    });

    expect(
      dialog.querySelector<HTMLInputElement>('input[type="number"]')?.value,
    ).toBe("30");
    expect(
      dialog.querySelector<HTMLInputElement>('input[type="text"]')?.value,
    ).toBe("ci/build");
    expect(
      dialog.querySelector('button[aria-haspopup="listbox"]')?.textContent,
    ).toContain("settings.autoPromotion.mode.pull_request");
    expect(dialog.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe(
      "vendor/**\nthird_party/**",
    );
    expect(
      dialog.querySelector('[data-testid="auto-promotion-lane-apply"]'),
    ).not.toBeNull();
  });

  it("renders the enabled checkbox reflecting the lane state", () => {
    const dialog = render({ class: "docs", enabled: false, delayMinutes: 10 });

    expect(
      dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked,
    ).toBe(false);
  });
});
