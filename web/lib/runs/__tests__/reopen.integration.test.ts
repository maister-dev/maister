import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq, sql } from "drizzle-orm";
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

import * as authz from "@/lib/authz";
import * as fullSchema from "@/lib/db/schema";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { BUILT_IN_LANES } from "@/lib/auto-promotion/config";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptInteractiveTaskLaunch, taskLaunchSettingsToken } from "@/lib/tasks/launch-intent";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { bindPendingTaskLaunchFixture, seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { assertNoReopenedPrimaryReviewRun } from "@/lib/tasks/primary-execution";
import {
  bindTaskIntent,
  seedPreparingTaskIntent,
  seedQueuedTaskIntent,
  withTaskLaunchTransaction,
} from "@/test-support/primary-task-launch";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const execFileAsync = promisify(execFile);

let db: StartedPostgresTestDb["db"];

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

// Revision and publication checks run against each fixture's local bare remote.
vi.mock("@/lib/worktree", async (orig) => {
  const actual = await orig<typeof import("@/lib/worktree")>();

  return {
    ...actual,
    // The auto-promotion prefilter tests use DB-only workspace fixtures.
    diffChangeStats: vi.fn(async () => []),
    // Real, but wrapped: it is the git side effect that runs BEFORE the state
    // transaction, so it is the seam for injecting the tx-fails-after-attach race.
    addWorktreeForBranch: vi.fn(actual.addWorktreeForBranch),
  };
});

// Only this fixture's Git transport represents the provider repository.
let providerTransport: string | undefined;

vi.mock("../../../../runtime/workspace-publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../runtime/workspace-publication")>();

  return {
    ...actual,
    normalizePublicationOrigin: (url: string) =>
      url === providerTransport ? "github.com/org/repo" : actual.normalizePublicationOrigin(url),
  };
});

// The PR provider seam. `createOrUpdatePr` models the real adapter: it lists open
// PRs and REUSES an existing (source→target) PR, only minting a new number when
// none exists — so `prCreateCount` staying 0 proves reuse-not-create on re-promote.
const prBook = new Map<string, { url: string; number: number }>();
let prCreateCount = 0;
const createOrUpdatePr = vi.fn(
  async (args: { sourceBranch: string; targetBranch: string }) => {
    const key = `${args.sourceBranch}=>${args.targetBranch}`;
    const found = prBook.get(key);

    if (found) return { ...found, reused: true };
    prCreateCount += 1;
    const pr = {
      url: `https://github.com/org/repo/pull/${900 + prCreateCount}`,
      number: 900 + prCreateCount,
    };

    prBook.set(key, pr);

    return { ...pr, reused: false };
  },
);
const preflight = vi.fn(async () => undefined);

vi.mock("@/lib/runs/pr-adapter", () => ({
  selectPrAdapter: vi.fn(() => ({ preflight, createOrUpdatePr })),
  getPrState: async () => ({
    kind: "state", state: "open", baseRef: "refs/heads/main",
    headSha: "previous-head", hasConflicts: false, mergedAt: null, mergeCommitSha: null,
  }),
}));

vi.mock("@/lib/flows/graph/evidence-readiness", () => ({
  assertEvidenceReady: vi.fn(async () => ({ ready: true, reasons: [] })),
}));

vi.mock("@/lib/flows/graph/artifact-store", () => ({
  recordArtifact: vi.fn(async () => undefined),
}));

const { addWorktree, addWorktreeForBranch, removeWorktree, localBranchHead } =
  await import("@/lib/worktree");
const actualWorktree =
  await vi.importActual<typeof import("@/lib/worktree")>("@/lib/worktree");
const { reopenRun, assertReopenEligible } = await import("@/lib/runs/reopen");
const { promoteRun } = await import("@/lib/runs/promote");
const { runAutoPromoteJob } =
  await import("@/lib/scheduler/handlers/auto-promote");
const { deriveStage } = await import("@/lib/board");
const { getOpenRelationBlockers } = await import("@/lib/social/relations");
const { updateTask } = await import("@/lib/services/tasks");
const { completeTask } = await import("@/lib/services/task-completion");

const schema = fullSchema as unknown as Record<string, any>;
const { runs, workspaces, tasks, taskRelations, webhookEvents } = schema;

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
    "webhook_events",
    "task_relations",
    "run_sync_attempts",
    "workspaces",
    "execution_commands",
    "runs",
    "task_launch_intents",
    "task_launch_requests",
    "tasks",
    "agent_project_links",
    "agents",
    "flows",
    "platform_acp_runners",
    "projects",
    "users",
  ]) {
    await pool.query(`DELETE FROM "${t}"`);
  }
  root = await mkdtemp(join(tmpdir(), `reopen-${randomUUID()}-`));
  prBook.clear();
  prCreateCount = 0;
  createOrUpdatePr.mockClear();
  preflight.mockClear();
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

// A bare remote + a working parent clone with `base` committed and pushed.
async function initRepoWithRemote(): Promise<{
  remote: string;
  parent: string;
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

  return { remote, parent };
}

async function addRunWorktree(parent: string, branch: string): Promise<string> {
  const wt = join(root, `wt-${randomUUID()}`);

  await addWorktree({
    projectRepoPath: parent,
    branch,
    worktreePath: wt,
    startPoint: "main",
  });
  await writeFile(join(wt, "feature.txt"), "feature\n");
  await git(wt, ["add", "feature.txt"]);
  await git(wt, ["commit", "-m", "feature commit"]);

  return wt;
}

// ---- seed helpers ---------------------------------------------------------

async function seedGraph(repoPath: string): Promise<{
  projectId: string;
  flowId: string;
}> {
  const projectId = randomUUID();
  const runnerId = randomUUID();
  const flowId = randomUUID();

  await db.insert(schema.projects).values({
    id: projectId,
    slug: `p-${projectId.slice(0, 8)}`,
    name: "P",
    repoPath,
    mainBranch: "main",
    maisterYamlPath: "/tmp/m.yaml",
    provider: "github",
    repoUrl: "https://github.com/org/repo.git",
    autoPromotion: { enabled: true, lanes: BUILT_IN_LANES },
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

  return { projectId, flowId };
}

type SeedRunOpts = {
  projectId: string;
  flowId: string;
  worktreePath: string;
  branch: string;
  parentRepoPath: string;
  status?: string;
  runKind?: "flow" | "agent" | "scratch";
  workspaceMode?: "own" | "shared" | null;
  parentRunId?: string | null;
  taskStatus?: string;
  launchMode?: "auto" | "manual" | null;
  prState?: "open" | "merged" | "closed" | null;
  prHasConflicts?: boolean | null;
  prUrl?: string | null;
  prNumber?: number | null;
  promotionState?: string;
  removedAt?: Date | null;
  archivedAt?: Date | null;
  archivedBranch?: string | null;
  scheduledRemovalAt?: Date | null;
};

async function seedRun(opts: SeedRunOpts): Promise<{
  runId: string;
  taskId: string;
  workspaceId: string;
}> {
  const runId = randomUUID();
  const taskId = randomUUID();
  const workspaceId = randomUUID();
  const isDone = (opts.status ?? "Done") === "Done";

  await db.insert(tasks).values({
    id: taskId,
    projectId: opts.projectId,
    number: Math.trunc(Math.random() * 1e9) + 1,
    title: "t",
    prompt: "p",
    status: opts.taskStatus ?? "InFlight",
    launchMode: opts.launchMode ?? null,
  });
  await db.insert(runs).values({
    id: runId,
    projectId: opts.projectId,
    taskId,
    flowId: opts.flowId,
    flowVersion: "v1.0.0",
    status: opts.status ?? "Done",
    runKind: opts.runKind ?? "flow",
    workspaceMode: opts.workspaceMode ?? null,
    parentRunId: opts.parentRunId ?? null,
    endedAt: isDone ? new Date() : null,
  });
  await db.insert(workspaces).values({
    id: workspaceId,
    runId,
    projectId: opts.projectId,
    branch: opts.branch,
    worktreePath: opts.worktreePath,
    parentRepoPath: opts.parentRepoPath,
    baseBranch: "main",
    baseCommit: "base0000",
    targetBranch: "main",
    promotionMode: "pull_request",
    prState: opts.prState ?? null,
    prHasConflicts: opts.prHasConflicts ?? null,
    prUrl: opts.prUrl ?? null,
    prNumber: opts.prNumber ?? null,
    promotionState: opts.promotionState ?? "done",
    removedAt: opts.removedAt ?? null,
    // `workspaces_removed_result_check` is `removed_at IS NULL OR removal_kind
    // IS NOT NULL` — production never records a removal without saying which
    // kind it was, so a seed that sets only the timestamp is a state the schema
    // rejects. These cases model a retention-GC'd worktree.
    removalKind: opts.removedAt ? "retention_gc" : null,
    archivedAt: opts.archivedAt ?? null,
    archivedBranch: opts.archivedBranch ?? null,
    scheduledRemovalAt:
      opts.scheduledRemovalAt === undefined
        ? new Date(Date.now() + 7 * 86_400_000)
        : opts.scheduledRemovalAt,
  });

  return { runId, taskId, workspaceId };
}

function actor(): { type: "user"; id: string } {
  return { type: "user", id: "user-1" };
}

async function readRun(runId: string): Promise<any> {
  const [row] = await db.select().from(runs).where(eq(runs.id, runId));

  return row;
}

async function readWorkspace(runId: string): Promise<any> {
  const [row] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, runId));

  return row;
}

async function readTask(taskId: string): Promise<any> {
  const [row] = await db.select().from(tasks).where(eq(tasks.id, taskId));

  return row;
}

// ===========================================================================
// assertReopenEligible — refusal matrix (pure)
// ===========================================================================

describe("assertReopenEligible", () => {
  const ws = { prState: "open", prHasConflicts: null } as any;
  const base = {
    status: "Done",
    runKind: "flow",
    parentRunId: null,
    workspaceMode: null,
  };

  it("passes an eligible top-level Done flow/agent run with an open PR", () => {
    expect(() => assertReopenEligible({ ...base }, ws)).not.toThrow();
    expect(() =>
      assertReopenEligible({ ...base, runKind: "agent" }, ws),
    ).not.toThrow();
  });

  it("passes a Done run whose OPEN PR is conflicted (pr_has_conflicts=true)", () => {
    expect(() =>
      assertReopenEligible({ ...base }, {
        prState: "open",
        prHasConflicts: true,
      } as any),
    ).not.toThrow();
  });

  // A terminal PR cannot be reused: re-promotion's `createOrUpdatePr` finds OPEN
  // PRs only, so reopening onto one would open a SECOND PR and break the
  // "re-promotion MUST reuse the SAME provider PR" expectation. A stale
  // `pr_has_conflicts=true` surviving from the PR's open days must not buy its
  // way past this — that combination is exactly how the hole was reachable.
  it.each(["closed", "merged"] as const)(
    "refuses a %s PR even with a stale conflict flag (re-promotion could not reuse it)",
    (prState) => {
      expect(() =>
        assertReopenEligible({ ...base }, {
          prState,
          prHasConflicts: true,
        } as any),
      ).toThrow(/reusable PR/);
    },
  );

  it("refuses already-Review, child, shared, scratch, and non-PR runs with PRECONDITION", () => {
    const bads: Array<[any, any]> = [
      [{ ...base, status: "Review" }, ws],
      [{ ...base, status: "Running" }, ws],
      [{ ...base, parentRunId: "parent-1" }, ws],
      [{ ...base, workspaceMode: "shared" }, ws],
      [{ ...base, runKind: "scratch" }, ws],
      [{ ...base }, { prState: null, prHasConflicts: null }],
      [{ ...base }, { prState: "merged", prHasConflicts: false }],
      [{ ...base }, { prState: "closed", prHasConflicts: false }],
    ];

    for (const [run, workspace] of bads) {
      expect(() => assertReopenEligible(run, workspace)).toThrowError(
        expect.objectContaining({ code: "PRECONDITION" }),
      );
    }
  });
});

// ===========================================================================
// deriveStage — a reopened run (Review) derives back to OnReview (pure)
// ===========================================================================

describe("deriveStage — reopened run", () => {
  // A reopened run derives to OnReview because `reopenRun` GUARANTEES a present
  // workspace: it re-attaches a GC'd worktree from the surviving branch and
  // clears `removed_at` inside the same transaction that CASes Done → Review
  // (asserted by the round-trip cases above, and documented in
  // system-analytics/branch-sync.md as "card derives to OnReview").
  //
  // This case used to assert OnReview "regardless of worktree presence", which
  // contradicted an explicit, commented board rule — a Review run whose
  // workspace really is gone is historical evidence and belongs in a
  // relaunchable lane, not parked on the review column forever. That
  // combination is unreachable THROUGH reopen, so the test was asserting
  // against the board rule rather than against reopen. Both arms are pinned
  // here so neither side can drift silently.
  it("returns OnReview for a reopened Review run (workspace present, as reopen leaves it)", () => {
    expect(
      deriveStage({
        taskStatus: "InFlight",
        taskStage: "Backlog",
        runStatus: "Review",
        workspaceRemoved: false,
      }),
    ).toBe("OnReview");
  });

  it("still sends a Review run whose workspace is genuinely REMOVED to Backlog", () => {
    expect(
      deriveStage({
        taskStatus: "InFlight",
        taskStage: "Backlog",
        runStatus: "Review",
        workspaceRemoved: true,
      }),
    ).toBe("Backlog");
  });
});

// ===========================================================================
// reopenRun — eligible round-trip + same-PR re-promote (integration)
// ===========================================================================

describe("reopenRun — round-trip", () => {
  it("refuses an unstamped Flow after target reassignment", async () => {
    const { projectId, flowId } = await seedGraph("/repos/demo");
    const { runId, taskId } = await seedRun({
      projectId, flowId, branch: "maister/obsolete",
      worktreePath: "/wt/obsolete", parentRepoPath: "/repos/demo", prState: "open",
    });
    await db.update(tasks).set({ targetRevision: 1, targetSource: "explicit" }).where(eq(tasks.id, taskId));

    await expect(reopenRun({ runId, actor: actor() })).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "target_revision_changed" },
    });
    expect((await readRun(runId)).status).toBe("Done");
  });

  it("flips Done→Review, sets promotion_state=reopened, clears removal, stamps review_entered_at, emits run.review; re-promote REUSES the same PR", async () => {
    const { parent, remote } = await initRepoWithRemote();
    const { projectId, flowId } = await seedGraph(parent);
    const branch = "maister/task-1/attempt-1";

    providerTransport = remote;
    const worktreePath = await addRunWorktree(parent, branch);
    await git(worktreePath, ["push", "-u", "origin", branch]);
    const targetCommit = (
      await git(parent, ["rev-parse", "origin/main"])
    ).stdout.trim();

    const { runId, taskId, workspaceId } = await seedRun({
      projectId,
      flowId,
      branch,
      worktreePath,
      parentRepoPath: parent,
      status: "Done",
      taskStatus: "Done",
      prState: "open",
      prUrl: "https://github.com/org/repo/pull/42",
      prNumber: 42,
      promotionState: "done",
    });

    // The provider already has this open PR (source→target) — the adapter reuses it.
    prBook.set(`${branch}=>main`, {
      url: "https://github.com/org/repo/pull/42",
      number: 42,
    });

    // Simulate a stale policy editor holding the workspace. Once PostgreSQL
    // confirms that reopen is waiting, the editor must still be able to lock
    // the Run without waiting for reopen.
    const editor = await pool.connect();
    const pending = (async () => {
      await editor.query("BEGIN");
      await editor.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [workspaceId]);
      const reopening = reopenRun({ runId, actor: actor() });
      try {
        await vi.waitFor(async () => {
          await editor.query("SELECT pg_stat_clear_snapshot()");
          const blocked = await editor.query(
            "SELECT pid FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))",
          );
          expect(blocked.rowCount).toBe(1);
        }, { timeout: 5_000 });
        await editor.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE NOWAIT", [runId]);
      } finally {
        await editor.query("ROLLBACK");
        await reopening;
      }
      return reopening;
    })();
    const out = await pending.finally(() => editor.release());

    expect(out).toEqual({ status: "Review", worktreeRevived: false });

    const run = await readRun(runId);

    expect(run.status).toBe("Review");
    expect(run.endedAt).toBeNull();
    expect(run.reviewEnteredAt).not.toBeNull();
    expect(
      (
        await pool.query(
          "SELECT payload->>'cause' AS cause FROM domain_events WHERE kind='run.review_opened' AND run_id=$1",
          [runId],
        )
      ).rows,
    ).toEqual([{ cause: "pr_reopened" }]);

    const ws = await readWorkspace(runId);

    expect(ws.promotionState).toBe("reopened");
    await expect(assertNoReopenedPrimaryReviewRun(db, taskId)).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "launch_already_reserved" },
    });
    expect(ws.scheduledRemovalAt).toBeNull();

    expect((await readTask(taskId)).status).toBe("InFlight");

    const events = await db
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.runId, runId));

    expect(events.filter((e: any) => e.type === "run.review")).toHaveLength(1);

    // Re-promote in pull_request mode — canReclaim must admit 'reopened', and the
    // adapter must REUSE the same PR (no new number minted).
    await db
      .insert(fullSchema.users)
      .values({ id: "user-1", email: "reopen-user-1@test.test" })
      .onConflictDoNothing();
    await writeFile(
      join(worktreePath, "feature.txt"),
      "Revised after review.\n",
    );
    await git(worktreePath, ["commit", "-am", "Address review"]);
    const reviewedHead = (
      await git(worktreePath, ["rev-parse", "HEAD"])
    ).stdout.trim();
    const promoted = (await promoteRun(
      runId,
      { mode: "pull_request", reviewedTargetCommit: targetCommit },
      {
        sessionUser: { id: "user-1", name: "U", email: "u@test.test" },
        authorize: async () => undefined,
      },
    )) as { ok: boolean; prNumber?: number | null };

    expect(promoted.ok).toBe(true);
    expect(promoted.prNumber).toBe(42);
    expect(
      (await git(remote, ["rev-parse", `refs/heads/${branch}`])).stdout.trim(),
    ).toBe(reviewedHead);
    expect(createOrUpdatePr).toHaveBeenCalledTimes(1);
    expect(createOrUpdatePr).toHaveBeenCalledWith(
      expect.objectContaining({ sourceBranch: branch, targetBranch: "main" }),
    );
    // Reuse-not-create: the mock never minted a new PR number.
    expect(prCreateCount).toBe(0);

    const wsAfter = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId));

    expect(wsAfter[0].prNumber).toBe(42);
    expect((await readRun(runId)).status).toBe("Done");
  });
});

// ===========================================================================
// reopenRun — GC'd-workspace revival (integration, real git)
// ===========================================================================

describe("reopenRun — GC'd revival", () => {
  it("re-attaches the worktree from the existing branch, clears removed_at, returns worktreeRevived:true", async () => {
    const { parent } = await initRepoWithRemote();
    const { projectId, flowId } = await seedGraph(parent);
    const branch = "maister/task-gc/attempt-1";
    const wt = await addRunWorktree(parent, branch);

    // Simulate GC: unregister + remove the worktree dir, but keep the branch.
    await removeWorktree({
      projectRepoPath: parent,
      worktreePath: wt,
      force: true,
    });
    expect(
      await localBranchHead({ projectRepoPath: parent, branch }),
    ).not.toBeNull();

    const { runId } = await seedRun({
      projectId,
      flowId,
      branch,
      worktreePath: wt,
      parentRepoPath: parent,
      status: "Done",
      taskStatus: "Done",
      prState: "open",
      prUrl: "https://github.com/org/repo/pull/7",
      prNumber: 7,
      promotionState: "done",
      removedAt: new Date(),
      scheduledRemovalAt: new Date(Date.now() + 86_400_000),
    });

    const out = await reopenRun({ runId, actor: actor() });

    expect(out).toEqual({ status: "Review", worktreeRevived: true });

    const ws = await readWorkspace(runId);

    expect(ws.removedAt).toBeNull();
    expect(ws.promotionState).toBe("reopened");
    expect(ws.scheduledRemovalAt).toBeNull();
    expect((await readRun(runId)).status).toBe("Review");

    // The worktree is really registered again at the branch head.
    const listed = await git(parent, ["worktree", "list", "--porcelain"]);

    expect(listed.stdout).toContain(wt);
  });

  // The revival attach is a git side effect that runs BEFORE the state transaction,
  // and nothing rolled it back when that transaction threw. `removed_at` is cleared
  // INSIDE the tx, so it rolls back too — leaving the workspace marked removed while
  // its worktree is attached. No sweep converges that shape: the GC gates candidates
  // on `removed_at IS NULL`, and reconcile skips settled (`Done`) runs. The retry
  // then re-enters the same revival branch and `addWorktreeForBranch` refuses
  // PRECONDITION, so the run was unreopenable without hand-run `git worktree remove`.
  //
  // The trigger modelled here is the most likely one in production and the sharpest
  // irony: the merged-PR re-check that exists to close the duplicate-PR hole, whose
  // own comment notes the window is wide *because* the attach ran inside it.
  it("removes the revived worktree when the transaction fails, so a retry still works", async () => {
    const { parent } = await initRepoWithRemote();
    const { projectId, flowId } = await seedGraph(parent);
    const branch = "maister/task-orphan/attempt-1";
    const wt = await addRunWorktree(parent, branch);

    await removeWorktree({
      projectRepoPath: parent,
      worktreePath: wt,
      force: true,
    });

    const { runId } = await seedRun({
      projectId,
      flowId,
      branch,
      worktreePath: wt,
      parentRepoPath: parent,
      status: "Done",
      taskStatus: "Done",
      prState: "open",
      prUrl: "https://github.com/org/repo/pull/9",
      prNumber: 9,
      promotionState: "done",
      removedAt: new Date(),
    });

    // The supported race: `pr_state_scan`'s merged edge lands in the window the
    // attach itself opened, so the in-tx re-check refuses AFTER the git side effect.
    vi.mocked(addWorktreeForBranch).mockImplementationOnce(async (...args) => {
      await actualWorktree.addWorktreeForBranch(...args);
      await db
        .update(workspaces)
        .set({ prState: "merged", prMergedAt: new Date() })
        .where(eq(workspaces.runId, runId));
    });

    await expect(reopenRun({ runId, actor: actor() })).rejects.toMatchObject({
      code: "PRECONDITION",
    });

    // Compensated: the orphan is gone, and `removed_at` still describes reality.
    const listed = await git(parent, ["worktree", "list", "--porcelain"]);

    expect(listed.stdout).not.toContain(wt);
    expect((await readWorkspace(runId)).removedAt).not.toBeNull();

    // THE point of the fix: the run is still reopenable once the refusal is gone.
    // Asserting only that compensation ran would pass even if retry stayed broken.
    await db
      .update(workspaces)
      .set({ prState: "open", prMergedAt: null })
      .where(eq(workspaces.runId, runId));

    await expect(reopenRun({ runId, actor: actor() })).resolves.toEqual({
      status: "Review",
      worktreeRevived: true,
    });
    expect((await readWorkspace(runId)).removedAt).toBeNull();
  });
});

// ===========================================================================
// reopenRun — service-level refusals (integration)
// ===========================================================================

describe("reopenRun — refusals", () => {
  // ONE representative, deliberately. The refusal TRUTH TABLE (8 cases, a
  // superset of the 4 this used to re-seed) is owned by the pure
  // `assertReopenEligible` describe above; re-enumerating it against a database
  // proves nothing extra, because `reopenRun` reaches the gate through a single
  // call site. What THIS layer must prove is that the wiring exists at all — a
  // service that forgot to call the gate would pass every pure test.
  it("calls the eligibility gate — a non-PR Done run is refused PRECONDITION", async () => {
    const { projectId, flowId } = await seedGraph("/repos/demo");

    const noPr = await seedRun({
      projectId,
      flowId,
      branch: "maister/no-pr",
      worktreePath: "/wt/no-pr",
      parentRepoPath: "/repos/demo",
      status: "Done",
      prState: null,
      prHasConflicts: null,
    });

    await expect(
      reopenRun({ runId: noPr.runId, actor: actor() }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
  });

  // The eligibility read is lock-free and network I/O runs between it and the
  // transaction, while `pr_state_scan`'s merged edge writes these very columns.
  // The tx re-asserted only `status='Done'` and the workspace UPDATE carried no PR
  // predicate, so a PR that merged inside that window was reopened onto anyway —
  // and re-promotion opens a SECOND PR, defeating the terminal-PR refusal.
  it("refuses when the PR merges between the eligibility read and the transaction", async () => {
    const { projectId, flowId } = await seedGraph("/repos/demo");
    const { runId, workspaceId } = await seedRun({
      projectId,
      flowId,
      branch: "maister/raced",
      worktreePath: "/wt/raced",
      parentRepoPath: "/repos/demo",
      status: "Done",
      prState: "open",
      prHasConflicts: true,
    });

    // Land the concurrent merge in the exact window: a real second connection
    // writes the row after reopen has read it and while it is mid-flight.
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            await pool.query(
              `update workspaces
                  set pr_state = 'merged', pr_has_conflicts = false
                where id = $1`,
              [workspaceId],
            );

            return target.transaction(...args);
          };
        }

        return Reflect.get(target, prop, receiver);
      },
    });

    await expect(
      reopenRun({ runId, actor: actor(), db: racingDb }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // The run must be untouched — reopening onto a merged PR is the defect.
    const [row] = await db.select().from(runs).where(eq(runs.id, runId));

    expect(row.status).toBe("Done");
  });
});

// ===========================================================================
// auto-promote — a reopened run is excluded from the lane prefilter
// ===========================================================================

describe("auto-promote prefilter — reopened exclusion", () => {
  it("excludes a promotion_state='reopened' Review flow run from the candidate set", async () => {
    const { projectId, flowId } = await seedGraph("/repos/demo");

    await seedRun({
      projectId,
      flowId,
      branch: "maister/reopened",
      worktreePath: "/wt/reopened",
      parentRepoPath: "/repos/demo",
      status: "Review",
      prState: "open",
      promotionState: "reopened",
    });

    const promote = vi.fn(async () => ({}) as never);
    const summary = await runAutoPromoteJob({ db, promote });

    expect(summary.candidates).toBe(0);
    expect(promote).not.toHaveBeenCalled();
  });

  it("includes an equivalent non-reopened Review flow run (control proving the exclusion)", async () => {
    const { projectId, flowId } = await seedGraph("/repos/demo");

    await seedRun({
      projectId,
      flowId,
      branch: "maister/none",
      worktreePath: "/wt/none",
      parentRepoPath: "/repos/demo",
      status: "Review",
      prState: "open",
      promotionState: "none",
    });

    const promote = vi.fn(async () => ({}) as never);
    const summary = await runAutoPromoteJob({ db, promote });

    expect(summary.candidates).toBe(1);
  });
});

// ===========================================================================
// relations re-gate — a dependent blocked-released on Done re-gates on reopen
// ===========================================================================

describe("reopenRun — relations re-gate", () => {
  it("returns the reopened task to InFlight so getOpenRelationBlockers re-blocks its dependents", async () => {
    const { projectId, flowId } = await seedGraph("/repos/demo");

    // Blocker T (the reopened run's task) currently Done → releases dependents.
    const blocker = await seedRun({
      projectId,
      flowId,
      branch: "maister/blocker",
      worktreePath: "/wt/blocker",
      parentRepoPath: "/repos/demo",
      status: "Done",
      taskStatus: "Done",
      prState: "open",
    });

    // Dependent D is a Backlog task blocked by T (T blocks D).
    const dependentTaskId = randomUUID();

    await db.insert(tasks).values({
      id: dependentTaskId,
      projectId,
      number: Math.trunc(Math.random() * 1e9) + 1,
      title: "d",
      prompt: "p",
      status: "Backlog",
    });
    await db.insert(taskRelations).values({
      id: randomUUID(),
      projectId,
      fromTaskId: blocker.taskId,
      kind: "blocks",
      toTaskId: dependentTaskId,
      actorType: "system",
      actorId: null,
    });

    // Before reopen: T is Done → D has no open blockers.
    const before = await getOpenRelationBlockers([dependentTaskId], db);

    expect(before.get(dependentTaskId) ?? []).toHaveLength(0);

    await reopenRun({ runId: blocker.runId, actor: actor() });

    expect((await readTask(blocker.taskId)).status).toBe("InFlight");

    // After reopen: T is InFlight → D re-gates (T is an open blocker again).
    const after = await getOpenRelationBlockers([dependentTaskId], db);

    expect(after.get(dependentTaskId) ?? []).toHaveLength(1);
  });
});

// ===========================================================================
// T09 — primary selector, Flow-only graph recovery & reopen reservation races
// ===========================================================================

describe("T09 — primary execution selection, recovery guards and reopen races", () => {
  async function seedAssignedAgentForProject(projectId: string): Promise<{
    agentId: string;
    linkId: string;
  }> {
    const agentId = `team-${randomUUID().slice(0, 8)}:developer`;
    const linkId = randomUUID();

    await pool.query(
      `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "kind", "mode", "triggers", "risk_tier", "source_path", "enabled")
       VALUES ($1, $2, 'v1.0.0', 'git', 'Developer', 'Task dev', 'worktree', 'code_delivery', 'session', '["manual"]'::jsonb, 'workspace_write', '/tmp/dev.md', true)`,
      [agentId, agentId.split(":")[0]],
    );
    await pool.query(
      `INSERT INTO "agent_project_links" ("id", "project_id", "agent_id", "enabled", "task_participation", "link_revision")
       VALUES ($1, $2, $3, true, 'manual', 1)`,
      [linkId, projectId, agentId],
    );

    return { agentId, linkId };
  }

  async function seedSettledPrimaryRun(args: {
    projectId: string;
    taskId: string;
    taskNumber: number;
    kind: "flow" | "agent";
    flowId?: string;
    agentId?: string;
    linkId?: string;
    attemptNumber: number;
    runStatus?: "Done" | "Review" | "Crashed" | "Failed";
    branch: string;
    worktreePath: string;
    parentRepoPath: string;
    removedAt?: Date | null;
    prState?: "open" | "merged" | "closed" | null;
    prHasConflicts?: boolean | null;
  }): Promise<{ runId: string; intentId: string; workspaceId: string }> {
    const { createHash } = await import("node:crypto");
    const { AGENT_TASK_CONTRACT_SHA256, buildAgentTaskContract } =
      await import("@/lib/run-results/agent-task-schema");
    const runId = randomUUID();
    const intentId = randomUUID();
    const workspaceId = randomUUID();
    const userId = randomUUID();
    const [runner] = await db
      .select({ id: schema.platformAcpRunners.id })
      .from(schema.platformAcpRunners)
      .limit(1);
    const runnerId = runner.id;
    const baseCommit = "a".repeat(40);
    const defSha = "b".repeat(64);
    const digest = createHash("sha256").update(runId).digest("hex");
    const [taskRow] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, args.taskId));
    let flowRevId: string | null = null;

    if (args.kind === "flow") {
      flowRevId = randomUUID();
      await pool.query(
        `INSERT INTO "flow_revisions" ("id", "flow_id", "version", "source", "resolved_revision", "installed_path", "manifest", "schema_version", "package_status")
         VALUES ($1, $2, 'v1.0.0', 'github.com/x/y', $3, '/tmp/flows/g', '{}'::jsonb, 1, 'Installed')`,
        [flowRevId, args.flowId, baseCommit],
      );
    }

    await pool.query(
      `INSERT INTO "users" ("id", "email", "name", "role") VALUES ($1, $2, 'Reopen User', 'user')`,
      [userId, `u-${userId.slice(0, 8)}@example.test`],
    );

    const witness =
      args.kind === "agent"
        ? {
            version: 1,
            role: "primary",
            targetKind: "agent",
            flowId: null,
            attachmentId: args.linkId!,
            targetRevision: taskRow.targetRevision,
            inputRevision: taskRow.qualificationInputRevision,
            attachmentDigest: digest,
            resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
            predecessorRunId: null,
          }
        : {
            version: 1,
            role: "primary",
            targetKind: "flow",
            flowId: args.flowId!,
            attachmentId: null,
            targetRevision: taskRow.targetRevision,
            inputRevision: taskRow.qualificationInputRevision,
            attachmentDigest: null,
            resultContractSha256: null,
            predecessorRunId: null,
          };

    const settingsSnapshot =
      args.kind === "agent"
        ? {
            version: 2,
            kind: "agent",
            flowId: null,
            flowRefId: null,
            flowRevisionId: null,
            packageInstallId: "pkg-1",
            agentId: args.agentId!,
            definitionSha256: defSha,
            workspace: "worktree",
            baseBranch: "main",
            baseCommit,
            targetBranch: "main",
            promotionMode: "pull_request",
            capabilityResolutionDigest: digest,
            resolvedCapabilitySet: null,
            taskSettingsDigest: digest,
            resolutionToken: digest,
            sessions: [
              {
                sessionName: "default",
                runnerId,
                runnerSnapshot: {
                  id: runnerId,
                  adapter: "claude",
                  capabilityAgent: "claude",
                  model: "sonnet",
                },
                runnerConfigDigest: digest,
              },
            ],
            autoPromote: false,
            executionPolicy: { preset: "supervised" },
            deliveryPolicy: {
              strategy: "pull_request",
              push: "never",
              trigger: "manual",
            },
          }
        : {
            version: 2,
            kind: "flow",
            flowId: args.flowId!,
            flowRefId: "g",
            flowRevisionId: flowRevId!,
            packageInstallId: null,
            agentId: null,
            definitionSha256: null,
            workspace: "worktree",
            baseBranch: "main",
            baseCommit,
            targetBranch: "main",
            promotionMode: "pull_request",
            capabilityResolutionDigest: digest,
            resolvedCapabilitySet: {
              flowRevisionId: flowRevId!,
              capabilities: [],
              mcps: [],
            },
            taskSettingsDigest: digest,
            resolutionToken: digest,
            sessions: [
              {
                sessionName: "default",
                runnerId,
                runnerSnapshot: {
                  id: runnerId,
                  adapter: "claude",
                  capabilityAgent: "claude",
                  model: "sonnet",
                },
                runnerConfigDigest: digest,
              },
            ],
            autoPromote: false,
            executionPolicy: { preset: "supervised" },
            deliveryPolicy: {
              strategy: "pull_request",
              push: "never",
              trigger: "manual",
            },
          };

    const inputSnapshot = {
      version: 2,
      projectId: args.projectId,
      taskId: args.taskId,
      number: args.taskNumber,
      title: taskRow.title,
      prompt: taskRow.prompt,
      statementRevision: null,
      sourceVersion: null,
      target: "main",
      deliveryTarget: "main",
      clarifications: [],
    };
    const preparationIdentity =
      args.kind === "agent"
        ? {
            version: 2,
            kind: "agent",
            runId,
            taskAttemptNumber: args.attemptNumber,
            workspace: "worktree",
            branch: args.branch,
            parentRepoPath: args.parentRepoPath,
            worktreePath: args.worktreePath,
            runtimePath: `/tmp/rt-${runId}`,
            resourceId: digest,
            incarnationId: randomUUID(),
            baseCommit,
            inputDigest: digest,
            settingsDigest: digest,
          }
        : {
            version: 1,
            runId,
            taskAttemptNumber: args.attemptNumber,
            branch: args.branch,
            parentRepoPath: args.parentRepoPath,
            worktreePath: args.worktreePath,
            resourceId: digest,
            incarnationId: randomUUID(),
            baseCommit,
            inputDigest: digest,
            settingsDigest: digest,
          };
    const taskAdmissionSnapshot = {
      version: 2,
      policyVersion: 2,
      mode: "manual",
      basis: "manual",
      intentId,
      inputRevision: taskRow.qualificationInputRevision,
      qualificationId: null,
      qualificationRevision: null,
      evidenceTarget: "main",
      evidenceSha: baseCommit,
      parent: null,
    };

    const targetStatus = args.runStatus ?? "Done";
    const contract = args.kind === "agent" ? buildAgentTaskContract() : null;

    await withTaskLaunchTransaction(pool, async (client) => {
      await seedPreparingTaskIntent(client, {
        intentId, userId, requestKey: `rk-${runId}`, taskRevision: taskRow.revision, digest,
        inputSnapshot, settingsSnapshot, witness, preparationIdentity,
      });
      if (args.kind === "flow") {
        for (const phase of ["checkout_ready", "materializing", "materialized"]) {
          await client.query(
            `UPDATE "task_launch_intents" SET "preparation_phase" = $2 WHERE "id" = $1`,
            [intentId, phase],
          );
        }
      }
      await client.query(
        `INSERT INTO "runs" (
           "id", "run_kind", "agent_kind", "project_id", "task_id", "flow_id", "flow_revision_id",
           "agent_id", "source_agent_id", "status", "flow_version", "flow_revision",
           "agent_workspace", "resolved_capability_set",
           "task_launch_intent_id", "task_admission_snapshot",
           "execution_role", "primary_attempt_number", "execution_witness",
           "execution_policy", "result_contract",
           "launched_at", "activity_sort_at", "activity_timestamp_provenance",
           "agent_activity_snapshot", agent_link_id
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $8, 'Pending', $9, 'manual',
           $10, $11::jsonb,
           $12, $13::jsonb,
           'primary', $14, $15::jsonb,
           '{"preset":"supervised"}'::jsonb, $16::jsonb,
           now(), now(), $17,
           $18::jsonb, $15::jsonb->>'attachmentId'
         )`,
        [
          runId,
          args.kind,
          args.kind === "agent" ? "code_delivery" : null,
          args.projectId,
          args.taskId,
          args.kind === "flow" ? args.flowId! : null,
          flowRevId,
          args.kind === "agent" ? args.agentId! : null,
          args.kind === "agent" ? "agent" : "v1.0.0",
          args.kind === "agent" ? "worktree" : null,
          args.kind === "flow"
            ? JSON.stringify(settingsSnapshot.resolvedCapabilitySet)
            : null,
          intentId,
          JSON.stringify(taskAdmissionSnapshot),
          args.attemptNumber,
          JSON.stringify(witness),
          contract ? JSON.stringify(contract) : null,
          args.kind === "agent" ? "launch" : null,
          args.kind === "agent"
            ? JSON.stringify({
                version: 1,
                agentId: args.agentId!,
                definitionSha256: defSha,
                packageInstallId: "pkg-1",
                packageName: args.agentId!.split(":")[0],
                versionLabel: "v1.0.0",
              })
            : null,
        ],
      );
      await bindTaskIntent(client, intentId, runId);
      await client.query(
        `UPDATE "runs" SET "status" = $2, "ended_at" = CASE WHEN $2 IN ('Done','Failed','Crashed') THEN now() ELSE NULL END WHERE "id" = $1`,
        [runId, targetStatus],
      );
      await client.query(
        `INSERT INTO "workspaces" (
           "id", "run_id", "project_id", "branch", "worktree_path", "parent_repo_path",
           "base_branch", "base_commit", "target_branch", "promotion_mode",
           "pr_state", "pr_has_conflicts", "promotion_state", "removed_at", "removal_kind"
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           'main', $7, 'main', 'pull_request',
           $8, $9, 'done', $10, $11
         )`,
        [
          workspaceId,
          runId,
          args.projectId,
          args.branch,
          args.worktreePath,
          args.parentRepoPath,
          baseCommit,
          args.prState ?? "open",
          args.prHasConflicts ?? false,
          args.removedAt ?? null,
          args.removedAt ? "retention_gc" : null,
        ],
      );
    });

    return { runId, intentId, workspaceId };
  }

  it("IT-DTA-07 selects highest stamped primary attempt ignoring newer helpers, keeps graph recovery Flow-only, and guards reopen/retry authority", async () => {
    const {
      getLatestPrimaryRun,
      isPrimaryExecutionRun,
    } = await import("@/lib/tasks/primary-execution");
    const { resumeCrashedRun } = await import("@/lib/runs/recover");
    const { projectId, flowId } = await seedGraph("/repos/demo");
    const { agentId, linkId } = await seedAssignedAgentForProject(projectId);
    const taskId = randomUUID();
    const taskNumber = 7001;

    await pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, $3, 'Primary selector task', 'Do work', 'InFlight', 1, $4, 1, 'explicit', 1)`,
      [taskId, projectId, taskNumber, linkId],
    );

    // Primary attempt #1 (Failed) and #2 (Done, open PR).
    const attempt1 = await seedSettledPrimaryRun({
      projectId,
      taskId,
      taskNumber,
      kind: "agent",
      agentId,
      linkId,
      attemptNumber: 1,
      runStatus: "Failed",
      branch: "maister/attempt-1",
      worktreePath: "/wt/attempt-1",
      parentRepoPath: "/repos/demo",
      prState: "open",
    });
    const attempt2 = await seedSettledPrimaryRun({
      projectId,
      taskId,
      taskNumber,
      kind: "agent",
      agentId,
      linkId,
      attemptNumber: 2,
      runStatus: "Done",
      branch: "maister/attempt-2",
      worktreePath: "/wt/attempt-2",
      parentRepoPath: "/repos/demo",
      prState: "open",
    });

    // Newer auxiliary helper agent run (with newer started_at and Done status + open PR).
    const helperRunId = randomUUID();

    await db.insert(runs).values({
      id: helperRunId,
      projectId,
      taskId,
      runKind: "agent",
      agentKind: "code_delivery",
      agentId,
      sourceAgentId: agentId,
      executionRole: "auxiliary",
      status: "Done",
      flowVersion: "agent",
      flowRevision: "manual",
      agentWorkspace: "worktree",
      startedAt: new Date(Date.now() + 60_000),
      launchedAt: new Date(Date.now() + 60_000),
      activitySortAt: new Date(Date.now() + 60_000),
      activityTimestampProvenance: "launch",
      endedAt: new Date(Date.now() + 65_000),
    });
    await db.insert(workspaces).values({
      id: randomUUID(),
      runId: helperRunId,
      projectId,
      branch: "maister/helper",
      worktreePath: "/wt/helper",
      parentRepoPath: "/repos/demo",
      baseBranch: "main",
      baseCommit: "a".repeat(40),
      targetBranch: "main",
      promotionMode: "pull_request",
      prState: "open",
      promotionState: "done",
    });

    // 1. Shared primary selector picks attempt #2, NEVER the newer auxiliary helper.
    const latestPrimary = await getLatestPrimaryRun(taskId, db);

    expect(latestPrimary?.id).toBe(attempt2.runId);
    expect(latestPrimary?.primaryAttemptNumber).toBe(2);
    expect(isPrimaryExecutionRun(latestPrimary!)).toBe(true);

    // 2. Auxiliary helper run CANNOT reopen the task.
    await expect(
      reopenRun({ runId: helperRunId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // 3. Superseded earlier primary attempt (#1) CANNOT reopen when attempt #2 is latest.
    await pool.query(`UPDATE runs SET status = 'Done' WHERE id = $1`, [
      attempt1.runId,
    ]);
    await expect(
      reopenRun({ runId: attempt1.runId, actor: actor(), db }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // 4. Flow graph crash recovery stays Flow-only and refuses Crashed primary agent runs.
    const crashedTaskId = randomUUID();

    await pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, 7002, 'Crashed primary agent', 'Do work', 'InFlight', 1, $3, 1, 'explicit', 1)`,
      [crashedTaskId, projectId, linkId],
    );
    const crashedAgent = await seedSettledPrimaryRun({
      projectId,
      taskId: crashedTaskId,
      taskNumber: 7002,
      kind: "agent",
      agentId,
      linkId,
      attemptNumber: 1,
      runStatus: "Crashed",
      branch: "maister/crashed-agent",
      worktreePath: "/wt/crashed-agent",
      parentRepoPath: "/repos/demo",
      prState: null,
    });
    const recoverOutcome = await resumeCrashedRun(crashedAgent.runId, { db });

    expect(recoverOutcome).toEqual({ state: "unresumable" });
    expect((await readRun(crashedAgent.runId)).status).toBe("Crashed");

    // 5. Legacy unstamped Flow fallback works when no stamped primary attempt exists.
    const legacy = await seedRun({
      projectId,
      flowId,
      branch: "maister/legacy-flow",
      worktreePath: "/wt/legacy-flow",
      parentRepoPath: "/repos/demo",
      status: "Review",
      prState: "open",
    });
    const latestLegacy = await getLatestPrimaryRun(legacy.taskId, db);

    expect(latestLegacy?.id).toBe(legacy.runId);
  }, 60_000);

  it("IT-EDGE-DTA-04 enforces bidirectional reopen vs competing reservation exclusion and rolls back worktree revival on lost race", async () => {
    const { parent } = await initRepoWithRemote();
    const { projectId, flowId } = await seedGraph(parent);
    const { agentId, linkId } = await seedAssignedAgentForProject(projectId);

    const fixture = await seedTaskLaunchFixture(testDatabase, root);

    // Part A: Reopen loses to an intervening ordinary reservation inserted after
    // eligibility check & worktree revival -> CONFLICT, revival rolled back, task untouched.
    const racedTaskId = randomUUID();

    await pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, 7101, 'Raced reopen task', 'Do work', 'Done', 3, $3, 1, 'explicit', 1)`,
      [racedTaskId, projectId, linkId],
    );
    const racedBranch = "maister/raced-reopen";
    const racedWt = await addRunWorktree(parent, racedBranch);

    await removeWorktree({
      projectRepoPath: parent,
      worktreePath: racedWt,
      force: true,
    });

    const racedRun = await seedSettledPrimaryRun({
      projectId,
      taskId: racedTaskId,
      taskNumber: 7101,
      kind: "agent",
      agentId,
      linkId,
      attemptNumber: 1,
      runStatus: "Done",
      branch: racedBranch,
      worktreePath: racedWt,
      parentRepoPath: parent,
      removedAt: new Date(),
      prState: "open",
      prHasConflicts: true,
    });

    // Inject a competing ordinary queued intent right before reopenRun's commit tx!
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            const { createHash } = await import("node:crypto");
            const { AGENT_TASK_CONTRACT_SHA256 } = await import(
              "@/lib/run-results/agent-task-schema"
            );
            const competingId = randomUUID();
            const userId = randomUUID();
            const [runner] = await db
              .select({ id: schema.platformAcpRunners.id })
              .from(schema.platformAcpRunners)
              .limit(1);
            const d = createHash("sha256").update(competingId).digest("hex");

            await pool.query(
              `INSERT INTO "users" ("id", "email", "name", "role") VALUES ($1, $2, 'Compete', 'user')`,
              [userId, `c-${userId.slice(0, 8)}@example.test`],
            );
            await withTaskLaunchTransaction(pool, async (client) => {
              const inputSnapshot = {
                version: 2,
                projectId,
                taskId: racedTaskId,
                number: 7101,
                title: "Raced reopen task",
                prompt: "Do work",
                statementRevision: 1,
                sourceVersion: 1,
                target: "main",
                deliveryTarget: "main",
                clarifications: [],
              };
              const settingsSnapshot = {
                version: 2,
                kind: "agent",
                flowId: null,
                flowRefId: null,
                flowRevisionId: null,
                packageInstallId: "pkg-1",
                agentId,
                definitionSha256: "b".repeat(64),
                workspace: "worktree",
                baseBranch: "main",
                baseCommit: "a".repeat(40),
                targetBranch: "main",
                promotionMode: "pull_request",
                capabilityResolutionDigest: d,
                resolvedCapabilitySet: null,
                taskSettingsDigest: d,
                resolutionToken: d,
                sessions: [
                  {
                    sessionName: "default",
                    runnerId: runner.id,
                    runnerSnapshot: {
                      id: runner.id,
                      adapter: "claude",
                      capabilityAgent: "claude",
                      model: "sonnet",
                    },
                    runnerConfigDigest: d,
                  },
                ],
                autoPromote: false,
                executionPolicy: { preset: "supervised" },
                deliveryPolicy: {
                  strategy: "pull_request",
                  push: "never",
                  trigger: "manual",
                },
              };
              const witness = {
                version: 1,
                role: "primary",
                targetKind: "agent",
                flowId: null,
                attachmentId: linkId,
                targetRevision: 1,
                inputRevision: 1,
                attachmentDigest: d,
                resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
                predecessorRunId: null,
              };

              await seedQueuedTaskIntent(client, {
                intentId: competingId, userId, requestKey: `rk-compete-${competingId}`, taskRevision: 3,
                digest: d, inputSnapshot, settingsSnapshot, witness,
              });
            });

            return target.transaction(...args);
          };
        }

        return Reflect.get(target, prop, receiver);
      },
    });

    await expect(
      reopenRun({ runId: racedRun.runId, actor: actor(), db: racingDb }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "launch_already_reserved" },
    });

    // Run remains Done, task stays Done at revision 3, and revived worktree was cleaned up.
    expect((await readRun(racedRun.runId)).status).toBe("Done");
    expect((await readTask(racedTaskId)).revision).toBe(3);
    expect((await readTask(racedTaskId)).status).toBe("Done");

    expect((await readWorkspace(racedRun.runId)).removedAt).not.toBeNull();
    expect((await git(parent, ["worktree", "list", "--porcelain"])).stdout).not.toContain(racedWt);
    expect(await localBranchHead({ projectRepoPath: parent, branch: racedBranch })).toBeTruthy();

    // Part B: A reopened current primary in Review keeps its settled intent immutable,
    // bumps task revision, and blocks competing ordinary launch reservations in BOTH
    // the service helper and the interactive admission path.
    const reopenedTaskId = randomUUID();

    await pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, 7102, 'Reopened blocks ordinary', 'Do work', 'Done', 4, $3, 1, 'explicit', 1)`,
      [reopenedTaskId, projectId, linkId],
    );
    const reopenedRun = await seedSettledPrimaryRun({
      projectId,
      taskId: reopenedTaskId,
      taskNumber: 7102,
      kind: "agent",
      agentId,
      linkId,
      attemptNumber: 1,
      runStatus: "Done",
      branch: "maister/reopened-primary",
      worktreePath: "/wt/reopened-primary",
      parentRepoPath: parent,
      prState: "open",
      prHasConflicts: true,
    });

    const reopenResult = await reopenRun({
      runId: reopenedRun.runId,
      actor: actor(),
      db,
    });

    expect(reopenResult).toEqual({ status: "Review", worktreeRevived: false });
    expect((await readRun(reopenedRun.runId)).status).toBe("Review");
    expect((await readTask(reopenedTaskId)).status).toBe("InFlight");
    expect((await readTask(reopenedTaskId)).revision).toBe(5);

    // Settled launch intent remained immutable.
    const settledCheck = await pool.query(
      `SELECT state, terminal_outcome FROM task_launch_intents WHERE id = $1`,
      [reopenedRun.intentId],
    );

    expect(settledCheck.rows[0]).toEqual({
      state: "settled",
      terminal_outcome: "Done",
    });

    // Launch service guard refuses competing ordinary reservations against the reopened Review Run.
    await expect(
      assertNoReopenedPrimaryReviewRun(db, reopenedTaskId),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "launch_already_reserved" },
    });

    await expect(updateTask(reopenedTaskId, projectId, {
      flowId, expectedRevision: 5, expectedTargetRevision: 1,
    }, db)).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "primary_owner_active" },
    });
    await expect(completeTask(reopenedTaskId, projectId, {
      actor: { type: "user", id: fixture.userId }, expectedRevision: 5,
    }, db)).rejects.toMatchObject({
      code: "PRECONDITION", details: { reason: "run_not_done" },
    });
    expect(await readTask(reopenedTaskId)).toMatchObject({
      status: "InFlight", revision: 5, assignedAgentLinkId: linkId, targetRevision: 1,
    });

    // Queue two real writers behind the same reservation. Reopen enters first,
    // while Launch has already captured the original revision and settings.
    const [task] = await db.insert(fullSchema.tasks).values({
      id: randomUUID(),
      projectId: fixture.projectId,
      number: 7103,
      title: "Competing launch",
      prompt: "Reopen or launch",
      status: "Done",
      flowId: fixture.flowId,
      runnerId: fixture.runnerId,
    }).returning();
    const session = vi.spyOn(authz, "requireActiveSession").mockResolvedValue({
      id: fixture.userId, role: "admin", accountStatus: "active", mustChangePassword: false,
    });

    try {
      const principal = await interactiveTaskLaunchPrincipal();
      const request = {
        taskId: task.id,
        expectedTaskRevision: task.revision,
        expectedSettingsToken: await taskLaunchSettingsToken(db, task.id),
      };
      const first = await acceptInteractiveTaskLaunch(db, principal, request, randomUUID());
      const settled = await bindPendingTaskLaunchFixture(testDatabase, first.intentId);
      const branch = "maister/reopen-race";

      await db.update(fullSchema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(fullSchema.runs.id, settled.runId));
      await db.insert(fullSchema.workspaces).values({
        id: randomUUID(),
        projectId: fixture.projectId,
        runId: settled.runId,
        branch,
        worktreePath: await addRunWorktree(fixture.repo, branch),
        parentRepoPath: fixture.repo,
        promotionMode: "pull_request",
        promotionState: "done",
        prState: "open",
      });
      const race = await db.transaction(async (gate) => {
        await lockTaskLaunchReservation(gate, task.id);
        const waitForWriters = (count: number) => vi.waitFor(async () => {
          const blocked = await gate.execute<{ count: number }>(sql`
            SELECT count(*)::int AS count
            FROM pg_locks holder JOIN pg_locks waiter
              USING (locktype, database, classid, objid, objsubid)
            WHERE holder.pid = pg_backend_pid() AND holder.locktype = 'advisory'
              AND holder.granted AND NOT waiter.granted
          `);

          expect(blocked.rows[0].count).toBe(count);
        }, { timeout: 5_000 });
        const opening = Promise.allSettled([
          reopenRun({ runId: settled.runId, actor: { type: "user", id: fixture.userId }, db }),
        ]);

        await waitForWriters(1);
        const accepting = Promise.allSettled([
          acceptInteractiveTaskLaunch(db, principal, request, randomUUID()),
        ]);

        await waitForWriters(2);

        return { opening, accepting };
      });

      expect(await race.opening).toMatchObject([{ status: "fulfilled", value: { status: "Review" } }]);
      expect(await race.accepting).toMatchObject([{
        status: "rejected",
        reason: { code: "CONFLICT", details: { reason: "launch_already_reserved" } },
      }]);
      expect(await readTask(task.id)).toMatchObject({ status: "InFlight", revision: task.revision + 1 });
      const reservations = await pool.query(
        "SELECT id, state FROM task_launch_intents WHERE task_id=$1",
        [task.id],
      );

      expect(reservations.rows).toEqual([{ id: first.intentId, state: "settled" }]);
    } finally {
      session.mockRestore();
    }
  }, 60_000);
});
