// ADR-181 D20 (RED 11): ONE writer per worktree. Publish and discard race on the
// same workspace. Both pass their pre-claim checks with the slot free — the
// barrier below PROVES the window is open — and then contend at the lifecycle
// claim, which is the only thing standing between two conflicting git effects.
// Real Postgres (the FOR UPDATE is the lock under test) and real git.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

import { normalizePublicationOrigin } from "../../../../runtime/workspace-publication";
import * as fullSchema from "@/lib/db/schema";
import { localContinuationReviewSource } from "@/lib/workbench-git/branch-continuation";
import { MaisterError } from "@/lib/errors";
import { insertActivePrincipal } from "@/test-support/active-principal";
import {
  addRunWorktree,
  commitFile,
  gitIn,
  initRepoWithBareRemote,
  remoteHead,
  type BareRemoteRepo,
} from "@/test-support/git-remote-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  clearWorkbenchGitTables,
  seedWorkbenchRun,
  workspaceRow,
} from "@/test-support/workbench-git-seed";

vi.mock("@/lib/worktree", async (orig) => {
  const actual = await orig<typeof import("@/lib/worktree")>();

  return {
    ...actual,
    statusPorcelain: vi.fn(actual.statusPorcelain),
    snapshotDirtyWorktree: vi.fn(actual.snapshotDirtyWorktree),
    writeRescueRef: vi.fn(actual.writeRescueRef),
    pushBranch: vi.fn(actual.pushBranch),
  };
});

let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(async () => ({ id: "user-1" })),
  requireProjectAction: vi.fn(async () => undefined),
}));

const worktreeModule = await import("@/lib/worktree");
const actual =
  await vi.importActual<typeof import("@/lib/worktree")>("@/lib/worktree");
const { exportWorkbenchBranch } =
  await import("@/lib/workbench-lifecycle/service");
const { discardWorkbenchChanges } = await import("@/lib/workbench-git/service");
const { depsFromOptions } = await import("@/lib/workbench-lifecycle/service");
const { syncRunTarget } = await import("@/lib/runs/sync-target");
const { claimTakeover } = await import("@/lib/flows/graph/ledger");
const { REVIEW_REWORK_CLAIM_DECISION } =
  await import("@/lib/flows/graph/attempt-decisions");

const schema = fullSchema as unknown as Record<string, any>;

// The default deps load `@/lib/authz` lazily, and vitest 2.1.9 skips a manual
// mock when the importer's shared callstack already holds it: two racers taking
// that import concurrently hand the second one the REAL module (which then
// fails loading next-auth). The race under test is the lifecycle claim, so the
// session and role checks are injected; every other dep — the fact loader, the
// FOR UPDATE claim, git — is the production default.
function raceDeps() {
  return {
    ...depsFromOptions(undefined),
    requireActiveSession: async () => ({ id: "user-1" }),
    authorize: async () => undefined,
  };
}

let testDatabase: StartedPostgresTestDb;
let root: string;
let repo: BareRemoteRepo;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "workbench_git_race_test",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  await clearWorkbenchGitTables(testDatabase.pool);
  root = await mkdtemp(join(tmpdir(), "wg-race-"));
  repo = await initRepoWithBareRemote(root);
});

afterEach(async () => {
  vi.mocked(worktreeModule.statusPorcelain).mockImplementation(
    actual.statusPorcelain,
  );
  vi.mocked(worktreeModule.snapshotDirtyWorktree).mockImplementation(
    actual.snapshotDirtyWorktree,
  );
  vi.mocked(worktreeModule.writeRescueRef).mockImplementation(
    actual.writeRescueRef,
  );
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });

  return { promise, resolve };
}

async function dirtyRun(i: number) {
  const branch = `maister/task-race-${i}/attempt-1`;
  const worktree = await addRunWorktree(root, repo.parent, branch);

  await writeFile(join(worktree, "feature.txt"), `race ${i}\n`);

  const seed = await seedWorkbenchRun(db, {
    parentRepoPath: repo.parent,
    worktreePath: worktree,
    branch,
    baseCommit: repo.baseSha,
    status: "Failed",
    taskKey: "RACE",
    task: { number: 100 + i, title: `race ${i}` },
  });

  return { ...seed, branch, worktree };
}

describe("publish vs discard on one workspace", () => {
  // Repeated with a fresh workspace each time so both winners are exercised.
  it.each([1, 2, 3])(
    "round %i: exactly one git effect runs; the other racer is CONFLICT",
    async (i) => {
      const run = await dirtyRun(i);

      // Both racers must be past their pre-claim checks before either may
      // claim: that is the window the claim has to close.
      // The first arrival is held until the second: the second arrival can
      // only be the OTHER racer, so `windowOpen` proves both were past their
      // checks with the slot free. Later calls (a post-claim re-check) pass.
      let preClaimArrivals = 0;
      let windowOpen = false;
      const bothArrived = deferred();

      vi.mocked(worktreeModule.statusPorcelain).mockImplementation(
        async (args) => {
          preClaimArrivals += 1;
          if (preClaimArrivals === 2) {
            windowOpen = true;
            bothArrived.resolve();
          }
          await bothArrived.promise;

          return actual.statusPorcelain(args);
        },
      );

      // The winner's first git effect waits until the loser has settled, so the
      // loser's claim attempt provably overlaps the winner's hold. Without the
      // guard both would reach this point; the timeout keeps that failure from
      // hanging the suite.
      let effectsReached = 0;
      const firstSettled = deferred();
      const effectGate = Promise.race([
        firstSettled.promise,
        new Promise<void>((r) => setTimeout(r, 3_000)),
      ]);

      vi.mocked(worktreeModule.snapshotDirtyWorktree).mockImplementation(
        async (args) => {
          effectsReached += 1;
          await effectGate;

          return actual.snapshotDirtyWorktree(args);
        },
      );
      vi.mocked(worktreeModule.writeRescueRef).mockImplementation(
        async (args) => {
          effectsReached += 1;
          await effectGate;

          return actual.writeRescueRef(args);
        },
      );

      const publish = exportWorkbenchBranch(run.runId, {
        remote: "origin",
        branchName: null,
        snapshotDirty: true,
        commitMessage: "snapshot before publish",
        force: false,
        deps: raceDeps(),
      }).finally(firstSettled.resolve);
      const discard = discardWorkbenchChanges(run.runId, {
        deps: raceDeps(),
      }).finally(firstSettled.resolve);

      const results = await Promise.allSettled([publish, discard]);

      expect(windowOpen).toBe(true);
      expect(effectsReached).toBe(1);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(MaisterError);
      expect((rejected[0].reason as MaisterError).code).toBe("CONFLICT");

      // The outcome is exactly ONE of the two effects, never a blend.
      const published =
        (await remoteHead(repo.remote, `feature/RACE-${100 + i}-race-${i}`)) !==
        null;
      const rescued = await gitIn(repo.parent, [
        "for-each-ref",
        `refs/maister/rescue/${run.runId}/`,
      ]);

      expect(published).not.toBe(rescued !== "");
    },
  );
});

// The plan's Follow-up "Recover does not respect the workspace lifecycle slot":
// the claim recorded `expectedRunStatus` and never compared it, so an operation
// admitted on a `Crashed` run still claimed the tree after a recover had put an
// agent back into it. The claim now decides on the run's status under the run's
// own lock — the order the sync claim takes (workspace, then run).
describe("a lifecycle claim against a status that moved", () => {
  it("refuses a discard admitted on a Crashed run that a recover flipped to Running before the claim", async () => {
    const branch = "maister/task-race-recover/attempt-1";
    const worktree = await addRunWorktree(root, repo.parent, branch);

    await writeFile(join(worktree, "feature.txt"), "agent work in progress\n");

    const run = await seedWorkbenchRun(db, {
      parentRepoPath: repo.parent,
      worktreePath: worktree,
      branch,
      baseCommit: repo.baseSha,
      status: "Crashed",
      taskKey: "RACE",
      task: { number: 200, title: "recover race" },
    });

    // The discard is past its admission (the policy read `Crashed`) and its
    // dirty check; the recover commits `Crashed -> Running` right there, and the
    // next thing the discard does is claim.
    let admitted = false;

    vi.mocked(worktreeModule.statusPorcelain).mockImplementation(
      async (args) => {
        if (!admitted) {
          admitted = true;
          await testDatabase.pool.query(
            `UPDATE runs SET status = 'Running' WHERE id = $1`,
            [run.runId],
          );
        }

        return actual.statusPorcelain(args);
      },
    );

    const outcome = await discardWorkbenchChanges(run.runId, {
      deps: raceDeps(),
    }).catch((err: unknown) => err);

    expect(admitted).toBe(true);
    expect(outcome).toBeInstanceOf(MaisterError);
    expect(outcome).toMatchObject({
      code: "CONFLICT",
      details: { reason: "busy" },
    });
    // Nothing of the agent's tree was touched: no rescue ref, no reset, and the
    // slot was never taken.
    expect(
      await gitIn(repo.parent, [
        "for-each-ref",
        `refs/maister/rescue/${run.runId}/`,
      ]),
    ).toBe("");
    expect(
      await gitIn(worktree, ["status", "--porcelain", "--", "feature.txt"]),
    ).not.toBe("");
    expect(
      (await workspaceRow(db, run.workspaceId)).lifecycleOperationState,
    ).toBe("none");
  });
});

// ADR-181 D2: a HumanWorking operation is admitted for the open rework claim's
// owner. A release and a re-claim between the admission and the claim leave the
// status `HumanWorking` — a status re-check under the lock cannot see that the
// tree now belongs to someone else, so both claims re-check the OWNER there.
describe("a HumanWorking claim that changed hands before the claim", () => {
  const OWNER = "user-1";
  const NEXT = "user-2";

  async function claimedRun(i: number, dirty: boolean) {
    for (const id of [OWNER, NEXT]) {
      await db
        .insert(schema.users)
        .values({
          id,
          email: `${id}@maister.test`,
          role: "member",
          accountStatus: "active",
          passwordHash: "x",
        })
        .onConflictDoNothing();
    }

    const branch = `maister/task-race-owner-${i}/attempt-1`;
    const worktree = await addRunWorktree(root, repo.parent, branch);

    if (dirty) {
      await writeFile(join(worktree, "feature.txt"), "operator edit\n");
    }

    const seed = await seedWorkbenchRun(db, {
      parentRepoPath: repo.parent,
      worktreePath: worktree,
      branch,
      baseCommit: repo.baseSha,
      status: "HumanWorking",
      taskKey: "RACE",
      task: { number: 300 + i, title: `owner race ${i}` },
    });
    const claim = await claimTakeover({
      runId: seed.runId,
      nodeId: "review",
      userId: OWNER,
      nodeType: "human",
      decision: REVIEW_REWORK_CLAIM_DECISION,
      db: db as never,
    });

    return { ...seed, branch, worktree, claimId: claim.id };
  }

  // Past the admission (the policy read OWNER's claim), before the claim: the
  // owner returns the run and NEXT claims it again — same status, new owner.
  function handOverAtTheDirtyCheck(run: { runId: string; claimId: string }) {
    let handedOver = false;

    vi.mocked(worktreeModule.statusPorcelain).mockImplementation(
      async (args) => {
        if (!handedOver) {
          handedOver = true;
          await testDatabase.pool.query(
            `UPDATE node_attempts SET ended_at = now(), status = 'Succeeded' WHERE id = $1`,
            [run.claimId],
          );
          await claimTakeover({
            runId: run.runId,
            nodeId: "review",
            userId: NEXT,
            nodeType: "human",
            decision: REVIEW_REWORK_CLAIM_DECISION,
            db: db as never,
          });
        }

        return actual.statusPorcelain(args);
      },
    );

    return () => handedOver;
  }

  it("refuses the former owner's discard as human_owned, touching nothing", async () => {
    const run = await claimedRun(1, true);
    const handedOver = handOverAtTheDirtyCheck(run);

    const outcome = await discardWorkbenchChanges(run.runId, {
      deps: raceDeps(),
    }).catch((err: unknown) => err);

    expect(handedOver()).toBe(true);
    expect(outcome).toBeInstanceOf(MaisterError);
    expect(outcome).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "human_owned" },
    });
    expect(
      await gitIn(repo.parent, [
        "for-each-ref",
        `refs/maister/rescue/${run.runId}/`,
      ]),
    ).toBe("");
    expect(
      await gitIn(run.worktree, ["status", "--porcelain", "--", "feature.txt"]),
    ).not.toBe("");
    expect(
      (await workspaceRow(db, run.workspaceId)).lifecycleOperationState,
    ).toBe("none");
  });

  it("refuses the former owner's update as human_owned, minting no sync attempt", async () => {
    const run = await claimedRun(2, false);
    const handedOver = handOverAtTheDirtyCheck(run);

    const outcome = await syncRunTarget({
      runId: run.runId,
      admission: "workbench",
      actor: { type: "user", id: OWNER },
      db: db as never,
    }).catch((err: unknown) => err);

    expect(handedOver()).toBe(true);
    expect(outcome).toBeInstanceOf(MaisterError);
    expect(outcome).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "human_owned" },
    });
    expect(
      (
        await testDatabase.pool.query(
          `SELECT count(*)::int AS n FROM run_sync_attempts WHERE run_id = $1`,
          [run.runId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (await workspaceRow(db, run.workspaceId)).lifecycleOperationState,
    ).toBe("none");
  });
});

// ---------------------------------------------------------------------------
// ADR-257 / P9 / T45 / XRB-03: Promotion attempt + branchDelivery receipt
// binding, concurrent bare-remote arbitration, and empty execution_commands on
// unsupported addressed hosts.
// ---------------------------------------------------------------------------
describe("cross-run existing-branch continuation promotion binding (T45 / XRB-03)", () => {
  it("IT-XRB-03: persists claiming receipt pre-Git, arbitrates concurrent bare-remote updates with one winner, preserves Flow run_publications, and leaves execution_commands empty on unsupported host", async () => {
    const { captureBranchContinuationWitness } =
      await import("@/lib/tasks/launch-continuation");
    const { rebindBranchContinuationWitnessLocal } =
      await import("@/lib/workbench-git/branch-continuation");
    const { promoteRun } = await import("@/lib/runs/promote");
    const { eq } = await import("drizzle-orm");

    // Seed predecessor run & publish origin/feature/cart@commitA.
    await db.insert(fullSchema.users).values({
      id: "user-1",
      email: "user-1@maister.test",
      role: "member",
      accountStatus: "active",
      passwordHash: "x",
    }).onConflictDoNothing();
    const predBranch = "maister/task-xrb03-pred/attempt-1";
    const predWorktree = await addRunWorktree(root, repo.parent, predBranch);
    const pred = await seedWorkbenchRun(db, {
      parentRepoPath: repo.parent,
      worktreePath: predWorktree,
      branch: predBranch,
      baseCommit: repo.baseSha,
      status: "Review",
      taskKey: "XRB",
      task: { number: 45, title: "Continue existing branch" },
    });
    const commitA = await commitFile(
      predWorktree,
      "base-work.txt",
      "v1\n",
      "Initial work on feature/cart",
    );

    await exportWorkbenchBranch(pred.runId, {
      remote: "origin",
      branchName: "feature/cart",
      snapshotDirty: false,
      commitMessage: null,
      force: false,
      deps: raceDeps(),
    });
    expect(await remoteHead(repo.remote, "feature/cart")).toBe(commitA);

    const baseWitness = await captureBranchContinuationWitness(
      db as unknown as Parameters<typeof captureBranchContinuationWitness>[0],
      {
        projectId: pred.projectId,
        predecessorRunId: pred.runId,
        localBranch: "maister/return-preview-xrb03",
        localDetached: false,
        logicalRunId: pred.runId,
        targetBranch: "main",
      },
    );

    // Helper to seed a local successor workspace branched directly from commitA.
    const seedSuccessor = async (label: string, content: string) => {
      const succRunId = crypto.randomUUID();
      const succWsId = crypto.randomUUID();
      const succBranch = `maister/xrb03-${label}`;
      const succWorktree = join(root, `wt-${label}`);

      await gitIn(repo.parent, [
        "worktree",
        "add",
        "-b",
        succBranch,
        succWorktree,
        commitA,
      ]);
      const headSha = await commitFile(
        succWorktree,
        `${label}.txt`,
        content,
        `Continuation commit ${label}`,
      );
      const witness = rebindBranchContinuationWitnessLocal(baseWitness, {
        localBranch: succBranch,
        localDetached: false,
        logicalRunId: succRunId,
        protectedBranches: ["main"],
      });

      await db.insert(fullSchema.runs).values({
        id: succRunId,
        projectId: pred.projectId,
        taskId: pred.taskId,
        runKind: "agent",
        flowVersion: "agent",
        status: "Review",
        deliveryPolicySnapshot: {
          strategy: "publish_branch",
          push: "on_success",
          trigger: "manual",
          targetBranch: "main",
        },
      });
      await db.insert(fullSchema.workspaces).values({
        id: succWsId,
        runId: succRunId,
        projectId: pred.projectId,
        branch: succBranch,
        worktreePath: succWorktree,
        parentRepoPath: repo.parent,
        baseBranch: "main",
        baseCommit: commitA,
        targetBranch: "main",
        branchDelivery: {
          target: null,
          error: null,
          continuationWitness: witness,
        },
      });

      return { runId: succRunId, workspaceId: succWsId, headSha, witness };
    };

    const succ1 = await seedSuccessor("racer-1", "racer 1 fix\n");
    const succ2 = await seedSuccessor("racer-2", "racer 2 fix\n");
    const ctx = {
      sessionUser: await insertActivePrincipal(db, { role: "member" }),
      authorize: async () => undefined,
    };
    const confirmation = {
      predecessorRunId: pred.runId,
      remote: "origin",
      remoteBranch: "feature/cart",
      expectedPriorHead: commitA,
    };

    // 1. Missing confirmation, unattended autoOnReady, and allowTargetDrift are refused.
    await expect(
      promoteRun(succ1.runId, { deliveryPolicyOverride: { strategy: "publish_branch" } }, ctx, db),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "existing_branch_confirmation_required" },
    });
    await expect(
      promoteRun(
        succ1.runId,
        {
          deliveryPolicyOverride: { strategy: "publish_branch" },
          autoOnReady: true,
          confirmExistingBranchUpdate: confirmation,
        },
        ctx,
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "manual_confirmation_required" },
    });
    await expect(
      promoteRun(
        succ1.runId,
        {
          deliveryPolicyOverride: { strategy: "publish_branch" },
          allowTargetDrift: true,
          confirmExistingBranchUpdate: confirmation,
        },
        ctx,
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "allow_target_drift_forbidden" },
    });

    // 2. Race both successors concurrently against the bare remote AND verify
    // that the claiming continuationReceipt is persisted BEFORE pushBranch executes.
    const bothClaimed = Promise.withResolvers<void>();
    const preGitSnapshots: Array<{
      runId: string;
      promotionState: string;
      receiptState: string | null;
      expectedPriorHead: string | null;
      expectedNewHead: string | null;
    }> = [];

    vi.mocked(worktreeModule.pushBranch).mockImplementation(async (args) => {
      const targetWs =
        args.branch === `maister/xrb03-racer-1` ? succ1 : succ2;
      const ws = await workspaceRow(db, targetWs.workspaceId);

      preGitSnapshots.push({
        runId: targetWs.runId,
        promotionState: ws.promotionState,
        receiptState: ws.branchDelivery?.continuationReceipt?.state ?? null,
        expectedPriorHead:
          ws.branchDelivery?.continuationReceipt?.expectedPriorHead ?? null,
        expectedNewHead:
          ws.branchDelivery?.continuationReceipt?.expectedNewHead ?? null,
      });

      // Both writers must have durable receipts before either Git push can win.
      if (preGitSnapshots.length === 2) bothClaimed.resolve();
      await bothClaimed.promise;

      return actual.pushBranch(args);
    });

    let settled: Awaited<ReturnType<typeof Promise.allSettled>>;
    try {
      settled = await Promise.allSettled([
        promoteRun(
          succ1.runId,
          {
            deliveryPolicyOverride: { strategy: "publish_branch" },
            reviewedSource: localContinuationReviewSource(succ1.headSha, succ1.witness),
            reviewedTargetCommit: repo.baseSha,
            confirmExistingBranchUpdate: confirmation,
          },
          ctx,
          db,
        ),
        promoteRun(
          succ2.runId,
          {
            deliveryPolicyOverride: { strategy: "publish_branch" },
            reviewedSource: localContinuationReviewSource(succ2.headSha, succ2.witness),
            reviewedTargetCommit: repo.baseSha,
            confirmExistingBranchUpdate: confirmation,
          },
          ctx,
          db,
        ),
      ]);
    } finally {
      vi.mocked(worktreeModule.pushBranch).mockImplementation(
        actual.pushBranch,
      );
    }

    const winners = settled.filter((r) => r.status === "fulfilled");
    const losers = settled.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].reason).toBeInstanceOf(MaisterError);
    expect((losers[0].reason as MaisterError).code).toBe("CONFLICT");

    expect(preGitSnapshots.map((snap) => snap.runId).sort()).toEqual(
      [succ1.runId, succ2.runId].sort(),
    );
    for (const snap of preGitSnapshots) {
      expect(snap.promotionState).toBe("claiming");
      expect(snap.receiptState).toBe("claiming");
      expect(snap.expectedPriorHead).toBe(commitA);
      expect(snap.expectedNewHead).toBe(snap.runId === succ1.runId ? succ1.headSha : succ2.headSha);
    }

    const ws1 = await workspaceRow(db, succ1.workspaceId);
    const ws2 = await workspaceRow(db, succ2.workspaceId);
    const winnerWs = ws1.promotionState === "done" ? ws1 : ws2;
    const loserWs = ws1.promotionState === "done" ? ws2 : ws1;
    const winnerHead =
      winnerWs.id === succ1.workspaceId ? succ1.headSha : succ2.headSha;

    // Remote head is EXACTLY the winner's commit (no rewrite by loser!).
    expect(await remoteHead(repo.remote, "feature/cart")).toBe(winnerHead);
    expect(winnerWs.publishedBranch).toBe("feature/cart");
    expect(winnerWs.branchDelivery?.publishedSource).toMatchObject({
      remote: "origin", branch: "feature/cart", head: winnerHead,
      repositoryDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(winnerWs.branchDelivery?.continuationReceipt).toMatchObject({
      version: 1,
      predecessorRunId: pred.runId,
      remote: "origin",
      remoteBranch: "feature/cart",
      expectedPriorHead: commitA,
      expectedNewHead: winnerHead,
      observedHead: winnerHead,
      state: "verified",
    });
    expect(loserWs.promotionState).toBe("failed");
    expect(loserWs.publishedBranch).toBeNull();
    expect(loserWs.branchDelivery?.continuationWitness?.witnessDigest).toBe(
      loserWs.id === succ1.workspaceId
        ? succ1.witness.witnessDigest
        : succ2.witness.witnessDigest,
    );
    expect(loserWs.branchDelivery?.continuationReceipt?.state).toBe("conflict");

    // Flow-only `run_publications` table MUST remain completely untouched.
    const pubRows = await testDatabase.pool.query(
      `SELECT count(*)::int AS n FROM run_publications`,
    );

    expect(pubRows.rows[0].n).toBe(0);

    // 3. Addressed host lacking `workspaceBranchUpdate` is refused pre-admission
    // leaving `execution_commands` completely EMPTY!
    const hostId = crypto.randomUUID();
    const addressedRunId = crypto.randomUUID();
    const addressedWsId = crypto.randomUUID();
    const assignmentId = crypto.randomUUID();
    const bootId = crypto.randomUUID();

    await db.insert(fullSchema.executionHosts).values({
      id: hostId,
      hostKey: "old-host-key-1234",
      displayName: "Legacy Host Without Branch Update",
      kind: "local_direct",
      readiness: "ready",
      lastBootId: bootId,
      transport: { kind: "local_direct" },
      capabilities: {
        protocolVersion: 1,
        supervisorVersion: "1.0.0",
        adapters: ["claude"],
        workspaceProtocol: [1],
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          bootId,
          storeId: "store-legacy-01",
          observedAt: new Date().toISOString(),
        },
      },
    });
    await db.insert(fullSchema.runs).values({
      id: addressedRunId,
      projectId: pred.projectId,
      taskId: pred.taskId,
      runKind: "agent",
      flowVersion: "agent",
      status: "Review",
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "on_success",
        trigger: "manual",
        targetBranch: "main",
      },
    });
    await db.insert(fullSchema.executionAssignments).values({
      id: assignmentId,
      runId: addressedRunId,
      executionHostId: hostId,
      executionWorkspaceId: `ws_${"a".repeat(32)}`,
      epoch: 1,
      state: "released",
      endedAt: new Date(),
      placementReason: "launch",
    });
    await db
      .update(fullSchema.runs)
      .set({ executionAssignmentId: assignmentId })
      .where(eq(fullSchema.runs.id, addressedRunId));

    const detachedWitness = rebindBranchContinuationWitnessLocal(baseWitness, {
      localBranch: null,
      localDetached: true,
      logicalRunId: addressedRunId,
      protectedBranches: ["main"],
    });

    await db.insert(fullSchema.workspaces).values({
      id: addressedWsId,
      runId: addressedRunId,
      projectId: pred.projectId,
      branch: `maister/addressed-${addressedRunId.slice(0, 8)}`,
      ownershipKind: "host_owned",
      executionHostId: hostId,
      executionWorkspaceId: `ws_${"a".repeat(32)}`,
      preparationAssignmentId: assignmentId,
      workspaceGeneration: 1,
      workspaceInputDigest: "e".repeat(64),
      baseBranch: "main",
      baseCommit: commitA,
      targetBranch: "main",
      branchDelivery: {
        target: null,
        error: null,
        continuationWitness: detachedWitness,
      },
    });

    await expect(
      promoteRun(
        addressedRunId,
        {
          deliveryPolicyOverride: { strategy: "publish_branch" },
          reviewedSource: {
            head: succ1.headSha,
            fingerprint: `sha256:${"d".repeat(64)}`,
          },
          confirmExistingBranchUpdate: confirmation,
        },
        ctx,
        db,
      ),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "workspace_branch_update_unsupported" },
    });

    const cmdRows = await testDatabase.pool.query(
      `SELECT count(*)::int AS n FROM execution_commands WHERE run_id = $1`,
      [addressedRunId],
    );

    expect(cmdRows.rows[0].n).toBe(0);
  });

  it("F04: refuses mismatched remote.origin.pushurl and local-path bypass, and pushes exact immutable candidate SHA", async () => {
    const {
      buildAndVerifyBranchContinuationWitness,
      rebindBranchContinuationWitnessLocal,
    } = await import("@/lib/workbench-git/branch-continuation");
    const { promoteRun } = await import("@/lib/runs/promote");
    const { eq } = await import("drizzle-orm");

    const pred = await seedWorkbenchRun(db, {
      parentRepoPath: repo.parent,
      worktreePath: join(root, "wt-f04-pred"),
      branch: "maister/f04-pred",
      baseBranch: "main",
      targetBranch: "main",
      baseCommit: repo.baseSha,
      status: "Done",
    });

    await gitIn(repo.parent, ["branch", "feature/f04", repo.baseSha]);
    const prepWt = join(root, "wt-f04-prep");

    await gitIn(repo.parent, ["worktree", "add", prepWt, "feature/f04"]);
    const commitA = await commitFile(prepWt, "f04.txt", "pred\n", "F04 A");

    await gitIn(prepWt, ["push", "origin", "feature/f04:feature/f04"]);
    await gitIn(repo.parent, ["worktree", "remove", "--force", prepWt]);
    await gitIn(repo.parent, ["branch", "-D", "feature/f04"]);

    const succRunId = crypto.randomUUID();
    const succWsId = crypto.randomUUID();
    const succBranch = "maister/f04-succ";
    const succWt = join(root, "wt-f04-succ");

    await gitIn(repo.parent, [
      "worktree",
      "add",
      "-b",
      succBranch,
      succWt,
      commitA,
    ]);
    const commitC = await commitFile(succWt, "f04-fix.txt", "fix\n", "F04 C");

    const baseWitness = buildAndVerifyBranchContinuationWitness({
      preparationRemote: "origin",
      preparationBranch: "feature/f04",
      preparationCommitSha: commitA,
      localBranch: succBranch,
      localDetached: false,
      logicalRunId: succRunId,
      publishedRemote: "origin",
      publishedBranch: "feature/f04",
      expectedPriorHead: commitA,
      targetRemote: "origin",
      targetBranch: "main",
      expectedTargetCommit: repo.baseSha,
      protectedBranches: ["main"],
      predecessor: {
        runId: pred.runId,
        workspaceId: pred.workspaceId,
        publicationReceiptKind: "workspace_published",
        publicationGeneration: null,
        repositoryIdentity: normalizePublicationOrigin(repo.remote)!,
        publishedAt: new Date().toISOString(),
        pr: null,
      },
    });

    await db.insert(fullSchema.runs).values({
      id: succRunId,
      projectId: pred.projectId,
      taskId: pred.taskId,
      runKind: "agent",
      flowVersion: "agent",
      status: "Review",
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "on_success",
        trigger: "manual",
        targetBranch: "main",
      },
    });
    await db.insert(fullSchema.workspaces).values({
      id: succWsId,
      runId: succRunId,
      projectId: pred.projectId,
      branch: succBranch,
      worktreePath: succWt,
      parentRepoPath: repo.parent,
      baseBranch: "main",
      baseCommit: commitA,
      targetBranch: "main",
      branchDelivery: {
        target: null,
        error: null,
        continuationWitness: baseWitness,
      },
    });

    const ctx = {
      sessionUser: { id: "user-1" },
      authorize: async () => undefined,
    };
    const confirmation = {
      predecessorRunId: pred.runId,
      remote: "origin",
      remoteBranch: "feature/f04",
      expectedPriorHead: commitA,
    };

    // A branch-only witness cannot satisfy a pull-request delivery policy.
    const setStrategy = (strategy: "publish_branch" | "pull_request") =>
      db.update(fullSchema.runs)
        .set({ deliveryPolicySnapshot: {
          strategy, push: "on_success", trigger: "manual", targetBranch: "main",
        } })
        .where(eq(fullSchema.runs.id, succRunId));

    await setStrategy("pull_request");
    await expect(
      promoteRun(succRunId, {
        reviewedTargetCommit: repo.baseSha,
        confirmExistingBranchUpdate: confirmation,
      }, ctx, db),
    ).rejects.toMatchObject({
      details: { reason: "existing_branch_strategy_invalid" },
    });
    expect((await workspaceRow(db, succWsId)).promotionAttemptId).toBeNull();
    await setStrategy("publish_branch");

    // 1. Configure a rogue remote.origin.pushurl (fetch URL still matches repo.bare!) -> MUST refuse!
    const rogueBare = join(root, "rogue.git");

    await gitIn(root, ["init", "--bare", rogueBare]);
    await gitIn(repo.parent, ["remote", "set-url", "--push", "origin", rogueBare]);

    await expect(
      promoteRun(
        succRunId,
        {
          deliveryPolicyOverride: { strategy: "publish_branch" },
          confirmExistingBranchUpdate: confirmation,
        },
        ctx,
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "repository_identity_mismatch" },
    });
    expect(await remoteHead(rogueBare, "feature/f04")).toBeNull();
    expect(await remoteHead(repo.remote, "feature/f04")).toBe(commitA);

    // A distinct path on case-sensitive hosts, even if this test host aliases it.
    const caseVariant = repo.remote.replace("/remote-", "/REMOTE-");
    await gitIn(repo.parent, ["remote", "set-url", "--push", "origin", caseVariant]);
    await expect(
      promoteRun(succRunId, { confirmExistingBranchUpdate: confirmation }, ctx, db),
    ).rejects.toMatchObject({
      details: { reason: "repository_identity_mismatch" },
    });
    expect(await remoteHead(repo.remote, "feature/f04")).toBe(commitA);

    // Restore valid pushurl.
    await gitIn(repo.parent, ["config", "--unset-all", "remote.origin.pushurl"]);

    // 2. Local-path production bypass removed: witness expecting github.com/... with local bare origin MUST refuse even when project.repoUrl matches witness!
    const providerWitness = rebindBranchContinuationWitnessLocal(
      buildAndVerifyBranchContinuationWitness({
        preparationRemote: "origin",
        preparationBranch: "feature/f04",
        preparationCommitSha: commitA,
        localBranch: null,
        localDetached: true,
        logicalRunId: succRunId,
        publishedRemote: "origin",
        publishedBranch: "feature/f04",
        expectedPriorHead: commitA,
        targetRemote: "origin",
        targetBranch: "main",
        expectedTargetCommit: repo.baseSha,
        protectedBranches: ["main"],
        predecessor: {
          runId: pred.runId,
          workspaceId: pred.workspaceId,
          publicationReceiptKind: "workspace_published",
          publicationGeneration: null,
          repositoryIdentity: "github.com/org/fake-mirror",
          publishedAt: new Date().toISOString(),
          pr: null,
        },
      }),
      {
        localBranch: succBranch,
        localDetached: false,
        logicalRunId: succRunId,
        protectedBranches: ["main"],
      },
    );

    await db
      .update(fullSchema.projects)
      .set({ repoUrl: "https://github.com/org/fake-mirror.git" })
      .where(eq(fullSchema.projects.id, pred.projectId));
    await db
      .update(fullSchema.workspaces)
      .set({
        branchDelivery: {
          target: null,
          error: null,
          continuationWitness: providerWitness,
        },
      })
      .where(eq(fullSchema.workspaces.id, succWsId));

    await expect(
      promoteRun(
        succRunId,
        {
          deliveryPolicyOverride: { strategy: "publish_branch" },
          confirmExistingBranchUpdate: confirmation,
        },
        ctx,
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "repository_identity_mismatch" },
    });
    expect(await remoteHead(repo.remote, "feature/f04")).toBe(commitA);

    // 3. Restore matching project repoUrl & witness, and verify immutable candidate SHA push succeeds!
    await db
      .update(fullSchema.projects)
      .set({ repoUrl: null })
      .where(eq(fullSchema.projects.id, pred.projectId));
    await db
      .update(fullSchema.workspaces)
      .set({
        branchDelivery: {
          target: null,
          error: null,
          continuationWitness: baseWitness,
        },
      })
      .where(eq(fullSchema.workspaces.id, succWsId));

    const okRes = await promoteRun(
      succRunId,
      {
        reviewedSource: localContinuationReviewSource(commitC, baseWitness),
        reviewedTargetCommit: repo.baseSha,
        deliveryPolicyOverride: { strategy: "publish_branch" },
        confirmExistingBranchUpdate: confirmation,
      },
      ctx,
      db,
    );

    expect(okRes.commit).toBe(commitC);
    expect(await remoteHead(repo.remote, "feature/f04")).toBe(commitC);
  });
});
