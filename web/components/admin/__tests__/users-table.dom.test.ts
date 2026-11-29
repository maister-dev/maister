// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { AdminUsersTable } from "@/components/admin/users-table";
import messages from "@/messages/en.json";

vi.mock("next/navigation", () => ({
  usePathname: () => "/admin/users",
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  const providerProps = {
    children: element,
    locale: "en",
    messages,
    timeZone: "UTC",
  };

  act(() => root.render(createElement(NextIntlClientProvider, providerProps)));
}

function button(scope: ParentNode, label: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label,
  );

  expect(found, `Expected "${label}" button`).toBeDefined();

  return found!;
}

it("opens the new-user dialog from the table and restores the opener on Escape", async () => {
  render(
    createElement(AdminUsersTable, {
      filters: { projectId: "all", q: "", role: "all", status: "all" },
      page: 1,
      perPage: 25,
      projectOptions: [],
      total: 0,
      users: [],
    }),
  );

  const opener = button(document, messages.adminUsers.newUser);

  act(() => opener.focus());
  await act(async () => opener.click());

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const input = dialog.querySelector<HTMLInputElement>("input")!;

  act(() => input.focus());
  expect(document.activeElement).toBe(input);
  await act(async () =>
    input.dispatchEvent(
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
