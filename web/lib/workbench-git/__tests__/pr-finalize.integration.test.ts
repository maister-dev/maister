// ADR-181 D12 (RED 20): finalize a PR-backed run to Done. From Crashed |
// Failed | Abandoned it runs the extracted `finalizePullRequest` under the
// promotion claim; from Review it IS `promoteRun(pull_request)`. Driven through
// the real route over real git and real Postgres; the provider is stubbed at
// the adapter seam.

import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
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
import { completeTaskFromConfirmedMerge } from "@/lib/services/task-completion";
import { promoteRun } from "@/lib/runs/promote";
import { runPrStateScanJob } from "@/lib/scheduler/handlers/pr-state-scan";
import {
  addRunWorktree,
  commitFile,
  gitIn,
  initRepoWithBareRemote,
  type BareRemoteRepo,
} from "@/test-support/git-remote-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  clearWorkbenchGitTables,
  runRow,
  seedWorkbenchRun,
  type WorkbenchRunSeed,
  workspaceRow,
} from "@/test-support/workbench-git-seed";

let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

// The local bare fixture stands in for this one provider repository. All
// other locations keep their own identity, including switched origins.
vi.mock("../../../../runtime/workspace-publication", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../runtime/workspace-publication")>();

  return {
    ...actual,
    normalizePublicationOrigin: (url: string) =>
      url === repo?.remote ? "github.com/acme/app" : actual.normalizePublicationOrigin(url),
  };
});

// The promotion claim records its owner (`promotion_owner_user_id`, a real FK),
// so the session user is a real row, seeded in `beforeAll`.
const OPERATOR = "u-finalizer";

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(async () => ({ id: OPERATOR })),
  requireProjectAction: vi.fn(async () => undefined),
}));

const PR_URL = "https://github.com/acme/app/pull/42";
const createOrUpdatePr = vi.fn(async (_args: Record<string, unknown>) => ({
  url: PR_URL,
  number: 42,
  reused: true,
}));

// The provider's view of the recorded PR: its state, and as head whatever the
// PR's branch on the remote holds — exactly what GitHub would answer. A merged
// PR whose branch was deleted still reports the head it carried.
let providerState: "open" | "merged" | "closed" = "open";
let providerHead: string | null = null;
const getPrState = vi.fn(async (_args: Record<string, unknown>) => ({
  kind: "state" as const,
  state: providerState,
  baseRef: "refs/heads/main" as string | null,
  mergedAt: providerState === "merged" ? "2026-09-26T08:00:00Z" : null,
  mergeCommitSha: null,
  hasConflicts: false,
  headSha:
    providerHead ??
    (await gitIn(repo.remote, ["rev-parse", `refs/heads/${PUBLIC}`])),
}));

// Partial: the ADR-140 scan (the one-step-further case) reads the module's
// real constants; only the PR-opening seam and the PR read are stubbed.
vi.mock("@/lib/runs/pr-adapter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runs/pr-adapter")>()),
  selectPrAdapter: vi.fn(() => ({
    preflight: async () => undefined,
    createOrUpdatePr,
  })),
  getPrState: (args: Record<string, unknown>) => getPrState(args),
}));

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let root: string;
let repo: BareRemoteRepo;
let POST: typeof import("@/app/api/runs/[runId]/pr/finalize/route").POST;

const PUBLIC = "feature/ABC-2-finalize-me";

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "workbench_git_pr_finalize_test",
  });
  db = testDatabase.db;
  ({ POST } = await import("@/app/api/runs/[runId]/pr/finalize/route"));
  await db.insert(schema.users).values({
    id: OPERATOR,
    email: "finalizer@test.invalid",
    role: "member",
    accountStatus: "active",
    passwordHash: "x",
  });
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  await testDatabase.pool.query(`DELETE FROM "webhook_events"`);
  await testDatabase.pool.query(`DELETE FROM "domain_events"`);
  await clearWorkbenchGitTables(testDatabase.pool);
  const worktreesRoot = process.env.MAISTER_WORKTREES_ROOT ?? tmpdir();

  await mkdir(worktreesRoot, { recursive: true });
  root = await mkdtemp(join(worktreesRoot, "wg-finalize-"));
  repo = await initRepoWithBareRemote(root);
  createOrUpdatePr.mockClear();
  getPrState.mockClear();
  providerState = "open";
  providerHead = null;
});

afterEach(async () => {
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
});

function post(runId: string, body: unknown = {}) {
  return POST(
    new Request(`http://localhost/api/runs/${runId}/pr/finalize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ runId }) },
  );
}

// A run whose branch is published under its public name with an open PR.
async function prRun(
  opts: {
    status?: WorkbenchRunSeed["status"];
    runKind?: "flow" | "agent";
    prUrl?: string | null;
    prState?: "open" | "merged" | "closed" | null;
    sharedTreeAllocator?: boolean;
  } = {},
) {
  const branch = `maister/task-${randomUUID().slice(0, 8)}/attempt-1`;
  const worktree = await addRunWorktree(root, repo.parent, branch);
  const head = await gitIn(worktree, ["rev-parse", "HEAD"]);

  await gitIn(worktree, [
    "push",
    "-q",
    "--set-upstream",
    "origin",
    `refs/heads/${branch}:refs/heads/${PUBLIC}`,
  ]);

  const prUrl = opts.prUrl === undefined ? PR_URL : opts.prUrl;
  const seed = await seedWorkbenchRun(db, {
    parentRepoPath: repo.parent,
    worktreePath: worktree,
    branch,
    baseCommit: repo.baseSha,
    status: opts.status ?? "Failed",
    runKind: opts.runKind ?? "flow",
    taskKey: "ABC",
    task: { number: 2, title: "Finalize me" },
    published: { branch: PUBLIC, remote: "origin" },
    prUrl,
    prNumber: prUrl ? 42 : null,
    prState: prUrl
      ? opts.prState === undefined
        ? "open"
        : opts.prState
      : null,
    sharedTreeAllocator: opts.sharedTreeAllocator,
  });

  await db
    .update(schema.projects)
    .set({ provider: "github", repoUrl: "https://github.com/acme/app.git" })
    .where(eq(schema.projects.id, seed.projectId));

  return { ...seed, branch, worktree, head };
}

// A reuser of a shared tree: no workspace row of its own (ADR-102).
async function sharedSibling(
  run: { projectId: string; runId: string },
  status: string,
): Promise<string> {
  const id = randomUUID();

  await db.insert(schema.runs).values({
    id,
    projectId: run.projectId,
    flowVersion: "v1.0.0",
    status,
    runKind: "flow",
    workspaceMode: "shared",
    agentWorkspace: "worktree",
    rootRunId: run.runId,
    parentRunId: run.runId,
    startedAt: new Date(),
  });

  return id;
}

async function webhookTypes(runId: string) {
  return (
    await db
      .select({
        type: schema.webhookEvents.type,
        data: schema.webhookEvents.data,
      })
      .from(schema.webhookEvents)
      .where(eq(schema.webhookEvents.runId, runId))
  ).sort((a: { type: string }, b: { type: string }) =>
    a.type < b.type ? 1 : -1,
  );
}

async function doneEvents(runId: string) {
  return db
    .select()
    .from(schema.domainEvents)
    .where(
      and(
        eq(schema.domainEvents.runId, runId),
        eq(schema.domainEvents.kind, "run.done"),
      ),
    );
}

describe("POST /api/runs/{runId}/pr/finalize", () => {
  it.each([
    { status: "Failed", baseRef: "refs/heads/release", state: "open" },
    { status: "Failed", baseRef: null, state: "merged" },
    { status: "Review", baseRef: null, state: "merged" },
  ] as const)("refuses $status finalization with an unverified PR base $baseRef", async ({ status, baseRef, state }) => {
    const run = await prRun({ status, runKind: "agent" });

    getPrState.mockResolvedValueOnce({
      kind: "state", state, baseRef, headSha: run.head,
      hasConflicts: false, mergedAt: null, mergeCommitSha: null,
    });
    const response = await post(run.runId, status === "Review" ? { reviewedTargetCommit: repo.baseSha } : {});

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ details: { reason: "pr_base_mismatch" } });
    expect((await runRow(db, run.runId)).status).toBe(status);
    expect(await doneEvents(run.runId)).toHaveLength(0);
  });

  it("finalizes a Failed run to Done at its published head, attributed pr_finalize", async () => {
    const run = await prRun();

    const res = await post(run.runId);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      mode: "pull_request",
      pullRequestUrl: PR_URL,
      prNumber: 42,
    });
    expect(await runRow(db, run.runId)).toMatchObject({
      status: "Done",
      promotedHeadSha: run.head,
      mergeCommitSha: null,
    });

    const ws = await workspaceRow(db, run.workspaceId);

    expect(ws).toMatchObject({
      promotionState: "done",
      promotionLane: null,
      prUrl: PR_URL,
      prNumber: 42,
      // Finalize never writes the ADR-140 state (C8).
      prState: "open",
    });
    expect(ws.promotedAt).not.toBeNull();
    expect(ws.scheduledRemovalAt).not.toBeNull();

    const events = await webhookTypes(run.runId);

    expect(events.map((e: { type: string }) => e.type)).toEqual([
      "run.promoted",
      "run.done",
    ]);
    expect(events[0].data).toMatchObject({
      source: "pr_finalize",
      pullRequestUrl: PR_URL,
    });
    expect(await doneEvents(run.runId)).toHaveLength(1);
    // Finalize reads the PR; it never opens or updates one.
    expect(createOrUpdatePr).not.toHaveBeenCalled();
    expect(getPrState).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "github", prNumber: 42 }),
    );
  });

  it.each(["Crashed", "Abandoned"] as const)(
    "finalizes a %s run as it does a Failed one",
    async (status) => {
      const run = await prRun({ status });

      expect((await post(run.runId)).status).toBe(200);
      expect((await runRow(db, run.runId)).status).toBe("Done");
    },
  );

  it.each([
    ["pr_missing", { prUrl: null }],
    ["pr_closed", { prState: "closed" as const }],
  ])("refuses %s with 409 and changes nothing", async (reason, shape) => {
    const run = await prRun(shape);

    const res = await post(run.runId);

    expect(res.status).toBe(409);
    expect((await res.json()).details?.reason).toBe(reason);
    expect((await runRow(db, run.runId)).status).toBe("Failed");
    expect((await workspaceRow(db, run.workspaceId)).promotionState).toBe(
      "none",
    );
  });

  it("refuses publish_stale when the local HEAD moved past the published head", async () => {
    const run = await prRun();

    await commitFile(run.worktree, "late.txt", "late\n", "after publish");

    const res = await post(run.runId);

    expect(res.status).toBe(409);
    expect((await res.json()).details?.reason).toBe("publish_stale");
    expect((await runRow(db, run.runId)).status).toBe("Failed");
  });

  // The latest publication is not the PR. Publishing the next commit to
  // another remote leaves the PR at the head it had, so that is not the head a
  // finalize may declare delivered.
  it("binds to the PR's own head, not to whatever was published last", async () => {
    const run = await prRun();
    const backup = join(root, `backup-${randomUUID()}.git`);

    await gitIn(root, ["init", "-q", "--bare", "-b", "main", backup]);
    await gitIn(repo.parent, ["remote", "add", "backup", backup]);
    await commitFile(run.worktree, "late.txt", "late\n", "after the PR");
    await gitIn(run.worktree, [
      "push",
      "-q",
      "backup",
      `HEAD:refs/heads/${PUBLIC}`,
    ]);
    await db
      .update(schema.workspaces)
      .set({ publishedRemote: "backup" })
      .where(eq(schema.workspaces.id, run.workspaceId));

    const res = await post(run.runId);

    expect(res.status).toBe(409);
    expect((await res.json()).details?.reason).toBe("publish_stale");
    expect((await runRow(db, run.runId)).status).toBe("Failed");
  });

  it("finalizes a parked run whose PR was merged, and its branch deleted, at the head it carried", async () => {
    const run = await prRun({ prState: "merged" });

    providerState = "merged";
    providerHead = run.head;
    await gitIn(repo.remote, ["branch", "-D", PUBLIC]);

    expect((await post(run.runId)).status).toBe(200);
    expect(await runRow(db, run.runId)).toMatchObject({
      status: "Done",
      promotedHeadSha: run.head,
    });
  });

  it("refuses merged_pr_behind when the PR was merged without the worktree's later commits", async () => {
    const run = await prRun({ prState: "merged" });

    providerState = "merged";
    providerHead = run.head;
    await commitFile(run.worktree, "after.txt", "after\n", "after the merge");

    const res = await post(run.runId);

    expect(res.status).toBe(409);
    expect((await res.json()).details?.reason).toBe("merged_pr_behind");
    expect((await runRow(db, run.runId)).status).toBe("Failed");
  });

  it("refuses pr_closed when the provider reports the PR closed, whatever the scan last saw", async () => {
    const run = await prRun();

    providerState = "closed";

    const res = await post(run.runId);

    expect(res.status).toBe(409);
    expect((await res.json()).details?.reason).toBe("pr_closed");
    expect((await runRow(db, run.runId)).status).toBe("Failed");
  });

  it("refuses the Review-only fields for a run that is not Review (400)", async () => {
    const run = await prRun();

    const res = await post(run.runId, { allowTargetDrift: true });

    expect(res.status).toBe(400);
    expect((await res.json()).details?.reason).toBe("review_only_field");
    expect((await runRow(db, run.runId)).status).toBe("Failed");
  });

  it("refuses an already-Done run as unsupported_status", async () => {
    const run = await prRun({ status: "Done" });

    const res = await post(run.runId);

    expect(res.status).toBe(409);
    expect((await res.json()).details?.reason).toBe("unsupported_status");
  });

  it("refuses while a live lifecycle claim holds the tree (one writer per worktree)", async () => {
    const run = await prRun();

    await db
      .update(schema.workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationName: "exportBranch",
        lifecycleOperationAttemptId: randomUUID(),
        lifecycleOperationClaimedAt: new Date(),
        lifecycleOperationLeaseExpiresAt: new Date(Date.now() + 60_000),
        lifecycleOperationExpectedRunStatus: "Failed",
      })
      .where(eq(schema.workspaces.id, run.workspaceId));

    const res = await post(run.runId);

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CONFLICT");
    expect((await runRow(db, run.runId)).status).toBe("Failed");
  });

  // D20: the race is the promotion claim's, asserted at the service layer. C41:
  // two racers taking the default deps' lazy `@/lib/authz` import concurrently
  // hand the second the REAL module, so the session and role checks are
  // injected; the fact loader, the FOR UPDATE claim and git stay production.
  it("lets exactly one of two concurrent finalizes win", async () => {
    const run = await prRun();
    const { depsFromOptions } =
      await import("@/lib/workbench-lifecycle/service");
    const { finalizePullRequestRun } =
      await import("@/lib/workbench-git/service");
    const base = depsFromOptions(undefined);
    // The window the promotion claim must close: both racers are past every
    // pre-claim check (the policy, the published-head proof) with the slot
    // free. The first arrival at the HEAD read waits for the second, which can
    // only be the other racer.
    let arrivals = 0;
    let windowOpen = false;
    let release: () => void = () => undefined;
    const bothArrived = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = {
      ...base,
      requireActiveSession: async () => ({ id: OPERATOR }),
      authorize: async () => undefined,
      headCommit: async (args: { worktreePath: string }) => {
        arrivals += 1;
        if (arrivals === 2) {
          windowOpen = true;
          release();
        }
        await Promise.race([
          bothArrived,
          new Promise((resolve) => setTimeout(resolve, 5_000)),
        ]);

        return base.headCommit(args);
      },
    };

    const outcomes = await Promise.allSettled([
      finalizePullRequestRun(run.runId, {}, { deps }),
      finalizePullRequestRun(run.runId, {}, { deps }),
    ]);

    expect(windowOpen).toBe(true);
    expect(outcomes.map((o) => o.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(outcomes.find((o) => o.status === "rejected")?.reason).toMatchObject(
      { code: "CONFLICT" },
    );
    expect(
      (await webhookTypes(run.runId)).map((e: { type: string }) => e.type),
    ).toEqual(["run.promoted", "run.done"]);
    expect(await doneEvents(run.runId)).toHaveLength(1);
  });

  // The recover direction of one writer per worktree: a recover holds the run
  // row while it flips `Crashed -> Running` (resumeCrashedRun's Phase 1). A
  // finalize whose claim read the run WITHOUT that lock took its stale
  // `Crashed`, claimed, and later flipped the running run to Done.
  it("decides on the run's status under the run's lock: a recover committing mid-claim is not finalized", async () => {
    const run = await prRun({ status: "Crashed" });
    const { depsFromOptions } =
      await import("@/lib/workbench-lifecycle/service");
    const { finalizePullRequestRun } =
      await import("@/lib/workbench-git/service");
    const deps = {
      ...depsFromOptions(undefined),
      requireActiveSession: async () => ({ id: OPERATOR }),
      authorize: async () => undefined,
    };
    const recover = await testDatabase.pool.connect();
    let committed = false;

    try {
      await recover.query("BEGIN");
      await recover.query(`SELECT id FROM runs WHERE id = $1 FOR UPDATE`, [
        run.runId,
      ]);
      const recoverPid: number = (
        await recover.query(`SELECT pg_backend_pid() AS pid`)
      ).rows[0].pid;

      let settled = false;
      const finalize = finalizePullRequestRun(run.runId, {}, { deps }).then(
        (value) => ((settled = true), value),
        (err: unknown) => ((settled = true), err),
      );

      // The finalize reaches the run row the recover holds and waits on it.
      // (Matched by the blocker, not by query text: `pg_stat_activity.query`
      // is truncated, and a `select *` over `runs` loses its FROM clause.)
      await expect
        .poll(
          async () =>
            settled ||
            (
              await testDatabase.pool.query(
                `SELECT count(*)::int AS n FROM pg_stat_activity
                  WHERE $1 = ANY (pg_blocking_pids(pid))`,
                [recoverPid],
              )
            ).rows[0].n > 0,
          { timeout: 15_000 },
        )
        .toBe(true);
      expect(settled ? await finalize : "waiting").toBe("waiting");
      await recover.query(`UPDATE runs SET status = 'Running' WHERE id = $1`, [
        run.runId,
      ]);
      await recover.query("COMMIT");
      committed = true;

      expect(await finalize).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "unsupported_status" },
      });
    } finally {
      if (!committed) await recover.query("ROLLBACK").catch(() => undefined);
      recover.release();
    }

    expect((await runRow(db, run.runId)).status).toBe("Running");
    expect(await doneEvents(run.runId)).toHaveLength(0);
    expect(createOrUpdatePr).not.toHaveBeenCalled();
  });

  describe("a shared tree (ADR-102)", () => {
    it("settles the tree's Review siblings with the finalized allocator", async () => {
      const run = await prRun({ sharedTreeAllocator: true });
      const sibling = await sharedSibling(run, "Review");

      expect((await post(run.runId)).status).toBe(200);
      expect((await runRow(db, run.runId)).status).toBe("Done");
      expect((await runRow(db, sibling)).status).toBe("Done");
      expect(await doneEvents(sibling)).toHaveLength(1);
    });

    it("refuses with CONFLICT while a sibling is still writable", async () => {
      const run = await prRun({ sharedTreeAllocator: true });
      const sibling = await sharedSibling(run, "Running");

      const res = await post(run.runId);

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("CONFLICT");
      expect((await runRow(db, run.runId)).status).toBe("Failed");
      expect((await runRow(db, sibling)).status).toBe("Running");
    });
  });

  // One step further (plan RED 20): the finalized run is tracked by the
  // ADR-140 scan, and the delivery scan closes the loop once the PR merged.
  it("is tracked afterwards: the PR scan marks it merged and the delivery scan records the merge", async () => {
    const run = await prRun();

    expect((await post(run.runId)).status).toBe(200);

    // The provider merges the PR onto `main`.
    await gitIn(repo.parent, [
      "merge",
      "--no-ff",
      "-q",
      "-m",
      "Merge pull request #42",
      run.branch,
    ]);
    await gitIn(repo.parent, ["push", "-q", "origin", "main"]);
    const mergeSha = await gitIn(repo.parent, ["rev-parse", "HEAD"]);

    await runPrStateScanJob({
      projectId: run.projectId,
      db: db as never,
      getPrState: async ({ prNumber }) => ({
        ...await getPrState({ prNumber }),
        state: "merged",
        mergedAt: new Date().toISOString(),
        mergeCommitSha: mergeSha,
        hasConflicts: null,
      }),
    });
    expect((await workspaceRow(db, run.workspaceId)).prState).toBe("merged");

    const { runRepoDeliveryScanJob } =
      await import("@/lib/scheduler/handlers/repo-delivery-scan");

    await runRepoDeliveryScanJob({
      projectId: run.projectId,
      db: db as never,
      prHistoryLookup: async () => ({
        state: "resolved",
        targetSha: mergeSha,
      }),
    });
    expect((await runRow(db, run.runId)).mergeCommitSha).toBe(mergeSha);
  });

  describe("from Review — it is promoteRun(pull_request)", () => {
    it.each(["before", "after"])(
      "settles a verified Flow merge when an older closed observation arrives %s finalization",
      async (order) => {
        const run = await prRun({ status: "Review", runKind: "flow", prState: "open" });
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let observation: ReturnType<typeof runPrStateScanJob> | undefined;
        const scan = () => runPrStateScanJob({
          projectId: run.projectId,
          db: testDatabase.db,
          getPrState: async ({ prNumber }) => getPrState({ prNumber }),
        });

        providerHead = run.head;
        getPrState.mockImplementationOnce(async () => {
          expect((await workspaceRow(db, run.workspaceId)).promotionState).toBe("claiming");
          observation = runPrStateScanJob({
            projectId: run.projectId,
            db: testDatabase.db,
            getPrState: async () => {
              started.resolve();
              await release.promise;
              return {
                kind: "state", state: "closed", headSha: run.head, baseRef: "refs/heads/main",
                hasConflicts: false, mergedAt: null, mergeCommitSha: null,
              };
            },
          });
          await started.promise;
          if (order === "before") {
            release.resolve();
            await observation;
            expect((await workspaceRow(db, run.workspaceId)).prState).toBe("closed");
          }
          providerState = "merged";
          return getPrState({ prNumber: 42 });
        });
        try {
          await promoteRun(
            run.runId,
            { mode: "pull_request", reviewedTargetCommit: repo.baseSha },
            { sessionUser: { id: OPERATOR }, authorize: async () => undefined },
          );
          expect((await runRow(db, run.runId)).status).toBe("Done");
        } finally {
          release.resolve();
          await observation;
        }
        expect(observation).toBeDefined();
        await scan();
        await scan();
        expect((await workspaceRow(db, run.workspaceId)).prState).toBe("merged");
        expect((await webhookTypes(run.runId)).filter(({ type }) => type === "run.pr_merged"))
          .toHaveLength(1);
        const taskId = run.taskId;
        const database: Db = testDatabase.db;

        if (!taskId) throw new Error("Expected a task-backed fixture");
        expect(await database.transaction((tx) =>
          completeTaskFromConfirmedMerge(taskId, run.runId, tx),
        )).toEqual({ kind: "apply", runId: run.runId });
        const [task] = await db.select({ status: fullSchema.tasks.status })
          .from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId));

        expect(task.status).toBe("Done");
      },
    );

    it.each(["agent", "flow"] as const)(
      "reconciles a cached closed PR merged before %s promotion after its branch is deleted",
      async (runKind) => {
        const run = await prRun({ status: "Review", runKind, prState: "closed" });

        providerState = "merged";
        providerHead = run.head;
        await gitIn(repo.remote, ["branch", "-D", PUBLIC]);
        await promoteRun(
          run.runId,
          { mode: "pull_request", reviewedTargetCommit: repo.baseSha },
          { sessionUser: { id: OPERATOR }, authorize: async () => undefined },
        );
        expect((await runRow(db, run.runId)).status).toBe("Done");
        expect(createOrUpdatePr).not.toHaveBeenCalled();
        await expect(gitIn(repo.remote, ["rev-parse", "--verify", "refs/heads/" + PUBLIC]))
          .rejects.toBeDefined();
        const scan = () => runPrStateScanJob({
          projectId: run.projectId,
          db: testDatabase.db,
          getPrState: async ({ prNumber }) => {
            expect(prNumber).toBe(42);
            return getPrState({ prNumber });
          },
        });

        await scan();
        await scan();
        expect(await workspaceRow(db, run.workspaceId)).toMatchObject({
          prNumber: 42, prUrl: PR_URL, prState: "merged",
        });
        expect((await webhookTypes(run.runId)).filter(({ type }) => type === "run.pr_merged"))
          .toHaveLength(1);

        // The legacy Flow fixture owns the task. An unassigned agent is auxiliary.
        if (runKind === "flow") {
          const taskId = run.taskId;
          const database: Db = testDatabase.db;

          if (!taskId) throw new Error("Expected a task-backed fixture");
          expect(await database.transaction((tx) =>
            completeTaskFromConfirmedMerge(taskId, run.runId, tx),
          )).toEqual({ kind: "apply", runId: run.runId });
          const [task] = await db.select({ status: fullSchema.tasks.status })
            .from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId));

          expect(task.status).toBe("Done");
        }
      },
    );

    it.each([
      { number: 43, url: "https://github.com/acme/app/pull/43", reused: false },
      { number: 42, url: PR_URL, reused: true },
    ])("resumes scanning PR $number after Workbench last saw a closed PR", async (replacement) => {
      const run = await prRun({ status: "Review", runKind: "agent", prState: "closed" });

      providerState = replacement.reused ? "open" : "closed";
      createOrUpdatePr.mockResolvedValueOnce(replacement);
      if (!replacement.reused) createOrUpdatePr.mockResolvedValueOnce({ ...replacement, reused: true });
      await promoteRun(
        run.runId,
        { mode: "pull_request", reviewedTargetCommit: repo.baseSha },
        { sessionUser: { id: OPERATOR }, authorize: async () => undefined },
      );
      expect(await workspaceRow(db, run.workspaceId)).toMatchObject({
        prNumber: replacement.number, prUrl: replacement.url, prState: "open",
      });
      providerState = "merged";
      await runPrStateScanJob({
        projectId: run.projectId,
        db: db as never,
        getPrState: async ({ prNumber }) => {
          expect(prNumber).toBe(replacement.number);
          return getPrState({ prNumber });
        },
      });
      expect((await workspaceRow(db, run.workspaceId)).prState).toBe("merged");
    });

    it("requires the reviewed target commit, as every manual promotion does", async () => {
      const run = await prRun({ status: "Review", runKind: "agent" });

      const res = await post(run.runId);

      expect(res.status).toBe(409);
      expect((await runRow(db, run.runId)).status).toBe("Review");
    });

    it("refuses target_drift when the target moved since the panel rendered it", async () => {
      const run = await prRun({ status: "Review", runKind: "agent" });

      const res = await post(run.runId, {
        reviewedTargetCommit: "0".repeat(40),
      });

      expect(res.status).toBe(409);
      expect((await res.json()).details?.reason).toBe("target_drift");
      expect((await runRow(db, run.runId)).status).toBe("Review");
    });

    it("pins the first promotion to its pushed commit and refuses a foreign PR receipt", async () => {
      const run = await prRun({ status: "Review", runKind: "agent", prUrl: null });

      createOrUpdatePr.mockResolvedValueOnce({
        number: 42, url: "https://github.com/other/app/pull/42", reused: true,
      });
      await expect(promoteRun(
        run.runId,
        { mode: "pull_request", reviewedTargetCommit: repo.baseSha },
        { sessionUser: { id: OPERATOR }, authorize: async () => undefined },
      )).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "repository_identity_mismatch" } });

      expect(createOrUpdatePr).toHaveBeenCalledWith(expect.objectContaining({
        providerRepository: "github.com/acme/app", expectedHead: run.head,
        sourceBranch: PUBLIC, targetBranch: "main",
      }));
      expect((await workspaceRow(db, run.workspaceId)).prUrl).toBeNull();
      expect((await runRow(db, run.runId)).status).toBe("Review");
    });

    it("promotes through the promotion core: the open PR is reused, the run is Done", async () => {
      const run = await prRun({ status: "Review", runKind: "agent" });

      const res = await post(run.runId, { reviewedTargetCommit: repo.baseSha });

      expect(res.status).toBe(200);
      expect(createOrUpdatePr).toHaveBeenCalledWith(
        expect.objectContaining({ sourceBranch: PUBLIC, targetBranch: "main" }),
      );
      expect(await workspaceRow(db, run.workspaceId)).toMatchObject({
        prNumber: 42, prUrl: PR_URL, prState: "open",
      });
      expect(await runRow(db, run.runId)).toMatchObject({
        status: "Done",
        promotedHeadSha: run.head,
      });

      // A promotion is not a pr_finalize: its event carries no such source.
      const promoted = (await webhookTypes(run.runId)).find(
        (e: { type: string }) => e.type === "run.promoted",
      );

      expect(promoted?.data).not.toHaveProperty("source");
    });

    // Merged on the provider first: the adapters find open PRs only, and the
    // branch may be gone. The merged PR is the delivery, finalized as it stands.
    it.each([
      ["kept", false],
      ["deleted on merge", true],
    ])(
      "finalizes a PR merged on the provider, its branch %s, without pushing or opening another",
      async (_label, deleted) => {
        const run = await prRun({
          status: "Review",
          runKind: "agent",
          prState: "merged",
        });

        providerState = "merged";
        providerHead = run.head;
        if (deleted) await gitIn(repo.remote, ["branch", "-D", PUBLIC]);

        const res = await post(run.runId, {
          reviewedTargetCommit: repo.baseSha,
        });

        expect(res.status).toBe(200);
        expect(createOrUpdatePr).not.toHaveBeenCalled();
        expect(await runRow(db, run.runId)).toMatchObject({
          status: "Done",
          promotedHeadSha: run.head,
        });
        await expect(
          gitIn(repo.remote, ["rev-parse", "--verify", `refs/heads/${PUBLIC}`]),
        )[deleted ? "rejects" : "resolves"].toBeDefined();
      },
    );
  });
});
