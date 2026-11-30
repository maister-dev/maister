// @vitest-environment jsdom

import type { AccountProfileState } from "@/app/(app)/account/actions";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ProfileForm } from "@/components/account/profile-form";

const { updateProfile } = vi.hoisted(() => ({
  updateProfile:
    vi.fn<
      (
        state: AccountProfileState,
        data: FormData,
      ) => Promise<AccountProfileState>
    >(),
}));

vi.mock("@/app/(app)/account/actions", () => ({ updateProfile }));
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("preserves the native payload and announces both failure and save", async () => {
  updateProfile
    .mockResolvedValueOnce({ status: "error", error: "invalid" })
    .mockResolvedValueOnce({ status: "saved" });
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () =>
      root.render(
        createElement(ProfileForm, {
          name: "Reader",
          email: "reader@example.test",
        }),
      ),
    );
    const form = host.querySelector("form")!;

    const expected = { name: "Reader" };

    await act(async () => form.requestSubmit());
    const data = updateProfile.mock.calls[0]?.[1];

    expect(Object.fromEntries(data!)).toEqual(expected);
    expect(form.querySelector('[role="alert"]')?.textContent).toBe(
      "profileError",
    );
    await act(async () => form.requestSubmit());
    expect(form.querySelector('[role="status"]')?.textContent).toBe(
      "profileSaved",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
