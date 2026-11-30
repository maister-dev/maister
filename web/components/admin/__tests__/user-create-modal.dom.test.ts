// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { UserCreateModal } from "@/components/admin/user-create-modal";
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

function fill(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("UT-UIB-05 sends selected role and status and copies the one-time password", async () => {
  const text = messages.adminUsers;
  const fetchMock = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      Response.json({
        id: "new-user",
        tempPassword: "temporary-password",
      }),
    ),
  );
  const writeText = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("Clipboard permission denied"))
    .mockResolvedValueOnce(undefined);

  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  render(
    createElement(UserCreateModal, { onClose: vi.fn(), onSaved: vi.fn() }),
  );

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

  expect(button(dialog, text.newUser).disabled).toBe(true);
  fill(dialog.querySelector('input[placeholder="Alice Smith"]')!, "Ada");
  fill(dialog.querySelector('input[type="email"]')!, "ada@example.test");
  const passwordInput = dialog.querySelector<HTMLInputElement>(
    'input[name="create-password"]',
  )!;

  fill(passwordInput, "short");
  expect(button(dialog, text.newUser).disabled).toBe(true);
  expect(fetchMock).not.toHaveBeenCalled();
  await choose(dialog, text.roleLabel, text.role.viewer);
  await choose(dialog, text.statusLabel, text.status.pending);
  await act(async () => button(dialog, text.generatePassword).click());

  const password = dialog.querySelector<HTMLInputElement>(
    'input[name="create-password"]',
  )!.value;

  expect(password).toHaveLength(20);
  await act(async () => button(dialog, text.newUser).click());
  expect(JSON.parse(fetchMock.mock.calls[0]![1]!.body as string)).toMatchObject(
    {
      email: "ada@example.test",
      name: "Ada",
      password,
      role: "viewer",
      status: "pending",
    },
  );
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
    text.tempPasswordOnce,
  );
  await act(async () => button(dialog, text.copy).click());
  expect(
    [...dialog.querySelectorAll('[role="alert"]')].map(
      (element) => element.textContent,
    ),
  ).toContain(text.copyFailed);
  expect(dialog.querySelector("code")?.textContent).toBe("temporary-password");
  await act(async () => button(dialog, text.copy).click());
  expect(writeText).toHaveBeenCalledTimes(2);
  expect(writeText).toHaveBeenLastCalledWith("temporary-password");
  expect(button(dialog, text.copied)).toBeDefined();
});
