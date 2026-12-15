import { beforeEach, describe, expect, it, vi } from "vitest";

import { changePassword } from "@/app/change-password/actions";
import { MaisterError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  getSessionUser: vi.fn(),
  changeOwnLocalPassword: vi.fn(),
  cookieGet: vi.fn(),
  cookieSet: vi.fn(),
  redirect: vi.fn((path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  }),
}));

vi.mock("@/lib/authz", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/authz")>()),
  getSessionUser: mocks.getSessionUser,
}));

vi.mock("@/lib/users", () => ({
  changeOwnLocalPassword: mocks.changeOwnLocalPassword,
}));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: mocks.cookieGet, set: mocks.cookieSet }),
}));

function makeForm(password: string, confirm = password): FormData {
  const fd = new FormData();

  fd.set("password", password);
  fd.set("confirm", confirm);

  return fd;
}

describe("changePassword server action guards (C2)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.cookieGet.mockReset();
  });

  it("refuses when mustChangePassword is false without calling changeOwnLocalPassword", async () => {
    mocks.getSessionUser.mockResolvedValue({
      id: "u1",
      accountStatus: "active",
      mustChangePassword: false,
    });

    const res = await changePassword(undefined, makeForm("NewStrongPass123!"));

    expect(res).toEqual({ error: "unauthenticated" });
    expect(mocks.changeOwnLocalPassword).not.toHaveBeenCalled();
  });

  it("refuses an OIDC-only account before attempting a password write", async () => {
    mocks.getSessionUser.mockResolvedValue({
      id: "u-oidc",
      accountStatus: "active",
      mustChangePassword: true,
      hasLocalPassword: false,
    });

    const oidcRes = await changePassword(
      undefined,
      makeForm("NewStrongPass123!"),
    );

    expect(oidcRes).toEqual({ error: "unauthenticated" });
    expect(mocks.changeOwnLocalPassword).not.toHaveBeenCalled();
  });

  it("refuses when the write no longer has a local password to rotate", async () => {
    mocks.getSessionUser.mockResolvedValue({
      id: "u-local",
      accountStatus: "active",
      mustChangePassword: true,
      hasLocalPassword: true,
    });
    mocks.changeOwnLocalPassword.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "no local password", {
        details: { reason: "oidc_only_account" },
      }),
    );

    const disabledRes = await changePassword(
      undefined,
      makeForm("NewStrongPass123!"),
    );

    expect(disabledRes).toEqual({ error: "unauthenticated" });
  });

  it.each([
    { target: "/" },
    { target: "/connect-computer?flow=" + "A".repeat(43) },
  ])("redirects to $target after an enforced password change", async ({ target }) => {
    mocks.getSessionUser.mockResolvedValue({
      id: "u-local",
      accountStatus: "active",
      mustChangePassword: true,
    });
    mocks.changeOwnLocalPassword.mockResolvedValue(undefined);
    if (target !== "/") mocks.cookieGet.mockReturnValue({ value: target });

    await expect(
      changePassword(undefined, makeForm("NewStrongPass123!")),
    ).rejects.toThrow(`NEXT_REDIRECT:${target}`);
    expect(mocks.changeOwnLocalPassword).toHaveBeenCalledWith(
      "u-local",
      "NewStrongPass123!",
    );
    if (target !== "/") expect(mocks.cookieSet).toHaveBeenCalledWith(
      "__Host-maister-host-continuation", "", expect.objectContaining({ maxAge: 0, httpOnly: true }),
    );
  });
});
