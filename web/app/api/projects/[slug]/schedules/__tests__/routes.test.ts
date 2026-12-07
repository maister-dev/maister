import type { NextRequest } from "next/server";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors-core";

const mocks = vi.hoisted(() => ({
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
  dbSelect: vi.fn(),
  projectRows: [] as unknown[],
  createSchedule: vi.fn(),
  updateSchedule: vi.fn(),
  deleteSchedule: vi.fn(),
  getScheduleForProject: vi.fn(),
  listProjectSchedules: vi.fn(),
  getProjectScheduleDTO: vi.fn(),
  dispatchScheduleNow: vi.fn(),
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: mocks.requireActiveSession,
  requireProjectAction: mocks.requireProjectAction,
}));
vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    select: (...args: unknown[]) => {
      mocks.dbSelect(...args);

      return {
        from: () => ({ where: async () => mocks.projectRows }),
      };
    },
  }),
}));
vi.mock("@/lib/run-schedules/service", () => ({
  createSchedule: mocks.createSchedule,
  updateSchedule: mocks.updateSchedule,
  deleteSchedule: mocks.deleteSchedule,
  getScheduleForProject: mocks.getScheduleForProject,
}));
vi.mock("@/lib/run-schedules/queries", () => ({
  listProjectSchedules: mocks.listProjectSchedules,
  getProjectScheduleDTO: mocks.getProjectScheduleDTO,
}));
vi.mock("@/lib/run-schedules/dispatch", () => ({
  dispatchScheduleNow: mocks.dispatchScheduleNow,
}));

const params = <T extends Record<string, string>>(extra?: T) => ({
  params: Promise.resolve({ slug: "proj", ...(extra ?? ({} as T)) }),
});

function jsonRequest(
  method: string,
  body?: Record<string, unknown>,
): NextRequest {
  return new Request("http://x/api/projects/proj/schedules", {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as NextRequest;
}

const validPost = {
  name: "nightly",
  taskId: "task-1",
  cronExpr: "0 3 * * *",
  timezone: "UTC",
};

const dto = { id: "sched-1", name: "nightly" };

let collection: typeof import("../route");
let item: typeof import("../[scheduleId]/route");
let trigger: typeof import("../[scheduleId]/trigger/route");

beforeEach(async () => {
  mocks.requireActiveSession.mockResolvedValue({ id: "user-1" });
  mocks.requireProjectAction.mockResolvedValue({ role: "member" });
  mocks.projectRows = [{ id: "project-1", archivedAt: null }];
  mocks.createSchedule.mockResolvedValue({ id: "sched-1" });
  mocks.updateSchedule.mockResolvedValue({ id: "sched-1" });
  mocks.deleteSchedule.mockResolvedValue(true);
  mocks.getScheduleForProject.mockResolvedValue({ id: "sched-1" });
  mocks.listProjectSchedules.mockResolvedValue([dto]);
  mocks.getProjectScheduleDTO.mockResolvedValue(dto);
  mocks.dispatchScheduleNow.mockResolvedValue({
    outcome: "launched",
    runId: "run-1",
  });

  collection = await import("../route");
  item = await import("../[scheduleId]/route");
  trigger = await import("../[scheduleId]/trigger/route");
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("GET /api/projects/[slug]/schedules", () => {
  it("lists schedules for readBoard members", async () => {
    const res = await collection.GET(jsonRequest("GET"), params());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ schedules: [dto] });
    expect(mocks.requireProjectAction).toHaveBeenCalledWith(
      "project-1",
      "readBoard",
    );
  });

  it("returns 401 unauthenticated before probing the project", async () => {
    mocks.projectRows = [];
    mocks.requireActiveSession.mockRejectedValue(
      new MaisterError("UNAUTHENTICATED", "no session"),
    );

    const res = await collection.GET(jsonRequest("GET"), params());

    expect(res.status).toBe(401);
    expect(mocks.dbSelect).not.toHaveBeenCalled();
  });

  it("returns 409 PRECONDITION for an unknown or archived project", async () => {
    mocks.projectRows = [];

    const res = await collection.GET(jsonRequest("GET"), params());

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PRECONDITION");
  });
});

describe("POST /api/projects/[slug]/schedules", () => {
  it("creates a schedule and returns the DTO with 201", async () => {
    const res = await collection.POST(jsonRequest("POST", validPost), params());

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ schedule: dto });
    expect(mocks.requireProjectAction).toHaveBeenCalledWith(
      "project-1",
      "manageSchedules",
    );
    expect(mocks.createSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-1",
        taskId: "task-1",
        actorUserId: "user-1",
      }),
    );
  });

  it("refuses a viewer with 403", async () => {
    mocks.requireProjectAction.mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "requires member"),
    );

    const res = await collection.POST(jsonRequest("POST", validPost), params());

    expect(res.status).toBe(403);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it("refuses malformed JSON, >120 char names, NUL bytes, and missing project on POST", async () => {
    const badJson = await collection.POST(
      new Request("http://x/api/projects/proj/schedules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{invalid-json",
      }) as NextRequest,
      params(),
    );

    expect(badJson.status).toBe(400);

    const longName = await collection.POST(
      jsonRequest("POST", { ...validPost, name: "a".repeat(121) }),
      params(),
    );

    expect(longName.status).toBe(400);

    const nulName = await collection.POST(
      jsonRequest("POST", { ...validPost, name: "bad\u0000name" }),
      params(),
    );

    expect(nulName.status).toBe(400);

    mocks.projectRows = [];
    const missingProj = await collection.POST(
      jsonRequest("POST", validPost),
      params(),
    );

    expect(missingProj.status).toBe(409);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it("maps a cross-project taskId refusal to 409", async () => {
    mocks.createSchedule.mockRejectedValue(
      new MaisterError("PRECONDITION", "Task not found in project: task-1"),
    );

    const res = await collection.POST(jsonRequest("POST", validPost), params());

    expect(res.status).toBe(409);
  });

  it("maps unknown runnerId / bad cron / bad timezone (CONFIG) to 400", async () => {
    mocks.createSchedule.mockRejectedValue(
      new MaisterError("CONFIG", "Unknown runner: r-1"),
    );

    const res = await collection.POST(
      jsonRequest("POST", { ...validPost, runnerId: "r-1" }),
      params(),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("CONFIG");
  });

  it("enforces auth-first (401/403 before 400 CONFIG on invalid body)", async () => {
    mocks.requireActiveSession.mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "no session"),
    );
    const unauth = await collection.POST(
      jsonRequest("POST", { unknownField: 1 }),
      params(),
    );

    expect(unauth.status).toBe(401);
    expect(mocks.createSchedule).not.toHaveBeenCalled();

    mocks.requireProjectAction.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "requires member"),
    );
    const forbidden = await collection.POST(
      jsonRequest("POST", { unknownField: 1 }),
      params(),
    );

    expect(forbidden.status).toBe(403);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it("rejects an invalid body shape with 400 after auth succeeds", async () => {
    const res = await collection.POST(
      jsonRequest("POST", { ...validPost, unknownField: 1 }),
      params(),
    );

    expect(res.status).toBe(400);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it("accepts omitted, null, or blank optional name on POST", async () => {
    const { name: _omitted, ...withoutName } = validPost;

    for (const payload of [
      withoutName,
      { ...withoutName, name: null },
      { ...withoutName, name: "" },
      { ...withoutName, name: "   " },
    ]) {
      const res = await collection.POST(jsonRequest("POST", payload), params());

      expect(res.status).toBe(201);
    }
    expect(mocks.createSchedule).toHaveBeenCalledTimes(4);
  });
});

describe("GET /api/projects/[slug]/schedules/[scheduleId]", () => {
  it("returns the single project-scoped schedule DTO for readBoard members", async () => {
    const res = await item.GET(
      jsonRequest("GET"),
      params({ scheduleId: "sched-1" }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ schedule: dto });
    expect(mocks.requireProjectAction).toHaveBeenCalledWith(
      "project-1",
      "readBoard",
    );
    expect(mocks.getProjectScheduleDTO).toHaveBeenCalledWith(
      "project-1",
      "sched-1",
    );
  });

  it("returns 401 unauthenticated, 403 forbidden, 409 missing project, and bare 404 for foreign/missing schedule", async () => {
    mocks.requireActiveSession.mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "no session"),
    );
    expect(
      (await item.GET(jsonRequest("GET"), params({ scheduleId: "sched-1" })))
        .status,
    ).toBe(401);

    mocks.requireProjectAction.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "no board access"),
    );
    expect(
      (await item.GET(jsonRequest("GET"), params({ scheduleId: "sched-1" })))
        .status,
    ).toBe(403);

    mocks.projectRows = [];
    expect(
      (await item.GET(jsonRequest("GET"), params({ scheduleId: "sched-1" })))
        .status,
    ).toBe(409);

    mocks.projectRows = [{ id: "project-1", archivedAt: null }];
    mocks.getProjectScheduleDTO.mockResolvedValueOnce(null);
    const missing = await item.GET(
      jsonRequest("GET"),
      params({ scheduleId: "foreign-sched" }),
    );

    expect(missing.status).toBe(404);
  });
});

describe("PATCH /api/projects/[slug]/schedules/[scheduleId]", () => {
  it("applies an aggregate patch and returns the DTO", async () => {
    const res = await item.PATCH(
      jsonRequest("PATCH", { name: "renamed", enabled: false }),
      params({ scheduleId: "sched-1" }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ schedule: dto });
    expect(mocks.updateSchedule).toHaveBeenCalledWith(
      "project-1",
      "sched-1",
      { name: "renamed", enabled: false },
      { actorUserId: "user-1" },
    );
  });

  it("rejects an empty PATCH body with 400 CONFIG", async () => {
    const res = await item.PATCH(
      jsonRequest("PATCH", {}),
      params({ scheduleId: "sched-1" }),
    );

    expect(res.status).toBe(400);
    expect(mocks.updateSchedule).not.toHaveBeenCalled();
  });

  it("returns a bare 404 for a schedule outside this project", async () => {
    mocks.updateSchedule.mockResolvedValue(null);

    const res = await item.PATCH(
      jsonRequest("PATCH", { name: "x" }),
      params({ scheduleId: "foreign" }),
    );

    expect(res.status).toBe(404);
  });

  it("enforces auth-first on PATCH (401/403 before 400 on unparseable JSON and empty body) and rejects NUL bytes", async () => {
    const badJsonReq = new Request("http://x/api/projects/proj/schedules/sched-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    }) as NextRequest;

    mocks.requireActiveSession.mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "no session"),
    );
    expect(
      (await item.PATCH(badJsonReq, params({ scheduleId: "sched-1" }))).status,
    ).toBe(401);

    mocks.requireProjectAction.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "requires member"),
    );
    expect(
      (
        await item.PATCH(
          new Request("http://x/api/projects/proj/schedules/sched-1", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: "{bad json",
          }) as NextRequest,
          params({ scheduleId: "sched-1" }),
        )
      ).status,
    ).toBe(403);

    const nulRes = await item.PATCH(
      jsonRequest("PATCH", { name: "bad\u0000name" }),
      params({ scheduleId: "sched-1" }),
    );

    expect(nulRes.status).toBe(400);

    const nulRunnerPatch = await item.PATCH(
      jsonRequest("PATCH", { runnerId: "claude\u0000" }),
      params({ scheduleId: "sched-1" }),
    );

    expect(nulRunnerPatch.status).toBe(400);

    const nulRunnerPost = await collection.POST(
      jsonRequest("POST", {
        taskId: "task-1",
        cronExpr: "0 9 * * *",
        timezone: "UTC",
        runnerId: "claude\u0000",
      }),
      params(),
    );

    expect(nulRunnerPost.status).toBe(400);
    expect(mocks.updateSchedule).not.toHaveBeenCalled();
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });

  it("passes null or blank name through for clearable re-derivation", async () => {
    const resNull = await item.PATCH(
      jsonRequest("PATCH", { name: null }),
      params({ scheduleId: "sched-1" }),
    );

    expect(resNull.status).toBe(200);
    expect(mocks.updateSchedule).toHaveBeenCalledWith(
      "project-1",
      "sched-1",
      { name: null },
      { actorUserId: "user-1" },
    );

    const resBlank = await item.PATCH(
      jsonRequest("PATCH", { name: "" }),
      params({ scheduleId: "sched-1" }),
    );

    expect(resBlank.status).toBe(200);
    expect(mocks.updateSchedule).toHaveBeenCalledWith(
      "project-1",
      "sched-1",
      { name: "" },
      { actorUserId: "user-1" },
    );
  });

  it("passes runnerId: null through (CLEAR semantics)", async () => {
    await item.PATCH(
      jsonRequest("PATCH", { runnerId: null }),
      params({ scheduleId: "sched-1" }),
    );

    expect(mocks.updateSchedule).toHaveBeenCalledWith(
      "project-1",
      "sched-1",
      { runnerId: null },
      { actorUserId: "user-1" },
    );
  });
});

describe("DELETE /api/projects/[slug]/schedules/[scheduleId]", () => {
  it("hard-deletes and returns ok", async () => {
    const res = await item.DELETE(
      jsonRequest("DELETE"),
      params({ scheduleId: "sched-1" }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    // IDOR wiring: the service receives the server-derived project id,
    // never anything caller-controlled.
    expect(mocks.deleteSchedule).toHaveBeenCalledWith("project-1", "sched-1", {
      actorUserId: "user-1",
    });
  });

  it("returns 404 when nothing was deleted", async () => {
    mocks.deleteSchedule.mockResolvedValue(false);

    const res = await item.DELETE(
      jsonRequest("DELETE"),
      params({ scheduleId: "foreign" }),
    );

    expect(res.status).toBe(404);
  });

  it("refuses a viewer with 403", async () => {
    mocks.requireProjectAction.mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "requires member"),
    );

    const res = await item.DELETE(
      jsonRequest("DELETE"),
      params({ scheduleId: "sched-1" }),
    );

    expect(res.status).toBe(403);
    expect(mocks.deleteSchedule).not.toHaveBeenCalled();
  });
});

describe("POST /api/projects/[slug]/schedules/[scheduleId]/trigger", () => {
  it("passes the dispatch outcome through with the clicking user's id", async () => {
    const res = await trigger.POST(
      jsonRequest("POST"),
      params({ scheduleId: "sched-1" }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "launched", runId: "run-1" });
    expect(mocks.dispatchScheduleNow).toHaveBeenCalledWith("sched-1", {
      actorUserId: "user-1",
    });
  });

  it("returns 200 with outcome launch_failed (the dispatch itself succeeded)", async () => {
    mocks.dispatchScheduleNow.mockResolvedValue({
      outcome: "launch_failed",
      errorCode: "EXECUTOR_UNAVAILABLE",
    });

    const res = await trigger.POST(
      jsonRequest("POST"),
      params({ scheduleId: "sched-1" }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      outcome: "launch_failed",
      errorCode: "EXECUTOR_UNAVAILABLE",
    });
  });

  it("maps a busy row (CONFLICT) to 409", async () => {
    mocks.dispatchScheduleNow.mockRejectedValue(
      new MaisterError("CONFLICT", "schedule dispatch in progress"),
    );

    const res = await trigger.POST(
      jsonRequest("POST"),
      params({ scheduleId: "sched-1" }),
    );

    expect(res.status).toBe(409);
  });

  it("returns 404 for a schedule outside this project without dispatching", async () => {
    mocks.getScheduleForProject.mockResolvedValue(null);

    const res = await trigger.POST(
      jsonRequest("POST"),
      params({ scheduleId: "foreign" }),
    );

    expect(res.status).toBe(404);
    expect(mocks.dispatchScheduleNow).not.toHaveBeenCalled();
    // IDOR wiring: the existence probe is scoped to the server-derived
    // project id, so a foreign schedule UUID cannot be confirmed or fired.
    expect(mocks.getScheduleForProject).toHaveBeenCalledWith(
      "project-1",
      "foreign",
    );
  });

  it("requires manageSchedules (viewer → 403)", async () => {
    mocks.requireProjectAction.mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "requires member"),
    );

    const res = await trigger.POST(
      jsonRequest("POST"),
      params({ scheduleId: "sched-1" }),
    );

    expect(res.status).toBe(403);
    expect(mocks.dispatchScheduleNow).not.toHaveBeenCalled();
  });
});
