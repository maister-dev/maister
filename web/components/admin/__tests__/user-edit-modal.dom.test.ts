// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { UserEditModal } from "@/components/admin/user-edit-modal";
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

async function choose(
  dialog: HTMLElement,
  label: string,
  option: string,
): Promise<void> {
  const trigger = [
    ...dialog.querySelectorAll<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    ),
  ].find((node) =>
    node
      .getAttribute("aria-labelledby")
      ?.split(" ")
      .some((id) => document.getElementById(id)?.textContent === label),
  );

  expect(trigger, `Expected "${label}" select trigger`).toBeDefined();
  await act(async () => trigger!.click());

  const entry = [
    ...document.querySelectorAll<HTMLElement>('[role="option"]'),
  ].find((node) => node.textContent === option);

  expect(entry, `Expected "${option}" option`).toBeDefined();
  await act(async () => entry!.click());
}

it("submits changed account fields and announces a localized API error", async () => {
  const text = messages.adminUsers;
  const request = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      Response.json(
        { code: "CONFLICT", message: "Opaque server diagnostic" },
        { status: 409 },
      ),
    ),
  );

  vi.stubGlobal("fetch", request);
  render(
    createElement(UserEditModal, {
      onClose: vi.fn(),
      onSaved: vi.fn(),
      user: {
        createdAt: "2026-01-01T00:00:00Z",
        email: "member@example.test",
        id: "account-1",
        lastLoginAt: null,
        mustChangePassword: false,
        name: "Member",
        projects: [],
        role: "member",
        status: "active",
        statusUpdatedAt: null,
        statusUpdatedBy: null,
      },
    }),
  );

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

  await choose(dialog, text.roleLabel, text.role.admin);
  await choose(dialog, text.statusLabel, text.status.disabled);
  await act(async () => button(dialog, text.save).click());
  expect(request.mock.calls[0]?.[0]).toBe("/api/admin/users/account-1");
  expect(JSON.parse(request.mock.calls[0]![1]!.body as string)).toEqual({
    role: "admin",
    status: "disabled",
  });
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
    messages.apiErrors.CONFLICT,
  );
});
