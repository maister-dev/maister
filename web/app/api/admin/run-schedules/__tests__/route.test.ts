import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";

const requireGlobalRole = vi.fn();
const listAdminSchedules = vi.fn();
const getProjectScheduleDTO = vi.fn();
const getScheduleById = vi.fn();
const createSchedule = vi.fn();
const updateSchedule = vi.fn();
const deleteSchedule = vi.fn();
const selectWhere = vi.fn();

vi.mock("@/lib/authz", () => ({
  requireGlobalRole: (...args: unknown[]) => requireGlobalRole(...args),
}));

vi.mock("@/lib/run-schedules/queries", () => ({
  listAdminSchedules: (...args: unknown[]) => listAdminSchedules(...args),
  getProjectScheduleDTO: (...args: unknown[]) => getProjectScheduleDTO(...args),
  getScheduleById: (...args: unknown[]) => getScheduleById(...args),
}));

vi.mock("@/lib/run-schedules/service", () => ({
  createSchedule: (...args: unknown[]) => createSchedule(...args),
  updateSchedule: (...args: unknown[]) => updateSchedule(...args),
  deleteSchedule: (...args: unknown[]) => deleteSchedule(...args),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: (...args: unknown[]) => selectWhere(...args),
      }),
    }),
  }),
}));

import { GET as listGet, POST as createPost } from "../route";
import {
  DELETE as itemDelete,
  GET as itemGet,
  PATCH as itemPatch,
} from "../[scheduleId]/route";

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

describe("/api/admin/run-schedules routes (ADR-241)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireGlobalRole.mockResolvedValue({ id: "admin-1", role: "admin" });
    selectWhere.mockResolvedValue([{ id: "proj-1" }]);
  });

  it("enforces auth-first before JSON parsing on POST and PATCH", async () => {
    requireGlobalRole.mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "admin required"),
    );

    const postRes = await createPost(
      new NextRequest("http://localhost/api/admin/run-schedules", {
        method: "POST",
        body: "{broken-json",
      }),
    );

    expect(postRes.status).toBe(403);

    const patchRes = await itemPatch(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
        method: "PATCH",
        body: "{broken-json",
      }),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(patchRes.status).toBe(403);
  });

  it("lists schedules with projectId and state filters on GET", async () => {
    listAdminSchedules.mockResolvedValue([sampleDto]);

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
    expect(await res.json()).toEqual({ schedules: [sampleDto] });
  });

  it("creates a project schedule via service on POST", async () => {
    createSchedule.mockResolvedValue({ id: "sched-1" });
    getProjectScheduleDTO.mockResolvedValue(sampleDto);

    const res = await createPost(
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

    expect(res.status).toBe(201);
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

  it("returns 404 on missing schedule for GET, PATCH, DELETE", async () => {
    getScheduleById.mockResolvedValue(null);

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
    expect(patchRes.status).toBe(404);
    expect(delRes.status).toBe(404);
  });

  it("updates and deletes an existing schedule via service", async () => {
    getScheduleById.mockResolvedValue({
      projectId: "proj-1",
      schedule: sampleDto,
    });
    updateSchedule.mockResolvedValue({ id: "sched-1" });
    getProjectScheduleDTO.mockResolvedValue({ ...sampleDto, enabled: false });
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
    expect(updateSchedule).toHaveBeenCalledWith(
      "proj-1",
      "sched-1",
      { enabled: false },
      { actorUserId: "admin-1" },
    );

    const delRes = await itemDelete(
      new NextRequest("http://localhost/api/admin/run-schedules/sched-1", {
        method: "DELETE",
      }),
      { params: Promise.resolve({ scheduleId: "sched-1" }) },
    );

    expect(delRes.status).toBe(200);
    expect(deleteSchedule).toHaveBeenCalledWith("proj-1", "sched-1", {
      actorUserId: "admin-1",
    });
  });
});
