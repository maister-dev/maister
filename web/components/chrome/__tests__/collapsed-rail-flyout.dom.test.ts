// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { CollapsedRailFlyout } from "@/components/chrome/collapsed-rail-flyout";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  document.body.replaceChildren();
});

it("opens a portaled workspace flyout and returns focus from its content on Escape", async () => {
  const host = document.createElement("aside");

  document.body.append(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(
        CollapsedRailFlyout,
        {
          icon: createElement("span", { "aria-hidden": true }, "W"),
          label: "Workspaces",
        },
        createElement("a", { href: "/runs" }, "All runs"),
      ),
    ),
  );

  const opener = host.querySelector<HTMLButtonElement>(
    'button[aria-label="Workspaces"]',
  )!;

  act(() => opener.focus());
  await act(async () => opener.click());

  const dialog = document.querySelector<HTMLElement>(
    '[role="dialog"][aria-label="Workspaces"]',
  )!;
  const inner = dialog?.querySelector<HTMLAnchorElement>('a[href="/runs"]')!;

  expect(inner?.textContent).toBe("All runs");
  expect(host.contains(dialog)).toBe(false);
  act(() => inner.focus());
  expect(document.activeElement).toBe(inner);
  await act(async () =>
    inner.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        key: "Escape",
      }),
    ),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  await act(async () => {
    await vi.waitFor(() => expect(document.activeElement).toBe(opener));
  });
});
