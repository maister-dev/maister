import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const requireGlobalRole = vi.fn();
const listAdminSchedules = vi.fn();
const getActiveScheduleProjectId = vi.fn();
const getProjectScheduleDTO = vi.fn();
const getScheduleById = vi.fn();
const createSchedule = vi.fn();
const updateSchedule = vi.fn();
const deleteSchedule = vi.fn();

vi.mock("@/lib/authz", () => ({
  requireGlobalRole: (...args: unknown[]) => requireGlobalRole(...args),
}));

vi.mock("@/lib/run-schedules/queries", () => ({
  listAdminSchedules: (...args: unknown[]) => listAdminSchedules(...args),
  getActiveScheduleProjectId: (...args: unknown[]) =>
    getActiveScheduleProjectId(...args),
  getProjectScheduleDTO: (...args: unknown[]) => getProjectScheduleDTO(...args),
  getScheduleById: (...args: unknown[]) => getScheduleById(...args),
}));

vi.mock("@/lib/run-schedules/service", () => ({
  createSchedule: (...args: unknown[]) => createSchedule(...args),
  updateSchedule: (...args: unknown[]) => updateSchedule(...args),
  deleteSchedule: (...args: unknown[]) => deleteSchedule(...args),
}));

import {
  DELETE as itemDelete,
  GET as itemGet,
  PATCH as itemPatch,
} from "../[scheduleId]/route";
import { GET as listGet, POST as createPost } from "../route";

import { MaisterError } from "@/lib/errors";

const sampleDto = {
  id: "sched-1",
  name: "Nightly",
  taskId: "task-1",
  taskTitle: "Run QA",
  cronExpr: "0 3 * * *",
  timezone: "UTC",
  overlapPolicy: "skip" as const,
  runnerId: null,
  enabled: true,
  nextFireAt: "2026-12-08T03:00:00.000Z",
  queueOnePending: false,
  queuedFireAt: null,
  lastFiredAt: null,
  lastFireOutcome: null,
  lastFireError: null,
  lastRunId: null,
  lastRunStatus: null,
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
};

const sampleAdminDto = {
  ...sampleDto,
  projectId: "proj-1",
  projectSlug: "alpha",
  projectName: "Alpha",
};

describe("/api/admin/run-schedules routes (ADR-241)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireGlobalRole.mockResolvedValue({ id: "admin-1", role: "admin" });
  });

  it("enforces 401 and 403 auth-first across all methods before JSON parsing", async () => {
    for (const [code, status] of [
      ["UNAUTHENTICATED", 401],
      ["UNAUTHORIZED", 403],
    ] as const) {
      requireGlobalRole.mockRejectedValue(new MaisterError(code, "denied"));

      const getList = await listGet(
        new NextRequest("http://localhost/api/admin/run-schedules"),
      );
      const postRes = await createPost(
        new NextRequest("http://localhost/api/admin/run-schedules", {
          method: "POST",
          body: "{broken-json",
        }),
      );
      const getItem = await itemGet(
        new NextRequest("http://localhost/api/admin/run-schedules/sched-1"),
        { params: Promise.resolve({ scheduleId: "sched-1" }) },
      );
      const patchRes = await itemPatch(
        new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
          method: "PATCH",
          body: "{broken-json",
        }),
        { params: Promise.resolve({ scheduleId: "sched-1" }) },
      );
      const delRes = await itemDelete(
        new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
          method: "DELETE",
        }),
        { params: Promise.resolve({ scheduleId: "sched-1" }) },
      );

      expect(getList.status).toBe(status);
      expect(await getList.json()).toMatchObject({ code });
      expect(postRes.status).toBe(status);
      expect(await postRes.json()).toMatchObject({ code });
      expect(getItem.status).toBe(status);
      expect(await getItem.json()).toMatchObject({ code });
      expect(patchRes.status).toBe(status);
      expect(await patchRes.json()).toMatchObject({ code });
      expect(delRes.status).toBe(status);
      expect(await delRes.json()).toMatchObject({ code });
    }

    expect(requireGlobalRole).toHaveBeenCalledTimes(10);
    for (const call of requireGlobalRole.mock.calls) {
      expect(call).toEqual(["admin"]);
    }
    expect(listAdminSchedules).not.toHaveBeenCalled();
    expect(getScheduleById).not.toHaveBeenCalled();
    expect(getActiveScheduleProjectId).not.toHaveBeenCalled();
    expect(createSchedule).not.toHaveBeenCalled();
    expect(updateSchedule).not.toHaveBeenCalled();
    expect(deleteSchedule).not.toHaveBeenCalled();
  });

  it("lists schedules with projectId and state filters and rejects NUL projectId on GET", async () => {
    listAdminSchedules.mockResolvedValue([sampleAdminDto]);

    const res = await listGet(
      new NextRequest(
        "http://localhost/api/admin/run-schedules?projectId=proj-1&state=active",
      ),
    );

    expect(res.status).toBe(200);
    expect(listAdminSchedules).toHaveBeenCalledWith({
      projectId: "proj-1",
      state: "active",
    });
    expect(await res.json()).toEqual({ schedules: [sampleAdminDto] });

    const nulRes = await listGet(
      new NextRequest(
        "http://localhost/api/admin/run-schedules?projectId=bad%00id",
      ),
    );

    expect(nulRes.status).toBe(422);
    expect(await nulRes.json()).toMatchObject({ code: "CONFIG" });
  });

  it("creates a project schedule via service on POST and trims cronExpr/timezone", async () => {
    createSchedule.mockResolvedValue({ id: "sched-1" });
    getProjectScheduleDTO.mockResolvedValue(sampleDto);

    const res = await createPost(
      new NextRequest("http://localhost/api/admin/run-schedules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          taskId: "task-1",
          cronExpr: "  0 3 * * *  ",
          timezone: " UTC ",
        }),
      }),
    );

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ schedule: sampleDto });
    expect(createSchedule).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        taskId: "task-1",
        cronExpr: "0 3 * * *",
        timezone: "UTC",
        actorUserId: "admin-1",
      }),
    );
  });

  it("maps POST validation failures to 422 and archived/terminal preconditions to 409", async () => {
    const unknownKey = await createPost(
      new NextRequest("http://localhost/api/admin/run-schedules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          taskId: "task-1",
          cronExpr: "0 3 * * *",
          timezone: "UTC",
          extra: true,
        }),
      }),
    );

    expect(unknownKey.status).toBe(422);
    expect(await unknownKey.json()).toMatchObject({ code: "CONFIG" });

    const nulCron = await createPost(
      new NextRequest("http://localhost/api/admin/run-schedules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          taskId: "task-1",
          cronExpr: "0 3 * * *\u0000",
          timezone: "UTC",
        }),
      }),
    );

    expect(nulCron.status).toBe(422);
    expect(await nulCron.json()).toMatchObject({ code: "CONFIG" });

    createSchedule.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "Active project not found: archived"),
    );

    const archived = await createPost(
      new NextRequest("http://localhost/api/admin/run-schedules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "archived",
          taskId: "task-1",
          cronExpr: "0 3 * * *",
          timezone: "UTC",
        }),
      }),
    );

    expect(archived.status).toBe(409);
    expect(await archived.json()).toMatchObject({ code: "PRECONDITION" });
  });

  it("returns bare 404 { message } matching OpenAPI NotFoundBody on missing/archived schedule", async () => {
    getScheduleById.mockResolvedValue(null);
    getActiveScheduleProjectId.mockResolvedValue(null);

    const getRes = await itemGet(
      new NextRequest("http://localhost/api/admin/run-schedules/missing"),
      { params: Promise.resolve({ scheduleId: "missing" }) },
    );
    const patchRes = await itemPatch(
      new NextRequest("http://localhost/api/admin/run-schedules/missing", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
      { params: Promise.resolve({ scheduleId: "missing" }) },
    );
    const delRes = await itemDelete(
      new NextRequest("http://localhost/api/admin/run-schedules/missing", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ scheduleId: "missing" }) },
    );

    expect(getRes.status).toBe(404);
    expect(await getRes.json()).toEqual({ message: "schedule not found" });
    expect(patchRes.status).toBe(404);
    expect(await patchRes.json()).toEqual({ message: "schedule not found" });
    expect(delRes.status).toBe(404);
    expect(await delRes.json()).toEqual({ message: "schedule not found" });
  });

  it("rejects empty PATCH bodies, unknown keys, and invalid scheduleId across GET/PATCH/DELETE with 422", async () => {
    const emptyPatch = await itemPatch(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(emptyPatch.status).toBe(422);
    expect(await emptyPatch.json()).toMatchObject({ code: "CONFIG" });

    const unknownPatchKey = await itemPatch(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, unknownField: 1 }),
      }),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(unknownPatchKey.status).toBe(422);
    expect(await unknownPatchKey.json()).toMatchObject({ code: "CONFIG" });

    for (const badId of ["bad\0id", "x".repeat(129)]) {
      const getBad = await itemGet(
        new NextRequest("http://localhost/api/admin/run-schedules/bad"),
        { params: Promise.resolve({ scheduleId: badId }) },
      );
      const patchBad = await itemPatch(
        new NextRequest("http://localhost/api/admin/run-schedules/bad", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        }),
        { params: Promise.resolve({ scheduleId: badId }) },
      );
      const delBad = await itemDelete(
        new NextRequest("http://localhost/api/admin/run-schedules/bad", {
          method: "DELETE",
        }),
        { params: Promise.resolve({ scheduleId: badId }) },
      );

      expect(getBad.status).toBe(422);
      expect(await getBad.json()).toMatchObject({ code: "CONFIG" });
      expect(patchBad.status).toBe(422);
      expect(await patchBad.json()).toMatchObject({ code: "CONFIG" });
      expect(delBad.status).toBe(422);
      expect(await delBad.json()).toMatchObject({ code: "CONFIG" });
    }
  });

  it("updates and deletes an existing schedule via service and returns 404 if post-update DTO disappears", async () => {
    getActiveScheduleProjectId.mockResolvedValue("proj-1");
    updateSchedule.mockResolvedValue({ id: "sched-1" });
    getProjectScheduleDTO.mockResolvedValueOnce({
      ...sampleDto,
      enabled: false,
    });
    deleteSchedule.mockResolvedValue(true);

    const patchRes = await itemPatch(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(patchRes.status).toBe(200);
    expect(await patchRes.json()).toEqual({
      schedule: { ...sampleDto, enabled: false },
    });
    expect(updateSchedule).toHaveBeenCalledWith(
      "proj-1",
      "sched-1",
      { enabled: false },
      { actorUserId: "admin-1" },
    );

    getProjectScheduleDTO.mockResolvedValueOnce(null);
    const vanishedRes = await itemPatch(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      }),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(vanishedRes.status).toBe(404);
    expect(await vanishedRes.json()).toEqual({ message: "schedule not found" });

    const delRes = await itemDelete(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true });
    expect(deleteSchedule).toHaveBeenCalledWith("proj-1", "sched-1", {
      actorUserId: "admin-1",
    });
  });

  it("handles GET 200, concurrent archive/delete 404 races on PATCH/DELETE/POST, and 500 CRASH", async () => {
    getScheduleById.mockResolvedValue({
      projectId: "proj-1",
      schedule: sampleDto,
    });
    getActiveScheduleProjectId.mockResolvedValue("proj-1");

    const getRes = await itemGet(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1"),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ schedule: sampleDto });

    updateSchedule.mockResolvedValueOnce(null);
    const racePatch = await itemPatch(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      }),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(racePatch.status).toBe(404);
    expect(await racePatch.json()).toEqual({ message: "schedule not found" });

    deleteSchedule.mockResolvedValueOnce(false);
    const raceDel = await itemDelete(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(raceDel.status).toBe(404);
    expect(await raceDel.json()).toEqual({ message: "schedule not found" });

    createSchedule.mockResolvedValueOnce({ id: "sched-gone" });
    getProjectScheduleDTO.mockResolvedValueOnce(null);
    const racePost = await createPost(
      new NextRequest("http://localhost/api/admin/run-schedules", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: "proj-1",
          taskId: "task-1",
          cronExpr: "0 3 * * *",
          timezone: "UTC",
        }),
      }),
    );

    expect(racePost.status).toBe(404);
    expect(await racePost.json()).toEqual({ message: "schedule not found" });

    listAdminSchedules.mockRejectedValueOnce(new Error("db down"));
    const listCrash = await listGet(
      new NextRequest("http://localhost/api/admin/run-schedules"),
    );

    expect(listCrash.status).toBe(500);
    expect(await listCrash.json()).toEqual({
      code: "CRASH",
      message: "internal error",
    });

    getScheduleById.mockRejectedValueOnce(new Error("db down"));
    const itemCrash = await itemGet(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1"),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(itemCrash.status).toBe(500);
    expect(await itemCrash.json()).toEqual({
      code: "CRASH",
      message: "internal error",
    });
  });
});
