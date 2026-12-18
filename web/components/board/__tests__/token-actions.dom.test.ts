// @vitest-environment jsdom

import type { TokenLabels } from "@/components/board/panels/integrations-panel";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { CreateTokenModal } from "@/components/board/token-actions";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("UT-EDGE-EXTI-07 requires named project grants and restores focus from an inner field when the shared project token dialog closes", async () => {
  const host = document.createElement("div");
  const labels = new Proxy({} as TokenLabels, {
    get: (_labels, key) => String(key),
  });

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () =>
      root.render(
        createElement(CreateTokenModal, {
          slug: "fixture",
          labels,
        }),
      ),
    );
    const opener = host.querySelector("button")!;

    await act(async () => {
      opener.focus();
      opener.click();
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const expiry = dialog.querySelector<HTMLInputElement>(
      'input[type="datetime-local"]',
    )!;

    const checkbox = (key: string) =>
      [...dialog.querySelectorAll("label")]
        .find((label) => label.textContent === key)!
        .querySelector("input")!;

    expect(checkbox("scopeAll").checked).toBe(false);
    expect(checkbox("scopeTasksRead").checked).toBe(true);
    expect(dialog.textContent).not.toContain("scopeRunsMessage");
    await act(async () => checkbox("scopeTasksRead").click());
    expect(checkbox("scopeAll").checked).toBe(false);
    expect(dialog.querySelector('[aria-live="polite"]')?.textContent).toContain(
      "scopesRequired",
    );
    expect(dialog.getAttribute("data-slot")).toBe("modal-dialog");
    expect(
      dialog.querySelector('button[aria-haspopup="listbox"]'),
    ).not.toBeNull();
    act(() => expiry.focus());
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => {
      expiry.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
