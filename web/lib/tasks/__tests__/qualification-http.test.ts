import { describe, expect, it } from "vitest";

import { MaisterError } from "@/lib/errors";
import { taskQualificationErrorResponse } from "@/lib/tasks/qualification-http";

describe("taskQualificationErrorResponse", () => {
  it("maps CONFIG json_body_too_large to HTTP 413 with safe details.reason", async () => {
    const res = taskQualificationErrorResponse(
      new MaisterError("CONFIG", "JSON body exceeds its byte limit", {
        details: { reason: "json_body_too_large", internal: "secret" },
      }),
    );

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      code: "CONFIG",
      message: "JSON body exceeds its byte limit",
      details: { reason: "json_body_too_large" },
    });
  });

  it("maps other CONFIG errors to HTTP 400 without exposing details", async () => {
    const res = taskQualificationErrorResponse(
      new MaisterError("CONFIG", "Invalid body", {
        details: { reason: "qualification_author_scope" },
      }),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: "CONFIG",
      message: "Invalid body",
    });
  });

  it("maps qualification_not_found to HTTP 404 and auth/conflict errors to 401/403/409/500", async () => {
    expect(
      taskQualificationErrorResponse(
        new MaisterError("PRECONDITION", "Task qualification is unavailable", {
          details: { reason: "qualification_not_found" },
        }),
      ).status,
    ).toBe(404);
    expect(
      taskQualificationErrorResponse(new MaisterError("UNAUTHENTICATED", "No session"))
        .status,
    ).toBe(401);
    expect(
      taskQualificationErrorResponse(new MaisterError("UNAUTHORIZED", "Forbidden"))
        .status,
    ).toBe(403);
    expect(
      taskQualificationErrorResponse(new MaisterError("CONFLICT", "Stale revision"))
        .status,
    ).toBe(409);
    expect(taskQualificationErrorResponse(new Error("boom")).status).toBe(500);
  });
});
