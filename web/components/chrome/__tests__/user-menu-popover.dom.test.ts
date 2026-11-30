// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { UserMenu } from "@/components/chrome/user-menu";

vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("@/app/(app)/account/actions", () => ({
  signOutUser: vi.fn(async () => {}),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  document.body.replaceChildren();
});

it("shows localized account actions in a portaled dialog and restores the opener", async () => {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);

  const content = await UserMenu({
    user: {
      email: "reader@example.test",
      initials: "RR",
      name: "Reader Role",
      role: "viewer",
    },
  });

  act(() => root?.render(content));

  const opener = host.querySelector<HTMLButtonElement>("button");

  expect(opener?.textContent).toContain("Reader Role");
  act(() => opener!.focus());
  await act(async () => opener!.click());

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const password = dialog.querySelector<HTMLAnchorElement>(
    'a[href="/account/password"]',
  )!;

  expect(host.contains(dialog)).toBe(false);
  expect(dialog.getAttribute("aria-label")).toBe("label");
  expect(dialog.textContent).toContain("reader@example.test");
  expect(dialog.textContent).toContain("role.viewer");
  expect(dialog.querySelector('button[type="submit"]')?.textContent).toBe(
    "signOut",
  );
  expect(password.textContent).toBe("password");
  act(() => password.focus());
  expect(document.activeElement).toBe(password);
  await act(async () =>
    password.dispatchEvent(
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
