import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const requireGlobalRole = vi.fn();
const getAdminRunScheduleOptions = vi.fn();

vi.mock("@/lib/authz", () => ({
  requireGlobalRole: (...args: unknown[]) => requireGlobalRole(...args),
}));

vi.mock("@/lib/run-schedules/queries", () => ({
  getAdminRunScheduleOptions: (...args: unknown[]) =>
    getAdminRunScheduleOptions(...args),
}));

import { GET } from "../route";

import { MaisterError } from "@/lib/errors";

describe("/api/admin/run-schedules/options (ADR-241)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireGlobalRole.mockResolvedValue({ id: "admin-1", role: "admin" });
  });

  it("returns 401 when unauthenticated and 403 when non-admin", async () => {
    requireGlobalRole.mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "sign in required"),
    );

    const unauth = await GET(
      new NextRequest(
        "http://localhost/api/admin/run-schedules/options?projectId=proj-1",
      ),
    );

    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toMatchObject({ code: "UNAUTHENTICATED" });
    expect(getAdminRunScheduleOptions).not.toHaveBeenCalled();

    requireGlobalRole.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "admin required"),
    );

    const forbidden = await GET(
      new NextRequest(
        "http://localhost/api/admin/run-schedules/options?projectId=proj-1",
      ),
    );

    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: "UNAUTHORIZED" });
    expect(getAdminRunScheduleOptions).not.toHaveBeenCalled();
    expect(requireGlobalRole).toHaveBeenCalledTimes(2);
    expect(requireGlobalRole).toHaveBeenNthCalledWith(1, "admin");
    expect(requireGlobalRole).toHaveBeenNthCalledWith(2, "admin");
  });

  it("returns 422 when projectId is missing, blank, too long, or contains NUL bytes", async () => {
    for (const url of [
      "http://localhost/api/admin/run-schedules/options",
      "http://localhost/api/admin/run-schedules/options?projectId=%20%20",
      "http://localhost/api/admin/run-schedules/options?projectId=bad%00id",
      `http://localhost/api/admin/run-schedules/options?projectId=${"p".repeat(129)}`,
    ]) {
      const res = await GET(new NextRequest(url));

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: "CONFIG" });
    }
    expect(getAdminRunScheduleOptions).not.toHaveBeenCalled();
  });

  it("returns bare 404 when the project is missing or archived", async () => {
    getAdminRunScheduleOptions.mockResolvedValue(null);

    const res = await GET(
      new NextRequest(
        "http://localhost/api/admin/run-schedules/options?projectId=archived-proj",
      ),
    );

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: "project not found" });
  });

  it("returns project metadata, non-terminal tasks, and enabled runners on 200", async () => {
    const payload = {
      project: { id: "proj-1", slug: "alpha", name: "Alpha" },
      tasks: [{ id: "task-1", number: 7, title: "Nightly", status: "Backlog" }],
      runners: [
        { id: "codex-default", label: "codex-default (codex · gpt-5)" },
      ],
    };

    getAdminRunScheduleOptions.mockResolvedValue(payload);

    const res = await GET(
      new NextRequest(
        "http://localhost/api/admin/run-schedules/options?projectId=proj-1",
      ),
    );

    expect(res.status).toBe(200);
    expect(getAdminRunScheduleOptions).toHaveBeenCalledWith("proj-1");
    expect(await res.json()).toEqual(payload);
  });

  it("maps unexpected errors to 500 CRASH", async () => {
    getAdminRunScheduleOptions.mockRejectedValue(new Error("boom"));

    const res = await GET(
      new NextRequest(
        "http://localhost/api/admin/run-schedules/options?projectId=proj-1",
      ),
    );

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      code: "CRASH",
      message: "internal error",
    });
  });
});
