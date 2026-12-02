import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  callOrder,
  authMock,
  signOutMock,
  resolveFederatedLogoutUrlMock,
  redirectMock,
  headersMock,
} = vi.hoisted(() => ({
  callOrder: [] as string[],
  authMock: vi.fn(),
  signOutMock: vi.fn(),
  resolveFederatedLogoutUrlMock: vi.fn(),
  redirectMock: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  headersMock: vi.fn(async () => new Headers({ host: "127.0.0.1:3000" })),
}));

vi.mock("next/headers", () => ({
  headers: headersMock,
}));

vi.mock("next/navigation", () => ({
  redirect: redirectMock,
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/auth", () => ({
  auth: authMock,
  signOut: signOutMock,
}));

vi.mock("@/lib/auth/federated-logout", () => ({
  resolveFederatedLogoutUrl: resolveFederatedLogoutUrlMock,
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(),
}));

vi.mock("@/lib/users", () => ({
  changeOwnLocalPassword: vi.fn(),
  updateOwnName: vi.fn(),
}));

import { signOutUser } from "@/app/(app)/account/actions";

describe("signOutUser server action (OIDC-11)", () => {
  beforeEach(() => {
    callOrder.length = 0;
    authMock.mockReset();
    signOutMock.mockReset();
    resolveFederatedLogoutUrlMock.mockReset();
    redirectMock.mockClear();

    signOutMock.mockImplementation(async () => {
      callOrder.push("local_signOut");
    });
    resolveFederatedLogoutUrlMock.mockImplementation(async () => {
      callOrder.push("resolve_federated_logout");

      return "https://idp.example.com/logout?client_id=maister";
    });
  });

  it("clears the local Auth.js session BEFORE resolving the federated logout URL and redirects to IdP", async () => {
    authMock.mockResolvedValue({
      user: {
        id: "user-1",
        authProvider: "keycloak",
        oidcSub: "sub-1",
        oidcLogoutHintId: "hint-1",
      },
    });

    await expect(signOutUser()).rejects.toThrow(
      "NEXT_REDIRECT:https://idp.example.com/logout?client_id=maister",
    );

    expect(signOutMock).toHaveBeenCalledWith({ redirect: false });
    expect(resolveFederatedLogoutUrlMock).toHaveBeenCalledWith({
      userId: "user-1",
      authProvider: "keycloak",
      oidcSub: "sub-1",
      oidcLogoutHintId: "hint-1",
      origin: expect.any(String),
    });
    expect(callOrder).toEqual(["local_signOut", "resolve_federated_logout"]);
  });

  it("falls back to /login after clearing local session when federated logout returns null", async () => {
    authMock.mockResolvedValue({
      user: {
        id: "user-1",
        authProvider: "keycloak",
        oidcSub: "sub-1",
      },
    });
    resolveFederatedLogoutUrlMock.mockImplementationOnce(async () => {
      callOrder.push("resolve_federated_logout");

      return null;
    });

    await expect(signOutUser()).rejects.toThrow("NEXT_REDIRECT:/login");
    expect(callOrder).toEqual(["local_signOut", "resolve_federated_logout"]);
  });
});
