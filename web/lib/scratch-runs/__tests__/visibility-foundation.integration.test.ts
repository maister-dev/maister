import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { ScratchLaunchInput } from "@/lib/scratch-runs/types";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { canonicalCommandJson } from "../../../../runtime/command-json";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { resolveWorkspaceRefCommittish } from "@/lib/agents/launch";
import * as schema from "@/lib/db/schema";
import {
  lockProjectAutomationSource,
  projectAutomationEventIsAvailable,
} from "@/lib/domain-events/project-automation";
import { MaisterError } from "@/lib/errors";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { preserveWorktree } from "@/lib/gc/preserve";
import {
  listVisibleProjectBranches,
  resolveVisibleProjectBase,
  scratchGitIsShared,
} from "@/lib/scratch-runs/project-git-visibility";
import { openTranscriptMessageContent } from "@/lib/runs/transcript-message-content";
import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import {
  launchScratchRunStaged,
  type ScratchRunResponse,
  sendScratchUserMessage,
} from "@/lib/scratch-runs/service";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
  runIdVisibleToViewerSql,
  scratchRunVisibleSql,
} from "@/lib/scratch-runs/visibility";
import { updateScratchRunVisibility } from "@/lib/scratch-runs/visibility-service";
import { resolveTaskLaunchBase } from "@/lib/tasks/launch-agent-resolution";
import {
  seedProjectRow,
  seedRun,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const execFileAsync = promisify(execFile);

const sessionState = vi.hoisted(() => ({
  userId: null as string | null,
}));

vi.mock("@/auth", () => ({
  auth: async () =>
    sessionState.userId ? { user: { id: sessionState.userId } } : null,
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
  closeDb: async () => {},
}));

let testDatabase: StartedPostgresTestDb;
let db: StartedPostgresTestDb["db"];
let fake: FakeExecutionHost;
let hosts: ExecutionHosts;
let tmpRoot: string;
let launchRepoPath: string;
let launchProjectId: string;
const savedEnv: Record<string, string | undefined> = {};

let projectId: string;
let otherProjectId: string;
const authorId = randomUUID();
const memberId = randomUUID();
const viewerId = randomUUID();
const globalAdminId = randomUUID();
const outsiderId = randomUUID();

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);

  return stdout;
}

async function insertScratchFixture(opts: {
  runId?: string;
  projId?: string;
  createdByUserId: string;
  visibility: "private" | "project";
  linkedTaskId?: string | null;
  status?: "Running" | "WaitingForUser" | "Review" | "Done";
}): Promise<string> {
  const runId = opts.runId ?? randomUUID();
  const targetProjectId = opts.projId ?? projectId;

  await seedRun(db, {
    id: runId,
    projectId: targetProjectId,
    runKind: "scratch",
    status: opts.status ?? "Running",
  });

  await db.insert(schema.scratchRuns).values({
    runId,
    projectId: targetProjectId,
    initialPrompt: "Sensitive scratch prompt",
    baseBranch: "main",
    baseCommit: "abc1234",
    dialogStatus: "WaitingForUser",
    createdByUserId: opts.createdByUserId,
    visibility: opts.visibility,
    linkedTaskId: opts.linkedTaskId ?? null,
  });

  return runId;
}

async function insertSharedScratchBranch(sourceRunId: string): Promise<string> {
  const sourceMessageId = randomUUID();

  await db.insert(schema.runMessages).values({
    id: sourceMessageId,
    runId: sourceRunId,
    sequence: 1,
    role: "user",
    content: "Create a branch",
  });
  await db.insert(schema.scratchTurnCheckpoints).values({
    runId: sourceRunId,
    sourceMessageId,
    checkpointCommit: "a".repeat(40),
    ordinal: 1,
  });
  const branchId = await insertScratchFixture({
    createdByUserId: authorId,
    visibility: "project",
  });

  await db
    .update(schema.scratchRuns)
    .set({
      branchSourceRunId: sourceRunId,
      branchSourceMessageId: sourceMessageId,
    })
    .where(eq(schema.scratchRuns.runId, branchId));

  return branchId;
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "visibility_foundation",
  });
  db = testDatabase.db;

  const p1 = await seedProjectRow(db, { slug: "vis-proj-1" });
  const p2 = await seedProjectRow(db, { slug: "vis-proj-2" });

  projectId = p1.id;
  otherProjectId = p2.id;

  await db.insert(schema.users).values([
    {
      id: authorId,
      email: `author-${authorId}@example.test`,
      name: "Author User",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: memberId,
      email: `member-${memberId}@example.test`,
      name: "Member User",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: viewerId,
      email: `viewer-${viewerId}@example.test`,
      name: "Viewer User",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: globalAdminId,
      email: `admin-${globalAdminId}@example.test`,
      name: "Global Admin",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    },
    {
      id: outsiderId,
      email: `outsider-${outsiderId}@example.test`,
      name: "Outsider User",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
  ]);

  await db.insert(schema.projectMembers).values([
    { projectId, userId: authorId, role: "member" },
    { projectId, userId: memberId, role: "member" },
    { projectId, userId: viewerId, role: "viewer" },
    { projectId: otherProjectId, userId: authorId, role: "member" },
  ]);

  resetResolverForTests();
  fake = createFakeExecutionHost();
  ({ hosts } = await fakeExecutionHosts(db, { fake }));

  tmpRoot = await mkdtemp(join(tmpdir(), "vis-foundation-"));
  for (const key of [
    "DB_URL",
    "MAISTER_RUNTIME_ROOT",
    "MAISTER_WORKTREES_ROOT",
    "MAISTER_MAX_CONCURRENT_RUNS",
  ]) {
    savedEnv[key] = process.env[key];
  }
  process.env.DB_URL = testDatabase.container.getConnectionUri();
  process.env.MAISTER_RUNTIME_ROOT = join(tmpRoot, "runtime");
  process.env.MAISTER_WORKTREES_ROOT = join(tmpRoot, "worktrees");
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "64";

  launchRepoPath = join(tmpRoot, "repo");
  await execFileAsync("git", ["init", "-q", "-b", "main", launchRepoPath]);
  await git(launchRepoPath, "config", "user.email", "vis@test.local");
  await git(launchRepoPath, "config", "user.name", "Vis Test");
  await git(launchRepoPath, "config", "commit.gpgsign", "false");
  await writeFile(join(launchRepoPath, "README.md"), "# vis\n");
  await git(launchRepoPath, "add", "-A");
  await git(launchRepoPath, "commit", "-q", "-m", "init");

  const runnerId = randomUUID();

  await db
    .insert(schema.platformAcpRunners)
    .values(
      testPlatformRunnerRow(
        runnerId,
        "claude",
      ) as typeof schema.platformAcpRunners.$inferInsert,
    );
  await db.insert(schema.platformRuntimeSettings).values({
    id: "singleton",
    defaultRunnerId: runnerId,
  });

  const launchProj = await seedProjectRow(db, {
    slug: "vis-launch-proj",
    repoPath: launchRepoPath,
  });

  launchProjectId = launchProj.id;
  await db.insert(schema.projectMembers).values([
    { projectId: launchProjectId, userId: authorId, role: "member" },
    { projectId: launchProjectId, userId: memberId, role: "member" },
  ]);
}, 180_000);

afterAll(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await testDatabase?.stop();
  if (tmpRoot) {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Task 1.2: authorizeProjectScratchRun & visibility SQL predicates", () => {
  it("enforces private isolation against teammates and global admins, and project RBAC for shared scratches", async () => {
    const privateRunId = await insertScratchFixture({
      createdByUserId: authorId,
      visibility: "private",
    });
    const projectRunId = await insertScratchFixture({
      createdByUserId: authorId,
      visibility: "project",
    });

    const typedDb = db as unknown as Db;

    // Author reads and operates own private scratch.
    const authAuthor = await authorizeProjectScratchRun(
      typedDb,
      privateRunId,
      authorId,
      "operateScratchRun",
    );

    expect(authAuthor.visibility).toBe("private");
    expect(authAuthor.isOwn).toBe(true);

    // Teammate, viewer, global admin, and null token all get 404 run_unavailable on private scratch.
    for (const deniedViewer of [
      memberId,
      viewerId,
      globalAdminId,
      outsiderId,
      null,
    ]) {
      await expect(
        authorizeProjectScratchRun(
          typedDb,
          privateRunId,
          deniedViewer,
          "readScratchRun",
        ),
      ).rejects.toSatisfy(isRunUnavailableError);
    }

    // Shared project scratch allows member read & operate, viewer read-only, admin read & operate.
    await expect(
      authorizeProjectScratchRun(
        typedDb,
        projectRunId,
        memberId,
        "operateScratchRun",
      ),
    ).resolves.toMatchObject({ visibility: "project", isOwn: false });
    await expect(
      authorizeProjectScratchRun(
        typedDb,
        projectRunId,
        viewerId,
        "readScratchRun",
      ),
    ).resolves.toMatchObject({ visibility: "project", isOwn: false });
    await expect(
      authorizeProjectScratchRun(
        typedDb,
        projectRunId,
        viewerId,
        "operateScratchRun",
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      authorizeProjectScratchRun(
        typedDb,
        projectRunId,
        globalAdminId,
        "operateScratchRun",
      ),
    ).resolves.toMatchObject({ visibility: "project", isOwn: false });
    await expect(
      authorizeProjectScratchRun(typedDb, projectRunId, null, "readScratchRun"),
    ).resolves.toMatchObject({ visibility: "project", access: null });
  });

  it("handles EDGE-VIS-02 (removed private author -> 404) and EDGE-VIS-03 (demoted private author -> read yes, mutate 403)", async () => {
    const tempAuthorId = randomUUID();

    await db.insert(schema.users).values({
      id: tempAuthorId,
      email: `temp-${tempAuthorId}@example.test`,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    await db.insert(schema.projectMembers).values({
      projectId,
      userId: tempAuthorId,
      role: "member",
    });

    const runId = await insertScratchFixture({
      createdByUserId: tempAuthorId,
      visibility: "private",
    });
    const typedDb = db as unknown as Db;

    // Demote author to viewer -> EDGE-VIS-03
    await db
      .update(schema.projectMembers)
      .set({ role: "viewer" })
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, tempAuthorId),
        ),
      );

    await expect(
      authorizeProjectScratchRun(
        typedDb,
        runId,
        tempAuthorId,
        "readScratchRun",
      ),
    ).resolves.toMatchObject({ isOwn: true });

    const mutateErr = await authorizeProjectScratchRun(
      typedDb,
      runId,
      tempAuthorId,
      "operateScratchRun",
    ).catch((err: unknown) => err);

    expect(mutateErr).toBeInstanceOf(MaisterError);
    expect((mutateErr as MaisterError).code).toBe("UNAUTHORIZED");
    expect(isRunUnavailableError(mutateErr)).toBe(false);

    // Remove author from project_members -> EDGE-VIS-02
    await db
      .delete(schema.projectMembers)
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, tempAuthorId),
        ),
      );

    await expect(
      authorizeProjectScratchRun(
        typedDb,
        runId,
        tempAuthorId,
        "readScratchRun",
      ),
    ).rejects.toSatisfy(isRunUnavailableError);
  });

  it("pins a branched event's project audience at emission and locks its ancestry through automation admission", async () => {
    const rootRunId = await insertScratchFixture({
      createdByUserId: authorId,
      visibility: "project",
    });
    const branchId = await insertSharedScratchBranch(rootRunId);
    const leafId = await insertSharedScratchBranch(branchId);
    const emit = async () => {
      const [event] = await db
        .insert(schema.domainEvents)
        .values({
          projectId,
          runId: leafId,
          kind: "run.done",
          occurredAt: new Date(),
          payload: {},
        })
        .returning();

      return event;
    };

    await db
      .update(schema.scratchRuns)
      .set({ visibility: "private" })
      .where(eq(schema.scratchRuns.runId, rootRunId));
    const privateEvent = await emit();

    await db
      .update(schema.scratchRuns)
      .set({ visibility: "project" })
      .where(eq(schema.scratchRuns.runId, rootRunId));
    expect(privateEvent.payload._maisterProjectAutomationRestricted).toBe(true);
    expect(
      await projectAutomationEventIsAvailable(db, {
        id: privateEvent.id,
        runId: leafId,
        projectId,
      }),
    ).toBe(false);
    const sharedEvent = await emit();

    expect(sharedEvent.payload._maisterProjectAutomationRestricted).toBe(false);
    await db.transaction(async (tx) => {
      await lockProjectAutomationSource(tx, projectId, sharedEvent.id, leafId);
      await expect(
        testDatabase.pool.query(
          "SELECT run_id FROM scratch_runs WHERE run_id=$1 FOR UPDATE NOWAIT",
          [rootRunId],
        ),
      ).rejects.toMatchObject({ code: "55P03" });
    });
  });

  it("filters scratchRunVisibleSql and runIdVisibleToViewerSql across private, project, orphan scratch, flow, and null runId", async () => {
    const pRunId = await insertScratchFixture({
      createdByUserId: authorId,
      visibility: "private",
    });
    const sharedRunId = await insertScratchFixture({
      createdByUserId: authorId,
      visibility: "project",
    });
    const orphanScratchRunId = await seedRun(db, {
      projectId,
      runKind: "scratch",
      status: "Running",
    });
    const flowRunId = await seedRun(db, {
      projectId,
      runKind: "flow",
      status: "Running",
    });

    const targetIds = [pRunId, sharedRunId, orphanScratchRunId, flowRunId];

    const listVisibleViaJoin = async (viewer: string | null) => {
      const res = await db.execute(sql`
        SELECT r.id
        FROM runs r
        LEFT JOIN scratch_runs sr ON sr.run_id = r.id
        WHERE r.id IN (${sql.join(
          targetIds.map((id) => sql`${id}`),
          sql`, `,
        )})
          AND ${scratchRunVisibleSql(viewer, { runs: "r", scratchRuns: "sr" })}
        ORDER BY r.id
      `);

      return res.rows.map((r) => String(r.id));
    };

    const listVisibleViaRunIdCol = async (viewer: string | null) => {
      const res = await db.execute(sql`
        SELECT v.run_id
        FROM (
          VALUES ${sql.join(
            [...targetIds, null].map((id) => sql`(${id}::text)`),
            sql`, `,
          )}
        ) AS v(run_id)
        WHERE ${runIdVisibleToViewerSql(sql`v.run_id`, viewer)}
      `);

      return res.rows.map((r) => (r.run_id === null ? null : String(r.run_id)));
    };

    // Author sees own private, shared project, and flow; NEVER orphan scratch (EDGE-VIS-12).
    expect(new Set(await listVisibleViaJoin(authorId))).toEqual(
      new Set([pRunId, sharedRunId, flowRunId]),
    );
    // Global admin & member & null token NEVER see author's private scratch or orphan scratch.
    for (const viewer of [memberId, globalAdminId, null]) {
      expect(new Set(await listVisibleViaJoin(viewer))).toEqual(
        new Set([sharedRunId, flowRunId]),
      );
    }

    // runIdVisibleToViewerSql allows NULL run_id (e.g. task-only domain_events) and enforces same visibility.
    expect(new Set(await listVisibleViaRunIdCol(authorId))).toEqual(
      new Set([pRunId, sharedRunId, flowRunId, null]),
    );
    expect(new Set(await listVisibleViaRunIdCol(globalAdminId))).toEqual(
      new Set([sharedRunId, flowRunId, null]),
    );
    expect(new Set(await listVisibleViaRunIdCol(null))).toEqual(
      new Set([sharedRunId, flowRunId, null]),
    );
  });
});

describe("Task 1.2: updateScratchRunVisibility & linkScratchRunToTask", () => {
  it("allows author to share private->project, hide project->private, and treats repeated toggles idempotently", async () => {
    const runId = await insertScratchFixture({
      createdByUserId: authorId,
      visibility: "private",
    });
    const typedDb = db as unknown as Db;

    // Non-author on private -> 404 run_unavailable (EDGE-VIS-07)
    await expect(
      updateScratchRunVisibility({
        db: typedDb,
        runId,
        viewerUserId: memberId,
        visibility: "project",
      }),
    ).rejects.toSatisfy(isRunUnavailableError);

    // Author shares private -> project (VIS-13)
    const shared = await updateScratchRunVisibility({
      db: typedDb,
      runId,
      viewerUserId: authorId,
      visibility: "project",
    });

    expect(shared.visibility).toBe("project");
    expect(shared.visibilityChangedAt).toBeInstanceOf(Date);
    expect(shared.visibilityChangedBy).toBe(authorId);

    // Idempotent no-op preserves timestamp
    const idempotent = await updateScratchRunVisibility({
      db: typedDb,
      runId,
      viewerUserId: authorId,
      visibility: "project",
    });

    expect(idempotent.visibilityChangedAt?.getTime()).toBe(
      shared.visibilityChangedAt?.getTime(),
    );

    // Non-author on project -> 403 scratch_visibility_author_only (EDGE-VIS-07)
    await expect(
      updateScratchRunVisibility({
        db: typedDb,
        runId,
        viewerUserId: memberId,
        visibility: "private",
      }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "scratch_visibility_author_only" },
    });

    // Author hides project -> private (VIS-14)
    const hidden = await updateScratchRunVisibility({
      db: typedDb,
      runId,
      viewerUserId: authorId,
      visibility: "private",
    });

    expect(hidden.visibility).toBe("private");
  });

  it("refuses project->private when linked_task_id is set OR product_task_materials exists (EDGE-VIS-06)", async () => {
    const taskId = randomUUID();
    const otherTaskId = randomUUID();

    await db.insert(schema.tasks).values([
      {
        id: taskId,
        projectId,
        number: 101,
        title: "Task 101",
        prompt: "Task prompt",
      },
      {
        id: otherTaskId,
        projectId,
        number: 102,
        title: "Task 102",
        prompt: "Task prompt 2",
      },
    ]);

    const linkedRunId = await insertScratchFixture({
      createdByUserId: authorId,
      visibility: "project",
      linkedTaskId: taskId,
    });
    const materialRunId = await insertScratchFixture({
      createdByUserId: authorId,
      visibility: "project",
      linkedTaskId: null,
    });

    await db.insert(schema.productTaskMaterials).values({
      id: randomUUID(),
      taskId: otherTaskId,
      runId: materialRunId,
      kind: "discussion",
      fingerprint: "a".repeat(64),
      discussion: [{ id: "m1", role: "user", content: "note" }],
    });

    const typedDb = db as unknown as Db;

    await expect(
      updateScratchRunVisibility({
        db: typedDb,
        runId: linkedRunId,
        viewerUserId: authorId,
        visibility: "private",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_linked_to_task" },
    });

    await expect(
      updateScratchRunVisibility({
        db: typedDb,
        runId: materialRunId,
        viewerUserId: authorId,
        visibility: "private",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_linked_to_task" },
    });
  });
});

describe("Task 1.3: launch default, linkedTaskId enforcement, launchDigest replay & sendScratchUserMessage guard", () => {
  function baseLaunchInput(
    overrides: Partial<ScratchLaunchInput> = {},
  ): ScratchLaunchInput {
    return {
      projectId: launchProjectId,
      baseBranch: "main",
      prompt: "",
      reasoningEffort: "high",
      attachments: [],
      ...overrides,
    };
  }

  async function runStagedLaunch(
    body: ScratchLaunchInput,
    userId: string,
  ): Promise<ScratchRunResponse> {
    const gen = launchScratchRunStaged(
      { body, userId },
      { executionHosts: hosts },
    );
    let step = await gen.next();

    while (!step.done) {
      step = await gen.next();
    }

    return step.value;
  }

  it("authorizes local Scratch Git sources through their current visibility", async () => {
    sessionState.userId = authorId;
    const { runId } = await runStagedLaunch(
      baseLaunchInput({ name: "Private draft" }),
      authorId,
    );
    const [workspace] = await db
      .select({
        branch: schema.workspaces.branch,
        path: schema.workspaces.worktreePath,
      })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.runId, runId));

    if (!workspace?.path) throw new Error("Missing Scratch worktree");
    await git(
      workspace.path,
      "commit",
      "--allow-empty",
      "-qm",
      "Fixture revision",
    );
    const commit = (await git(workspace.path, "rev-parse", "HEAD")).trim();

    await git(workspace.path, "tag", "private-draft", commit);
    const source = { db, projectId: launchProjectId, repoPath: launchRepoPath };
    const reader = { ...source, viewerUserId: memberId };
    const [project] = await db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, launchProjectId));

    if (!project) throw new Error("Missing Scratch project");
    if (!workspace.branch) throw new Error("Missing Scratch workspace branch");
    const scratchBranch = workspace.branch;
    const taskBase = () =>
      resolveTaskLaunchBase(
        db,
        project,
        {
          workspace: "worktree",
          baseBranch: scratchBranch,
          targetBranch: "main",
        },
        {},
      );
    const agentBase = () =>
      resolveWorkspaceRefCommittish(db, {
        projectId: launchProjectId,
        repoPath: launchRepoPath,
        agentId: "fixture",
        workspaceRef: scratchBranch,
        trigger: { source: "manual" },
      });

    expect(scratchBranch).toBe(`maister/private-scratch/${runId}`);
    expect(await listVisibleProjectBranches(reader)).not.toContain(
      scratchBranch,
    );
    await expect(taskBase()).rejects.toMatchObject({
      details: { reason: "launch_target_unavailable" },
    });
    await expect(agentBase()).rejects.toMatchObject({
      details: { reason: "project_git_source_unavailable" },
    });
    await expect(
      resolveVisibleProjectBase(reader, commit),
    ).rejects.toMatchObject({
      details: { reason: "project_git_source_unavailable" },
    });
    await expect(
      resolveVisibleProjectBase(reader, "refs/tags/private-draft"),
    ).rejects.toMatchObject({
      details: { reason: "project_git_source_unavailable" },
    });
    sessionState.userId = memberId;
    await expect(
      runStagedLaunch(
        baseLaunchInput({ baseBranch: scratchBranch }),
        memberId,
      ),
    ).rejects.toMatchObject({
      details: { reason: "project_git_source_unavailable" },
    });

    await expect(
      resolveVisibleProjectBase(
        { ...source, viewerUserId: authorId },
        scratchBranch,
      ),
    ).resolves.toBe(commit);

    const bare = join(tmpRoot, "scratch-archive-remote");

    await execFileAsync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    await git(workspace.path, "remote", "add", "origin", bare);
    try {
      const archive = await preserveWorktree({
        runId,
        branch: scratchBranch,
        worktreePath: workspace.path,
        parentRepoPath: launchRepoPath,
        baseRef: "main",
        archivePush: true,
        authorizeArchivePush: () => scratchGitIsShared(db, runId),
      });

      expect(archive).toMatchObject({ ok: true, archivedCommit: commit });
      expect(await git(bare, "for-each-ref", "refs/heads")).toBe("");
    } finally {
      await git(workspace.path, "remote", "remove", "origin");
    }
    await updateScratchRunVisibility({
      db,
      runId,
      viewerUserId: authorId,
      visibility: "project",
    });
    expect(await listVisibleProjectBranches(reader)).toContain(
      scratchBranch,
    );
    await expect(taskBase()).resolves.toMatchObject({ baseCommit: commit });
    await expect(agentBase()).resolves.toBe(commit);
    await expect(
      resolveVisibleProjectBase(reader, scratchBranch),
    ).resolves.toBe(commit);

    const sourceId = await insertScratchFixture({
      projId: launchProjectId, createdByUserId: authorId, visibility: "project",
    });
    const messageId = randomUUID();
    await db.insert(schema.runMessages).values({
      id: messageId, runId: sourceId, role: "user", sequence: 1, content: "Source",
    });
    await db.insert(schema.scratchTurnCheckpoints).values({
      runId: sourceId, sourceMessageId: messageId, ordinal: 1, checkpointCommit: commit,
    });
    await db.update(schema.scratchRuns)
      .set({ branchSourceRunId: sourceId, branchSourceMessageId: messageId })
      .where(eq(schema.scratchRuns.runId, runId));
    const publication = () => assertNativeProjectPublication(() => db, {
      id: runId, projectId: launchProjectId, runKind: "scratch",
    });
    await expect(publication()).resolves.toBeUndefined();
    await updateScratchRunVisibility({
      db, runId: sourceId, viewerUserId: authorId, visibility: "private",
    });
    await expect(publication()).rejects.toMatchObject({
      details: { reason: "native_publication_source_policy" },
    });
    await expect(scratchGitIsShared(db, runId)).resolves.toBe(false);
    await updateScratchRunVisibility({
      db, runId: sourceId, viewerUserId: authorId, visibility: "project",
    });
    // Revoked Brain input still restricts its Git descendants after the parent is shared.
    await db.update(schema.scratchRuns).set({ ambientSources: [{
      tier: "indexed", projectId: launchProjectId, chunkId: randomUUID(),
    }] }).where(eq(schema.scratchRuns.runId, sourceId));
    await expect(publication()).rejects.toMatchObject({
      details: { reason: "native_publication_source_policy" },
    });
    await expect(scratchGitIsShared(db, runId)).resolves.toBe(false);
    await db.update(schema.scratchRuns).set({
      ambientSources: null,
      productSource: {
        runId: randomUUID(), revisionId: randomUUID(), digest: "0".repeat(64),
        targetId: "result", targetLabel: "Removed result",
      },
    }).where(eq(schema.scratchRuns.runId, sourceId));
    await expect(listVisibleProjectBranches(reader)).resolves.not.toContain(workspace.branch);
    await expect(resolveVisibleProjectBase(reader, commit)).rejects.toMatchObject({
      details: { reason: "project_git_source_unavailable" },
    });
  });

  it("resolves a tag-only release commit without exposing an unowned managed Scratch ref", async () => {
    const repoPath = join(tmpRoot, "release-repo");

    await execFileAsync("git", ["init", "-q", "-b", "main", repoPath]);
    await git(repoPath, "config", "user.email", "vis@test.local");
    await git(repoPath, "config", "user.name", "Vis Test");
    await git(repoPath, "config", "commit.gpgsign", "false");
    await git(repoPath, "commit", "--allow-empty", "-qm", "Initial revision");
    await git(repoPath, "switch", "--quiet", "--detach");
    await git(repoPath, "commit", "--allow-empty", "-qm", "Tag-only release");
    const commit = (await git(repoPath, "rev-parse", "HEAD")).trim();

    await git(repoPath, "tag", "-a", "-m", "Release", "v1.0.0");
    await git(repoPath, "switch", "--quiet", "main");
    const { id: projectId } = await seedProjectRow(db, {
      slug: "vis-release-proj",
      repoPath,
    });
    const reader = { db, projectId, repoPath, viewerUserId: memberId };

    for (const source of ["v1.0.0", "refs/tags/v1.0.0", commit]) {
      await expect(resolveVisibleProjectBase(reader, source)).resolves.toBe(
        commit,
      );
    }

    await git(repoPath, "branch", "maister/private-scratch/unowned", commit);
    await expect(
      resolveVisibleProjectBase(reader, "v1.0.0"),
    ).rejects.toMatchObject({
      details: { reason: "project_git_source_unavailable" },
    });
  });

  it("defaults new project scratch launch to 'private', respects explicit 'project', and defaults omitted visibility with linkedTaskId to 'project'", async () => {
    sessionState.userId = authorId;
    const linkedTaskId = randomUUID();

    await db.insert(schema.tasks).values({
      id: linkedTaskId,
      projectId: launchProjectId,
      number: 1,
      title: "Launch linked task",
      prompt: "Task body",
    });

    const defaultRes = await runStagedLaunch(baseLaunchInput(), authorId);

    expect(defaultRes.status.visibility).toBe("private");
    const [defaultRow] = await db
      .select()
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, defaultRes.runId));

    expect(defaultRow?.visibility).toBe("private");

    const explicitProjectRes = await runStagedLaunch(
      baseLaunchInput({ visibility: "project" }),
      authorId,
    );

    expect(explicitProjectRes.status.visibility).toBe("project");

    const linkedDefaultRes = await runStagedLaunch(
      baseLaunchInput({ linkedTaskId }),
      authorId,
    );

    expect(linkedDefaultRes.status.visibility).toBe("project");
    const [linkedRow] = await db
      .select()
      .from(schema.scratchRuns)
      .where(eq(schema.scratchRuns.runId, linkedDefaultRes.runId));

    expect(linkedRow?.visibility).toBe("project");
    expect(linkedRow?.linkedTaskId).toBe(linkedTaskId);
  });

  it("rejects { visibility: 'private', linkedTaskId } BEFORE worktree, DB, or supervisor side effects (EDGE-VIS-04)", async () => {
    sessionState.userId = authorId;
    const taskId = randomUUID();

    await db.insert(schema.tasks).values({
      id: taskId,
      projectId: launchProjectId,
      number: 2,
      title: "Private reject task",
      prompt: "Body",
    });

    const beforeRuns = await db
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(eq(schema.runs.projectId, launchProjectId));
    const callsBefore = fake.calls.length;
    const worktreesDir = join(tmpRoot, "worktrees", "vis-launch-proj");
    const worktreesBefore = await readdir(worktreesDir).catch(() => []);

    const gen = launchScratchRunStaged(
      {
        body: baseLaunchInput({
          visibility: "private",
          linkedTaskId: taskId,
        }),
        userId: authorId,
      },
      { executionHosts: hosts },
    );

    await expect(gen.next()).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "linked_task_requires_project_visibility" },
    });

    const afterRuns = await db
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(eq(schema.runs.projectId, launchProjectId));
    const worktreesAfter = await readdir(worktreesDir).catch(() => []);

    expect(afterRuns).toHaveLength(beforeRuns.length);
    expect(fake.calls).toHaveLength(callsBefore);
    expect(worktreesAfter).toEqual(worktreesBefore);
  });

  it("enforces launchDigest replay parity across omitted vs explicit default visibility and rejects mismatched visibility (EDGE-VIS-05)", async () => {
    sessionState.userId = authorId;
    const launchKey = randomUUID();
    const bodyOmitted = baseLaunchInput({ launchKey });

    const first = await runStagedLaunch(bodyOmitted, authorId);

    expect(first.status.visibility).toBe("private");

    const replayedSame = await runStagedLaunch(
      baseLaunchInput({ launchKey, visibility: "private" }),
      authorId,
    );

    expect(replayedSame.runId).toBe(first.runId);
    expect(replayedSame.status.visibility).toBe("private");

    await expect(
      runStagedLaunch(
        baseLaunchInput({ launchKey, visibility: "project" }),
        authorId,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("replays a retained launch receipt written before visibility was added", async () => {
    sessionState.userId = authorId;
    const launchKey = randomUUID();
    const original = baseLaunchInput({ launchKey });
    const digest = createHash("sha256")
      .update(canonicalCommandJson({ body: original, uploads: [] }))
      .digest("hex");
    const { runId } = await seedScratchRun(db, {
      projectId: launchProjectId,
      createdByUserId: authorId,
      visibility: "project",
    });

    await db
      .update(schema.scratchRuns)
      .set({ launchKey, launchDigest: digest })
      .where(eq(schema.scratchRuns.runId, runId));
    const replay = await runStagedLaunch(original, authorId);

    expect(replay.runId).toBe(runId);
    expect(replay.status.visibility).toBe("project");
    await expect(
      runStagedLaunch({ ...original, visibility: "private" }, authorId),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("enforces visibility in sendScratchUserMessage: denies non-author and global admin on private with 404 run_unavailable, allows author and project teammates", async () => {
    const privateSeed = await seedScratchRun(db, {
      projectId: launchProjectId,
      createdByUserId: authorId,
      visibility: "private",
      status: "Running",
      dialogStatus: "Running",
      repoPath: launchRepoPath,
    });
    const projectSeed = await seedScratchRun(db, {
      projectId: launchProjectId,
      createdByUserId: authorId,
      visibility: "project",
      status: "Running",
      dialogStatus: "Running",
      repoPath: launchRepoPath,
    });

    for (const runId of [privateSeed.runId, projectSeed.runId]) {
      await db.insert(schema.runSessions).values({
        id: randomUUID(),
        runId,
        sessionName: "default",
        hostSessionId: `sup-${runId}`,
        capabilityAgent: "claude",
      });
    }

    // Non-author teammate and global admin get 404 run_unavailable on private scratch.
    for (const deniedUser of [memberId, globalAdminId]) {
      sessionState.userId = deniedUser;
      await expect(
        sendScratchUserMessage({
          runId: privateSeed.runId,
          body: { content: "should be denied", attachments: [] },
          executionHosts: hosts,
        }),
      ).rejects.toSatisfy(isRunUnavailableError);
    }

    // Missing or non-scratch runId also throws 404 run_unavailable (no 404 vs 409 existence oracle).
    sessionState.userId = authorId;
    const flowRunId = await seedRun(db, {
      projectId: launchProjectId,
      runKind: "flow",
      status: "Running",
    });

    for (const unavailableRunId of [randomUUID(), flowRunId]) {
      await expect(
        sendScratchUserMessage({
          runId: unavailableRunId,
          body: { content: "should be unavailable", attachments: [] },
          executionHosts: hosts,
        }),
      ).rejects.toSatisfy(isRunUnavailableError);
    }

    const deniedMsgs = await db
      .select()
      .from(schema.runMessages)
      .where(eq(schema.runMessages.runId, privateSeed.runId));

    expect(deniedMsgs).toHaveLength(0);

    // Author can post to own private scratch.
    sessionState.userId = authorId;
    const authorSent = await sendScratchUserMessage({
      runId: privateSeed.runId,
      body: { content: "author follow-up", attachments: [] },
      executionHosts: hosts,
    });

    expect(authorSent.ok).toBe(true);
    expect(authorSent.delivery).toBe("queued");

    // Teammate member can post to shared project scratch.
    sessionState.userId = memberId;
    const memberSent = await sendScratchUserMessage({
      runId: projectSeed.runId,
      body: { content: "teammate follow-up", attachments: [] },
      executionHosts: hosts,
    });

    expect(memberSent.ok).toBe(true);
    expect(memberSent.delivery).toBe("queued");
  });

  it("rejects a teammate's pending message after the author hides the conversation", async () => {
    const { runId } = await seedScratchRun(db, {
      projectId: launchProjectId,
      createdByUserId: authorId,
      visibility: "project",
      dialogStatus: "Running",
      repoPath: launchRepoPath,
    });

    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId,
      sessionName: "default",
      hostSessionId: `sup-${runId}`,
      capabilityAgent: "claude",
    });

    const enteredHostBinding = Promise.withResolvers<void>();
    const continueHostBinding = Promise.withResolvers<void>();
    const delayedHosts: ExecutionHosts = {
      ...hosts,
      async executionFor(id, options) {
        enteredHostBinding.resolve();
        await continueHostBinding.promise;

        return hosts.executionFor(id, options);
      },
    };

    sessionState.userId = memberId;
    const sending = sendScratchUserMessage({
      runId,
      body: {
        content: "Follow up on the shared conversation",
        attachments: [],
      },
      executionHosts: delayedHosts,
    });

    try {
      await Promise.race([
        enteredHostBinding.promise,
        sending.then(() => {
          throw new Error("Message admission finished before host binding");
        }),
      ]);
      await updateScratchRunVisibility({
        db,
        runId,
        viewerUserId: authorId,
        visibility: "private",
      });
    } finally {
      continueHostBinding.resolve();
    }

    await expect(sending).rejects.toSatisfy(isRunUnavailableError);
    expect(
      await db
        .select()
        .from(schema.runMessages)
        .where(eq(schema.runMessages.runId, runId)),
    ).toHaveLength(0);
  });

  it("revokes a teammate's transcript download before releasing the next chunk", async () => {
    const { runId } = await seedScratchRun(db, {
      projectId: launchProjectId,
      createdByUserId: authorId,
      visibility: "project",
    });
    const messageId = randomUUID();
    const content = `${"x".repeat(16 * 1024)}Tail of conversation`;

    await db.insert(schema.runMessages).values({
      id: messageId,
      runId,
      sequence: 1,
      role: "assistant",
      content,
    });
    const download = await openTranscriptMessageContent({
      userId: memberId,
      runId,
      messageId,
      attempt: undefined,
      signal: new AbortController().signal,
      onError: () => {},
    });
    const reader = download.body.getReader();
    const first = await reader.read();

    expect(first.done).toBe(false);
    expect(first.value?.length).toBeGreaterThan(0);
    expect(first.value?.length).toBeLessThan(download.bytes);
    await updateScratchRunVisibility({
      db,
      runId,
      viewerUserId: authorId,
      visibility: "private",
    });

    await expect(reader.read()).rejects.toSatisfy(isRunUnavailableError);
  });
});

it("retains branch lineage when deleting a source and permits deleting the entire project", async () => {
  const project = await seedProjectRow(db);
  const fixture = { projId: project.id, createdByUserId: authorId, visibility: "private" as const };
  const sourceRunId = await insertScratchFixture(fixture);
  const childRunId = await insertScratchFixture(fixture);
  const messageId = randomUUID();
  await db.insert(schema.runMessages).values({
    id: messageId, runId: sourceRunId, role: "user", content: "source", sequence: 1,
  });
  await db.insert(schema.scratchTurnCheckpoints).values({
    runId: sourceRunId, sourceMessageId: messageId, ordinal: 1, checkpointCommit: "a".repeat(40),
  });
  await db.update(schema.scratchRuns)
    .set({ branchSourceRunId: sourceRunId, branchSourceMessageId: messageId })
    .where(eq(schema.scratchRuns.runId, childRunId));
  await expect(testDatabase.pool.query("DELETE FROM runs WHERE id=$1", [sourceRunId]))
    .rejects.toMatchObject({ code: "23503", constraint: "scratch_runs_branch_source_fk" });
  await db.delete(schema.projects).where(eq(schema.projects.id, project.id));
  expect(await db.select().from(schema.scratchRuns).where(eq(schema.scratchRuns.runId, childRunId))).toEqual([]);
});
