import type { ExecutionPolicy } from "@/lib/runs/execution-policy";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NextRequest } from "next/server";

import * as fullSchema from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import {
  addRunWorktree,
  commitFile,
  initRepoWithBareRemote,
  remoteHead,
} from "@/test-support/git-remote-fixture";
import { sourceLocatorDigest } from "@/lib/project-source";
import { deliverRunIfAutoReady } from "@/lib/runs/auto-delivery";
import { promoteRun } from "@/lib/runs/promote";
import * as worktree from "@/lib/worktree";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
}));

vi.mock("@/lib/authz", async (orig) => {
  const actual = await orig<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async () => ({ id: userId }),
    requireProjectAction: async () => undefined,
  };
});

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;
let projectId: string;
let userId: string;
let runnerId: string;
let flowId: string;

const manualDelivery = {
  strategy: "local_merge",
  push: "never",
  trigger: "manual",
  targetBranch: "main",
};
const autoDelivery = { ...manualDelivery, trigger: "auto_on_ready" };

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
  await pool.query(`DELETE FROM "runs"`);
  await pool.query(`DELETE FROM "flows"`);
  await pool.query(`DELETE FROM "platform_acp_runners"`);
  await pool.query(`DELETE FROM "projects"`);
  await pool.query(`DELETE FROM "users"`);

  projectId = randomUUID();
  userId = randomUUID();
  runnerId = randomUUID();
  flowId = randomUUID();

  await db
    .insert(schema.users)
    .values({
      id: userId,
      email: `u-${userId.slice(0, 8)}@t.test`,
      accountStatus: "active",
    });
  await db.insert(schema.projects).values({
    id: projectId,
    slug: `p-${projectId.slice(0, 8)}`,
    name: "P",
    repoPath: `/repos/${projectId}`,
    maisterYamlPath: "/tmp/m.yaml",
    taskKey: `T${projectId
      .replace(/[^0-9A-Za-z]/g, "")
      .slice(0, 7)
      .toUpperCase()}`,
  });
  await db.insert(schema.projectMembers).values({
    projectId,
    userId,
    role: "member",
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
});

async function seedReviewRun(args: {
  executionPolicy: ExecutionPolicy;
  deliveryPolicySnapshot: unknown;
  status?: string;
}): Promise<string> {
  const runId = randomUUID();

  await db.insert(schema.runs).values({
    id: runId,
    projectId,
    flowId,
    runnerId,
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot(runnerId),
    flowVersion: "v1.0.0",
    status: args.status ?? "Review",
    createdByUserId: userId,
    deliveryPolicySnapshot: args.deliveryPolicySnapshot,
    executionPolicy: args.executionPolicy,
  });

  return runId;
}

function mockPromote() {
  return vi.fn(
    async (..._args: Parameters<typeof promoteRun>) =>
      ({}) as Awaited<ReturnType<typeof promoteRun>>,
  );
}

describe("deliverRunIfAutoReady — C1 OR-combine with execution policy", () => {
  it.each([manualDelivery.strategy, "pull_request"])("auto-promotes manual %s under execution policy only after the launch hold clears", async (strategy) => {
    const runId = await seedReviewRun({
      executionPolicy: { preset: "unattended" },
      deliveryPolicySnapshot: { ...manualDelivery, strategy },
    });
    const promote = mockPromote();

    await db.update(schema.runs).set({
      promotionHold: { source: "launch", createdAt: new Date().toISOString() },
    }).where(eq(schema.runs.id, runId));
    await deliverRunIfAutoReady(runId, db, promote);
    expect(promote).not.toHaveBeenCalled();
    await db.update(schema.runs).set({ promotionHold: null }).where(eq(schema.runs.id, runId));
    await deliverRunIfAutoReady(runId, db, promote);

    expect(promote).toHaveBeenCalledTimes(1);
    expect(promote).toHaveBeenCalledWith(
      runId,
      expect.objectContaining({ autoOnReady: true }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("does NOT auto-promote when both execution and delivery are manual", async () => {
    const runId = await seedReviewRun({
      executionPolicy: { preset: "supervised" },
      deliveryPolicySnapshot: manualDelivery,
    });
    const promote = mockPromote();

    await deliverRunIfAutoReady(runId, db, promote);

    expect(promote).not.toHaveBeenCalled();
  });

  it("still auto-promotes on the delivery-policy trigger (existing behavior preserved)", async () => {
    const runId = await seedReviewRun({
      executionPolicy: { preset: "supervised" },
      deliveryPolicySnapshot: autoDelivery,
    });
    const promote = mockPromote();

    await deliverRunIfAutoReady(runId, db, promote);

    expect(promote).toHaveBeenCalledTimes(1);
  });

  it("does NOT promote a run that is not in Review", async () => {
    const runId = await seedReviewRun({
      executionPolicy: { preset: "unattended" },
      deliveryPolicySnapshot: manualDelivery,
      status: "Running",
    });
    const promote = mockPromote();

    await deliverRunIfAutoReady(runId, db, promote);

    expect(promote).not.toHaveBeenCalled();
  });
});

// ADR-150 (enforcing ADR-142 D3): a launched-lineage run (a launched evaluation
// participant) NEVER auto-promotes — winner promotion is the explicit human
// path. The two implemented arms (the ADR-126 sweep SQL prefilter + the evaluate
// `not_applicable` term) do NOT cover the auto_on_ready autopilot that reaches
// promotion through deliverRunIfAutoReady → promoteRun. These regressions pin the
// choke-point guard + the ordering short-circuit that close that hole. The
// exclusion is now via `evaluation_participants.source_type='launched'` — the
// retired `experiment_runs` leg of isLaunchedLineageRun was dropped in ADR-150.
async function seedLaunchedParticipant(runId: string): Promise<void> {
  const taskId = randomUUID();

  await db.insert(schema.tasks).values({
    id: taskId,
    number: 1,
    projectId,
    title: "member task",
    prompt: "compare",
  });

  const studyId = randomUUID();

  await db.insert(schema.evaluationStudies).values({
    id: studyId,
    projectId,
    taskId,
    title: "fork vs upstream",
    status: "open",
  });

  const recipeId = randomUUID();

  await db.insert(schema.evaluationRecipes).values({
    id: recipeId,
    studyId,
    key: "a",
    label: "A",
    definition: {},
    definitionDigest: "d",
  });

  await db.insert(schema.evaluationParticipants).values({
    id: randomUUID(),
    studyId,
    runId,
    sourceType: "launched",
    recipeId,
    label: "launched",
    launchReason: "initial",
    replicateOrdinal: 1,
  });
}

describe("ADR-150 launched-lineage auto-promotion exclusion", () => {
  it("short-circuits a launched-lineage run WITHOUT degrading its delivery policy", async () => {
    const runId = await seedReviewRun({
      executionPolicy: { preset: "unattended" },
      deliveryPolicySnapshot: autoDelivery,
    });

    await seedLaunchedParticipant(runId);
    const promote = mockPromote();

    await deliverRunIfAutoReady(runId, db, promote);

    expect(promote).not.toHaveBeenCalled();

    // The member must NOT be degraded to manual — it simply stays in Review
    // for the human study-decision path.
    const [row] = (await db
      .select({ deliveryPolicySnapshot: schema.runs.deliveryPolicySnapshot })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId))) as Array<Record<string, any>>;

    expect(row.deliveryPolicySnapshot).toMatchObject({
      trigger: "auto_on_ready",
    });
  });

  it("refuses at the promote choke point when an autopilot reaches a member run", async () => {
    const runId = await seedReviewRun({
      executionPolicy: { preset: "unattended" },
      deliveryPolicySnapshot: autoDelivery,
    });

    await seedLaunchedParticipant(runId);

    await expect(
      promoteRun(
        runId,
        { mode: "local_merge", autoOnReady: true },
        { sessionUser: { id: userId }, authorize: async () => undefined },
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { launchedLineage: true },
    });
  });

  it("does NOT block the explicit human winner-promote (guard is actor-gated, not membership-gated)", async () => {
    const runId = await seedReviewRun({
      executionPolicy: { preset: "supervised" },
      deliveryPolicySnapshot: manualDelivery,
    });

    await seedLaunchedParticipant(runId);

    let caught: any;

    try {
      await promoteRun(
        runId,
        { mode: "local_merge" },
        { sessionUser: { id: userId }, authorize: async () => undefined },
        db,
      );
    } catch (err) {
      caught = err;
    }

    // A human promote passes the guard and fails later (no workspace), never
    // with the launched-lineage refusal.
    expect(caught?.details?.launchedLineage).toBeUndefined();
  });
});

describe("ADR-255 P7 effect-time reauthorization and graph-lane isolation (IT-EDGE-DAD-02)", () => {
  async function seedAgentReviewRun(args: {
    deliveryPolicySnapshot: Record<string, unknown>;
    executionPolicy?: ExecutionPolicy;
    createdByUserId?: string | null;
    promotionHold?: Record<string, unknown> | null;
  }): Promise<string> {
    const runId = randomUUID();

    await db.insert(schema.runs).values({
      id: runId,
      projectId,
      runKind: "agent",
      agentKind: "code_delivery",
      agentWorkspace: "worktree",
      runnerId,
      capabilityAgent: "claude",
      runnerSnapshot: testRunnerSnapshot(runnerId),
      flowVersion: "v1.0.0",
      status: "Review",
      createdByUserId:
        args.createdByUserId === undefined ? userId : args.createdByUserId,
      deliveryPolicySnapshot: args.deliveryPolicySnapshot,
      executionPolicy: args.executionPolicy ?? { preset: "supervised" },
      promotionHold: args.promotionHold ?? null,
    });

    return runId;
  }

  it("keeps a direct agent's PR manual even when the execution policy allows promotion", async () => {
    const runId = await seedAgentReviewRun({
      deliveryPolicySnapshot: { ...manualDelivery, strategy: "pull_request" },
      executionPolicy: { preset: "unattended" },
    });
    const promote = mockPromote();

    await deliverRunIfAutoReady(runId, db, promote);
    expect(promote).not.toHaveBeenCalled();
  });

  it("preserves the reviewer's concurrent partial-resolution decision on automatic refusal", async () => {
    const runId = await seedAgentReviewRun({
      deliveryPolicySnapshot: { ...autoDelivery, strategy: "pull_request", resolvesTask: true },
    });
    const publish = vi.fn(async () => {
      await pool.query(
        "UPDATE runs SET delivery_policy_snapshot = delivery_policy_snapshot || '{\"resolvesTask\": false}'::jsonb WHERE id = $1",
        [runId],
      );
      throw new Error("publication refused after policy change");
    });

    await deliverRunIfAutoReady(runId, db, publish);
    expect(publish).toHaveBeenCalledOnce();
    const [row] = await db.select().from(fullSchema.runs).where(eq(fullSchema.runs.id, runId));

    expect(row.deliveryPolicySnapshot).toMatchObject({ trigger: "manual", resolvesTask: false });
  });

  it.each(["no actor", "addressed without host", "branch continuation"])("stops %s before publication and leaves manual review available", async (reason) => {
    if (reason === "addressed without host") {
      projectId = randomUUID();
      const repoUrl = "https://example.org/org/repo.git";

      await db.insert(fullSchema.projects).values({
        id: projectId, name: "Remote", taskKey: "RMT", slug: "remote",
        sourceKind: "remote", repoPath: null, maisterYamlPath: null,
        repoUrl, sourceLocatorDigest: sourceLocatorDigest(repoUrl),
      });
      await db.insert(fullSchema.projectMembers).values({ projectId, userId, role: "member" });
    }
    const runId = await seedAgentReviewRun({
      deliveryPolicySnapshot: { ...autoDelivery, strategy: "pull_request" },
      createdByUserId: reason === "no actor" ? null : userId,
    });
    if (reason === "branch continuation") {
      await db.insert(schema.workspaces).values({
        id: randomUUID(), projectId, runId, branch: "work", worktreePath: "/tmp/work", parentRepoPath: "/tmp/repo",
        promotionMode: "pull_request", branchDelivery: { continuationWitness: { version: 1 } },
      });
    }
    const publish = mockPromote();

    await deliverRunIfAutoReady(runId, db, publish);
    expect(publish).not.toHaveBeenCalled();
    const [row] = await db.select().from(fullSchema.runs).where(eq(fullSchema.runs.id, runId));

    expect(row.deliveryPolicySnapshot?.trigger).toBe("manual");
  });

  it("reauthorizes durable principal on allowed agent publication, blocks direct-agent auto-merge, keeps graph lane Flow-scoped, and respects live project restrictions", async () => {
    // 1. Authorized direct-agent publish_branch succeeds with real authorize callback.
    const publishRunId = await seedAgentReviewRun({
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "on_success",
        trigger: "auto_on_ready",
        targetBranch: "main",
      },
    });
    const promoteSpy = vi.fn(
      async (
        _id: string,
        _opts: unknown,
        ctx: { authorize?: () => Promise<void> },
      ) => {
        // Real effect-time authorize callback must run cleanly for authorized member.
        await ctx.authorize?.();

        return {} as Awaited<ReturnType<typeof promoteRun>>;
      },
    );

    await deliverRunIfAutoReady(publishRunId, db, promoteSpy as any);
    expect(promoteSpy).toHaveBeenCalledTimes(1);

    // 2. Direct-agent auto-merge (merge / rebase_merge / unattended auto_on_ready) is NEVER executed automatically.
    const autoMergeRunId = await seedAgentReviewRun({
      executionPolicy: { preset: "unattended" },
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "auto_on_ready",
        targetBranch: "main",
      },
    });
    const blockedSpy = mockPromote();

    await deliverRunIfAutoReady(autoMergeRunId, db, blockedSpy);
    expect(blockedSpy).not.toHaveBeenCalled();

    const [degradedMerge] = (await db
      .select({ deliveryPolicySnapshot: schema.runs.deliveryPolicySnapshot })
      .from(schema.runs)
      .where(eq(schema.runs.id, autoMergeRunId))) as Array<Record<string, any>>;

    expect(degradedMerge.deliveryPolicySnapshot).toMatchObject({
      trigger: "manual",
    });

    // 3. Direct agent run with evidence_gated autonomousCompletion is NOT promoted on graph lane.
    const graphAutoRunId = await seedAgentReviewRun({
      executionPolicy: {
        preset: "unattended",
        overrides: { autonomousCompletion: "evidence_gated" },
      },
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
    });
    const graphSpy = mockPromote();

    await deliverRunIfAutoReady(graphAutoRunId, db, graphSpy);
    expect(graphSpy).not.toHaveBeenCalled();

    // 4. Live project delivery restrictions (allowAutoPush=false) halt agent publication & degrade to manual.
    await db
      .update(schema.projects)
      .set({ deliveryPolicyRestrictions: { allowAutoPush: false } })
      .where(eq(schema.projects.id, projectId));
    const restrictedRunId = await seedAgentReviewRun({
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "on_success",
        trigger: "auto_on_ready",
        targetBranch: "main",
      },
    });
    const restrictedSpy = mockPromote();

    await deliverRunIfAutoReady(restrictedRunId, db, restrictedSpy);
    expect(restrictedSpy).not.toHaveBeenCalled();

    // 5. F02: automatic pull_request with push='never' is ALSO blocked by allowAutoPush=false.
    const autoPrRestrictedRunId = await seedAgentReviewRun({
      deliveryPolicySnapshot: {
        strategy: "pull_request",
        push: "never",
        trigger: "auto_on_ready",
        targetBranch: "main",
      },
    });
    const autoPrSpy = mockPromote();

    await deliverRunIfAutoReady(autoPrRestrictedRunId, db, autoPrSpy);
    expect(autoPrSpy).not.toHaveBeenCalled();
  });

  it("IT-EDGE-DAD-02: serializes cancellation/hold against real promoteRun claim and revalidates before external Git push (F03)", async () => {
    const { PATCH: patchDeliveryPolicy } = await import(
      "@/app/api/runs/[runId]/delivery-policy/route"
    );
    const { PUT: putPromotionHold } = await import(
      "@/app/api/runs/[runId]/promotion-hold/route"
    );

    // 1. Revoked project grant (downgraded to viewer) halts publication with zero promote calls!
    await db
      .update(schema.projectMembers)
      .set({ role: "viewer" })
      .where(eq(schema.projectMembers.userId, userId));

    const revokedRunId = await seedAgentReviewRun({
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "on_success",
        trigger: "auto_on_ready",
        targetBranch: "main",
      },
    });
    const revokedSpy = mockPromote();

    await deliverRunIfAutoReady(revokedRunId, db, revokedSpy);
    expect(revokedSpy).not.toHaveBeenCalled();
    const [afterRevoked] = (await db
      .select({ deliveryPolicySnapshot: schema.runs.deliveryPolicySnapshot })
      .from(schema.runs)
      .where(eq(schema.runs.id, revokedRunId))) as Array<Record<string, any>>;

    expect(afterRevoked.deliveryPolicySnapshot).toMatchObject({
      trigger: "manual",
    });

    // Restore member role for hold & real interleaving checks.
    await db
      .update(schema.projectMembers)
      .set({ role: "member" })
      .where(eq(schema.projectMembers.userId, userId));

    // 2. Active promotionHold halts automated publication cleanly with zero promote calls!
    const heldRunId = await seedAgentReviewRun({
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "on_success",
        trigger: "auto_on_ready",
        targetBranch: "main",
      },
      promotionHold: {
        source: "user",
        reason: "manual_hold",
        createdAt: new Date().toISOString(),
      },
    });
    const heldSpy = mockPromote();

    await deliverRunIfAutoReady(heldRunId, db, heldSpy);
    expect(heldSpy).not.toHaveBeenCalled();

    // 3. Real lock-serialized interleaving between claim (promotionState='claiming')
    //    and PATCH switch_to_manual / PUT promotion-hold:
    //    Once publication acquires the run+workspace lock and marks claiming,
    //    cancellation and hold MUST fail 409 delivery_already_started (never 200!).
    const root = await mkdtemp(join(tmpdir(), "f03-auto-delivery-"));

    try {
      const repo = await initRepoWithBareRemote(root);
      const taskId = randomUUID();

      await db.insert(schema.tasks).values({
        id: taskId,
        projectId,
        number: 101,
        title: "F03 interleaving",
        prompt: "verify cancellation vs claim",
        status: "Review",
      });

      const seedRealBranchRun = async (branchName: string) => {
        const wtPath = await addRunWorktree(root, repo.parent, branchName);
        await commitFile(wtPath, "change.txt", `fix ${branchName}\n`, "commit");
        const runId = randomUUID();

        await db.insert(schema.runs).values({
          id: runId,
          projectId,
          taskId,
          runKind: "agent",
          agentKind: "code_delivery",
          agentWorkspace: "worktree",
          runnerId,
          capabilityAgent: "claude",
          runnerSnapshot: testRunnerSnapshot(runnerId),
          flowVersion: "v1.0.0",
          status: "Review",
          createdByUserId: userId,
          deliveryPolicySnapshot: {
            strategy: "publish_branch",
            push: "on_success",
            trigger: "auto_on_ready",
            targetBranch: "main",
          },
          executionPolicy: { preset: "supervised" },
        });
        await db.insert(schema.workspaces).values({
          id: randomUUID(),
          runId,
          projectId,
          branch: branchName,
          worktreePath: wtPath,
          parentRepoPath: repo.parent,
          baseBranch: "main",
          targetBranch: "main",
          promotionMode: "local_merge",
          promotionState: "none",
        });

        return { runId, wtPath };
      };

      // Order A: switch_to_manual races a lock holder that commits claiming -> MUST return 409 delivery_already_started!
      const orderA = await seedRealBranchRun("maister/f03-order-a");
      const lockHolder = await pool.connect();

      try {
        await lockHolder.query("BEGIN");
        await lockHolder.query(
          "SELECT id FROM workspaces WHERE run_id = $1 FOR UPDATE",
          [orderA.runId],
        );
        await lockHolder.query(
          "SELECT id FROM runs WHERE id = $1 FOR UPDATE",
          [orderA.runId],
        );

        const cancelReq = new NextRequest(
          `http://localhost/api/runs/${orderA.runId}/delivery-policy`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json", origin: new URL(process.env.AUTH_URL || "http://localhost").origin },
            body: JSON.stringify({ action: "switch_to_manual" }),
          },
        );
        const holdReq = new NextRequest(
          `http://localhost/api/runs/${orderA.runId}/promotion-hold`,
          {
            method: "PUT",
            headers: { "content-type": "application/json", origin: new URL(process.env.AUTH_URL || "http://localhost").origin },
            body: JSON.stringify({ reason: "too late" }),
          },
        );

        // Hold the delivery locks in the same order as production.
        const cancelPromise = patchDeliveryPolicy(cancelReq, {
          params: Promise.resolve({ runId: orderA.runId }),
        });
        const holdPromise = putPromotionHold(holdReq, {
          params: Promise.resolve({ runId: orderA.runId }),
        });

        await vi.waitFor(async () => {
          // The second waiter can queue behind the first in PostgreSQL.
          await lockHolder.query("SELECT pg_stat_clear_snapshot()");
          const { rows } = await lockHolder.query<{ count: number }>(`
            WITH RECURSIVE waiting(pid) AS (
              SELECT pg_backend_pid()
              UNION
              SELECT a.pid FROM pg_stat_activity a JOIN waiting w
                ON w.pid = ANY(pg_blocking_pids(a.pid))
              WHERE a.datname = current_database()
            )
            SELECT count(*)::int AS count FROM waiting WHERE pid <> pg_backend_pid()
          `);

          expect(rows[0].count).toBe(2);
        }, { timeout: 5_000 });
        await lockHolder.query(
          "UPDATE workspaces SET promotion_state = 'claiming', promotion_attempt_id = $1 WHERE run_id = $2",
          [randomUUID(), orderA.runId],
        );
        await lockHolder.query("COMMIT");

        const [cancelRes, holdRes] = await Promise.all([
          cancelPromise,
          holdPromise,
        ]);

        expect(cancelRes.status).toBe(409);
        expect(await cancelRes.json()).toMatchObject({
          code: "CONFLICT",
          details: { reason: "delivery_already_started" },
        });
        expect(holdRes.status).toBe(409);
        expect(await holdRes.json()).toMatchObject({
          code: "CONFLICT",
          details: { reason: "delivery_already_started" },
        });
      } finally {
        await lockHolder.query("ROLLBACK").catch(() => undefined);
        lockHolder.release();
        await db
          .update(schema.workspaces)
          .set({ promotionState: "none", promotionAttemptId: null })
          .where(eq(schema.workspaces.runId, orderA.runId));
      }

      // Order B: switch_to_manual succeeds BEFORE real promoteRun claims -> real promoteRun MUST abort with zero remote push!
      const orderB = await seedRealBranchRun("maister/f03-order-b");
      const cancelFirstRes = await patchDeliveryPolicy(
        new NextRequest(
          `http://localhost/api/runs/${orderB.runId}/delivery-policy`,
          {
            method: "PATCH",
            headers: { "content-type": "application/json", origin: new URL(process.env.AUTH_URL || "http://localhost").origin },
            body: JSON.stringify({ action: "switch_to_manual" }),
          },
        ),
        { params: Promise.resolve({ runId: orderB.runId }) },
      );

      expect(cancelFirstRes.status).toBe(200);

      // Even if a stale auto-delivery caller invokes real promoteRun with autoOnReady: true,
      // claimWorkspacePromotion reads live trigger='manual' under FOR UPDATE and refuses!
      await expect(
        promoteRun(
          orderB.runId,
          { targetBranch: "main", autoOnReady: true },
          {
            sessionUser: { id: userId },
            actor: { kind: "system" },
            authorize: async () => undefined,
          },
          db,
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await remoteHead(repo.remote, "maister/f03-order-b")).toBeNull();

      // Order C: revoke real membership after the committed claim, during the
      // last worktree inspection. Exercise the worker's production authority callback.
      const orderC = await seedRealBranchRun("maister/f03-order-c");
      const readStatus = worktree.statusPorcelain;
      const inspection = vi.spyOn(worktree, "statusPorcelain");
      let observedClaim: string | null = null;

      inspection.mockImplementationOnce(async (args) => {
        const [workspace] = await db
          .select({ state: fullSchema.workspaces.promotionState })
          .from(fullSchema.workspaces)
          .where(eq(fullSchema.workspaces.runId, orderC.runId));

        observedClaim = workspace.state;
        await db
          .update(fullSchema.projectMembers)
          .set({ role: "viewer" })
          .where(eq(fullSchema.projectMembers.userId, userId));
        return readStatus(args);
      });

      try {
        await deliverRunIfAutoReady(orderC.runId, db);
      } finally {
        inspection.mockRestore();
      }
      expect(observedClaim).toBe("claiming");
      const [after] = await db
        .select({
          state: fullSchema.workspaces.promotionState,
          branch: fullSchema.workspaces.branchDelivery,
          published: fullSchema.workspaces.publishedAt,
        })
        .from(fullSchema.workspaces)
        .where(eq(fullSchema.workspaces.runId, orderC.runId));

      expect(after.state).toBe("failed");
      expect(after.published).toBeNull();
      const attempted = after.branch?.target?.remoteBranch;

      if (!attempted) throw new Error("No publication destination was reserved");
      expect(await remoteHead(repo.remote, attempted)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
