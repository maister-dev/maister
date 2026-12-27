import { describe, expect, it } from "vitest";

import { readApiError } from "@/lib/api-error";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

const t = (key: string, values?: Record<string, string | number>): string =>
  values ? `${key}:${JSON.stringify(values)}` : key;

function response(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("readApiError", () => {
  it("uses an approved localized key for a known error code", async () => {
    await expect(
      readApiError(
        response({ code: "CONFLICT", message: "server secret" }, 409),
        t,
      ),
    ).resolves.toBe("CONFLICT");
  });

  it("uses actionable localized feedback for the durable configuration publication guard", async () => {
    await expect(
      readApiError(
        response(
          {
            code: "CONFLICT",
            details: { reason: "operation_busy" },
            message: "private context",
          },
          409,
        ),
        t,
      ),
    ).resolves.toBe("configPublicationBusy");
  });

  it.each([
    ["CONFLICT", "admin_user_email_in_use", "adminUserEmailInUse"],
    ["PRECONDITION", "admin_user_self_disable", "adminUserSelfDisable"],
    ["PRECONDITION", "admin_user_self_demote", "adminUserSelfDemote"],
    [
      "PRECONDITION",
      "admin_user_last_active_admin",
      "adminUserLastActiveAdmin",
    ],
    ["PRECONDITION", "admin_user_missing", "adminUserMissing"],
    ["PRECONDITION", "admin_user_self_delete", "adminUserSelfDelete"],
    [
      "PRECONDITION",
      "admin_user_delete_ineligible",
      "adminUserDeleteIneligible",
    ],
    [
      "PRECONDITION",
      "admin_user_delete_referenced",
      "adminUserDeleteReferenced",
    ],
    ["PRECONDITION", "admin_user_role_idp_managed", "adminUserRoleIdpManaged"],
    [
      "PRECONDITION",
      "admin_user_password_idp_managed",
      "adminUserPasswordIdpManaged",
    ],
    ["PRECONDITION", "local_auth_disabled", "adminUserPasswordLocalDisabled"],
    ["PRECONDITION", "project_member_idp_managed", "projectMemberIdpManaged"],
    ["CONFLICT", "admin_user_self_disable", "CONFLICT"],
    ["PRECONDITION", "unknown_admin_user_error", "PRECONDITION"],
  ])("localizes %s with reason %s", async (code, reason, key) => {
    await expect(
      readApiError(response({ code, details: { reason } }, 409), t),
    ).resolves.toBe(key);
  });

  it.each([
    [
      "PRECONDITION",
      "launch_isolation_unavailable",
      409,
      "launch_isolation_unavailable",
    ],
    [
      "PRECONDITION",
      "access_exceeds_ceiling",
      409,
      "launch_isolation_access_exceeds_ceiling",
    ],
    ["CONFLICT", "launch_settings_changed", 409, "launch_settings_changed"],
    [
      "EXECUTOR_UNAVAILABLE",
      "launch_isolation_executor_unavailable",
      503,
      "launch_isolation_executor_unavailable",
    ],
    ["CONFIG", "isolation_settings_invalid", 422, "isolation_settings_invalid"],
    [
      "CONFLICT",
      "isolation_settings_revision_changed",
      409,
      "isolation_settings_revision_changed",
    ],
    [
      "CONFLICT",
      "isolation_settings_unavailable",
      409,
      "isolation_settings_unavailable",
    ],
    ["UNAUTHORIZED", "isolation_settings_unavailable", 403, "UNAUTHORIZED"],
  ] as const)(
    "localizes the safe isolation contract %s / %s",
    async (code, reason, status, key) => {
      await expect(
        readApiError(
          response(
            {
              code,
              details: {
                reason,
                policyDigest: "private policy digest",
                hostPath: "private path",
              },
              message: "private authorization token",
            },
            status,
          ),
          t,
        ),
      ).resolves.toBe(key);
      expect(en.apiErrors[key]).toBeTruthy();
      expect(ru.apiErrors[key]).toBeTruthy();
    },
  );

  it.each([
    [{ code: "UNKNOWN", message: "server secret" }, 500],
    [{ message: "server secret" }, 500],
    [{ code: "UNKNOWN" }, 500],
  ])("never exposes raw API detail for %#", async (body, status) => {
    await expect(readApiError(response(body, status), t)).resolves.toBe(
      "requestFailed",
    );
  });
});
