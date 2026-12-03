import type { ProjectAction } from "@/lib/authz";

import { getTableName, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { domainEvents, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  linkScratchTaskSchema,
  patchScratchVisibilitySchema,
  SCRATCH_VISIBILITIES,
  scratchVisibilitySchema,
} from "@/lib/scratch-runs/visibility-contract";
import {
  assertScratchRunVisibleForActor,
  authorizeProjectScratchRun,
  canViewerReadScratchRun,
  isRunUnavailableError,
  runIdVisibleToViewerSql,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";

const authzMocks = vi.hoisted(() => ({
  requireProjectAction: vi.fn(),
  requireProjectActionForUser: vi.fn(),
}));

vi.mock("@/lib/authz", () => ({
  requireProjectAction: authzMocks.requireProjectAction,
  requireProjectActionForUser: authzMocks.requireProjectActionForUser,
}));

type FakeTables = {
  runs: Array<Record<string, unknown>>;
  scratch_runs: Array<Record<string, unknown>>;
  project_members: Array<Record<string, unknown>>;
  users: Array<Record<string, unknown>>;
};

function makeFakeDb(tables: FakeTables) {
  const select = () => ({
    from: (table: unknown) => {
      const tableName = getTableName(table as never) as keyof FakeTables;
      const rows = tables[tableName] ?? [];

      return {
        where: () => Promise.resolve(rows),
        leftJoin: () => {
          throw new TypeError("fakeDb.leftJoin is not a function");
        },
        innerJoin: () => {
          throw new TypeError("fakeDb.innerJoin is not a function");
        },
      };
    },
  });

  return { select } as unknown as Parameters<
    typeof authorizeProjectScratchRun
  >[0];
}

describe("visibility-contract schemas", () => {
  it("exposes closed private|project visibility enum and strict request schemas", () => {
    expect(SCRATCH_VISIBILITIES).toEqual(["private", "project"]);
    expect(scratchVisibilitySchema.parse("private")).toBe("private");
    expect(scratchVisibilitySchema.parse("project")).toBe("project");
    expect(() => scratchVisibilitySchema.parse("public")).toThrow();
    expect(() => scratchVisibilitySchema.parse("")).toThrow();

    expect(
      patchScratchVisibilitySchema.parse({ visibility: "project" }),
    ).toEqual({ visibility: "project" });
    expect(() =>
      patchScratchVisibilitySchema.parse({
        visibility: "project",
        extra: true,
      }),
    ).toThrow();

    const taskId = "11111111-1111-4111-8111-111111111111";

    expect(linkScratchTaskSchema.parse({ taskId })).toEqual({ taskId });
    expect(() =>
      linkScratchTaskSchema.parse({ taskId: "not-a-uuid" }),
    ).toThrow();
    expect(() =>
      linkScratchTaskSchema.parse({ taskId, extra: "nope" }),
    ).toThrow();
  });
});

describe("unavailableScratchRun & isRunUnavailableError", () => {
  it("constructs PRECONDITION { reason: 'run_unavailable' } and matches only that shape", () => {
    const err = unavailableScratchRun();

    expect(err).toBeInstanceOf(MaisterError);
    expect(err.code).toBe("PRECONDITION");
    expect(err.details).toEqual({ reason: "run_unavailable" });
    expect(isRunUnavailableError(err)).toBe(true);

    expect(
      isRunUnavailableError(
        new MaisterError("PRECONDITION", "other", {
          details: { reason: "linked_task_requires_project_visibility" },
        }),
      ),
    ).toBe(false);
    expect(
      isRunUnavailableError(
        new MaisterError("CONFLICT", "conflict", {
          details: { reason: "run_unavailable" },
        }),
      ),
    ).toBe(false);
    expect(isRunUnavailableError(new Error("run_unavailable"))).toBe(false);
  });
});

describe("canViewerReadScratchRun", () => {
  it("enforces fail-closed matrix across visibility, author, teammate, and null viewer", () => {
    expect(
      canViewerReadScratchRun({
        visibility: "project",
        createdByUserId: "author-1",
        viewerUserId: "teammate-1",
      }),
    ).toBe(true);
    expect(
      canViewerReadScratchRun({
        visibility: "project",
        createdByUserId: "author-1",
        viewerUserId: null,
      }),
    ).toBe(true);
    expect(
      canViewerReadScratchRun({
        visibility: "private",
        createdByUserId: "author-1",
        viewerUserId: "author-1",
      }),
    ).toBe(true);
    expect(
      canViewerReadScratchRun({
        visibility: "private",
        createdByUserId: "author-1",
        viewerUserId: "teammate-1",
      }),
    ).toBe(false);
    // VIS-06: non-personal token (viewerUserId === null) must fail closed on private.
    expect(
      canViewerReadScratchRun({
        visibility: "private",
        createdByUserId: "author-1",
        viewerUserId: null,
      }),
    ).toBe(false);
    expect(
      canViewerReadScratchRun({
        visibility: "private",
        createdByUserId: null,
        viewerUserId: "author-1",
      }),
    ).toBe(false);
    // EDGE-VIS-12: missing visibility fails closed even for matching user.
    expect(
      canViewerReadScratchRun({
        visibility: null,
        createdByUserId: "author-1",
        viewerUserId: "author-1",
      }),
    ).toBe(false);
  });
});

describe("authorizeProjectScratchRun", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authzMocks.requireProjectAction.mockResolvedValue({
      user: { id: "author-1", role: "member" },
      role: "member",
    });
    authzMocks.requireProjectActionForUser.mockResolvedValue({
      user: { id: "author-1", role: "member" },
      role: "member",
    });
  });

  it("queries runs and scratch_runs without .leftJoin and fails closed on missing run or scratch row (EDGE-VIS-12)", async () => {
    const missingRunDb = makeFakeDb({
      runs: [],
      scratch_runs: [],
      project_members: [],
      users: [],
    });

    await expect(
      authorizeProjectScratchRun(
        missingRunDb,
        "run-1",
        "author-1",
        "readScratchRun",
      ),
    ).rejects.toSatisfy(isRunUnavailableError);

    const orphanScratchDb = makeFakeDb({
      runs: [
        {
          id: "run-1",
          runKind: "scratch",
          projectId: "proj-1",
          createdByUserId: "author-1",
        },
      ],
      scratch_runs: [],
      project_members: [
        { userId: "author-1", projectId: "proj-1", role: "member" },
      ],
      users: [
        {
          id: "author-1",
          role: "member",
          accountStatus: "active",
          mustChangePassword: false,
        },
      ],
    });

    await expect(
      authorizeProjectScratchRun(
        orphanScratchDb,
        "run-1",
        "author-1",
        "readScratchRun",
      ),
    ).rejects.toSatisfy(isRunUnavailableError);
    expect(authzMocks.requireProjectActionForUser).not.toHaveBeenCalled();
  });

  it("denies private non-authors (including global admins) BEFORE calling project RBAC (VIS-05, EDGE-VIS-01)", async () => {
    authzMocks.requireProjectActionForUser.mockResolvedValue({
      user: { id: "admin-1", role: "admin" },
      role: "owner",
    });

    const db = makeFakeDb({
      runs: [
        {
          id: "run-1",
          runKind: "scratch",
          projectId: "proj-1",
          createdByUserId: "author-1",
        },
      ],
      scratch_runs: [
        {
          runId: "run-1",
          projectId: "proj-1",
          createdByUserId: "author-1",
          visibility: "private",
          linkedTaskId: null,
          visibilityChangedAt: null,
          visibilityChangedBy: null,
        },
      ],
      project_members: [],
      users: [
        {
          id: "admin-1",
          role: "admin",
          accountStatus: "active",
          mustChangePassword: false,
        },
      ],
    });

    await expect(
      authorizeProjectScratchRun(db, "run-1", "admin-1", "readScratchRun"),
    ).rejects.toSatisfy(isRunUnavailableError);
    expect(authzMocks.requireProjectActionForUser).not.toHaveBeenCalled();
    expect(authzMocks.requireProjectAction).not.toHaveBeenCalled();
  });

  it("handles null viewerUserId (non-personal tokens): denies private (404), allows project (VIS-06)", async () => {
    const privateDb = makeFakeDb({
      runs: [
        {
          id: "run-priv",
          runKind: "scratch",
          projectId: "proj-1",
          createdByUserId: "author-1",
        },
      ],
      scratch_runs: [
        {
          runId: "run-priv",
          projectId: "proj-1",
          createdByUserId: "author-1",
          visibility: "private",
          linkedTaskId: null,
          visibilityChangedAt: null,
          visibilityChangedBy: null,
        },
      ],
      project_members: [],
      users: [],
    });

    await expect(
      authorizeProjectScratchRun(privateDb, "run-priv", null, "readScratchRun"),
    ).rejects.toSatisfy(isRunUnavailableError);

    const projectDb = makeFakeDb({
      runs: [
        {
          id: "run-proj",
          runKind: "scratch",
          projectId: "proj-1",
          createdByUserId: "author-1",
        },
      ],
      scratch_runs: [
        {
          runId: "run-proj",
          projectId: "proj-1",
          createdByUserId: "author-1",
          visibility: "project",
          linkedTaskId: null,
          visibilityChangedAt: null,
          visibilityChangedBy: null,
        },
      ],
      project_members: [],
      users: [],
    });

    const authorized = await authorizeProjectScratchRun(
      projectDb,
      "run-proj",
      null,
      "readScratchRun",
    );

    expect(authorized).toMatchObject({
      runId: "run-proj",
      visibility: "project",
      isOwn: false,
      access: null,
    });
    expect(authzMocks.requireProjectActionForUser).not.toHaveBeenCalled();
  });

  it("distinguishes private author removed from project (404 EDGE-VIS-02) vs demoted to viewer (403 EDGE-VIS-03)", async () => {
    authzMocks.requireProjectActionForUser.mockImplementation(
      async (_userId: string, _projectId: string, action: ProjectAction) => {
        if (action === "readScratchRun") {
          return { user: { id: "author-1", role: "member" }, role: "viewer" };
        }
        throw new MaisterError("UNAUTHORIZED", "Requires project role member");
      },
    );

    const demotedDb = makeFakeDb({
      runs: [
        {
          id: "run-1",
          runKind: "scratch",
          projectId: "proj-1",
          createdByUserId: "author-1",
        },
      ],
      scratch_runs: [
        {
          runId: "run-1",
          projectId: "proj-1",
          createdByUserId: "author-1",
          visibility: "private",
          linkedTaskId: null,
          visibilityChangedAt: null,
          visibilityChangedBy: null,
        },
      ],
      project_members: [
        { userId: "author-1", projectId: "proj-1", role: "viewer" },
      ],
      users: [
        {
          id: "author-1",
          role: "member",
          accountStatus: "active",
          mustChangePassword: false,
        },
      ],
    });

    const readOk = await authorizeProjectScratchRun(
      demotedDb,
      "run-1",
      "author-1",
      "readScratchRun",
    );

    expect(readOk.isOwn).toBe(true);

    const mutateErr = await authorizeProjectScratchRun(
      demotedDb,
      "run-1",
      "author-1",
      "operateScratchRun",
    ).catch((e: unknown) => e);

    expect(mutateErr).toBeInstanceOf(MaisterError);
    expect((mutateErr as MaisterError).code).toBe("UNAUTHORIZED");
    expect(isRunUnavailableError(mutateErr)).toBe(false);

    authzMocks.requireProjectActionForUser.mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "Not a project member"),
    );
    const removedDb = makeFakeDb({
      runs: [
        {
          id: "run-1",
          runKind: "scratch",
          projectId: "proj-1",
          createdByUserId: "author-1",
        },
      ],
      scratch_runs: [
        {
          runId: "run-1",
          projectId: "proj-1",
          createdByUserId: "author-1",
          visibility: "private",
          linkedTaskId: null,
          visibilityChangedAt: null,
          visibilityChangedBy: null,
        },
      ],
      project_members: [],
      users: [
        {
          id: "author-1",
          role: "member",
          accountStatus: "active",
          mustChangePassword: false,
        },
      ],
    });

    await expect(
      authorizeProjectScratchRun(
        removedDb,
        "run-1",
        "author-1",
        "readScratchRun",
      ),
    ).rejects.toSatisfy(isRunUnavailableError);
  });

  it("supports allowMissingScratchRowForNonScratch and authMode: 'session'", async () => {
    const flowDb = makeFakeDb({
      runs: [
        {
          id: "flow-1",
          runKind: "flow",
          projectId: "proj-1",
          createdByUserId: "author-1",
        },
      ],
      scratch_runs: [],
      project_members: [],
      users: [],
    });

    await expect(
      authorizeProjectScratchRun(flowDb, "flow-1", "author-1", "readBoard"),
    ).rejects.toSatisfy(isRunUnavailableError);

    const flowAllowed = await authorizeProjectScratchRun(
      flowDb,
      "flow-1",
      "author-1",
      "readBoard",
      { allowMissingScratchRowForNonScratch: true, authMode: "session" },
    );

    expect(flowAllowed.visibility).toBeNull();
    expect(authzMocks.requireProjectAction).toHaveBeenCalledWith(
      "proj-1",
      "readBoard",
    );
    expect(authzMocks.requireProjectActionForUser).not.toHaveBeenCalled();
  });
});

describe("assertScratchRunVisibleForActor", () => {
  it("allows non-scratch and visible scratches while failing closed on private non-author and missing scratch row", async () => {
    const nonScratchDb = makeFakeDb({
      runs: [
        {
          id: "flow-1",
          runKind: "flow",
          projectId: "proj-1",
          createdByUserId: "author-1",
        },
      ],
      scratch_runs: [],
      project_members: [],
      users: [],
    });

    await expect(
      assertScratchRunVisibleForActor(nonScratchDb, "flow-1", "other-user"),
    ).resolves.toBeUndefined();

    const privateDb = makeFakeDb({
      runs: [
        {
          id: "run-1",
          runKind: "scratch",
          projectId: "proj-1",
          createdByUserId: "author-1",
        },
      ],
      scratch_runs: [
        {
          runId: "run-1",
          projectId: "proj-1",
          createdByUserId: "author-1",
          visibility: "private",
        },
      ],
      project_members: [],
      users: [],
    });

    await expect(
      assertScratchRunVisibleForActor(privateDb, "run-1", "author-1"),
    ).resolves.toBeUndefined();
    await expect(
      assertScratchRunVisibleForActor(privateDb, "run-1", "admin-1"),
    ).rejects.toSatisfy(isRunUnavailableError);
    await expect(
      assertScratchRunVisibleForActor(privateDb, "run-1", null),
    ).rejects.toSatisfy(isRunUnavailableError);
  });
});

describe("runIdVisibleToViewerSql", () => {
  it("accepts Drizzle PgColumn and SQL expressions and produces viewer-scoped SQL", () => {
    const dialect = new PgDialect();

    const domainEventQuery = dialect.sqlToQuery(
      runIdVisibleToViewerSql(domainEvents.runId, "user-1"),
    );

    expect(domainEventQuery.sql).toContain('"domain_events"."run_id" IS NULL');
    expect(domainEventQuery.sql).toContain('"_vis_sr".created_by_user_id = $1');
    expect(domainEventQuery.params).toEqual(["user-1"]);

    const runColumnQuery = dialect.sqlToQuery(
      runIdVisibleToViewerSql(runs.id, null),
    );

    expect(runColumnQuery.sql).toContain('"runs"."id" IS NULL');
    expect(runColumnQuery.sql).toContain(`"_vis_sr".visibility = 'project'`);
    expect(runColumnQuery.params).toEqual([]);

    const rawSqlQuery = dialect.sqlToQuery(
      runIdVisibleToViewerSql(sql`v.run_id`, "user-2"),
    );

    expect(rawSqlQuery.sql).toContain("v.run_id IS NULL");
    expect(rawSqlQuery.params).toEqual(["user-2"]);
  });
});
