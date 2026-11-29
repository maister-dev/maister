// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { ChangePasswordForm } from "@/components/auth/change-password-form";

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

const { changePassword } = vi.hoisted(() => ({
  changePassword: vi.fn(async (_prior: unknown, _form: FormData) => ({
    error: "mismatch" as const,
  })),
}));

vi.mock("@/app/change-password/actions", () => ({ changePassword }));

it("keeps both native field values and announces a password mismatch", async () => {
  render(createElement(ChangePasswordForm));

  const form = document.querySelector("form")!;

  fill(form, "password", "ExampleSecurePass12");
  fill(form, "confirm", "ExampleSecurePass13");
  await act(async () => form.requestSubmit());

  const data = changePassword.mock.calls[0]?.[1];

  expect(data?.get("password")).toBe("ExampleSecurePass12");
  expect(data?.get("confirm")).toBe("ExampleSecurePass13");
  expect(form.querySelector('[role="alert"]')?.textContent).toBe(
    "errorMismatch",
  );
});
