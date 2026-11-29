// @vitest-environment jsdom

import type { AccountPasswordState } from "@/app/(app)/account/actions";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { AccountPasswordForm } from "@/components/account/password-form";

const { updateAccountPassword } = vi.hoisted(() => ({
  updateAccountPassword:
    vi.fn<
      (
        state: AccountPasswordState,
        data: FormData,
      ) => Promise<AccountPasswordState>
    >(),
}));

vi.mock("@/app/(app)/account/actions", () => ({ updateAccountPassword }));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("preserves the native payload and announces both failure and save", async () => {
  updateAccountPassword
    .mockResolvedValueOnce({ status: "error", error: "mismatch" })
    .mockResolvedValueOnce({ status: "saved" });
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => root.render(createElement(AccountPasswordForm)));
    const form = host.querySelector("form")!;

    const expected = {
      password: "ExamplePassword12",
      confirm: "ExamplePassword13",
    };

    function fill(): void {
      for (const [name, value] of Object.entries(expected)) {
        form.querySelector<HTMLInputElement>(`input[name="${name}"]`)!.value =
          value;
      }
    }

    fill();

    await act(async () => form.requestSubmit());
    const data = updateAccountPassword.mock.calls[0]?.[1];

    expect(Object.fromEntries(data!)).toEqual(expected);
    expect(form.querySelector('[role="alert"]')?.textContent).toBe(
      "passwordMismatch",
    );
    fill();
    await act(async () => form.requestSubmit());
    expect(form.querySelector('[role="status"]')?.textContent).toBe(
      "passwordSaved",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
