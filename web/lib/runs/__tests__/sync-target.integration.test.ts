import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as fullSchema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const execFileAsync = promisify(execFile);

// Two git helpers are wrapped as spies (default = real, so every other test runs
// the real impl). Both double as deterministic seams for injecting a concurrent
// abandon at an EXACT point in the sync — the only way to test the abandon↔sync
// race without racing real threads and hoping for the interleave:
//   - `remoteBranchHead` is the network ls-remote read of `syncRunTarget`'s
//     step 2 (the lease capture), inside the window between the unlocked
//     eligibility read and the claim tx. (It also lets the lease-fail test force
//     a stale `remoteShaBefore` capture.) The workbench admission's fact loader
//     reads only local refs, so it never consumes a `...Once`.
//   - `aheadBehindCounts` FIRST runs at step 5 (the behind/ahead count) — after
//     the claim commits, before the rebase. Its other call site (inside
//     `verifySyncGate`) runs later, so a `...Once` impl always lands on step 5.
vi.mock("@/lib/worktree", async (orig) => {
  const actual = await orig<typeof import("@/lib/worktree")>();

  return {
    ...actual,
    remoteBranchHead: vi.fn(actual.remoteBranchHead),
    aheadBehindCounts: vi.fn(actual.aheadBehindCounts),
    // The seam for losing the operation's own state inside a conflict (C3).
    rebaseOntoRef: vi.fn(actual.rebaseOntoRef),
  };
});

let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

const authzMocks = vi.hoisted(() => ({
  requireActiveSession: vi.fn(async () => ({
    id: "user-1",
    role: "member",
  })),
  requireProjectAction: vi.fn(async () => undefined),
}));

vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: authzMocks.requireActiveSession,
  requireProjectAction: authzMocks.requireProjectAction,
}));

const {
  addWorktree,
  aheadBehindCounts,
  rebaseOntoRef,
  remoteBranchHead,
  syncOperationInProgress,
} = await import("@/lib/worktree");
// The UNMOCKED module. An injected spy runs its side effect and then defers to the
// real helper through this, so the abandon tests never fake git state.
const actualWorktree =
  await vi.importActual<typeof import("@/lib/worktree")>("@/lib/worktree");
const {
  syncRunTarget,
  assertSyncEligible,
  verifySyncGate,
  pushWithLease,
  acquireSyncDriver,
} = await import("@/lib/runs/sync-target");
const { promoteRun } = await import("@/lib/runs/promote");
const { markAbandoned } = await import("@/lib/runs/state-transitions");
const { claimLifecycleOperation } =
  await import("@/lib/workbench-lifecycle/service");

type LifecycleOperationName =
  import("@/lib/workbench-lifecycle/service").LifecycleOperationName;

const schema = fullSchema as unknown as Record<string, any>;
const { runs, workspaces, tasks, runSyncAttempts } = schema;

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let root: string;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test",
  });
  pool = testDatabase.pool;
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  for (const t of [
    "run_sync_attempts",
    "workspaces",
    "execution_commands",
    "runs",
    "tasks",
    "flows",
    "platform_acp_runners",
    "projects",
    "users",
  ]) {
    await pool.query(`DELETE FROM "${t}"`);
  }
  root = await mkdtemp(join(tmpdir(), `sync-target-${randomUUID()}-`));
  vi.mocked(remoteBranchHead).mockClear();
  vi.mocked(aheadBehindCounts).mockClear();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// ---- git helpers ----------------------------------------------------------

async function git(
  cwd: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, { cwd });
}

async function identity(repo: string): Promise<void> {
  await git(repo, ["config", "user.email", "test@example.test"]);
  await git(repo, ["config", "user.name", "Test User"]);
}

async function headSha(cwd: string, rev = "HEAD"): Promise<string> {
  return (await git(cwd, ["rev-parse", rev])).stdout.trim();
}

// What `--cherry-pick` compares: two commits are "the same change" only when
// their patch ids match.
async function patchId(cwd: string, rev: string): Promise<string> {
  const { stdout } = await execFileAsync(
    "sh",
    ["-c", 'git show "$1" | git patch-id --stable', "patch-id", rev],
    { cwd },
  );

  return stdout.split(" ")[0] ?? "";
}

// A bare remote + a working parent clone with `base` committed on main and
// pushed to origin.
async function initRepoWithRemote(): Promise<{
  remote: string;
  parent: string;
  baseSha: string;
}> {
  const remote = join(root, `remote-${randomUUID()}.git`);
  const parent = join(root, `parent-${randomUUID()}`);

  await git(root, ["init", "--bare", "-b", "main", remote]);
  await git(root, ["clone", remote, parent]);
  await identity(parent);
  await writeFile(join(parent, "base.txt"), "base\n");
  await git(parent, ["add", "base.txt"]);
  await git(parent, ["commit", "-m", "base"]);
  await git(parent, ["push", "-u", "origin", "main"]);

  return { remote, parent, baseSha: await headSha(parent) };
}

// Add a run worktree on `branch` forked from main; optionally commit a feature.
async function addRunWorktree(
  parent: string,
  branch: string,
  opts?: { feature?: boolean },
): Promise<string> {
  const wt = join(root, `wt-${randomUUID()}`);

  await addWorktree({
    projectRepoPath: parent,
    branch,
    worktreePath: wt,
    startPoint: "main",
  });

  if (opts?.feature !== false) {
    await writeFile(join(wt, "feature.txt"), "feature\n");
    await git(wt, ["add", "feature.txt"]);
    await git(wt, ["commit", "-m", "feature commit"]);
  }

  return wt;
}

// Advance origin/main by one commit WITHOUT touching `parent` (via a throwaway
// clone), so a subsequent fetch in `parent` sees origin ahead.
async function advanceOriginMain(
  remote: string,
  file = "adv.txt",
  content = "adv\n",
): Promise<void> {
  const c = join(root, `adv-${randomUUID()}`);

  await git(root, ["clone", remote, c]);
  await identity(c);
  await writeFile(join(c, file), content);
  await git(c, ["add", file]);
  await git(c, ["commit", "-m", `advance ${file}`]);
  await git(c, ["push", "origin", "main"]);
  await rm(c, { recursive: true, force: true });
}

// ---- seed helpers ---------------------------------------------------------

async function seedGraph(parentRepoPath: string): Promise<{
  projectId: string;
  flowId: string;
  runnerId: string;
}> {
  const projectId = randomUUID();
  const runnerId = randomUUID();
  const flowId = randomUUID();

  await db.insert(schema.projects).values({
    id: projectId,
    slug: `p-${projectId.slice(0, 8)}`,
    name: "P",
    repoPath: parentRepoPath,
    mainBranch: "main",
    maisterYamlPath: "/tmp/m.yaml",
    taskKey: `T${projectId
      .replace(/[^0-9A-Za-z]/g, "")
      .slice(0, 7)
      .toUpperCase()}`,
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "g",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/g",
    manifest: {},
    schemaVersion: 1,
  });

  return { projectId, flowId, runnerId };
}

type SeedRunOpts = {
  projectId: string;
  flowId: string;
  worktreePath: string;
  branch: string;
  parentRepoPath: string;
  baseCommit: string;
  targetBranch?: string;
  status?: string;
  runKind?: "flow" | "agent" | "scratch";
  workspaceMode?: "own" | "shared" | null;
  parentRunId?: string | null;
  reviewEnteredAt?: Date | null;
  prUrl?: string | null;
  promotionState?: string;
  lifecycleOperationState?: string;
  lifecycleOperationName?: string | null;
  lifecycleOperationClaimedAt?: Date;
  lifecycleOperationLeaseExpiresAt?: Date;
  lifecycleOperationExpectedRunStatus?: string | null;
  lifecycleOperationAttemptId?: string;
  // ADR-181: the run's base branch (null = unknown) and its publication.
  baseBranch?: string | null;
  published?: { branch: string; remote: string; at?: Date } | null;
  removedAt?: Date | null;
};

async function seedRun(opts: SeedRunOpts): Promise<{
  runId: string;
  workspaceId: string;
}> {
  const runId = randomUUID();
  const taskId = randomUUID();
  const workspaceId = randomUUID();

  await db.insert(tasks).values({
    id: taskId,
    projectId: opts.projectId,
    number: Math.trunc(Math.random() * 1e9) + 1,
    title: "t",
    prompt: "p",
    status: "InFlight",
  });
  await db.insert(runs).values({
    id: runId,
    projectId: opts.projectId,
    taskId,
    flowId: opts.flowId,
    flowVersion: "v1.0.0",
    status: opts.status ?? "Review",
    runKind: opts.runKind ?? "flow",
    workspaceMode: opts.workspaceMode ?? null,
    parentRunId: opts.parentRunId ?? null,
    reviewEnteredAt: opts.reviewEnteredAt ?? null,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    runId,
    projectId: opts.projectId,
    branch: opts.branch,
    worktreePath: opts.worktreePath,
    parentRepoPath: opts.parentRepoPath,
    baseBranch: opts.baseBranch === undefined ? "main" : opts.baseBranch,
    baseCommit: opts.baseCommit,
    removedAt: opts.removedAt ?? null,
    removalKind: opts.removedAt ? "drop" : null,
    ...(opts.published
      ? {
          publishedBranch: opts.published.branch,
          publishedRemote: opts.published.remote,
          publishedAt: opts.published.at ?? new Date(),
        }
      : {}),
    targetBranch: opts.targetBranch ?? "main",
    prUrl: opts.prUrl ?? null,
    promotionState: opts.promotionState ?? "none",
    lifecycleOperationState: opts.lifecycleOperationState ?? "none",
    lifecycleOperationName: opts.lifecycleOperationName ?? null,
    lifecycleOperationAttemptId:
      opts.lifecycleOperationAttemptId ??
      (opts.lifecycleOperationName != null ? randomUUID() : null),
    lifecycleOperationClaimedAt:
      opts.lifecycleOperationClaimedAt ??
      (opts.lifecycleOperationName != null ? new Date() : null),
    lifecycleOperationLeaseExpiresAt:
      opts.lifecycleOperationLeaseExpiresAt ??
      (opts.lifecycleOperationState === "claiming"
        ? new Date(Date.now() + 60_000)
        : null),
    lifecycleOperationExpectedRunStatus:
      opts.lifecycleOperationExpectedRunStatus ??
      (opts.lifecycleOperationState === "claiming" ? "Review" : null),
  });

  return { runId, workspaceId };
}

function actor(): { type: "user"; id: string } {
  return { type: "user", id: "user-1" };
}

async function attemptRows(runId: string): Promise<any[]> {
  return db
    .select()
    .from(runSyncAttempts)
    .where(eq(runSyncAttempts.runId, runId));
}

async function readRun(runId: string): Promise<any> {
  const [row] = await db.select().from(runs).where(eq(runs.id, runId));

  return row;
}

// ---------------------------------------------------------------------------

describe("assertSyncEligible", () => {
  const ws = { removedAt: null } as any;
  const base = {
    status: "Review",
    runKind: "flow",
    parentRunId: null,
    workspaceMode: null,
    isLaunchedLineage: false,
  };

  it("passes an eligible top-level Review flow run", () => {
    expect(() => assertSyncEligible({ ...base }, ws)).not.toThrow();
    expect(() =>
      assertSyncEligible({ ...base, runKind: "agent" }, ws),
    ).not.toThrow();
  });

  it("refuses non-Review, scratch, orchestrator-child, shared, and launched-lineage runs", () => {
    for (const bad of [
      { ...base, status: "Running" },
      { ...base, runKind: "scratch" },
      { ...base, parentRunId: "parent-1" },
      { ...base, workspaceMode: "shared" },
      { ...base, isLaunchedLineage: true },
    ]) {
      expect(() => assertSyncEligible(bad, ws)).toThrow(MaisterError);
      try {
        assertSyncEligible(bad, ws);
      } catch (err) {
        expect((err as MaisterError).code).toBe("PRECONDITION");
      }
    }
  });
});

describe("syncRunTarget — mechanical outcomes", () => {
  it("records an already-delivered patch without rewriting or pushing the PR branch", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const branch = "sync/already-delivered";
    const wt = await addRunWorktree(parent, branch);
    const before = await headSha(wt);

    await git(wt, ["push", "-u", "origin", branch]);
    await advanceOriginMain(remote, "feature.txt", "feature\n");
    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch,
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    const out = await syncRunTarget({ runId, actor: actor(), db, push: true });

    expect(out).toMatchObject({
      outcome: "already_in_target",
      behind: 2,
      pushed: false,
    });
    expect(await headSha(wt)).toBe(before);
    expect((await git(remote, ["rev-parse", branch])).stdout.trim()).toBe(
      before,
    );
    expect((await attemptRows(runId))[0]).toMatchObject({
      phase: "already_in_target",
      headShaBefore: before,
      headShaAfter: before,
      targetSha: (await git(remote, ["rev-parse", "main"])).stdout.trim(),
      pushed: false,
    });
  });

  it("(a) clean rebase behind>0 → synced, base moved, drift cleared", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/a");

    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/a",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    const out = await syncRunTarget({ runId, actor: actor(), db });

    expect(out.outcome).toBe("synced");
    expect(out.behind).toBe(1);
    expect(out.pushed).toBe(false);
    // drift cleared: the run branch now contains the advanced target.
    expect((await aheadBehindCounts(parent, "main", "sync/a")).behind).toBe(0);

    const [row] = await attemptRows(runId);

    expect(row.phase).toBe("succeeded");
    expect(row.strategy).toBe("rebase");
    expect(row.mode).toBe("mechanical");
    expect(await readRun(runId)).toMatchObject({ status: "Review" });
  });

  it("(b) behind===0 → noop, no push, HEAD unchanged", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/b");
    const before = await headSha(wt);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/b",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    const out = await syncRunTarget({ runId, actor: actor(), db });

    expect(out).toMatchObject({ outcome: "noop", behind: 0, pushed: false });
    expect(await headSha(wt)).toBe(before);
    expect((await attemptRows(runId))[0].phase).toBe("succeeded");
  });

  it("(c) divergent local target → PRECONDITION naming both SHAs", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();

    // Local main diverges (local-only commit X); origin/main advances to Y.
    await writeFile(join(parent, "local.txt"), "X\n");
    await git(parent, ["add", "local.txt"]);
    await git(parent, ["commit", "-m", "local-only X"]);
    const localX = await headSha(parent, "main");

    await advanceOriginMain(remote, "y.txt", "Y\n");

    const wt = await addRunWorktree(parent, "sync/c");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/c",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    const originY = await remoteBranchHead({
      projectRepoPath: parent,
      remote: "origin",
      branch: "main",
    });

    // The test is named "naming both SHAs" and used to assert only that a SHA it
    // had read from git itself looked like hex — nothing inspected the message.
    // Both SHAs are the whole point: the operator has to reconcile the target by
    // hand, and cannot without knowing which two commits diverged.
    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      message: expect.stringContaining(localX),
    });
    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(originY as string),
    });

    const [row] = await attemptRows(runId);

    expect(row.phase).toBe("aborted");
  });

  it("(d) dirty worktree → PRECONDITION, no attempt row", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/d");

    await writeFile(join(wt, "dirty.txt"), "uncommitted\n");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/d",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    expect(await attemptRows(runId)).toHaveLength(0);
  });

  it("(i) review_entered_at resets only when HEAD moved", async () => {
    const old = new Date("2020-01-01T00:00:00.000Z");
    const { remote, parent, baseSha } = await initRepoWithRemote();

    // content-moving sync → reset
    const wtA = await addRunWorktree(parent, "sync/i-move");

    await advanceOriginMain(remote);
    const g = await seedGraph(parent);
    const moved = await seedRun({
      projectId: g.projectId,
      flowId: g.flowId,
      worktreePath: wtA,
      branch: "sync/i-move",
      parentRepoPath: parent,
      baseCommit: baseSha,
      reviewEnteredAt: old,
    });

    await syncRunTarget({ runId: moved.runId, actor: actor(), db });

    expect(
      (await readRun(moved.runId)).reviewEnteredAt.getTime(),
    ).toBeGreaterThan(old.getTime());

    // noop sync → unchanged
    const wtB = await addRunWorktree(parent, "sync/i-noop");
    const noop = await seedRun({
      projectId: g.projectId,
      flowId: g.flowId,
      worktreePath: wtB,
      branch: "sync/i-noop",
      parentRepoPath: parent,
      baseCommit: baseSha,
      reviewEnteredAt: old,
    });

    await syncRunTarget({ runId: noop.runId, actor: actor(), db });

    expect((await readRun(noop.runId)).reviewEnteredAt.getTime()).toBe(
      old.getTime(),
    );
  });
});

describe("syncRunTarget — conflict handling", () => {
  async function seedConflict(branch: string): Promise<{
    runId: string;
    wt: string;
    before: string;
  }> {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, branch, { feature: false });

    // run branch edits file.txt one way…
    await writeFile(join(wt, "conf.txt"), "run side\n");
    await git(wt, ["add", "conf.txt"]);
    await git(wt, ["commit", "-m", "run edits conf"]);
    const before = await headSha(wt);

    // …origin/main edits the same file the other way.
    const c = join(root, `conf-${randomUUID()}`);

    await git(root, ["clone", remote, c]);
    await identity(c);
    await writeFile(join(c, "conf.txt"), "main side\n");
    await git(c, ["add", "conf.txt"]);
    await git(c, ["commit", "-m", "main edits conf"]);
    await git(c, ["push", "origin", "main"]);
    await rm(c, { recursive: true, force: true });

    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch,
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    return { runId, wt, before };
  }

  it("(h) agent=false conflict → outcome conflict, clean abort, HEAD restored", async () => {
    const { runId, wt, before } = await seedConflict("sync/h");

    const out = await syncRunTarget({
      runId,
      actor: actor(),
      agent: false,
      db,
    });

    expect(out).toMatchObject({ outcome: "conflict", pushed: false });
    expect(out.behind).toBeGreaterThan(0);
    expect(await headSha(wt)).toBe(before);
    expect(await syncOperationInProgress(wt)).toBe(false);
    expect((await attemptRows(runId))[0].phase).toBe("aborted");
  });

  it("agent=true with no resolver runner configured → EXECUTOR_UNAVAILABLE, clean abort", async () => {
    // Task 10: agent=true launches the AI resolver, which refuses BEFORE spawning
    // a session when no sync runner resolves (this seed has no default/sync
    // runner). The conflicted rebase is aborted and the attempt marked aborted.
    const { runId, wt, before } = await seedConflict("sync/seam");

    await expect(
      syncRunTarget({ runId, actor: actor(), agent: true, db }),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });

    expect(await headSha(wt)).toBe(before);
    expect(await syncOperationInProgress(wt)).toBe(false);
    expect((await attemptRows(runId))[0].phase).toBe("aborted");
  });
});

describe("syncRunTarget — concurrency keystone", () => {
  it("(e) concurrent double-launch → exactly ONE attempt row, loser CONFLICT", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/e");

    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/e",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    const results = await Promise.allSettled([
      syncRunTarget({ runId, actor: actor(), db }),
      syncRunTarget({ runId, actor: actor(), db }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0].reason as MaisterError).code).toBe("CONFLICT");
    // Exactly one attempt row exists — the loser never inserted one.
    expect(await attemptRows(runId)).toHaveLength(1);
  });
});

describe("syncRunTarget — the double fence (both directions)", () => {
  it("(f.1) an active sync claim makes promoteRun refuse CONFLICT", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/f1");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/f1",
      parentRepoPath: parent,
      baseCommit: baseSha,
      runKind: "agent",
      lifecycleOperationState: "claiming",
      lifecycleOperationName: "sync",
    });

    await expect(
      promoteRun(
        runId,
        { mode: "local_merge", targetBranch: "main", autoOnReady: true },
        { sessionUser: { id: "user-1" }, authorize: async () => {} },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("(f.2) promotion_state='claiming' makes syncRunTarget refuse CONFLICT", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/f2");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/f2",
      parentRepoPath: parent,
      baseCommit: baseSha,
      promotionState: "claiming",
    });

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // No attempt row — refused at the claim fence.
    expect(await attemptRows(runId)).toHaveLength(0);
  });

  // #C3: the ADR claims "both directions are matrix tested"; the actual coverage was
  // three point tests. `claiming` was tested and `done` was not — yet `done` is the
  // state a COMPLETED promotion leaves behind, so this is the common one.
  it("(f.2b) promotion_state='done' also makes syncRunTarget refuse CONFLICT", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/f2b");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/f2b",
      parentRepoPath: parent,
      baseCommit: baseSha,
      promotionState: "done",
    });

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await attemptRows(runId)).toHaveLength(0);
  });

  // The carve-out the whole reopen→sync path depends on. `reopened` is neither
  // `claiming` nor `done`, so it must PASS the fence — if it ever started blocking,
  // every existing test would still be green while the feature's headline flow (a
  // conflicted PR is reopened, then re-synced) was dead.
  it("(f.2c) promotion_state='reopened' PASSES the fence — reopen→sync is the point", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/f2c");

    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/f2c",
      parentRepoPath: parent,
      baseCommit: baseSha,
      promotionState: "reopened",
    });

    const out = await syncRunTarget({ runId, actor: actor(), db });

    expect(out.outcome).toBe("synced");
    // It really ran: an attempt row exists and reached a terminal phase.
    const [attempt] = await attemptRows(runId);

    expect(attempt.phase).toBe("succeeded");
  });

  it("(f.3) a shared-slot lifecycle op is refused while sync is claimed", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/f3");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId, workspaceId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/f3",
      parentRepoPath: parent,
      baseCommit: baseSha,
      lifecycleOperationState: "claiming",
      lifecycleOperationName: "sync",
    });

    await expect(
      claimLifecycleOperation({
        runId,
        workspaceId,
        operation: "archive",
        expectedRunStatus: "Review",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  // (f.3) proved `archive` only. The slot is shared by SIX operations, and "sync is
  // mutually exclusive with the other five" is the claim — so enumerate them. Table
  // driven off the exported union, so a seventh operation cannot be added without
  // either appearing here or failing the type.
  it.each<LifecycleOperationName>([
    "drop",
    "exportBranch",
    "snapshotCommit",
    "handoffBranch",
  ])("(f.3) a claimed sync also refuses %s", async (operation) => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, `sync/f3-${operation}`);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId, workspaceId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: `sync/f3-${operation}`,
      parentRepoPath: parent,
      baseCommit: baseSha,
      lifecycleOperationState: "claiming",
      lifecycleOperationName: "sync",
    });

    await expect(
      claimLifecycleOperation({
        runId,
        workspaceId,
        operation,
        expectedRunStatus: "Review",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  // (f.3) above only ever seeds a FRESH `claimed_at`, so it proves the fence for a
  // young claim and never reaches the window where it breaks. The lifecycle claim
  // is a LEASE: `canReclaimLifecycle` steals any `claiming` slot older than
  // `promotionClaimTimeoutSeconds()` (300s), while a sync legitimately runs far
  // longer — `agent_running_since` is re-stamped on every HITL resume, so a
  // resolver waiting on a human holds the slot for hours. A steal overwrites
  // `lifecycle_operation_name='sync'`, the exact predicate promote's reverse fence
  // reads, so promotion then merges a branch mid-rebase.
  describe("(f.4) the claim lease vs a long-running sync", () => {
    const ORIGINAL_TIMEOUT =
      process.env.MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS;

    beforeEach(() => {
      // 4s window ⇒ the driver beats every 1s (window / 4).
      process.env.MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS = "4";
    });

    afterEach(() => {
      if (ORIGINAL_TIMEOUT === undefined) {
        delete process.env.MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS;
      } else {
        process.env.MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS = ORIGINAL_TIMEOUT;
      }
    });

    async function seedStaleSyncClaim(name: string) {
      const { parent, baseSha } = await initRepoWithRemote();
      const wt = await addRunWorktree(parent, name);
      const { projectId, flowId } = await seedGraph(parent);
      const lifecycleOperationAttemptId = randomUUID();
      const seeded = await seedRun({
        projectId,
        flowId,
        worktreePath: wt,
        branch: name,
        parentRepoPath: parent,
        baseCommit: baseSha,
        lifecycleOperationState: "claiming",
        lifecycleOperationName: "sync",
        lifecycleOperationAttemptId,
        // Older than the whole window — a sync this old is either dead (and SHOULD
        // be reclaimed) or alive and beating.
        lifecycleOperationClaimedAt: new Date(Date.now() - 60_000),
        lifecycleOperationLeaseExpiresAt: new Date(Date.now() - 60_000),
      });

      return { ...seeded, lifecycleOperationAttemptId };
    }

    async function readClaim(workspaceId: string) {
      const [row] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId));

      return row;
    }

    it("a LIVE driver beats the lease, so the slot stays un-stealable past the window", async () => {
      const { runId, workspaceId, lifecycleOperationAttemptId } =
        await seedStaleSyncClaim("sync/f4a");

      // Precondition: without a beat this claim is stale ⇒ genuinely stealable.
      // That is the self-healing the window is for, and it is what makes the
      // steal below a real risk rather than a hypothetical.
      const before = await readClaim(workspaceId);

      expect(
        Date.now() - new Date(before.lifecycleOperationClaimedAt).getTime(),
      ).toBeGreaterThan(4_000);

      const release = acquireSyncDriver(db, runId, {
        attemptId: randomUUID(),
        attempt: 1,
        workspaceId,
        lifecycleAttemptId: lifecycleOperationAttemptId,
      });

      try {
        await new Promise((r) => setTimeout(r, 1_400));

        const after = await readClaim(workspaceId);

        expect(
          new Date(after.lifecycleOperationClaimedAt).getTime(),
        ).toBeGreaterThan(
          new Date(before.lifecycleOperationClaimedAt).getTime(),
        );
        // The whole point: a workbench op can no longer steal the slot out from
        // under the live sync, so `name='sync'` survives for promote's fence.
        await expect(
          claimLifecycleOperation({
            runId,
            workspaceId,
            operation: "archive",
            expectedRunStatus: "Review",
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect((await readClaim(workspaceId)).lifecycleOperationName).toBe(
          "sync",
        );
      } finally {
        release();
      }
    });

    it("the beat is FENCED — it never refreshes a slot another op has taken over", async () => {
      const { runId, workspaceId } = await seedStaleSyncClaim("sync/f4b");

      // The driver holds a token that is NOT the one on the row (i.e. the slot
      // was taken over). Its beat must not resurrect someone else's claim.
      const release = acquireSyncDriver(db, runId, {
        attemptId: randomUUID(),
        attempt: 1,
        workspaceId,
        lifecycleAttemptId: randomUUID(),
      });

      try {
        const before = await readClaim(workspaceId);

        await new Promise((r) => setTimeout(r, 1_400));

        const after = await readClaim(workspaceId);

        expect(new Date(after.lifecycleOperationClaimedAt).getTime()).toBe(
          new Date(before.lifecycleOperationClaimedAt).getTime(),
        );
      } finally {
        release();
      }
    });
  });
});

// The abandon↔sync race. `markAbandoned` CASes `runs.status` while the sync claim
// locks `workspaces` — different rows, free to interleave — and abandon is an
// ordinary button with no guard while a sync runs. Both orders below were
// reachable and completely uncovered: a force-push could land on a run the user
// had already abandoned.
describe("syncRunTarget — abandon during sync", () => {
  // ORDER A — abandon commits BEFORE the claim. The eligibility gate read `Review`
  // from an UNLOCKED select, then a git exec and a network ls-remote ran before the
  // claim tx, which never re-read `runs`. So the claim minted an attempt for an
  // already-Abandoned run and the driver rebased and force-pushed it.
  it("(order A) refuses, and mints NO attempt, when the run is abandoned before the claim", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/abandon-a");

    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/abandon-a",
      parentRepoPath: parent,
      baseCommit: baseSha,
      // published ⇒ the ls-remote seam runs, and a push would be attempted.
      prUrl: "https://github.com/x/y/pull/1",
    });

    vi.mocked(remoteBranchHead).mockImplementationOnce(async () => {
      await markAbandoned(runId, { db });

      return null;
    });

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // No attempt row at all — the claim must refuse, not mint-then-fail.
    expect(await attemptRows(runId)).toHaveLength(0);
    expect((await readRun(runId)).reviewEnteredAt).toBeNull();
  });

  // ORDER B — abandon commits AFTER the claim, while the driver runs. `markAbandoned`
  // → `releaseSyncClaimOnTerminal` stamps the attempt `failed` and frees the slot,
  // but every phase write was unconditional by attempt id, so the driver rebased and
  // force-pushed anyway and resurrected the ledger `failed → rebasing → … → succeeded`.
  it("(order B) stops before the rebase and never resurrects the ledger when abandoned after the claim", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/abandon-b");

    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/abandon-b",
      parentRepoPath: parent,
      baseCommit: baseSha,
      prUrl: "https://github.com/x/y/pull/2",
    });
    const headBefore = await headSha(wt);
    const originBefore = await headSha(parent, "origin/sync/abandon-b").catch(
      () => null,
    );

    vi.mocked(aheadBehindCounts).mockImplementationOnce(async (...args) => {
      await markAbandoned(runId, { db });

      return actualWorktree.aheadBehindCounts(...args);
    });

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // The ledger keeps the terminal `failed` abandon wrote — never `succeeded`.
    const [attempt] = await attemptRows(runId);

    expect(attempt.phase).toBe("failed");
    expect(attempt.pushed).toBe(false);

    // The decisive assertion: the branch was never rebased and never pushed.
    expect(await headSha(wt)).toBe(headBefore);
    expect(
      await headSha(parent, "origin/sync/abandon-b").catch(() => null),
    ).toBe(originBefore);
    expect((await readRun(runId)).status).toBe("Abandoned");
  });

  // `settleAttempt` stamped `runs.review_entered_at` unconditionally, so the no-op
  // path (behind === 0) restarted the auto-promotion grace window on a run that had
  // just been abandoned. Distinct path from order B: it never reaches a rebase.
  it("never stamps review_entered_at on a run abandoned during a no-op sync", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/abandon-noop");

    // No advanceOriginMain ⇒ behind === 0 ⇒ the settle-as-noop path.
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/abandon-noop",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    vi.mocked(aheadBehindCounts).mockImplementationOnce(async (...args) => {
      await markAbandoned(runId, { db });

      return actualWorktree.aheadBehindCounts(...args);
    });

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect((await readRun(runId)).reviewEnteredAt).toBeNull();
    expect((await attemptRows(runId))[0].phase).toBe("failed");
  });
});

// A sync that wrote its terminal phase and then died before releasing the claim
// leaves the one shape no recovery arm can see: every sweep filters to NON-terminal
// attempts. Promote and the workbench ops escape it via their staleness carve-outs;
// sync's own forward fence had none, so the strand refused every FUTURE sync on the
// workspace until some unrelated lifecycle op happened to steal the slot.
describe("syncRunTarget — stranded lifecycle claims", () => {
  async function seedClaimed(
    label: string,
    claim: {
      lifecycleOperationName: string;
      lifecycleOperationClaimedAt?: Date;
    },
  ): Promise<{ runId: string; workspaceId: string }> {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, `sync/${label}`);
    const { projectId, flowId } = await seedGraph(parent);

    return seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: `sync/${label}`,
      parentRepoPath: parent,
      baseCommit: baseSha,
      lifecycleOperationState: "claiming",
      ...claim,
    });
  }

  // CONTROL. The carve-out below must not become "a sync can barge through any
  // claim": a live lifecycle op still wins. Nothing covered this direction — the
  // existing fence tests all prove the reverse (a claimed sync refuses archive/…).
  it("still refuses a sync while a FRESH lifecycle claim is held", async () => {
    const { runId } = await seedClaimed("fence-fresh", {
      lifecycleOperationName: "archive",
    });

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("lets a new sync steal a claim that has gone stale", async () => {
    // Older than promotionClaimTimeoutSeconds() (300s) — the same threshold
    // `canReclaimLifecycle` and promote's reverse fence already steal on, so the
    // three now agree instead of sync alone holding out forever.
    const { runId, workspaceId } = await seedClaimed("fence-stale", {
      lifecycleOperationName: "sync",
      lifecycleOperationClaimedAt: new Date(Date.now() - 3_600_000),
    });

    // behind === 0 ⇒ noop; reaching an outcome at all is the proof it got past the
    // fence that used to refuse unconditionally.
    const out = await syncRunTarget({ runId, actor: actor(), db });

    expect(out.outcome).toBe("noop");

    const [ws] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));

    expect(ws.lifecycleOperationState).toBe("none");
  });

  it("releases a claim held behind an ALREADY-terminal attempt when the run terminalizes", async () => {
    const { runId, workspaceId } = await seedClaimed("strand-terminal", {
      lifecycleOperationName: "sync",
    });

    // The precise crash shape: terminal attempt, claim still held.
    await db.insert(runSyncAttempts).values({
      id: randomUUID(),
      runId,
      workspaceId,
      attempt: 1,
      strategy: "rebase",
      mode: "mechanical",
      phase: "succeeded",
      targetRef: "main",
    });

    await markAbandoned(runId, { db });

    // `releaseSyncClaimOnTerminal` used to return early here — no non-terminal
    // attempt matched, so it concluded there was no claim to free and left it held.
    const [ws] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));

    expect(ws.lifecycleOperationState).toBe("none");
    expect(ws.lifecycleOperationName).toBeNull();
    expect(ws.lifecycleOperationAttemptId).toBeNull();
  });
});

describe("pushWithLease + published push", () => {
  it("pushes cleanly with a matching lease, and reports leaseFailed on a stale expectation", async () => {
    const { parent } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/lease");

    await git(wt, ["push", "-u", "origin", "sync/lease"]);
    const remoteSha = await remoteBranchHead({
      projectRepoPath: parent,
      remote: "origin",
      branch: "sync/lease",
    });

    // Advance the local branch so there is something to force.
    await writeFile(join(wt, "more.txt"), "more\n");
    await git(wt, ["add", "more.txt"]);
    await git(wt, ["commit", "-m", "more"]);

    // Stale expectation (base) → lease fails, no throw.
    const stale = await pushWithLease(wt, "sync/lease", "0".repeat(40));

    expect(stale).toEqual({ pushed: false, leaseFailed: true });

    // Correct expectation → pushes.
    const ok = await pushWithLease(wt, "sync/lease", remoteSha);

    expect(ok).toEqual({ pushed: true });
  });

  it("(g) published branch clean rebase → pushed:true", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/g");

    await git(wt, ["push", "-u", "origin", "sync/g"]);
    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/g",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    const out = await syncRunTarget({ runId, actor: actor(), db });

    expect(out).toMatchObject({ outcome: "synced", pushed: true });
    // remote now matches the rebased local head.
    const remoteAfter = await remoteBranchHead({
      projectRepoPath: parent,
      remote: "origin",
      branch: "sync/g",
    });

    expect(remoteAfter).toBe((await headSha(wt)).toLowerCase());
  });

  // #C1: `grep -i indeterminate` across every test file returned NOTHING. This is
  // the only guard between the resolver and an UNLEASED force-push: `remoteShaBefore`
  // is captured BEFORE the all-refs fetch precisely so it can be the lease authority,
  // and if that read failed there is no authority to lease against. Pushing anyway
  // would mean `--force` with no `--force-with-lease`, silently overwriting whatever
  // landed on the branch meanwhile.
  it("(#C1) refuses the push when origin's head could not be read, and KEEPS the local rebase", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/indeterminate");

    await git(wt, ["push", "-u", "origin", "sync/indeterminate"]);
    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/indeterminate",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    // The pre-fetch `ls-remote` capture fails → the lease authority is unknown.
    // Only the FIRST call is stubbed: the assertions below re-read origin for real.
    vi.mocked(remoteBranchHead).mockRejectedValueOnce(
      new Error("network down"),
    );

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      // The REASON must be the indeterminate remote, not a rejected lease. Both
      // refuse with CONFLICT — deleting this guard still yields one, because an
      // empty lease (`refs/heads/x:`) is itself unpushable — so a bare `code`
      // assertion passes with the guard gone and proves nothing. This message is
      // the only thing that distinguishes "we never learned the lease authority"
      // from "the branch moved", and it is what the operator is told to act on.
      message: expect.stringContaining("could not determine the remote head"),
    });

    const [attempt] = await attemptRows(runId);

    expect(attempt.phase).toBe("failed");
    expect(attempt.errorCode).toBe("CONFLICT");
    expect(attempt.errorMessage).toContain("could not determine");
    expect(attempt.pushed).not.toBe(true);
    // Never reached `pushing`: the refusal is BEFORE the network call, so no
    // force-push is attempted without an authority to lease against.
    expect(attempt.phase).not.toBe("pushing");

    // The rebase is KEPT (a refused push is not a reason to throw away the work —
    // the live path's lease-rejected branch behaves the same), and origin is
    // untouched: it still carries the pre-sync commit.
    const remoteAfter = await remoteBranchHead({
      projectRepoPath: parent,
      remote: "origin",
      branch: "sync/indeterminate",
    });

    expect(remoteAfter).not.toBe((await headSha(wt)).toLowerCase());
    expect(await syncOperationInProgress(wt)).toBe(false);
    // The claim is released, so the run is not wedged by a refusal.
    const [ws] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId));

    expect(ws.lifecycleOperationState).toBe("none");
  });

  it("(g) lease failure after fetch → CONFLICT, local rebase kept", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/g-lease");

    await git(wt, ["push", "-u", "origin", "sync/g-lease"]);
    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/g-lease",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    // "The branch moved remotely after we captured its head": the capture is
    // the real head, then someone else pushes before our push lands, so the
    // force-with-lease is rejected. (The ADR-181 guard passes: the captured
    // head holds only the run's own commit.)
    vi.mocked(remoteBranchHead).mockImplementationOnce(async (args) => {
      const captured = await actualWorktree.remoteBranchHead(args);
      const c = join(root, `mv-${randomUUID()}`);

      await git(root, ["clone", "-b", "sync/g-lease", remote, c]);
      await identity(c);
      await writeFile(join(c, "moved.txt"), "moved\n");
      await git(c, ["add", "moved.txt"]);
      await git(c, ["commit", "-m", "moved"]);
      await git(c, ["push", "origin", "sync/g-lease"]);
      await rm(c, { recursive: true, force: true });

      return captured;
    });

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Local rebase result kept (not aborted); the run branch contains the target.
    expect(await syncOperationInProgress(wt)).toBe(false);
    expect(
      (await aheadBehindCounts(parent, "main", "sync/g-lease")).behind,
    ).toBe(0);
    expect((await attemptRows(runId))[0].phase).toBe("failed");
  });

  // ADR-181 (C): a captured head the object store does not have (the remote
  // rewrote history after the read) is refused before the claim, nothing moved.
  it("refuses a lease head it cannot find after the fetch, before the claim", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/g-gone");

    await git(wt, ["push", "-u", "origin", "sync/g-gone"]);
    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/g-gone",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });
    const head = await headSha(wt);

    vi.mocked(remoteBranchHead).mockResolvedValueOnce("0".repeat(40));

    await expect(
      syncRunTarget({ runId, actor: actor(), db }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "publication_diverged" },
      remoteHead: null,
    });
    expect(await headSha(wt)).toBe(head);
    expect(await attemptRows(runId)).toHaveLength(0);
  });
});

describe("verifySyncGate", () => {
  it("passes a clean tree whose HEAD contains the target sha", async () => {
    const { parent } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/gate-ok");
    const targetSha = await headSha(parent, "main");

    await expect(
      verifySyncGate(wt, targetSha, "sync/gate-ok"),
    ).resolves.toEqual({ ok: true });
  });

  it("fails when the target is not an ancestor of HEAD", async () => {
    const { remote, parent } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/gate-bad");

    await advanceOriginMain(remote);
    await git(parent, ["fetch", "origin"]);
    const unrelated = await headSha(parent, "origin/main");
    const res = await verifySyncGate(wt, unrelated, "sync/gate-bad");

    expect(res.ok).toBe(false);
  });

  it("fails on a dirty tree", async () => {
    const { parent } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/gate-dirty");
    const targetSha = await headSha(wt);

    await writeFile(join(wt, "dirty.txt"), "x\n");
    const res = await verifySyncGate(wt, targetSha, "sync/gate-dirty");

    expect(res.ok).toBe(false);
  });

  // --- ADR-141 adversarial-review regressions (2026-07-15) -------------------
  // The resolver is only PROMPT-instructed not to push; this gate + the lease are
  // the only ENFORCEMENT. Each case below force-pushed (and, with autoFinalize,
  // merged to the target) before these fixes.

  it("REJECTS conflict markers the resolver COMMITTED (clean tree, marker in HEAD)", async () => {
    const { parent } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/gate-markers");
    const targetSha = await headSha(parent, "main");

    // The resolver "resolves" by committing the file verbatim, markers and all,
    // leaving a CLEAN tree with no rebase in progress.
    await writeFile(
      join(wt, "feature.txt"),
      "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> main\n",
    );
    await git(wt, ["add", "feature.txt"]);
    await git(wt, ["commit", "-m", "resolved (badly)"]);

    const res = await verifySyncGate(wt, targetSha, "sync/gate-markers");

    // A working-tree `git diff --check` sees nothing here — the tree IS clean.
    // The gate must inspect the COMMITTED range instead.
    expect(res).toEqual({
      ok: false,
      reason: "leftover conflict markers remain",
    });
  });

  it("REJECTS a sync that erased the run's own commits (git rebase --skip)", async () => {
    const { parent } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/gate-skipped");
    const targetSha = await headSha(parent, "main");

    // `git rebase --skip` (which git's own conflict hint suggests) dropped every
    // commit: the branch is now identical to the target and the user's work is
    // gone. Nothing is in progress, the tree is clean, target IS an ancestor.
    await git(wt, ["reset", "--hard", targetSha]);

    const res = await verifySyncGate(wt, targetSha, "sync/gate-skipped");

    expect(res.ok).toBe(false);
    expect((res as { reason: string }).reason).toContain("erased");

    // An empty commit cannot make the erased patch safe to publish.
    await git(wt, ["commit", "--allow-empty", "-m", "empty resolution"]);
    await expect(
      verifySyncGate(wt, targetSha, "sync/gate-skipped"),
    ).resolves.toMatchObject({ ok: false });
  });

  it("REJECTS a detached HEAD — the push would not carry the verified commit", async () => {
    const { parent } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/gate-detached");
    const targetSha = await headSha(parent, "main");

    // `git rebase --quit` leaves HEAD detached on the resolution while
    // refs/heads/<branch> still points at the old tip.
    await git(wt, ["checkout", "--detach", "HEAD"]);

    const res = await verifySyncGate(wt, targetSha, "sync/gate-detached");

    expect(res.ok).toBe(false);
    expect((res as { reason: string }).reason).toContain("HEAD is not on");
  });
});

// ---------------------------------------------------------------------------
// ADR-181 D9 (RED 14–16): Update is the ADR-141 sync admitted by the ONE git
// policy (any parked status, not Review only), with an explicit `onto` —
// target (default), base, or the run's own publication.
// ---------------------------------------------------------------------------

describe("ADR-181 — update onto base | target | published", () => {
  // Push one commit to `branch` on the remote from a throwaway clone.
  async function advanceRemote(
    remote: string,
    branch: string,
    file: string,
  ): Promise<string> {
    const c = join(root, `adv-${randomUUID()}`);

    await git(root, ["clone", "-b", branch, remote, c]);
    await identity(c);
    await writeFile(join(c, file), `${file}\n`);
    await git(c, ["add", file]);
    await git(c, ["commit", "-m", `advance ${file}`]);
    await git(c, ["push", "origin", branch]);
    const sha = await headSha(c);

    await rm(c, { recursive: true, force: true });

    return sha;
  }

  async function isAncestor(
    wt: string,
    ancestor: string,
    ref = "HEAD",
  ): Promise<boolean> {
    return git(wt, ["merge-base", "--is-ancestor", ancestor, ref]).then(
      () => true,
      () => false,
    );
  }

  async function refusal(p: Promise<unknown>): Promise<MaisterError> {
    const err = await p.then(
      () => {
        throw new Error("expected a refusal");
      },
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(MaisterError);

    return err as MaisterError;
  }

  it("onto base rebases onto the run's base branch and records it as target_ref", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();

    await git(parent, ["branch", "develop", "main"]);
    await git(parent, ["push", "-u", "origin", "develop"]);
    const wt = await addRunWorktree(parent, "sync/onto-base");
    const developTip = await advanceRemote(remote, "develop", "dev.txt");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/onto-base",
      parentRepoPath: parent,
      baseCommit: baseSha,
      baseBranch: "develop",
      status: "Failed",
    });

    const out = await syncRunTarget({
      runId,
      actor: actor(),
      onto: "base",
      admission: "workbench",
      db,
    });

    expect(out).toMatchObject({ outcome: "synced", behind: 1 });
    expect(await isAncestor(wt, developTip)).toBe(true);
    expect((await attemptRows(runId))[0].targetRef).toBe("develop");
  });

  it("onto published brings the operator's pushes to the public branch back", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/onto-pub");

    await git(wt, [
      "push",
      "--set-upstream",
      "origin",
      "refs/heads/sync/onto-pub:refs/heads/feature/PUB-1",
    ]);
    const laptop = await advanceRemote(remote, "feature/PUB-1", "laptop.txt");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/onto-pub",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
      published: { branch: "feature/PUB-1", remote: "origin" },
    });

    const out = await syncRunTarget({
      runId,
      actor: actor(),
      onto: "published",
      admission: "workbench",
      push: false,
      db,
    });

    expect(out).toMatchObject({ outcome: "synced", behind: 1 });
    expect(await headSha(wt)).toBe(laptop);
    expect((await attemptRows(runId))[0].targetRef).toBe(
      "origin/feature/PUB-1",
    );
  });

  it("onto base refuses a run that records no base branch", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/no-base");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/no-base",
      parentRepoPath: parent,
      baseCommit: baseSha,
      baseBranch: null,
      status: "Failed",
    });

    const err = await refusal(
      syncRunTarget({
        runId,
        actor: actor(),
        onto: "base",
        admission: "workbench",
        db,
      }),
    );

    expect(err.code).toBe("PRECONDITION");
    expect(err.details?.reason).toBe("base_branch_unknown");
    expect(await attemptRows(runId)).toHaveLength(0);
  });

  it("onto published refuses an unpublished run", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/unpub");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/unpub",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
    });

    const err = await refusal(
      syncRunTarget({
        runId,
        actor: actor(),
        onto: "published",
        admission: "workbench",
        db,
      }),
    );

    expect(err.code).toBe("PRECONDITION");
    expect(err.details?.reason).toBe("not_published");
    expect(await attemptRows(runId)).toHaveLength(0);
  });

  it("refuses the AI resolver outside Review, before any attempt", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/agent-failed");

    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/agent-failed",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
    });

    const err = await refusal(
      syncRunTarget({
        runId,
        actor: actor(),
        agent: true,
        admission: "workbench",
        db,
      }),
    );

    expect(err.code).toBe("PRECONDITION");
    expect(err.details?.reason).toBe("agent_requires_review");
    expect(await attemptRows(runId)).toHaveLength(0);
  });

  it("updates a Failed run onto its target", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/failed");

    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/failed",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
    });

    const out = await syncRunTarget({
      runId,
      actor: actor(),
      admission: "workbench",
      db,
    });

    expect(out).toMatchObject({ outcome: "synced", behind: 1 });
    expect((await attemptRows(runId))[0].targetRef).toBe("main");
    // The status is untouched: an update is not a status transition.
    expect(await readRun(runId)).toMatchObject({ status: "Failed" });
  });

  // C17: the ext API keeps ADR-141's Review-only admission verbatim.
  it("keeps the Review-only admission for the ext surface", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/ext-failed");

    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/ext-failed",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
    });

    const err = await refusal(
      syncRunTarget({ runId, actor: actor(), admission: "review", db }),
    );

    expect(err.code).toBe("PRECONDITION");
    expect(err.message).toMatch(/must be Review/);
  });

  // The five shape arms and the removed arm survive the status arm's move.
  it("still refuses a scratch run, an orchestrator child, a shared tree and a removed workspace", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const { projectId, flowId } = await seedGraph(parent);
    const parentRun = await seedRun({
      projectId,
      flowId,
      worktreePath: join(root, `p-${randomUUID()}`),
      branch: `sync/parent-${randomUUID().slice(0, 6)}`,
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
    });
    const shapes: Partial<SeedRunOpts>[] = [
      { runKind: "scratch" },
      { parentRunId: parentRun.runId },
      { workspaceMode: "shared" },
      { removedAt: new Date() },
    ];

    for (const shape of shapes) {
      const branch = `sync/shape-${randomUUID().slice(0, 8)}`;
      const wt = await addRunWorktree(parent, branch);
      const { runId } = await seedRun({
        projectId,
        flowId,
        worktreePath: wt,
        branch,
        parentRepoPath: parent,
        baseCommit: baseSha,
        status: "Failed",
        ...shape,
      });

      const err = await refusal(
        syncRunTarget({ runId, actor: actor(), admission: "workbench", db }),
      );

      expect(err.code, JSON.stringify(shape)).toBe("PRECONDITION");
      expect(await attemptRows(runId)).toHaveLength(0);
    }
  });

  // RED 15 (C3): a mechanical conflict aborts AND restores the pre-update
  // HEAD, leaves the tree clean, and names the conflicted paths.
  it("restores HEAD and names the conflicted paths on a conflict", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/conflict-failed", {
      feature: false,
    });

    await writeFile(join(wt, "conf.txt"), "run side\n");
    await git(wt, ["add", "conf.txt"]);
    await git(wt, ["commit", "-m", "run edits conf"]);
    const before = await headSha(wt);
    const c = join(root, `conf-${randomUUID()}`);

    await git(root, ["clone", remote, c]);
    await identity(c);
    await writeFile(join(c, "conf.txt"), "main side\n");
    await git(c, ["add", "conf.txt"]);
    await git(c, ["commit", "-m", "main edits conf"]);
    await git(c, ["push", "origin", "main"]);
    await rm(c, { recursive: true, force: true });

    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/conflict-failed",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
    });

    // No `agent` flag: outside Review the default is mechanical.
    const out = await syncRunTarget({
      runId,
      actor: actor(),
      admission: "workbench",
      db,
    });

    expect(out).toMatchObject({
      outcome: "conflict",
      pushed: false,
      conflictedFiles: ["conf.txt"],
    });
    expect(await headSha(wt)).toBe(before);
    expect(await syncOperationInProgress(wt)).toBe(false);
    expect((await git(wt, ["status", "--porcelain"])).stdout.trim()).toBe("");
  });

  // ADR-181 D9: the workbench admission IS the git policy. The status arm alone
  // admits `HumanWorking` (for the rework-claim owner), so only the policy stops
  // everyone else from rewriting a tree a human has claimed.
  it("refuses a HumanWorking run to anyone but the rework claim's owner", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/human");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/human",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "HumanWorking",
    });

    const err = await refusal(
      syncRunTarget({
        runId,
        actor: actor(),
        agent: false,
        admission: "workbench",
        db,
      }),
    );

    expect(err.code).toBe("PRECONDITION");
    expect(err.details?.reason).toBe("human_owned");
    expect(await attemptRows(runId)).toHaveLength(0);
  });

  // C3, falsifiable: when the operation's own state is gone by the time the
  // update aborts (an operator's `git rebase --quit` in the window), `--abort`
  // finds nothing to undo — only the reset returns the pre-update HEAD.
  it("restores the pre-update HEAD even when the rebase state is gone", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/conflict-quit", {
      feature: false,
    });

    await writeFile(join(wt, "conf.txt"), "run side\n");
    await git(wt, ["add", "conf.txt"]);
    await git(wt, ["commit", "-m", "run edits conf"]);
    const before = await headSha(wt);
    const c = join(root, `conf-${randomUUID()}`);

    await git(root, ["clone", remote, c]);
    await identity(c);
    await writeFile(join(c, "conf.txt"), "main side\n");
    await git(c, ["add", "conf.txt"]);
    await git(c, ["commit", "-m", "main edits conf"]);
    await git(c, ["push", "origin", "main"]);
    await rm(c, { recursive: true, force: true });

    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/conflict-quit",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
    });

    vi.mocked(rebaseOntoRef).mockImplementationOnce(async (worktree, ref) => {
      const applied = await actualWorktree.rebaseOntoRef(worktree, ref);

      await git(worktree, ["rebase", "--quit"]);

      return applied;
    });

    const out = await syncRunTarget({
      runId,
      actor: actor(),
      admission: "workbench",
      db,
    });

    expect(out).toMatchObject({
      outcome: "conflict",
      conflictedFiles: ["conf.txt"],
    });
    expect(await headSha(wt)).toBe(before);
    expect((await git(wt, ["status", "--porcelain"])).stdout.trim()).toBe("");
  });

  // RED 16 — a GUARD on the Phase-1 tree (T1.7 already moved the push, and a
  // `Review` run is admitted by both arms): the update's push leases and
  // pushes the PUBLIC name and records the publication; the internal name
  // never reaches the remote.
  it("pushes the update under the public name and records it", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/push-pub");

    await git(wt, [
      "push",
      "--set-upstream",
      "origin",
      "refs/heads/sync/push-pub:refs/heads/feature/PUB-2",
    ]);
    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const stale = new Date(Date.now() - 3_600_000);
    const { runId, workspaceId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/push-pub",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Review",
      published: { branch: "feature/PUB-2", remote: "origin", at: stale },
    });

    const out = await syncRunTarget({
      runId,
      actor: actor(),
      admission: "workbench",
      db,
    });

    expect(out).toMatchObject({ outcome: "synced", pushed: true });
    expect(
      (
        await git(remote, ["rev-parse", "refs/heads/feature/PUB-2"])
      ).stdout.trim(),
    ).toBe(await headSha(wt));
    await expect(
      git(remote, ["rev-parse", "--verify", "refs/heads/sync/push-pub"]),
    ).rejects.toThrow();
    expect(remoteBranchHead).toHaveBeenCalledWith(
      expect.objectContaining({ remote: "origin", branch: "feature/PUB-2" }),
    );

    const [ws] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));

    expect(ws.publishedBranch).toBe("feature/PUB-2");
    expect((ws.publishedAt as Date).getTime()).toBeGreaterThan(stale.getTime());
  });

  // ADR-181 (C, owner 2026-09-25): an update's push is a force-with-lease, so
  // commits only the publication has (a reviewer's fixup, a suggestion) would
  // leave the branch. The core refuses that BEFORE anything moves, naming the
  // head and the count; only the panel may confirm, and only that exact head.
  describe("a push that would drop the publication's own commits", () => {
    async function divergedRun(tag: string, status = "Failed") {
      const { remote, parent, baseSha } = await initRepoWithRemote();
      const wt = await addRunWorktree(parent, `sync/div-${tag}`);
      const publicName = `feature/DIV-${tag}`;

      await git(wt, [
        "push",
        "--set-upstream",
        "origin",
        `refs/heads/sync/div-${tag}:refs/heads/${publicName}`,
      ]);
      await advanceOriginMain(remote);
      const foreign = await advanceRemote(
        remote,
        publicName,
        `review-${tag}.txt`,
      );
      const { projectId, flowId } = await seedGraph(parent);
      const { runId } = await seedRun({
        projectId,
        flowId,
        worktreePath: wt,
        branch: `sync/div-${tag}`,
        parentRepoPath: parent,
        baseCommit: baseSha,
        status,
        published: { branch: publicName, remote: "origin" },
      });

      return { remote, parent, wt, runId, publicName, foreign };
    }

    async function remoteRef(remote: string, name: string): Promise<string> {
      return (
        await git(remote, ["rev-parse", `refs/heads/${name}`])
      ).stdout.trim();
    }

    it("refuses before anything moves, naming the head and the commits it would drop", async () => {
      const run = await divergedRun("a");
      const head = await headSha(run.wt);

      const err = (await refusal(
        syncRunTarget({
          runId: run.runId,
          actor: actor(),
          admission: "workbench",
          db,
        }),
      )) as MaisterError & Record<string, unknown>;

      expect(err).toMatchObject({
        code: "CONFLICT",
        details: { reason: "publication_diverged" },
        remoteHead: run.foreign,
        remoteRef: `origin/${run.publicName}`,
        remoteOnlyCommits: 1,
      });
      expect(await headSha(run.wt)).toBe(head);
      expect(await remoteRef(run.remote, run.publicName)).toBe(run.foreign);
      expect(await attemptRows(run.runId)).toHaveLength(0);
    });

    it("overwrites exactly the head the operator confirmed", async () => {
      const run = await divergedRun("b");

      const out = await syncRunTarget({
        runId: run.runId,
        actor: actor(),
        admission: "workbench",
        expectedRemoteHead: run.foreign,
        db,
      });

      expect(out).toMatchObject({ outcome: "synced", pushed: true });
      expect(await remoteRef(run.remote, run.publicName)).toBe(
        await headSha(run.wt),
      );
    });

    it("refuses again, naming the new head, when the publication moved past the confirmed one", async () => {
      const run = await divergedRun("c");
      const newer = await advanceRemote(
        run.remote,
        run.publicName,
        "review-c2.txt",
      );

      const err = (await refusal(
        syncRunTarget({
          runId: run.runId,
          actor: actor(),
          admission: "workbench",
          expectedRemoteHead: run.foreign,
          db,
        }),
      )) as MaisterError & Record<string, unknown>;

      expect(err).toMatchObject({
        details: { reason: "publication_diverged" },
        remoteHead: newer,
        remoteOnlyCommits: 2,
      });
      expect(await remoteRef(run.remote, run.publicName)).toBe(newer);
    });

    it("never asks when the update brings those commits in, or does not push", async () => {
      const onto = await divergedRun("d");

      await expect(
        syncRunTarget({
          runId: onto.runId,
          actor: actor(),
          admission: "workbench",
          onto: "published",
          db,
        }),
      ).resolves.toMatchObject({ outcome: "synced", pushed: true });
      expect(await isAncestor(onto.wt, onto.foreign, "HEAD")).toBe(true);

      const local = await divergedRun("e");

      await expect(
        syncRunTarget({
          runId: local.runId,
          actor: actor(),
          admission: "workbench",
          push: false,
          db,
        }),
      ).resolves.toMatchObject({ outcome: "synced", pushed: false });
      expect(await remoteRef(local.remote, local.publicName)).toBe(
        local.foreign,
      );
    });

    // The panel's primary way out, one step further: once the publication's
    // commits are in, the update onto the target asks nothing and keeps them.
    it("then updates onto the target without asking, the publication's commits kept", async () => {
      const run = await divergedRun("g");

      await syncRunTarget({
        runId: run.runId,
        actor: actor(),
        admission: "workbench",
        onto: "published",
        db,
      });

      await expect(
        syncRunTarget({
          runId: run.runId,
          actor: actor(),
          admission: "workbench",
          db,
        }),
      ).resolves.toMatchObject({ outcome: "synced", pushed: true });
      expect(await remoteRef(run.remote, run.publicName)).toBe(
        await headSha(run.wt),
      );
      await expect(
        git(run.remote, [
          "cat-file",
          "-e",
          `refs/heads/${run.publicName}:review-g.txt`,
        ]),
      ).resolves.toBeDefined();
    });

    // An update whose push never landed leaves the branch rewritten over the
    // run's own published commits. A rebase that moved their context changed
    // their patch, so only the branch's own record says they were the run's.
    it("does not count the run's own commits a rewrite replaced, whatever it did to their patch", async () => {
      const { remote, parent } = await initRepoWithRemote();

      await writeFile(join(parent, "ctx.txt"), "a\nb\nc\nd\ne\n");
      await git(parent, ["add", "ctx.txt"]);
      await git(parent, ["commit", "-m", "context"]);
      await git(parent, ["push", "origin", "main"]);
      const baseSha = await headSha(parent);
      const wt = await addRunWorktree(parent, "sync/div-rewrite", {
        feature: false,
      });

      await writeFile(join(wt, "ctx.txt"), "a\nb\nc\nD-run\ne\n");
      await git(wt, ["commit", "-am", "run change"]);
      const published = await headSha(wt);

      await git(wt, [
        "push",
        "--set-upstream",
        "origin",
        "refs/heads/sync/div-rewrite:refs/heads/feature/DIV-rewrite",
      ]);
      await advanceOriginMain(remote, "ctx.txt", "a\nB-target\nc\nd\ne\n");
      await git(parent, ["fetch", "origin"]);
      await git(wt, ["rebase", "origin/main"]);
      expect(await patchId(wt, "HEAD")).not.toBe(await patchId(wt, published));
      await advanceOriginMain(remote, "adv2.txt", "adv2\n");
      const { projectId, flowId } = await seedGraph(parent);
      const { runId } = await seedRun({
        projectId,
        flowId,
        worktreePath: wt,
        branch: "sync/div-rewrite",
        parentRepoPath: parent,
        baseCommit: baseSha,
        status: "Failed",
        published: { branch: "feature/DIV-rewrite", remote: "origin" },
      });

      await expect(
        syncRunTarget({ runId, actor: actor(), admission: "workbench", db }),
      ).resolves.toMatchObject({ outcome: "synced", pushed: true });
    });

    // Once the branch no longer records a replaced head (reflogs expired or
    // off), a clean rebase's copies are still recognised by their patch.
    it("recognises the run's own rebased commits by their patch when the branch no longer records them", async () => {
      const { remote, parent, baseSha } = await initRepoWithRemote();
      const wt = await addRunWorktree(parent, "sync/div-own");

      await git(wt, [
        "push",
        "--set-upstream",
        "origin",
        "refs/heads/sync/div-own:refs/heads/feature/DIV-own",
      ]);
      await advanceOriginMain(remote);
      await git(parent, ["fetch", "origin"]);
      await git(wt, ["rebase", "origin/main"]);
      await git(parent, ["reflog", "expire", "--expire=now", "--all"]);
      expect(
        (
          await git(parent, [
            "log",
            "--walk-reflogs",
            "--format=%H",
            "refs/heads/sync/div-own",
          ])
        ).stdout.trim(),
      ).toBe("");
      await advanceOriginMain(remote, "adv2.txt", "adv2\n");
      const { projectId, flowId } = await seedGraph(parent);
      const { runId } = await seedRun({
        projectId,
        flowId,
        worktreePath: wt,
        branch: "sync/div-own",
        parentRepoPath: parent,
        baseCommit: baseSha,
        status: "Failed",
        published: { branch: "feature/DIV-own", remote: "origin" },
      });

      await expect(
        syncRunTarget({ runId, actor: actor(), admission: "workbench", db }),
      ).resolves.toMatchObject({ outcome: "synced", pushed: true });
    });

    // A provider's "Update branch" merges the target INTO the publication. Its
    // target commits are in the update's result anyway, and the merge authors
    // nothing — so nothing is lost and nothing is asked.
    it("does not count target commits a merge brought onto the publication", async () => {
      const { remote, parent, baseSha } = await initRepoWithRemote();
      const wt = await addRunWorktree(parent, "sync/div-merge");

      await git(wt, [
        "push",
        "--set-upstream",
        "origin",
        "refs/heads/sync/div-merge:refs/heads/feature/DIV-merge",
      ]);
      await advanceOriginMain(remote);
      const c = join(root, `upd-${randomUUID()}`);

      await git(root, ["clone", "-b", "feature/DIV-merge", remote, c]);
      await identity(c);
      await git(c, [
        "merge",
        "--no-ff",
        "-m",
        "Merge main into feature",
        "origin/main",
      ]);
      await git(c, ["push", "origin", "feature/DIV-merge"]);
      await rm(c, { recursive: true, force: true });
      const { projectId, flowId } = await seedGraph(parent);
      const { runId } = await seedRun({
        projectId,
        flowId,
        worktreePath: wt,
        branch: "sync/div-merge",
        parentRepoPath: parent,
        baseCommit: baseSha,
        status: "Failed",
        published: { branch: "feature/DIV-merge", remote: "origin" },
      });

      await expect(
        syncRunTarget({ runId, actor: actor(), admission: "workbench", db }),
      ).resolves.toMatchObject({ outcome: "synced", pushed: true });
    });

    // The same merge carrying an edit of its own holds a change neither
    // parent has: dropping it is dropping the reviewer's work.
    it("counts a merge onto the publication that carries an edit of its own", async () => {
      const { remote, parent, baseSha } = await initRepoWithRemote();
      const wt = await addRunWorktree(parent, "sync/div-evil");

      await git(wt, [
        "push",
        "--set-upstream",
        "origin",
        "refs/heads/sync/div-evil:refs/heads/feature/DIV-evil",
      ]);
      await advanceOriginMain(remote);
      const c = join(root, `upd-${randomUUID()}`);

      await git(root, ["clone", "-b", "feature/DIV-evil", remote, c]);
      await identity(c);
      await git(c, ["merge", "--no-ff", "--no-commit", "origin/main"]);
      await writeFile(join(c, "fixup.txt"), "reviewer\n");
      await git(c, ["add", "fixup.txt"]);
      await git(c, ["commit", "-m", "Merge main into feature, with a fixup"]);
      await git(c, ["push", "origin", "feature/DIV-evil"]);
      await rm(c, { recursive: true, force: true });
      const { projectId, flowId } = await seedGraph(parent);
      const { runId } = await seedRun({
        projectId,
        flowId,
        worktreePath: wt,
        branch: "sync/div-evil",
        parentRepoPath: parent,
        baseCommit: baseSha,
        status: "Failed",
        published: { branch: "feature/DIV-evil", remote: "origin" },
      });

      const err = (await refusal(
        syncRunTarget({ runId, actor: actor(), admission: "workbench", db }),
      )) as MaisterError & Record<string, unknown>;

      expect(err).toMatchObject({
        details: { reason: "publication_diverged" },
        remoteOnlyCommits: 1,
      });
    });

    // Automation (the ext API, ai_rebase_merge, the resolver) has no human to
    // confirm with: the refusal stands whatever it passes.
    it("refuses the review admission even with a head it never had confirmed", async () => {
      const run = await divergedRun("f", "Review");

      const err = (await refusal(
        syncRunTarget({
          runId: run.runId,
          actor: actor(),
          expectedRemoteHead: run.foreign,
          agent: false,
          db,
        }),
      )) as MaisterError & Record<string, unknown>;

      expect(err.details?.reason).toBe("publication_diverged");
      expect(await remoteRef(run.remote, run.publicName)).toBe(run.foreign);
    });
  });
});

describe("POST /api/runs/[runId]/sync route", () => {
  // Captured so the authorization CONTRACT can be asserted. The stub used to be
  // anonymous and nothing checked its arguments, so rebinding the route to
  // `readBoard` — letting any viewer force-push a branch — failed nothing.
  async function invokePost(runId: string, body: unknown): Promise<Response> {
    authzMocks.requireProjectAction.mockClear();
    const { POST } = await import("@/app/api/runs/[runId]/sync/route");
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(
      new Request(`http://localhost/api/runs/${runId}/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

    return POST(req as any, { params: Promise.resolve({ runId }) });
  }

  it("(j) 200 synced with the response body", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/route");

    await advanceOriginMain(remote);
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/route",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    const res = await invokePost(runId, {});

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;

    expect(body).toMatchObject({ outcome: "synced", pushed: false });
    expect(typeof body.attemptId).toBe("string");
    // A sync force-pushes a branch, so it is gated on `promoteRun`, not on a
    // read action — and on the SERVER-DERIVED project id, never a body field.
    expect(authzMocks.requireProjectAction).toHaveBeenCalledWith(
      projectId,
      "promoteRun",
    );
  });

  // ADR-181 D9: the route takes `onto` and forwards the refusal token.
  it("accepts onto and forwards details.reason on a refusal", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/route-onto");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/route-onto",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
    });

    const res = await invokePost(runId, { onto: "published" });

    expect(res.status).toBe(409);
    expect(((await res.json()) as any).details).toEqual({
      reason: "not_published",
    });
  });

  // ADR-181 (C): the refusal carries what the panel's confirmation names, and
  // the route takes the confirmed head back — a full SHA, nothing shorter.
  it("returns the publication's head and count on a refusal, and takes the confirmed head back", async () => {
    const { remote, parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/route-div");

    await git(wt, [
      "push",
      "--set-upstream",
      "origin",
      "refs/heads/sync/route-div:refs/heads/feature/ROUTE-DIV",
    ]);
    await advanceOriginMain(remote);
    const c = join(root, `rv-${randomUUID()}`);

    await git(root, ["clone", "-b", "feature/ROUTE-DIV", remote, c]);
    await identity(c);
    await writeFile(join(c, "review.txt"), "review\n");
    await git(c, ["add", "review.txt"]);
    await git(c, ["commit", "-m", "review"]);
    await git(c, ["push", "origin", "feature/ROUTE-DIV"]);
    const foreign = await headSha(c);

    await rm(c, { recursive: true, force: true });
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/route-div",
      parentRepoPath: parent,
      baseCommit: baseSha,
      status: "Failed",
      published: { branch: "feature/ROUTE-DIV", remote: "origin" },
    });

    const refused = await invokePost(runId, {});

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "publication_diverged" },
      remoteHead: foreign,
      remoteRef: "origin/feature/ROUTE-DIV",
      remoteOnlyCommits: 1,
    });
    expect(
      (await invokePost(runId, { expectedRemoteHead: foreign.slice(0, 12) }))
        .status,
    ).toBe(422);

    const confirmed = await invokePost(runId, { expectedRemoteHead: foreign });

    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toMatchObject({
      outcome: "synced",
      pushed: true,
    });
  });

  it("(j) 422 on an invalid body", async () => {
    const res = await invokePost(randomUUID(), { strategy: "nonsense" });

    expect(res.status).toBe(422);
  });

  it("(j) 422 on an unknown runnerId", async () => {
    const { parent, baseSha } = await initRepoWithRemote();
    const wt = await addRunWorktree(parent, "sync/route-runner");
    const { projectId, flowId } = await seedGraph(parent);
    const { runId } = await seedRun({
      projectId,
      flowId,
      worktreePath: wt,
      branch: "sync/route-runner",
      parentRepoPath: parent,
      baseCommit: baseSha,
    });

    const res = await invokePost(runId, { runnerId: "ghost-runner" });

    expect(res.status).toBe(422);
  });
});
