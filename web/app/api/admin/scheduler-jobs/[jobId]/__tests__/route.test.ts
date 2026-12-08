import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const requireGlobalRoleMock = vi.hoisted(() => vi.fn());
const updateSchedulerJobMock = vi.hoisted(() => vi.fn());
const deleteSchedulerJobMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/authz", () => ({
  requireGlobalRole: requireGlobalRoleMock,
}));
vi.mock("@/lib/scheduler/job-admin", () => ({
  updateSchedulerJob: updateSchedulerJobMock,
  deleteSchedulerJob: deleteSchedulerJobMock,
}));

import { DELETE, PATCH } from "../route";

import { MaisterError } from "@/lib/errors";

function patchRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/admin/scheduler-jobs/job-1", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

const params = { params: Promise.resolve({ jobId: "job-1" }) };

describe("/api/admin/scheduler-jobs/[jobId]", () => {
  beforeEach(() => {
    requireGlobalRoleMock.mockReset();
    requireGlobalRoleMock.mockResolvedValue({ id: "admin", role: "admin" });
    updateSchedulerJobMock.mockReset();
    deleteSchedulerJobMock.mockReset();
  });

  it("disables a job via PATCH enabled=false", async () => {
    updateSchedulerJobMock.mockResolvedValue(undefined);

    const response = await PATCH(patchRequest({ enabled: false }), params);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(requireGlobalRoleMock).toHaveBeenCalledWith("admin");
    expect(updateSchedulerJobMock).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({ enabled: false }),
    );
  });

  it("rejects an empty PATCH body with 422", async () => {
    const response = await PATCH(patchRequest({}), params);

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ code: "CONFIG" });
    expect(updateSchedulerJobMock).not.toHaveBeenCalled();
  });

  it("maps a not-found update to 409", async () => {
    updateSchedulerJobMock.mockRejectedValue(
      new MaisterError("PRECONDITION", "scheduler job not found: job-1", {
        details: { reason: "scheduler_job_missing", private: "internal" },
      }),
    );

    const response = await PATCH(patchRequest({ enabled: true }), params);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "PRECONDITION",
      message: "scheduler job not found: job-1",
      details: { reason: "scheduler_job_missing" },
    });
  });

  it("deletes a job", async () => {
    deleteSchedulerJobMock.mockResolvedValue(undefined);

    const response = await DELETE(
      new NextRequest("http://localhost/api/admin/scheduler-jobs/job-1", {
        method: "DELETE",
      }),
      params,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(requireGlobalRoleMock).toHaveBeenCalledWith("admin");
    expect(deleteSchedulerJobMock).toHaveBeenCalledWith("job-1");
  });

  it("patches cronExpr + timezone and rejects mixing cadenceIntervalSeconds with cronExpr", async () => {
    updateSchedulerJobMock.mockResolvedValue(undefined);

    const ok = await PATCH(
      patchRequest({ cronExpr: " */15 * * * * ", timezone: " UTC " }),
      params,
    );

    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    expect(updateSchedulerJobMock).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({ cronExpr: "*/15 * * * *", timezone: "UTC" }),
    );

    const mixed = await PATCH(
      patchRequest({
        cadenceIntervalSeconds: 60,
        cronExpr: "*/15 * * * *",
        timezone: "UTC",
      }),
      params,
    );

    expect(mixed.status).toBe(422);
    expect(await mixed.json()).toMatchObject({ code: "CONFIG" });
  });

  it("rejects NUL bytes and overlong jobId on PATCH and DELETE with 422", async () => {
    for (const badId of ["bad\0id", "j".repeat(129)]) {
      const badParams = { params: Promise.resolve({ jobId: badId }) };

      const patchRes = await PATCH(patchRequest({ enabled: false }), badParams);
      const deleteRes = await DELETE(
        new NextRequest("http://localhost/api/admin/scheduler-jobs/bad", {
          method: "DELETE",
        }),
        badParams,
      );

      expect(patchRes.status).toBe(422);
      expect(await patchRes.json()).toMatchObject({ code: "CONFIG" });
      expect(deleteRes.status).toBe(422);
      expect(await deleteRes.json()).toMatchObject({ code: "CONFIG" });
    }
    expect(updateSchedulerJobMock).not.toHaveBeenCalled();
    expect(deleteSchedulerJobMock).not.toHaveBeenCalled();
  });

  it("enforces auth-first (401/403) across both PATCH and DELETE before JSON parsing and maps malformed JSON, 409 DELETE, and 500 CRASH", async () => {
    for (const [code, status] of [
      ["UNAUTHENTICATED", 401],
      ["UNAUTHORIZED", 403],
    ] as const) {
      requireGlobalRoleMock.mockRejectedValue(new MaisterError(code, "denied"));
      const patchRes = await PATCH(
        new NextRequest("http://localhost/api/admin/scheduler-jobs/job-1", {
          method: "PATCH",
          body: "{broken-json",
        }),
        params,
      );
      const delRes = await DELETE(
        new NextRequest("http://localhost/api/admin/scheduler-jobs/job-1", {
          method: "DELETE",
        }),
        params,
      );

      expect(patchRes.status).toBe(status);
      expect(await patchRes.json()).toMatchObject({ code });
      expect(delRes.status).toBe(status);
      expect(await delRes.json()).toMatchObject({ code });
    }

    expect(requireGlobalRoleMock).toHaveBeenCalledTimes(4);
    for (const call of requireGlobalRoleMock.mock.calls) {
      expect(call).toEqual(["admin"]);
    }
    expect(updateSchedulerJobMock).not.toHaveBeenCalled();
    expect(deleteSchedulerJobMock).not.toHaveBeenCalled();

    requireGlobalRoleMock.mockResolvedValue({ id: "admin", role: "admin" });

    const malformed = await PATCH(
      new NextRequest("http://localhost/api/admin/scheduler-jobs/job-1", {
        method: "PATCH",
        body: "{broken-json",
      }),
      params,
    );

    expect(malformed.status).toBe(422);
    expect(await malformed.json()).toMatchObject({ code: "CONFIG" });

    deleteSchedulerJobMock.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "system-managed job cannot be deleted", {
        details: { reason: "scheduler_job_system_managed" },
      }),
    );
    const forbiddenDelete = await DELETE(
      new NextRequest(
        "http://localhost/api/admin/scheduler-jobs/system_sweep.default",
        { method: "DELETE" },
      ),
      { params: Promise.resolve({ jobId: "system_sweep.default" }) },
    );

    expect(forbiddenDelete.status).toBe(409);
    expect(await forbiddenDelete.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "scheduler_job_system_managed" },
    });

    updateSchedulerJobMock.mockRejectedValueOnce(new Error("boom"));
    const crash = await PATCH(patchRequest({ enabled: true }), params);

    expect(crash.status).toBe(500);
    expect(await crash.json()).toEqual({
      code: "CRASH",
      message: "internal error",
    });
  });
});
