import { describe, expect, it } from "vitest";

import { MaisterError, type MaisterErrorCode } from "@/lib/errors";
import { taskLaunchErrorResponse } from "@/lib/tasks/launch-http";
import {
  scheduleLaunchReason,
  taskLaunchReasonKey,
} from "@/lib/tasks/launch-reason";
import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

const privateValue = "/private/host/socket authorization=do-not-disclose";

describe("execution isolation launch refusals", () => {
  it.each([
    [
      "PRECONDITION",
      "isolation_unavailable",
      409,
      "launch_isolation_unavailable",
    ],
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
    [
      "PRECONDITION",
      "launch_isolation_access_exceeds_ceiling",
      409,
      "launch_isolation_access_exceeds_ceiling",
    ],
    [
      "EXECUTOR_UNAVAILABLE",
      "isolation_unavailable",
      503,
      "launch_isolation_executor_unavailable",
    ],
    [
      "EXECUTOR_UNAVAILABLE",
      "launch_isolation_executor_unavailable",
      503,
      "launch_isolation_executor_unavailable",
    ],
    ["CONFLICT", "launch_settings_changed", 409, "launch_settings_changed"],
  ] as const satisfies readonly [MaisterErrorCode, string, number, string][])(
    "maps %s / %s to the safe public response",
    async (code, reason, status, publicReason) => {
      const error = new MaisterError(code, privateValue, {
        details: {
          reason,
          policy: privateValue,
          hostPath: privateValue,
          actorId: privateValue,
          capabilityDigest: privateValue,
          companion: privateValue,
        },
        cause: new Error(privateValue),
      });
      const response = taskLaunchErrorResponse(error);

      expect(response.status).toBe(status);
      const json = await response.text();

      expect(json).not.toContain(privateValue);
      expect(JSON.parse(json)).toEqual({
        code,
        message: expect.not.stringMatching(
          /^Task launch request could not be accepted$/,
        ),
        details: { reason: publicReason },
      });
    },
  );

  it.each([
    [
      "UNAUTHENTICATED",
      "launch_isolation_unavailable",
      401,
      "launch_technical_precondition",
    ],
    [
      "UNAUTHORIZED",
      "access_exceeds_ceiling",
      403,
      "launch_technical_precondition",
    ],
    ["UNAUTHORIZED", "launch_not_found", 404, "launch_not_found"],
  ] as const)(
    "preserves the authorization status for %s / %s",
    async (code, reason, status, publicReason) => {
      const response = taskLaunchErrorResponse(
        new MaisterError(code, privateValue, { details: { reason } }),
      );

      expect(response.status).toBe(status);
      expect((await response.json()).details).toEqual({ reason: publicReason });
    },
  );

  it.each([
    ["launch_isolation_unavailable", "isolationUnavailable"],
    [
      "launch_isolation_access_exceeds_ceiling",
      "isolationAccessExceedsCeiling",
    ],
    ["launch_isolation_executor_unavailable", "isolationExecutorUnavailable"],
  ] as const)(
    "localizes and retains the safe status reason %s",
    (reason, key) => {
      expect(taskLaunchReasonKey(reason)).toBe(`admission.reason.${key}`);
      expect(scheduleLaunchReason(reason)).toBe(reason);
      expect(en.launch.admission.reason[key]).toBeTruthy();
      expect(ru.launch.admission.reason[key]).toBeTruthy();
    },
  );
});
