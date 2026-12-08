import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";

const requireGlobalRoleMock = vi.hoisted(() => vi.fn());
const listSchedulerStatusRowsMock = vi.hoisted(() => vi.fn());
const createSchedulerJobMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/authz", () => ({
  requireGlobalRole: requireGlobalRoleMock,
}));
vi.mock("@/lib/queries/scheduler", () => ({
  listSchedulerStatusRows: listSchedulerStatusRowsMock,
}));
vi.mock("@/lib/scheduler/job-admin", () => ({
  createSchedulerJob: createSchedulerJobMock,
}));

function postRequest(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/admin/scheduler-jobs", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

async function configError(message: string): Promise<Error> {
  const { MaisterError } = await import("@/lib/errors");

  return new MaisterError("CONFIG", message);
}

describe("/api/admin/scheduler-jobs", () => {
  beforeEach(() => {
    vi.resetModules();
    requireGlobalRoleMock.mockReset();
    requireGlobalRoleMock.mockResolvedValue({ id: "admin", role: "admin" });
    listSchedulerStatusRowsMock.mockReset();
    createSchedulerJobMock.mockReset();
  });

  it("lists jobs for an admin", async () => {
    listSchedulerStatusRowsMock.mockResolvedValue([
      { id: "system_sweep.default" },
    ]);
    const { GET } = await import("../route");

    const response = await GET();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.jobs).toEqual([{ id: "system_sweep.default" }]);
  });

  it("creates a command job from a valid body", async () => {
    createSchedulerJobMock.mockResolvedValue({ id: "ping-1" });
    const { POST } = await import("../route");

    const response = await POST(
      postRequest({
        id: "ping-1",
        jobKind: "command",
        target: { commandKind: "http_ping", url: "https://example.com" },
        cadenceIntervalSeconds: 300,
      }),
    );
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body).toEqual({ ok: true, id: "ping-1" });
    expect(createSchedulerJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "ping-1",
        jobKind: "command",
        cadenceIntervalSeconds: 300,
      }),
    );
  });

  it("creates a webhook delivery job from a valid body", async () => {
    createSchedulerJobMock.mockResolvedValue({
      id: "webhook_delivery.default",
    });
    const { POST } = await import("../route");

    const response = await POST(
      postRequest({
        id: "webhook_delivery.default",
        jobKind: "webhook_delivery",
        target: {},
        cadenceIntervalSeconds: 60,
      }),
    );

    expect(response.status).toBe(201);
    expect(createSchedulerJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "webhook_delivery.default",
        jobKind: "webhook_delivery",
        target: {},
      }),
    );
  });

  it("rejects a non-positive cadence with 422", async () => {
    const { POST } = await import("../route");

    const response = await POST(
      postRequest({ jobKind: "system_sweep", cadenceIntervalSeconds: 0 }),
    );

    expect(response.status).toBe(422);
    expect(createSchedulerJobMock).not.toHaveBeenCalled();
  });

  it("rejects unknown jobKind with 422", async () => {
    const { POST } = await import("../route");

    const response = await POST(
      postRequest({ jobKind: "bogus", cadenceIntervalSeconds: 60 }),
    );

    expect(response.status).toBe(422);
    expect(createSchedulerJobMock).not.toHaveBeenCalled();
  });

  it("enforces auth-first (401/403) before JSON parsing across both GET and POST", async () => {
    const { GET, POST } = await import("../route");

    for (const [code, status] of [
      ["UNAUTHENTICATED", 401],
      ["UNAUTHORIZED", 403],
    ] as const) {
      requireGlobalRoleMock.mockRejectedValue(new MaisterError(code, "denied"));
      const getRes = await GET();
      const postRes = await POST(
        new NextRequest("http://localhost/api/admin/scheduler-jobs", {
          method: "POST",
          body: "{broken-json",
        }),
      );

      expect(getRes.status).toBe(status);
      expect(await getRes.json()).toMatchObject({ code });
      expect(postRes.status).toBe(status);
      expect(await postRes.json()).toMatchObject({ code });
    }

    expect(requireGlobalRoleMock).toHaveBeenCalledTimes(4);
    for (const call of requireGlobalRoleMock.mock.calls) {
      expect(call).toEqual(["admin"]);
    }
    expect(listSchedulerStatusRowsMock).not.toHaveBeenCalled();
    expect(createSchedulerJobMock).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON with 422 and maps 409 CONFLICT/PRECONDITION and 500 CRASH", async () => {
    const { POST } = await import("../route");

    const badJson = await POST(
      new NextRequest("http://localhost/api/admin/scheduler-jobs", {
        method: "POST",
        body: "{broken-json",
      }),
    );

    expect(badJson.status).toBe(422);
    expect(await badJson.json()).toMatchObject({ code: "CONFIG" });

    const badId = await POST(
      postRequest({
        id: "has space",
        jobKind: "system_sweep",
        cadenceIntervalSeconds: 60,
      }),
    );

    expect(badId.status).toBe(422);
    expect(await badId.json()).toMatchObject({ code: "CONFIG" });

    createSchedulerJobMock.mockRejectedValueOnce(
      await configError("command http_ping target has unknown field: typo"),
    );
    const configRes = await POST(
      postRequest({
        jobKind: "command",
        target: { commandKind: "http_ping", url: "https://example.com" },
        cadenceIntervalSeconds: 60,
      }),
    );

    expect(configRes.status).toBe(422);
    expect(await configRes.json()).toMatchObject({ code: "CONFIG" });

    createSchedulerJobMock.mockRejectedValueOnce(
      new MaisterError("CONFLICT", "scheduler job already exists: dup", {
        details: { reason: "scheduler_job_id_in_use" },
      }),
    );
    const conflictRes = await POST(
      postRequest({
        id: "dup",
        jobKind: "system_sweep",
        cadenceIntervalSeconds: 60,
      }),
    );

    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "scheduler_job_id_in_use" },
    });

    createSchedulerJobMock.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "active project not found: archived"),
    );
    const precondRes = await POST(
      postRequest({
        jobKind: "system_sweep",
        projectId: "archived",
        cadenceIntervalSeconds: 60,
      }),
    );

    expect(precondRes.status).toBe(409);
    expect(await precondRes.json()).toMatchObject({ code: "PRECONDITION" });

    createSchedulerJobMock.mockRejectedValueOnce(new Error("db exploded"));
    const crashRes = await POST(
      postRequest({
        jobKind: "system_sweep",
        cadenceIntervalSeconds: 60,
      }),
    );

    expect(crashRes.status).toBe(500);
    expect(await crashRes.json()).toEqual({
      code: "CRASH",
      message: "internal error",
    });
  });

  it("rejects system-managed singleton kinds at create time", async () => {
    const { POST } = await import("../route");

    for (const jobKind of [
      "agent_tick",
      "run_schedule",
      "domain_event_dispatch",
      "auto_launch_triaged",
      "auto_promote",
      "repo_delivery_scan",
      "pr_state_scan",
      "evaluation_dispatch",
      "evaluation_suite_scan",
    ]) {
      const response = await POST(
        postRequest({ jobKind, cadenceIntervalSeconds: 60 }),
      );

      expect(response.status).toBe(422);
    }

    expect(createSchedulerJobMock).not.toHaveBeenCalled();
  });

  it("creates a cron+timezone engine job and forwards projectId", async () => {
    createSchedulerJobMock.mockResolvedValue({ id: "weekday-check" });
    const { POST } = await import("../route");

    const response = await POST(
      postRequest({
        id: "weekday-check",
        jobKind: "command",
        projectId: "proj-1",
        target: {
          commandKind: "http_ping",
          url: "https://example.com/healthz",
        },
        cronExpr: " 0 9 * * 1-5 ",
        timezone: " Europe/Berlin ",
      }),
    );

    expect(response.status).toBe(201);
    expect(createSchedulerJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "weekday-check",
        jobKind: "command",
        projectId: "proj-1",
        cronExpr: "0 9 * * 1-5",
        timezone: "Europe/Berlin",
        cadenceIntervalSeconds: undefined,
      }),
    );
  });

  it("rejects mixing interval + cron, missing timezone, int32 overflow, and NUL bytes with 422", async () => {
    const { POST } = await import("../route");

    for (const body of [
      {
        jobKind: "system_sweep",
        cadenceIntervalSeconds: 60,
        cronExpr: "0 9 * * *",
        timezone: "UTC",
      },
      { jobKind: "system_sweep", cronExpr: "0 9 * * *" },
      { jobKind: "system_sweep", cadenceIntervalSeconds: 2_147_483_648 },
      {
        id: "bad\0id",
        jobKind: "system_sweep",
        cadenceIntervalSeconds: 60,
      },
    ]) {
      const response = await POST(postRequest(body));

      expect(response.status).toBe(422);
    }
    expect(createSchedulerJobMock).not.toHaveBeenCalled();
  });
});
