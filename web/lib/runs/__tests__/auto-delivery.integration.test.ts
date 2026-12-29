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

import * as fullSchema from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import { deliverRunIfAutoReady } from "@/lib/runs/auto-delivery";
import { promoteRun } from "@/lib/runs/promote";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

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
  it("auto-promotes when the EXECUTION policy is auto_on_ready even if delivery is manual", async () => {
    const runId = await seedReviewRun({
      executionPolicy: { preset: "unattended" },
      deliveryPolicySnapshot: manualDelivery,
    });
    const promote = mockPromote();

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

describe("ADR-255 P7 effect-time reauthorization and graph-lane isolation (IT-DAD-08 & IT-EDGE-DAD-02)", () => {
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

  it("IT-DAD-08: reauthorizes durable principal on allowed agent publication, blocks direct-agent auto-merge, keeps graph lane Flow-scoped, and respects live project restrictions", async () => {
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
  });

  it("IT-EDGE-DAD-02: halts automated publication cleanly when principal grant is revoked, promotion hold is active, or concurrent switch_to_manual races effect", async () => {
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

    // Restore member role for hold & race checks.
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
        reason: "manual_hold",
        heldAt: new Date().toISOString(),
        actor: "reviewer",
      },
    });
    const heldSpy = mockPromote();

    await deliverRunIfAutoReady(heldRunId, db, heldSpy);
    expect(heldSpy).not.toHaveBeenCalled();

    // 3. Concurrent switch_to_manual racing inside authorize() aborts before effect!
    const raceRunId = await seedAgentReviewRun({
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "on_success",
        trigger: "auto_on_ready",
        targetBranch: "main",
      },
    });
    let effectExecuted = false;
    const racingPromote = vi.fn(
      async (
        id: string,
        _opts: unknown,
        ctx: { authorize?: () => Promise<void> },
      ) => {
        // Simulate concurrent human clicking switch_to_manual right before authorize runs.
        await db
          .update(schema.runs)
          .set({
            deliveryPolicySnapshot: {
              strategy: "publish_branch",
              push: "on_success",
              trigger: "manual",
              targetBranch: "main",
            },
          })
          .where(eq(schema.runs.id, id));
        await ctx.authorize?.();
        effectExecuted = true;

        return {} as Awaited<ReturnType<typeof promoteRun>>;
      },
    );

    await deliverRunIfAutoReady(raceRunId, db, racingPromote as any);
    expect(effectExecuted).toBe(false);
  });
});
