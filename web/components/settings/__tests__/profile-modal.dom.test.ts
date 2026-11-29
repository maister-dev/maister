// @vitest-environment jsdom

import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ success: vi.fn() }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function change(element: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  act(() => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function closeWithEscape(control: HTMLElement): Promise<void> {
  act(() => control.focus());
  expect(document.activeElement).toBe(control);
  await act(async () => {
    control.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

import { ProfileModal } from "@/components/settings/evaluations/profile-modal";

function Harness() {
  const [open, setOpen] = useState(false);

  return createElement(
    "div",
    null,
    createElement("button", { onClick: () => setOpen(true) }, "Open"),
    open
      ? createElement(ProfileModal, {
          mode: "create",
          onClose: () => setOpen(false),
          methodologies: [
            {
              id: "m1",
              qualifiedId: "core:method",
              versionLabel: "1",
              health: "ready",
            },
            {
              id: "m2",
              qualifiedId: "core:method",
              versionLabel: "2",
              health: "ready",
            },
          ] as Parameters<typeof ProfileModal>[0]["methodologies"],
          panels: [
            { id: "p1", name: "Reviewers", enabled: true },
          ] as Parameters<typeof ProfileModal>[0]["panels"],
        })
      : null,
  );
}

it("restores focus after Escape and preserves the submitted configuration", async () => {
  const request = vi.fn(
    async (_url: string, _options?: RequestInit) =>
      new Response(null, { status: 204 }),
  );
  const host = document.createElement("div");
  const root = createRoot(host);

  document.body.append(host);
  vi.stubGlobal("fetch", request);
  try {
    act(() => root.render(createElement(Harness)));
    const opener = host.querySelector("button")!;
    const dialog = () =>
      document.querySelector<HTMLElement>('[data-slot="modal-dialog"]');

    opener.focus();
    await act(async () => opener.click());
    expect(dialog()).not.toBeNull();
    await closeWithEscape(dialog()!.querySelector("input")!);
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);

    await act(async () => opener.click());
    const fields = [...dialog()!.querySelectorAll<HTMLInputElement>("input")];
    const submit = [
      ...dialog()!.querySelectorAll<HTMLButtonElement>("button"),
    ].find((item) => item.textContent === "save")!;

    change(fields[0]!, "  Fixture  ");
    const trigger = dialog()!.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"][aria-label="profileMethod"]',
    )!;

    await act(async () => trigger.click());
    const option = document.querySelector<HTMLElement>(
      '[role="option"][data-key="v:m2"]',
    )!;

    await act(async () => option.click());
    await act(async () => submit.click());

    expect(request).toHaveBeenCalledOnce();
    const [url, options] = request.mock.calls[0]!;

    expect(url).toBe("/api/admin/evaluations/profiles");
    expect(JSON.parse(String(options?.body))).toEqual({
      name: "Fixture",
      methodRevisionId: "m2",
      panelId: "p1",
    });
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
