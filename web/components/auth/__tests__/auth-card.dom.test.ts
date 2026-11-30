// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { AuthCard } from "@/components/auth/auth-card";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(element));
}

function fill(form: HTMLFormElement, name: string, value: string): void {
  const input = form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )!.set!;

  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const { authenticate, register } = vi.hoisted(() => ({
  authenticate: vi.fn(async (_prior: unknown, _form: FormData) => ({
    error: "invalid" as const,
  })),
  register:
    vi.fn<
      (request: {
        email: string;
        name: string;
        password: string;
      }) => Promise<{ ok: true } | { ok: false; error: "duplicate" }>
    >(),
}));

vi.mock("@/app/(auth)/actions", () => ({ authenticate, register }));

it("keeps login form payloads and announces the localized sign-in error", async () => {
  render(createElement(AuthCard, { redirectTo: "/work" }));

  const form = document.querySelector("form")!;

  fill(form, "email", "reader@example.test");
  fill(form, "password", "ExampleSecurePass12");
  const remember = form.querySelector<HTMLInputElement>(
    'input[name="remember"]',
  )!;
  const toggle = form.querySelector<HTMLButtonElement>(
    'button[aria-label="showPassword"]',
  )!;

  act(() => remember.focus());
  expect(document.activeElement).toBe(remember);
  expect(remember.checked).toBe(true);
  act(() => remember.click());
  expect(new FormData(form).has("remember")).toBe(false);
  act(() => toggle.focus());
  await act(async () => {
    toggle.dispatchEvent(
      new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key: "Enter",
      }),
    );
    toggle.dispatchEvent(
      new KeyboardEvent("keyup", {
        bubbles: true,
        cancelable: true,
        key: "Enter",
      }),
    );
  });
  expect(
    form.querySelector<HTMLInputElement>('input[name="password"]')?.type,
  ).toBe("text");

  await act(async () => form.requestSubmit());
  const data = authenticate.mock.calls[0]?.[1];

  expect(data?.get("email")).toBe("reader@example.test");
  expect(data?.get("password")).toBe("ExampleSecurePass12");
  expect(data?.get("redirectTo")).toBe("/work");
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(
    "errorInvalid",
  );
});

it("UT-UIB-07 alerts on registration failure and announces the pending account after success", async () => {
  register
    .mockResolvedValueOnce({ ok: false, error: "duplicate" })
    .mockResolvedValueOnce({ ok: true });
  render(createElement(AuthCard, { redirectTo: "/work" }));

  const registerTab = [
    ...document.querySelectorAll<HTMLButtonElement>('button[role="tab"]'),
  ].find((node) => node.textContent === "tabRegister")!;

  act(() => registerTab.click());
  const form = document.querySelector("form")!;

  fill(form, "name", "Reader");
  fill(form, "email", "reader@example.test");
  fill(form, "password", "ExampleSecurePass12");
  const terms = form.querySelector<HTMLInputElement>('input[type="checkbox"]')!;

  expect(terms.required).toBe(true);
  act(() => terms.click());
  await act(async () => form.requestSubmit());
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(
    "errorDuplicate",
  );

  await act(async () => form.requestSubmit());
  expect(form.querySelector('[role="status"]')?.textContent).toBe(
    "registerPending",
  );
  expect(register.mock.calls[1]?.[0]).toEqual({
    email: "reader@example.test",
    name: "Reader",
    password: "ExampleSecurePass12",
  });
});
