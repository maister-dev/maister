import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors-core";

const requireGlobalRoleMock = vi.hoisted(() => vi.fn());
const updateAdminUserMock = vi.hoisted(() => vi.fn());
const hardDeleteAdminUserMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/authz", () => ({
  requireGlobalRole: requireGlobalRoleMock,
}));
vi.mock("@/lib/users", () => ({
  updateAdminUser: updateAdminUserMock,
  hardDeleteAdminUser: hardDeleteAdminUserMock,
}));
vi.mock("@/lib/errors", () => import("@/lib/errors-core"));

const USER_ID = "user-99";

function patchRequest(body: unknown): NextRequest {
  return new NextRequest(`http://localhost/api/admin/users/${USER_ID}`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

function deleteRequest(): NextRequest {
  return new NextRequest(`http://localhost/api/admin/users/${USER_ID}`, {
    method: "DELETE",
  });
}

function makeParams(userId: string = USER_ID) {
  return { params: Promise.resolve({ userId }) };
}

describe("/api/admin/users/[userId]", () => {
  beforeEach(() => {
    requireGlobalRoleMock.mockReset();
    requireGlobalRoleMock.mockResolvedValue({ id: "admin-1", role: "admin" });
    updateAdminUserMock.mockReset();
    updateAdminUserMock.mockResolvedValue(undefined);
    hardDeleteAdminUserMock.mockReset();
    hardDeleteAdminUserMock.mockResolvedValue(undefined);
  });

  describe("PATCH", () => {
    it("returns 200 and calls updateAdminUser with name and email", async () => {
      const { PATCH } = await import("../route");

      const response = await PATCH(
        patchRequest({ name: "New Name", email: "new@example.com" }),
        makeParams(),
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ ok: true });
      expect(updateAdminUserMock).toHaveBeenCalledWith(
        expect.objectContaining({
          adminUserId: "admin-1",
          targetUserId: USER_ID,
          name: "New Name",
          email: "new@example.com",
        }),
      );
    });

    it("returns 422 on empty body (no fields to update)", async () => {
      const { PATCH } = await import("../route");

      const response = await PATCH(patchRequest({}), makeParams());

      expect(response.status).toBe(422);
      expect(updateAdminUserMock).not.toHaveBeenCalled();
    });

    it("returns 403 when requireGlobalRole rejects UNAUTHORIZED", async () => {
      requireGlobalRoleMock.mockRejectedValue(
        new MaisterError("UNAUTHORIZED", "not an admin"),
      );
      const { PATCH } = await import("../route");

      const response = await PATCH(
        patchRequest({ role: "viewer" }),
        makeParams(),
      );

      expect(response.status).toBe(403);
      expect(updateAdminUserMock).not.toHaveBeenCalled();
    });

    it("runs the admin check before body validation (auth-first)", async () => {
      requireGlobalRoleMock.mockRejectedValue(
        new MaisterError("UNAUTHORIZED", "not an admin"),
      );
      const { PATCH } = await import("../route");

      // An empty body WOULD 422 ("no fields to update") if it reached the
      // schema; a non-admin must get 403 first, with no CONFIG/Zod detail.
      const response = await PATCH(patchRequest({}), makeParams());
      const body = await response.json();

      expect(response.status).toBe(403);
      expect(body.code).not.toBe("CONFIG");
      expect(updateAdminUserMock).not.toHaveBeenCalled();
    });

    it("surfaces 409 PRECONDITION with details.reason for IdP-managed role and password guards", async () => {
      const { PATCH } = await import("../route");

      updateAdminUserMock.mockRejectedValueOnce(
        new MaisterError("PRECONDITION", "role managed by IdP", {
          details: { reason: "admin_user_role_idp_managed" },
        }),
      );
      const roleRes = await PATCH(
        patchRequest({ role: "viewer" }),
        makeParams(),
      );

      expect(roleRes.status).toBe(409);
      await expect(roleRes.json()).resolves.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "admin_user_role_idp_managed" },
      });

      updateAdminUserMock.mockRejectedValueOnce(
        new MaisterError("PRECONDITION", "password managed by IdP", {
          details: { reason: "admin_user_password_idp_managed" },
        }),
      );
      const pwRes = await PATCH(
        patchRequest({ password: "NewPassword1234!" }),
        makeParams(),
      );

      expect(pwRes.status).toBe(409);
      await expect(pwRes.json()).resolves.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "admin_user_password_idp_managed" },
      });
    });
  });

  describe("DELETE", () => {
    it("returns 200 and calls hardDeleteAdminUser", async () => {
      const { DELETE } = await import("../route");

      const response = await DELETE(deleteRequest(), makeParams());
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body).toEqual({ ok: true });
      expect(hardDeleteAdminUserMock).toHaveBeenCalledWith({
        adminUserId: "admin-1",
        targetUserId: USER_ID,
      });
    });

    it("returns 409 when hardDeleteAdminUser rejects PRECONDITION", async () => {
      hardDeleteAdminUserMock.mockRejectedValue(
        new MaisterError(
          "PRECONDITION",
          "Only unused pending accounts can be hard-deleted; disable instead",
          { details: { reason: "admin_user_delete_ineligible" } },
        ),
      );
      const { DELETE } = await import("../route");

      const response = await DELETE(deleteRequest(), makeParams());
      const body = await response.json();

      expect(response.status).toBe(409);
      expect(body.code).toBe("PRECONDITION");
      expect(body.details).toEqual({ reason: "admin_user_delete_ineligible" });
    });

    it("returns 403 when requireGlobalRole rejects UNAUTHORIZED", async () => {
      requireGlobalRoleMock.mockRejectedValue(
        new MaisterError("UNAUTHORIZED", "not an admin"),
      );
      const { DELETE } = await import("../route");

      const response = await DELETE(deleteRequest(), makeParams());

      expect(response.status).toBe(403);
      expect(hardDeleteAdminUserMock).not.toHaveBeenCalled();
    });
  });
});
