// @vitest-environment jsdom

import type { AdminUserRow } from "@/components/admin/users-table";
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

const user: AdminUserRow = {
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
};

it("submits changed account fields and announces a localized API error", async () => {
  const text = messages.adminUsers;
  const request = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      Response.json(
        {
          code: "CONFLICT",
          message: "Opaque server diagnostic",
          details: { reason: "admin_user_email_in_use" },
        },
        { status: 409 },
      ),
    ),
  );

  vi.stubGlobal("fetch", request);
  render(
    createElement(UserEditModal, {
      onClose: vi.fn(),
      onSaved: vi.fn(),
      user,
    }),
  );

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

  const save = button(dialog, text.save);

  expect(save.disabled).toBe(true);

  await choose(dialog, text.roleLabel, text.role.admin);
  await choose(dialog, text.statusLabel, text.status.disabled);
  const password = dialog.querySelector<HTMLInputElement>(
    'input[name="new-password"]',
  )!;
  const setValue = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  function fill(value: string): void {
    act(() => {
      setValue.call(password, value);
      password.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  fill("short");
  expect(save.disabled).toBe(true);
  await act(async () => save.click());
  expect(request).not.toHaveBeenCalled();

  fill("");
  expect(save.disabled).toBe(false);
  await act(async () => save.click());
  expect(request.mock.calls[0]?.[0]).toBe("/api/admin/users/account-1");
  expect(JSON.parse(request.mock.calls[0]![1]!.body as string)).toEqual({
    role: "admin",
    status: "disabled",
  });
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
    "This email address is already in use.",
  );
});

it("UT-UIB-05 confirms hard deletion and offers an exact disable patch when references block it", async () => {
  const text = messages.adminUsers;
  const request = vi.fn<typeof fetch>(async (_url, init) =>
    init?.method === "DELETE"
      ? Response.json(
          {
            code: "PRECONDITION",
            details: { reason: "admin_user_delete_referenced" },
          },
          { status: 409 },
        )
      : Response.json({ ok: true }),
  );
  const onClose = vi.fn();
  const onSaved = vi.fn();

  vi.stubGlobal("fetch", request);
  render(
    createElement(UserEditModal, {
      onClose,
      onSaved,
      user: { ...user, status: "pending" },
    }),
  );

  const editDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const deleteButton = button(editDialog, text.delete);

  act(() => deleteButton.focus());
  await act(async () => deleteButton.click());

  const confirmation = document.querySelector<HTMLElement>(
    '[data-testid="admin-user-delete-confirm"]',
  )!;

  expect(confirmation).not.toBeNull();
  expect(request).not.toHaveBeenCalled();
  await act(async () => button(confirmation, text.delete).click());

  expect(request).toHaveBeenNthCalledWith(1, "/api/admin/users/account-1", {
    method: "DELETE",
  });
  expect(confirmation.isConnected).toBe(false);
  expect(editDialog.querySelector('[role="alert"]')?.textContent).toContain(
    messages.apiErrors.adminUserDeleteReferenced,
  );
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => button(editDialog, text.offerDisable).click());
  expect(request).toHaveBeenNthCalledWith(2, "/api/admin/users/account-1", {
    body: JSON.stringify({ status: "disabled" }),
    headers: { "content-type": "application/json" },
    method: "PATCH",
  });
  expect(onSaved).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
});
