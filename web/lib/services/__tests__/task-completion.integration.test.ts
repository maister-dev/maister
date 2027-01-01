import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { parseAgentDefinition } from "@/lib/agents/definition";
import { getProjectAgentWork } from "@/lib/agents/work-outcomes";
import { AGENT_TASK_CONTRACT_SHA256 } from "@/lib/run-results/agent-task-schema";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import * as fullSchema from "@/lib/db/schema";
import { getBoardData } from "@/lib/queries/board";
import { getRunDetail } from "@/lib/queries/run";
import { getTaskDetail } from "@/lib/queries/task-detail";
import { getDeskWorkTable, getWorkTable } from "@/lib/queries/work-table";
import {
  completeTask,
  completeTaskFromConfirmedMerge,
} from "@/lib/services/task-completion";
import { recordTaskTargetActivity } from "@/lib/social/activity";
import { updateTask } from "@/lib/services/tasks";
import {
  insertDirectPrimaryAgentRun,
  seedBoundPrimaryAgentRun,
  withTaskLaunchTransaction,
} from "@/test-support/primary-task-launch";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { expectWebApiContract } from "@/test-support/web-api-contract";
import {
  agentCompletionFixture,
  pinCompletionAgents,
  seedCompletedAgentAttempt,
} from "@/test-support/agent-completion";
import { insertAssignedTask } from "@/test-support/assigned-task";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof fullSchema>;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

type SeedOptions = {
  promotionMode?: "local_merge" | "pull_request";
  promotionState?: string;
  prState?: "open" | "merged" | "closed" | null;
  runStatus?: "Pending" | "Review" | "Done";
  startedAt?: Date;
};

async function seedTaskRun(opts: SeedOptions = {}): Promise<{
  projectId: string;
  taskId: string;
  runId: string;
}> {
  const projectId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const slug = `complete-${projectId.slice(0, 8)}`;
  const promotionMode = opts.promotionMode ?? "local_merge";

  await db.insert(schema.projects).values({
    id: projectId,
    slug,
    name: slug,
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
    taskKey: `CMP${projectId.slice(0, 5)}`.toUpperCase(),
  });
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "dev",
    source: "github.com/example/dev",
    version: "v1.0.0",
    installedPath: `/tmp/${slug}/flow`,
    manifest: {
      schemaVersion: 1,
      name: "Dev",
      nodes: [
        {
          id: "run",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ],
    },
    schemaVersion: 1,
  });
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Delivered task",
    prompt: "Finish it",
    flowId,
    status: "InFlight",
    revision: 4,
  });
  await db.insert(schema.runs).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    status: opts.runStatus ?? "Done",
    flowVersion: "v1.0.0",
    startedAt: opts.startedAt ?? new Date("2026-10-17T10:00:00Z"),
    deliveryPolicySnapshot: {
      strategy: promotionMode === "pull_request" ? "pull_request" : "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    },
  });
  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId,
    projectId,
    branch: `task-${taskId}`,
    worktreePath: `/tmp/${slug}/${runId}`,
    parentRepoPath: `/tmp/${slug}`,
    promotionMode,
    promotionState: opts.promotionState ?? "done",
    prState: opts.prState ?? null,
  });

  return { projectId, taskId, runId };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

describe("completeTask", () => {
  it("refuses an unstamped historical Flow after the first target change", async () => {
    const { taskId, projectId } = await seedTaskRun();
    await db.update(schema.tasks)
      .set({ flowId: null, targetRevision: 1, targetSource: "explicit" })
      .where(eq(schema.tasks.id, taskId));

    await expect(completeTask(taskId, projectId, {
      actor: { type: "system", id: null },
    }, db)).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "target_revision_changed" },
    });
  });

  it("completes a locally delivered task, records activity, and is idempotent", async () => {
    const seeded = await seedTaskRun();
    const first = await completeTask(
      seeded.taskId,
      seeded.projectId,
      { expectedRevision: 4, actor: { type: "system", id: null } },
      db,
    );

    expect(first).toMatchObject({
      status: "Done",
      revision: 5,
      runId: seeded.runId,
      alreadyDone: false,
    });

    const [task] = await db
      .select({ status: schema.tasks.status, revision: schema.tasks.revision })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, seeded.taskId));
    const activity = await db
      .select({ eventKind: schema.taskActivity.eventKind })
      .from(schema.taskActivity)
      .where(
        and(
          eq(schema.taskActivity.taskId, seeded.taskId),
          eq(schema.taskActivity.eventKind, "task_completed"),
        ),
      );

    expect(task).toEqual({ status: "Done", revision: 5 });
    expect(activity).toHaveLength(1);

    const retry = await completeTask(
      seeded.taskId,
      seeded.projectId,
      { expectedRevision: 4, actor: { type: "system", id: null } },
      db,
    );

    expect(retry).toMatchObject({
      status: "Done",
      revision: 5,
      alreadyDone: true,
    });
  });

  it("refuses a Done result that was not delivered", async () => {
    const seeded = await seedTaskRun({ promotionState: "none" });

    await expect(
      completeTask(
        seeded.taskId,
        seeded.projectId,
        { actor: { type: "system", id: null } },
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "delivery_not_done" },
    });
  });

  it("requires a pull request to be observed as merged", async () => {
    const seeded = await seedTaskRun({
      promotionMode: "pull_request",
      prState: "open",
    });

    await expect(
      completeTask(
        seeded.taskId,
        seeded.projectId,
        { actor: { type: "system", id: null } },
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "pull_request_not_merged" },
    });

    await db
      .update(schema.workspaces)
      .set({ prState: "merged" })
      .where(eq(schema.workspaces.runId, seeded.runId));

    await expect(
      completeTask(
        seeded.taskId,
        seeded.projectId,
        { actor: { type: "system", id: null } },
        db,
      ),
    ).resolves.toMatchObject({ status: "Done", alreadyDone: false });
  });

  it("refuses completion when a newer flow run is not Done", async () => {
    const seeded = await seedTaskRun();
    const newerRunId = randomUUID();

    await db.insert(schema.runs).values({
      id: newerRunId,
      taskId: seeded.taskId,
      projectId: seeded.projectId,
      flowId: (
        await db
          .select({ id: schema.flows.id })
          .from(schema.flows)
          .where(eq(schema.flows.projectId, seeded.projectId))
      )[0].id,
      status: "Pending",
      flowVersion: "v1.0.0",
      startedAt: new Date("2026-10-17T11:00:00Z"),
    });
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId: newerRunId,
      projectId: seeded.projectId,
      branch: `task-${seeded.taskId}-newer`,
      worktreePath: `/tmp/newer-${newerRunId}`,
      parentRepoPath: "/tmp/newer",
      promotionMode: "local_merge",
      promotionState: "none",
    });

    await expect(
      completeTask(
        seeded.taskId,
        seeded.projectId,
        { actor: { type: "system", id: null } },
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_not_done", runId: newerRunId },
    });
  });
});

// ADR-207: automatic completion after a confirmed PR merge. Decision branches
// are owned by the evaluator unit table; this suite owns persistence, dedup,
// inbox fan-out and the lock.
describe("completeTaskFromConfirmedMerge", () => {
  async function seedMerged(
    opts: { resolvesTask?: boolean } = {},
  ): Promise<{ projectId: string; taskId: string; runId: string }> {
    const seeded = await seedTaskRun({
      promotionMode: "pull_request",
      prState: "merged",
    });

    await db
      .update(schema.runs)
      .set({
        deliveryPolicySnapshot: {
          strategy: "pull_request",
          push: "on_success",
          trigger: "manual",
          targetBranch: "main",
          ...(opts.resolvesTask === undefined
            ? {}
            : { resolvesTask: opts.resolvesTask }),
        },
      })
      .where(eq(schema.runs.id, seeded.runId));
    await db
      .update(schema.workspaces)
      .set({ prNumber: 42, prUrl: "https://github.com/a/b/pull/42" })
      .where(eq(schema.workspaces.runId, seeded.runId));

    return seeded;
  }

  async function activityOf(taskId: string, kind: string) {
    return db
      .select({
        payload: schema.taskActivity.payload,
        actorType: schema.taskActivity.actorType,
      })
      .from(schema.taskActivity)
      .where(
        and(
          eq(schema.taskActivity.taskId, taskId),
          eq(schema.taskActivity.eventKind, kind),
        ),
      );
  }

  async function complete(seeded: { taskId: string; runId: string }) {
    return db.transaction((tx) =>
      completeTaskFromConfirmedMerge(seeded.taskId, seeded.runId, tx),
    );
  }

  it("C2: completes the task once with cause pr_merged; redelivery is a no-op", async () => {
    const seeded = await seedMerged();

    expect(await complete(seeded)).toEqual({
      kind: "apply",
      runId: seeded.runId,
    });
    expect(await complete(seeded)).toEqual({
      kind: "skip",
      reason: "already_done",
    });

    const [task] = await db
      .select({ status: schema.tasks.status, revision: schema.tasks.revision })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, seeded.taskId));

    expect(task).toEqual({ status: "Done", revision: 5 });
    expect(await activityOf(seeded.taskId, "task_completed")).toEqual([
      {
        actorType: "system",
        payload: { runId: seeded.runId, cause: "pr_merged", prNumber: 42 },
      },
    ]);
  });

  it("C3: a refusal is recorded once per (run, reason) and reaches subscribers' inbox", async () => {
    const seeded = await seedMerged({ resolvesTask: false });

    await db.insert(schema.taskSubscribers).values({
      taskId: seeded.taskId,
      subscriberType: "user",
      subscriberId: "watcher-1",
      reason: "manual",
    });

    expect(await complete(seeded)).toEqual({
      kind: "refuse",
      reason: "partial_resolution",
    });
    await complete(seeded);

    expect(
      await activityOf(seeded.taskId, "delivery_completion_not_applied"),
    ).toEqual([
      {
        actorType: "system",
        payload: { runId: seeded.runId, reason: "partial_resolution" },
      },
    ]);

    const inbox = await db
      .select({
        recipientId: schema.inboxItems.recipientId,
        eventKind: schema.inboxItems.eventKind,
      })
      .from(schema.inboxItems)
      .where(eq(schema.inboxItems.taskId, seeded.taskId));

    expect(inbox).toEqual([
      {
        recipientId: "watcher-1",
        eventKind: "delivery_completion_not_applied",
      },
    ]);

    const [task] = await db
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, seeded.taskId));

    expect(task.status).toBe("InFlight");
  });

  it("C3: a statement edit is refused while InFlight, so completion still applies", async () => {
    const seeded = await seedMerged();

    await expect(
      updateTask(seeded.taskId, seeded.projectId, { prompt: "changed" }, db),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    expect(await complete(seeded)).toEqual({
      kind: "apply",
      runId: seeded.runId,
    });
  });

  it("C4: completion and a concurrent relaunch serialize on the task lock — never Done with a newer attempt", async () => {
    for (const order of ["completion-first", "relaunch-first"] as const) {
      const seeded = await seedMerged();
      const flowId = (
        await db
          .select({ flowId: schema.runs.flowId })
          .from(schema.runs)
          .where(eq(schema.runs.id, seeded.runId))
      )[0].flowId;
      const newerRunId = randomUUID();
      // The launch claim's critical section (claimTaskLaunchIntent): lock the
      // task row, admit only Backlog/InFlight, insert the newer attempt.
      const relaunch = (holder: { release?: () => void }) =>
        testDatabase.db.transaction(async (tx) => {
          const [task] = await tx
            .select({ status: schema.tasks.status })
            .from(schema.tasks)
            .where(eq(schema.tasks.id, seeded.taskId))
            .for("update");

          if (task.status !== "Backlog" && task.status !== "InFlight") {
            return "refused";
          }
          await tx.insert(schema.runs).values({
            id: newerRunId,
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            flowId,
            status: "Pending",
            flowVersion: "v1.0.0",
            startedAt: new Date("2026-10-17T12:00:00Z"),
          });
          await new Promise<void>((resolve) => (holder.release = resolve));

          return "launched";
        });
      const holder: { release?: () => void } = {};
      let first: Promise<unknown>;
      let second: Promise<unknown>;

      if (order === "relaunch-first") {
        first = relaunch(holder);
        await until(() => holder.release !== undefined);
        second = complete(seeded);
      } else {
        first = db.transaction(async (tx) => {
          const decision = await completeTaskFromConfirmedMerge(
            seeded.taskId,
            seeded.runId,
            tx,
          );

          await new Promise<void>((resolve) => (holder.release = resolve));

          return decision;
        });
        await until(() => holder.release !== undefined);
        second = relaunch({});
      }

      await until(async () => (await lockWaiters()) > 0);
      holder.release!();
      const results = await Promise.all([first, second]);

      const [task] = await db
        .select({ status: schema.tasks.status })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, seeded.taskId));
      const newer = await db
        .select({ id: schema.runs.id })
        .from(schema.runs)
        .where(eq(schema.runs.id, newerRunId));

      if (order === "completion-first") {
        expect(results).toEqual([
          { kind: "apply", runId: seeded.runId },
          "refused",
        ]);
        expect(task.status).toBe("Done");
        expect(newer).toHaveLength(0);
      } else {
        expect(results).toEqual([
          "launched",
          { kind: "refuse", reason: "superseded_by_newer_attempt" },
        ]);
        expect(task.status).toBe("InFlight");
        expect(newer).toHaveLength(1);
      }
    }
  });
});

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition not reached");
}

// The loser is PARKED on the row lock, proving the two critical sections were
// really concurrent rather than sequential by accident.
async function lockWaiters(): Promise<number> {
  const result = await db.execute(sql`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE wait_event_type = 'Lock' AND datname = current_database()
  `);

  return (result.rows[0] as { n: number }).n;
}

describe("T10 — reviewed delivery & primary agent completion (DAD-02)", () => {
  it("IT-DAD-02 requires valid complete current agent_task result, reviewed delivery, and primary authority across completion, merge, reconciliation, promotable, and closing references", async () => {
    const { createHash } = await import("node:crypto");
    const {
      AGENT_TASK_CONTRACT_SHA256,
      buildAgentTaskContract,
    } = await import("@/lib/run-results/agent-task-schema");
    const { closingReferenceForRun } = await import(
      "@/lib/tasks/external-source/service"
    );
    const { listProjectPromotable } = await import(
      "@/lib/ext-activity/promotable"
    );
    const { reconcileMergedTaskCompletion } = await import(
      "@/lib/tasks/reconcile-merged-completion"
    );
    const { assertAgentTaskPromotionResultReady } = await import(
      "@/lib/runs/promote/queries"
    );
    const { testPlatformRunnerRow } = await import(
      "@/lib/__tests__/runner-fixtures"
    );

    const projectId = randomUUID();
    const slug = `dad02-${projectId.slice(0, 8)}`;
    const userId = randomUUID();
    const runnerId = randomUUID();
    const agentId = `team-${projectId.slice(0, 8)}:dev`;
    const linkId = randomUUID();
    const contract = buildAgentTaskContract();
    const baseCommit = "a".repeat(40);
    const defSha = "b".repeat(64);

    await db.insert(schema.projects).values({
      id: projectId,
      slug,
      name: slug,
      repoPath: `/tmp/${slug}`,
      repoUrl: "https://github.com/acme/repo.git",
      provider: "github",
      maisterYamlPath: `/tmp/${slug}/maister.yaml`,
      taskKey: `DAD${projectId.slice(0, 5)}`.toUpperCase(),
      mainBranch: "main",
    });
    await testDatabase.pool.query(
      `INSERT INTO "users" ("id", "email", "role", "account_status") VALUES ($1, $2, 'member', 'active')`,
      [userId, `${slug}@test.local`],
    );
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await testDatabase.pool.query(
      `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "kind", "mode", "triggers", "risk_tier", "source_path", "enabled")
       VALUES ($1, $2, 'v1.0.0', 'git', 'Developer', 'Task dev', 'worktree', 'code_delivery', 'session', '["manual"]'::jsonb, 'workspace_write', '/tmp/dev.md', true)`,
      [agentId, agentId.split(":")[0]],
    );
    await testDatabase.pool.query(
      `INSERT INTO "agent_project_links" ("id", "project_id", "agent_id", "enabled", "task_participation", "link_revision")
       VALUES ($1, $2, $3, true, 'manual', 1)`,
      [linkId, projectId, agentId],
    );

    const makeResultPayload = (outcome: "complete" | "partial" | "blocked") => ({
      schemaVersion: 1,
      outcome,
      summary: `Summary (${outcome})`,
      work: { summary: "Updated files", changedPaths: ["src/app.ts"] },
      verification: { reportedChecks: [] },
      limitations: outcome === "blocked" ? ["Waiting on schema decision"] : [],
      ...(outcome === "blocked"
        ? {
            outstandingIssues: [
              {
                severity: "blocker",
                summary: "Needs approval",
                nextAction: "Confirm API shape",
              },
            ],
          }
        : {}),
    });

    async function seedPrimaryAgentTask(opts: {
      number: number;
      runStatus: "Review" | "Done";
      promotionMode: "local_merge" | "pull_request";
      promotionState: string;
      prState: "open" | "merged" | null;
      deliveryPolicySnapshot: Record<string, unknown>;
      issueNumber?: number;
    }) {
      const taskId = randomUUID();
      const intentId = randomUUID();
      const runId = randomUUID();
      const digest = createHash("sha256").update(runId).digest("hex");

      await insertAssignedTask(testDatabase.db, {
        id: taskId,
        projectId,
        number: opts.number,
        title: `Agent task ${opts.number}`,
        prompt: "Deliver change",
        status: "InFlight",
        revision: 1,
        assignedAgentLinkId: linkId,
        targetRevision: 1,
        targetSource: "explicit",
        qualificationInputRevision: 1,
      });
      if (opts.issueNumber !== undefined) {
        await db.insert(schema.taskExternalSources).values({
          id: randomUUID(),
          projectId,
          taskId,
          sourceKind: "github",
          sourceInstance: "github.com",
          scopeKey: "acme/repo",
          externalId: String(opts.issueNumber),
          externalKey: `#${opts.issueNumber}`,
          externalUrl: `https://github.com/acme/repo/issues/${opts.issueNumber}`,
          origin: "manual",
          createdByActorType: "user",
        });
      }

      const witness = {
        version: 1,
        role: "primary",
        targetKind: "agent",
        flowId: null,
        attachmentId: linkId,
        targetRevision: 1,
        inputRevision: 1,
        attachmentDigest: digest,
        resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
        predecessorRunId: null,
      };
      const settingsSnapshot = {
        version: 2,
        kind: "agent",
        flowId: null,
        flowRefId: null,
        flowRevisionId: null,
        packageInstallId: "pkg-1",
        agentId,
        definitionSha256: defSha,
        workspace: "worktree",
        baseBranch: "main",
        baseCommit,
        targetBranch: "main",
        promotionMode: opts.promotionMode,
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
        deliveryPolicy: opts.deliveryPolicySnapshot,
      };
      const inputSnapshot = {
        version: 2,
        projectId,
        taskId,
        number: opts.number,
        title: `Agent task ${opts.number}`,
        prompt: "Deliver change",
        statementRevision: null,
        sourceVersion: null,
        target: "main",
        deliveryTarget: "main",
        clarifications: [],
      };
      const prepIdentity = {
        version: 2,
        kind: "agent",
        runId,
        taskAttemptNumber: 1,
        workspace: "worktree",
        branch: `maister/${runId}`,
        parentRepoPath: `/tmp/${slug}`,
        worktreePath: `/tmp/${slug}/${runId}`,
        runtimePath: `/tmp/${slug}/rt-${runId}`,
        resourceId: digest,
        incarnationId: randomUUID(),
        baseCommit,
        inputDigest: digest,
        settingsDigest: digest,
      };

      await withTaskLaunchTransaction(testDatabase.pool, async (client) => {
        await seedBoundPrimaryAgentRun(client, {
          intentId, userId, requestKey: `rk-${runId}`, taskRevision: 1, digest,
          inputSnapshot, settingsSnapshot, witness, preparationIdentity: prepIdentity,
          packageName: agentId.split(":")[0], contract, deliveryPolicySnapshot: opts.deliveryPolicySnapshot,
        });
        await client.query(
          `UPDATE "runs" SET "status" = $2, "review_entered_at" = now() WHERE "id" = $1`,
          [runId, opts.runStatus],
        );
      });

      await db.insert(schema.workspaces).values({
        id: randomUUID(),
        runId,
        projectId,
        branch: `maister/${runId}`,
        worktreePath: `/tmp/${slug}/${runId}`,
        parentRepoPath: `/tmp/${slug}`,
        targetBranch: "main",
        promotionMode: opts.promotionMode,
        promotionState: opts.promotionState,
        prState: opts.prState,
        prNumber: opts.promotionMode === "pull_request" ? opts.number : null,
        prUrl:
          opts.promotionMode === "pull_request"
            ? `https://github.com/acme/repo/pull/${opts.number}`
            : null,
      });

      return { taskId, runId };
    }

    async function insertResult(
      runId: string,
      revision: number,
      validity: "valid" | "invalid",
      outcome?: "complete" | "partial" | "blocked",
    ) {
      await testDatabase.pool.query(
        `INSERT INTO "run_results" (
           "id", "run_id", "revision", "validity", "schema_ref", "schema_sha256",
           "schema_version", "producer_kind", "producer_ref", "value", "value_bytes",
           "invalid_reason", "engine_version"
         ) VALUES (
           $1, $2, $3, $4, $5, $6, 1, 'agent_session', 'session:default', $7::jsonb, $8, $9, '3.18.0'
         )`,
        [
          randomUUID(),
          runId,
          revision,
          validity,
          contract.schemaRef,
          contract.sha256,
          validity === "valid"
            ? JSON.stringify(makeResultPayload(outcome ?? "complete"))
            : null,
          validity === "valid" ? 128 : 0,
          validity === "invalid" ? "schema_mismatch" : null,
        ],
      );
    }

    // 1. Primary agent run with valid `partial` result in Review:
    //    NOT promotable (both promotion guard and listProjectPromotable),
    //    NO closing reference, and NOT completable even if Done + merged.
    const partialTask = await seedPrimaryAgentTask({
      number: 901,
      runStatus: "Review",
      promotionMode: "pull_request",
      promotionState: "none",
      prState: null,
      deliveryPolicySnapshot: {
        strategy: "pull_request",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
      issueNumber: 101,
    });

    await insertResult(partialTask.runId, 1, "valid", "partial");

    await expect(
      db.transaction((tx) =>
        assertAgentTaskPromotionResultReady(tx, {
          id: partialTask.runId,
          resultContract: contract,
        }),
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "result_not_complete" },
    });

    const partialClosing = await closingReferenceForRun(
      db,
      { id: partialTask.runId, taskId: partialTask.taskId },
      { provider: "github", repoUrl: "https://github.com/acme/repo.git" },
    );

    expect(partialClosing).toBeNull();

    // 2. Primary agent run with valid rev 1 (`complete`) superseded by invalid rev 2:
    //    exact current revision governs — refused for promotion, closing ref, and completion.
    const supersededResultTask = await seedPrimaryAgentTask({
      number: 902,
      runStatus: "Review",
      promotionMode: "local_merge",
      promotionState: "none",
      prState: null,
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
      issueNumber: 102,
    });

    await insertResult(supersededResultTask.runId, 1, "valid", "complete");
    await insertResult(supersededResultTask.runId, 2, "invalid");

    await expect(
      db.transaction((tx) =>
        assertAgentTaskPromotionResultReady(tx, {
          id: supersededResultTask.runId,
          resultContract: contract,
        }),
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "result_invalid" },
    });

    // 3. Primary agent run with valid `complete` result in Review + concurrent auxiliary helper in Review:
    //    ONLY the primary run appears in `listProjectPromotable` and receives `Closes #103`.
    const readyTask = await seedPrimaryAgentTask({
      number: 903,
      runStatus: "Review",
      promotionMode: "pull_request",
      promotionState: "none",
      prState: null,
      deliveryPolicySnapshot: {
        strategy: "pull_request",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
      issueNumber: 103,
    });

    await insertResult(readyTask.runId, 1, "valid", "complete");

    const helperRunId = randomUUID();

    await testDatabase.pool.query(
      `INSERT INTO "runs" (
         "id", "run_kind", "agent_kind", "project_id", "task_id", "agent_id", "source_agent_id",
         "status", "flow_version", "flow_revision", "agent_workspace",
         "execution_role", "execution_policy", "delivery_policy_snapshot",
         "launched_at", "activity_sort_at", "activity_timestamp_provenance", "review_entered_at"
       ) VALUES (
         $1, 'agent', 'code_delivery', $2, $3, $4, $4,
         'Review', 'agent', 'manual', 'worktree',
         'auxiliary', '{"preset":"supervised"}'::jsonb,
         '{"strategy":"pull_request","push":"never","trigger":"manual","targetBranch":"main"}'::jsonb,
         now() + interval '1 minute', now() + interval '1 minute', 'launch', now()
       )`,
      [helperRunId, projectId, readyTask.taskId, agentId],
    );
    await db.insert(schema.workspaces).values({
      id: randomUUID(),
      runId: helperRunId,
      projectId,
      branch: `maister/${helperRunId}`,
      worktreePath: `/tmp/${slug}/${helperRunId}`,
      parentRepoPath: `/tmp/${slug}`,
      targetBranch: "main",
      promotionMode: "pull_request",
      promotionState: "done",
      prState: "merged",
      prNumber: 999,
      prUrl: "https://github.com/acme/repo/pull/999",
    });

    const promotable = await listProjectPromotable(projectId, {
      db: db,
    });
    const promotableIds = promotable.map((item) => item.runId);

    expect(promotableIds).toContain(readyTask.runId);
    expect(promotableIds).not.toContain(partialTask.runId);
    expect(promotableIds).not.toContain(supersededResultTask.runId);
    expect(promotableIds).not.toContain(helperRunId);

    // Primary receives closing ref; auxiliary helper NEVER receives closing ref (even with legacy default-true snapshot).
    expect(
      await closingReferenceForRun(
        db,
        { id: readyTask.runId, taskId: readyTask.taskId },
        { provider: "github", repoUrl: "https://github.com/acme/repo.git" },
      ),
    ).toBe("Closes acme/repo#103");
    expect(
      await closingReferenceForRun(
        db,
        { id: helperRunId, taskId: readyTask.taskId },
        { provider: "github", repoUrl: "https://github.com/acme/repo.git" },
      ),
    ).toBeNull();

    // Setting resolvesTask: false suppresses the closing reference on the primary run.
    await db
      .update(schema.runs)
      .set({
        deliveryPolicySnapshot: {
          strategy: "pull_request",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
          resolvesTask: false,
        },
      })
      .where(eq(schema.runs.id, readyTask.runId));
    expect(
      await closingReferenceForRun(
        db,
        { id: readyTask.runId, taskId: readyTask.taskId },
        { provider: "github", repoUrl: "https://github.com/acme/repo.git" },
      ),
    ).toBeNull();

    // Auxiliary helper Done + merged PR NEVER completes the task.
    await db
      .update(schema.runs)
      .set({ status: "Done" })
      .where(eq(schema.runs.id, helperRunId));
    expect(
      await db.transaction((tx) =>
        completeTaskFromConfirmedMerge(readyTask.taskId, helperRunId, tx),
      ),
    ).toEqual({ kind: "skip", reason: "not_flow" });

    // A manual override from merge to PR cannot release an unmerged delivery.
    const openPr = await seedPrimaryAgentTask({
      number: 910,
      runStatus: "Done",
      promotionMode: "pull_request",
      promotionState: "done",
      prState: "open",
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
    });
    await insertResult(openPr.runId, 1, "valid", "complete");
    await expect(completeTask(
      openPr.taskId,
      projectId,
      { expectedRevision: 1, actor: { type: "user", id: userId } },
      db,
    )).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await db.insert(schema.projectMembers).values({ projectId, userId, role: "member" });
    await expect(completeTask(
      openPr.taskId,
      projectId,
      { expectedRevision: 1, actor: { type: "user", id: userId } },
      db,
    )).rejects.toMatchObject({ details: { reason: "pull_request_not_merged" } });

    // 4. Primary agent run promoted via local_merge completes via `completeTask` once;
    //    PR-merged primary agent run completes via `reconcileMergedTaskCompletion` once.
    const localDoneTask = await seedPrimaryAgentTask({
      number: 904,
      runStatus: "Done",
      promotionMode: "local_merge",
      promotionState: "done",
      prState: null,
      deliveryPolicySnapshot: {
        strategy: "pull_request",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
    });

    await insertResult(localDoneTask.runId, 1, "valid", "complete");

    const completedLocal = await completeTask(
      localDoneTask.taskId,
      projectId,
      { expectedRevision: 1, actor: { type: "user", id: userId } },
      db,
    );

    expect(completedLocal).toMatchObject({
      status: "Done",
      runId: localDoneTask.runId,
      alreadyDone: false,
    });

    const prMergedTask = await seedPrimaryAgentTask({
      number: 905,
      runStatus: "Done",
      promotionMode: "pull_request",
      promotionState: "done",
      prState: "merged",
      deliveryPolicySnapshot: {
        strategy: "pull_request",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
    });

    await insertResult(prMergedTask.runId, 1, "valid", "complete");

    const reconciled = await reconcileMergedTaskCompletion({ apply: true }, db);

    expect(
      reconciled.tasks.find((t) => t.taskId === prMergedTask.taskId),
    ).toMatchObject({
      taskId: prMergedTask.taskId,
      runId: prMergedTask.runId,
      decision: "apply",
    });

    const [prTaskAfter] = await db
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, prMergedTask.taskId));

    expect(prTaskAfter.status).toBe("Done");

    // 5. Partial result marked Done + merged PR is REFUSED by `completeTaskFromConfirmedMerge`
    //    and leaves the task InFlight.
    await db
      .update(schema.runs)
      .set({ status: "Done" })
      .where(eq(schema.runs.id, partialTask.runId));
    await db
      .update(schema.workspaces)
      .set({ promotionState: "done", prState: "merged" })
      .where(eq(schema.workspaces.runId, partialTask.runId));

    expect(
      await db.transaction((tx) =>
        completeTaskFromConfirmedMerge(
          partialTask.taskId,
          partialTask.runId,
          tx,
        ),
      ),
    ).toEqual({ kind: "refuse", reason: "result_not_complete" });

    const [partialTaskAfter] = await db
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, partialTask.taskId));

    expect(partialTaskAfter.status).toBe("InFlight");
  }, 60_000);
});

describe("T38 — non-code report obligation & exact-revision human acceptance (DAD-09 & EDGE-DAD-03)", () => {
  let completion: ReturnType<typeof agentCompletionFixture>;

  beforeAll(() => {
    completion = agentCompletionFixture(testDatabase);
  });

  it("IT-AWH-03 keeps accepted evidence on the exact primary after return, reassignment and helper work", async () => {
    const {
      projectId,
      userId: memberId,
      worktreeAgentId,
      agentId: reportAgentId,
      worktreeLinkId,
      agentLinkId: reportLinkId,
      taskId,
      primary,
      runId,
      resultSha256,
    } = await seedCompletedAgentAttempt(testDatabase);
    const request = {
      taskId,
      projectId,
      agentId: reportAgentId,
      userId: memberId,
    };
    const history = await getProjectAgentWork(testDatabase.db, request);

    expectWebApiContract("ProjectAgentWorkDetail", history);
    expect(history).toMatchObject({
      currentAgentId: reportAgentId,
      humanAssigneeId: null,
      task: { latestPrimaryRunId: runId, resolvingRunId: runId },
      attempts: {
        items: [
          {
            runId,
            primaryAttemptNumber: 1,
            delivery: "report",
            resultRevision: 1,
            resultValidity: "valid",
            corrections: [],
            role: "primary",
            evidence: expect.arrayContaining([
              expect.objectContaining({ kind: "result", revision: "1" }),
            ]),
          },
        ],
      },
      closures: {
        items: [
          {
            current: true,
            cause: "non_code_acceptance",
            runId,
            actor: { type: "user", id: memberId },
            acceptance: {
              actorUserId: memberId,
              targetRevision: 1,
              resultRevision: 1,
              resultSha256,
            },
          },
        ],
      },
    });

    await db
      .update(fullSchema.tasks)
      .set({ status: "InFlight", revision: 3 })
      .where(eq(fullSchema.tasks.id, taskId));
    let correctionIntentId: string | undefined;
    const successorRunId = await completion.insertDirectPrimaryAgentRun({
      ...primary,
      correction: {
        predecessorRunId: runId,
        resultSha256,
        inspectQueued: async (intentId) => {
          correctionIntentId = intentId;
          const queued = await getProjectAgentWork(testDatabase.db, request);

          expect(queued).toMatchObject({
            task: { latestPrimaryRunId: runId, resolvingRunId: null },
            attempts: {
              items: [
                {
                  runId,
                  primaryAttemptNumber: 1,
                  outcomes: expect.arrayContaining([
                    "accepted",
                    "returned",
                    "reopened",
                  ]),
                  corrections: [
                    {
                      intentId,
                      successorRunId: null,
                      reopenedCompletedTask: true,
                    },
                  ],
                },
              ],
            },
            closures: { items: [{ runId, current: false }] },
          });
        },
      },
    });

    await testDatabase.db.transaction(async (tx) => {
      await tx
        .update(fullSchema.tasks)
        .set({
          assignedAgentLinkId: worktreeLinkId,
          targetRevision: 2,
          revision: 4,
        })
        .where(eq(fullSchema.tasks.id, taskId));
      await recordTaskTargetActivity(tx, {
        taskId,
        projectId,
        actor: { type: "user", id: memberId },
        payload: {
          previousTarget: { kind: "agent", attachmentId: reportLinkId },
          nextTarget: { kind: "agent", attachmentId: worktreeLinkId },
          previousTargetRevision: 1,
          nextTargetRevision: 2,
        },
      });
    });

    const helperId = randomUUID();
    const hiddenId = randomUUID();
    const otherProject = await completion.seedAgentCompletionProject();
    await testDatabase.db.insert(fullSchema.projectMembers).values({
      projectId: otherProject.projectId,
      userId: memberId,
      role: "member",
    });
    await testDatabase.db.insert(fullSchema.runs).values(
      [helperId, hiddenId].map((id) => ({
        id,
        projectId,
        taskId,
        runKind: "agent" as const,
        sourceAgentId: reportAgentId,
        agentId: reportAgentId,
        agentLinkId: reportLinkId,
        flowVersion: "agent",
        executionRole: "auxiliary" as const,
        status: "Done" as const,
        activitySortAt: sql`statement_timestamp()`,
        launchedAt: sql`statement_timestamp()`,
        activityTimestampProvenance: "launch" as const,
        knowledgeAccess:
          id === hiddenId
            ? {
                schemaVersion: 1 as const,
                state: "complete" as const,
                generation: 1,
                restrictions: [
                  {
                    kind: "project_context" as const,
                    projectId: otherProject.projectId,
                  },
                ],
              }
            : null,
      })),
    );
    const artifactId = randomUUID();

    await testDatabase.db.insert(fullSchema.artifactInstances).values({
      id: artifactId,
      runId: hiddenId,
      kind: "test_report",
      producer: "runner",
      locator: { kind: "inline", text: "private report" },
      validity: "current",
    });
    expect(
      JSON.stringify(await getProjectAgentWork(testDatabase.db, request)),
    ).toContain(artifactId);
    await testDatabase.db
      .delete(fullSchema.projectMembers)
      .where(
        and(
          eq(fullSchema.projectMembers.projectId, otherProject.projectId),
          eq(fullSchema.projectMembers.userId, memberId),
        ),
      );
    await testDatabase.db.insert(fullSchema.taskActivity).values({
      taskId,
      projectId,
      eventKind: "task_completed",
      actorType: "system",
      payload: { runId: helperId, cause: "pr_merged" },
    });
    const reassigned = await getProjectAgentWork(testDatabase.db, request);

    vi.stubEnv("AUTH_SECRET", "project-agent-work-history-test");
    try {
      const first = await getProjectAgentWork(testDatabase.db, {
        ...request,
        limit: 1,
      });
      const assignmentCursor = first.assignments.nextCursor;

      if (!assignmentCursor) throw new Error("Missing assignment cursor");
      const next = await getProjectAgentWork(testDatabase.db, {
        ...request,
        limit: 1,
        assignmentCursor,
      });

      expect(next.assignments).toMatchObject({
        items: [
          { previousAgentId: reportAgentId, nextAgentId: worktreeAgentId },
        ],
        nextCursor: null,
      });
      expect(next.closures).toEqual(first.closures);
      expect(next.attempts.items).toEqual(first.attempts.items);
    } finally {
      vi.unstubAllEnvs();
    }

    expectWebApiContract("ProjectAgentWorkDetail", reassigned);
    expect(reassigned).toMatchObject({
      task: { resolvingRunId: null, latestPrimaryRunId: successorRunId },
      currentAgentId: worktreeAgentId,
      humanAssigneeId: null,
      assignments: {
        items: [
          { nextAgentId: reportAgentId, nextTargetRevision: 1 },
          {
            previousAgentId: reportAgentId,
            nextAgentId: worktreeAgentId,
            nextTargetRevision: 2,
          },
        ],
      },
      attempts: {
        items: [
          {
            runId,
            corrections: [
              {
                intentId: correctionIntentId,
                successorRunId,
                reopenedCompletedTask: true,
              },
            ],
          },
          { runId: successorRunId, primaryAttemptNumber: 2 },
          {
            runId: helperId,
            role: "helper",
            primaryAttemptNumber: null,
            canDiscuss: false,
          },
        ],
      },
      closures: { items: [{ ...history.closures.items[0], current: false }] },
    });
    expect(JSON.stringify(reassigned)).not.toContain(artifactId);
    expect(JSON.stringify(reassigned)).not.toContain(hiddenId);
  }, 60_000);

  it.each(["local_merge", "pull_request"] as const)(
    "IT-AWH-03 binds %s closure to the original actor through PR reopening",
    async (promotionMode) => {
      const {
        projectId,
        slug,
        memberId,
        runnerId,
        worktreeAgentId,
        worktreeLinkId,
        contract,
      } = await completion.seedAgentCompletionProject();
      const taskId = randomUUID();
      await pinCompletionAgents(testDatabase, projectId);
      const isPr = promotionMode === "pull_request";

      await insertAssignedTask(testDatabase.db, {
        id: taskId,
        projectId,
        number: 1,
        title: "Code",
        prompt: "Ship",
        status: "InFlight",
        revision: 1,
        assignedAgentLinkId: worktreeLinkId,
        targetRevision: 1,
        targetSource: "explicit",
      });
      const runId = await completion.insertDirectPrimaryAgentRun({
        projectId,
        slug,
        taskId,
        taskNumber: 1,
        targetRevision: 1,
        linkId: worktreeLinkId,
        agentId: worktreeAgentId,
        runnerId,
        userId: memberId,
        workspace: "worktree",
        deliveryPolicySnapshot: {
          strategy: isPr ? "pull_request" : "merge",
          push: "never",
          trigger: "manual",
          targetBranch: "main",
          deliveryObligation: "code_delivery",
          resolvesTask: true,
        },
        contract,
        contractSha256: AGENT_TASK_CONTRACT_SHA256,
      });

      await completion.insertAgentRunResultRow({
        runId,
        revision: 1,
        contract,
        schemaSha256: AGENT_TASK_CONTRACT_SHA256,
        producerRef: worktreeAgentId,
        value: {
          schemaVersion: 1,
          outcome: "complete",
          summary: "Shipped",
          work: { summary: "Done", changedPaths: ["test.ts"] },
          verification: { reportedChecks: [] },
          limitations: [],
        },
      });
      await testDatabase.db.insert(fullSchema.workspaces).values({
        id: randomUUID(),
        projectId,
        runId,
        branch: "maister/feature",
        promotionState: "done",
        worktreePath: `/tmp/${slug}/${runId}`,
        parentRepoPath: `/tmp/${slug}`,
        promotionMode,
        prState: isPr ? "merged" : null,
        prNumber: isPr ? 42 : null,
        prMergeCommitSha: isPr ? "e".repeat(40) : null,
        removedAt: new Date(),
        removalKind: "retention_gc",
      });
      const actor = { type: "user", id: memberId } as const;

      if (isPr) {
        const outcome = await db.transaction((tx) =>
          completeTaskFromConfirmedMerge(taskId, runId, tx),
        );

        expect(outcome).toMatchObject({ kind: "apply", runId });
      } else {
        await completeTask(
          taskId,
          projectId,
          { expectedRevision: 1, actor },
          db,
        );
      }
      const request = {
        projectId,
        agentId: worktreeAgentId,
        userId: memberId,
        taskId,
      };
      // A malformed task completion naming a helper cannot supersede the witnessed closure.
      const helper = randomUUID();
      await testDatabase.db.insert(fullSchema.runs).values({
        id: helper,
        projectId,
        taskId,
        runKind: "agent",
        sourceAgentId: worktreeAgentId,
        agentId: worktreeAgentId,
        agentLinkId: worktreeLinkId,
        flowVersion: "agent",
        executionRole: "auxiliary",
        status: "Abandoned",
        activitySortAt: sql`statement_timestamp()`,
        launchedAt: sql`statement_timestamp()`,
        activityTimestampProvenance: "launch",
      });
      await testDatabase.db.insert(fullSchema.taskActivity).values({
        taskId,
        projectId,
        eventKind: "task_completed",
        actorType: "system",
        payload: { runId: helper, cause: "pr_merged" },
      });
      const closed = await getProjectAgentWork(testDatabase.db, request);

      expectWebApiContract("ProjectAgentWorkDetail", closed);
      expect(closed).toMatchObject({
        attempts: {
          items: [
            {
              runId,
              branch: "maister/feature",
              delivery: "merged",
              outcomes: ["completed"],
              canDiscuss: true,
              evidence: expect.arrayContaining([
                expect.objectContaining({ kind: "delivery" }),
              ]),
            },
            { runId: helper, role: "helper", outcomes: ["interrupted"] },
          ],
        },
        task: { resolvingRunId: runId },
        closures: {
          items: [
            {
              current: true,
              runId,
              cause: isPr ? "pr_merged" : "completion",
              actor: isPr ? { type: "system", id: null } : actor,
              acceptance: null,
            },
          ],
        },
      });
      if (!isPr) return;
      await testDatabase.db.insert(fullSchema.domainEvents).values({
        kind: "run.review_opened",
        projectId,
        taskId,
        runId,
        actorType: "system",
        actorId: null,
        occurredAt: sql`clock_timestamp()`,
        payload: { runId, taskId, cause: "pr_reopened" },
      });
      const reopened = await getProjectAgentWork(testDatabase.db, request);

      expect(reopened).toMatchObject({
        attempts: {
          items: [
            { runId, outcomes: expect.arrayContaining(["reopened"]) },
            { runId: helper },
          ],
        },
        task: { resolvingRunId: null },
        closures: { items: [{ ...closed.closures.items[0], current: false }] },
      });
    },
    60_000,
  );

  it("IT-DAD-09: allows non-writing code_delivery sessions, prevents obligation downgrade, and completes non-code report only on exact human acceptance audited in task_activity", async () => {
    const { createHash } = await import("node:crypto");
    const { classifyAgentDefinitionForTaskAssignment } = await import(
      "@/lib/tasks/execution-target"
    );
    const { resolveAssignedTaskLaunchSelection } = await import(
      "@/lib/tasks/launch-target-assignment"
    );

    // 1. Non-writing code_delivery sessions (repo_read & none) are structurally eligible.
    for (const workspace of ["repo_read", "none"]) {
      const definition = parseAgentDefinition("spec-designer", `---
name: Spec Designer
description: Writes bounded specifications
kind: code_delivery
workspace: ${workspace}
mode: session
triggers: [manual]
risk_tier: read_only
---
Produce a bounded spec.`);

      expect(classifyAgentDefinitionForTaskAssignment(definition)).toEqual([]);
    }

    const {
      projectId, slug, memberId, runnerId, worktreeAgentId, reportAgentId,
      worktreeLinkId, reportLinkId, contract,
    } = await completion.seedAgentCompletionProject();

    // 2. A one-shot workspace override CANNOT downgrade a worktree agent's Git obligation.
    const codeTaskId = randomUUID();

    await insertAssignedTask(testDatabase.db, {
      id: codeTaskId,
      projectId,
      number: 1,
      title: "Code task",
      prompt: "Ship patch",
      status: "Backlog",
      revision: 1,
      assignedAgentLinkId: worktreeLinkId,
      targetRevision: 1,
      targetSource: "explicit",
      qualificationInputRevision: 1,
    });
    const [codeTaskRow] = await db
      .select()
      .from(fullSchema.tasks)
      .where(eq(fullSchema.tasks.id, codeTaskId));

    await expect(
      resolveAssignedTaskLaunchSelection(
        db,
        codeTaskRow,
        { workspace: "repo_read" },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "cannot_downgrade_delivery_obligation" },
    });

    // 3. A frozen code_delivery Run (even without promotion) CANNOT be accepted via nonCodeAcceptance.
    const codeRunId = randomUUID();
    const codeValue = {
      schemaVersion: 1,
      outcome: "complete",
      summary: "No files changed",
      work: { summary: "Empty diff", changedPaths: [] },
      verification: { reportedChecks: [] },
      limitations: [],
    };
    const codeDigest = computeRetainedResultDigest({
      runId: codeRunId,
      revision: 1,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      value: codeValue,
    });

    await testDatabase.pool.query(
      `UPDATE "tasks" SET "status" = 'InFlight' WHERE "id" = $1`,
      [codeTaskId],
    );
    await insertDirectPrimaryAgentRun(testDatabase.pool, {
      status: "Done",
      projectId,
      slug,
      taskId: codeTaskId,
      taskNumber: 1,
      targetRevision: 1,
      linkId: worktreeLinkId,
      agentId: worktreeAgentId,
      runnerId,
      userId: memberId,
      workspace: "worktree",
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        deliveryObligation: "code_delivery",
      },
      contract,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
      runId: codeRunId,
    });
    await completion.insertAgentRunResultRow({
      runId: codeRunId,
      revision: 1,
      contract,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      producerRef: worktreeAgentId,
      value: codeValue,
    });

    await expect(
      completeTask(
        codeTaskId,
        projectId,
        {
          expectedRevision: 1,
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId: codeRunId,
            targetRevision: 1,
            resultRevision: 1,
            resultSha256: codeDigest,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "code_delivery_required" },
    });

    // 4. Non-code report Run (agentWorkspace='repo_read', zero workspace row, frozen deliveryObligation='non_code_report'):
    const reportTaskId = randomUUID();
    const reportRunId = randomUUID();
    const artifactId = `report-artifact-${reportRunId}`;
    const reportValue = {
      schemaVersion: 1,
      outcome: "complete",
      summary: "Architecture specification complete",
      work: { summary: "Documented API and migration plan", changedPaths: [] },
      verification: { reportedChecks: [] },
      limitations: [],
    };
    const reportDigest = computeRetainedResultDigest({
      runId: reportRunId,
      revision: 1,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      value: reportValue,
    });
    const artifactSha = createHash("sha256").update("# Spec v1").digest("hex");

    await insertAssignedTask(testDatabase.db, {
      id: reportTaskId,
      projectId,
      number: 2,
      title: "Design spec",
      prompt: "Write spec",
      status: "InFlight",
      revision: 3,
      assignedAgentLinkId: reportLinkId,
      targetRevision: 2,
      targetSource: "explicit",
      qualificationInputRevision: 1,
    });
    await insertDirectPrimaryAgentRun(testDatabase.pool, {
      status: "Done",
      projectId,
      slug,
      taskId: reportTaskId,
      taskNumber: 2,
      targetRevision: 2,
      linkId: reportLinkId,
      agentId: reportAgentId,
      runnerId,
      userId: memberId,
      workspace: "repo_read",
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        deliveryObligation: "non_code_report",
      },
      contract,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
      runId: reportRunId,
    });
    await completion.insertAgentRunResultRow({
      runId: reportRunId,
      revision: 1,
      contract,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      producerRef: reportAgentId,
      value: reportValue,
    });
    await db.insert(schema.artifactInstances).values({
      id: artifactId,
      runId: reportRunId,
      artifactDefId: "spec-report",
      kind: "report",
      producer: "agent",
      locator: { kind: "inline", text: "# Spec v1", sha256: artifactSha },
      requiredFor: [],
      validity: "current",
    });

    // Without explicit nonCodeAcceptance -> refused.
    await expect(
      completeTask(
        reportTaskId,
        projectId,
        { expectedRevision: 3, actor: { type: "user", id: memberId } },
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "non_code_acceptance_required" },
    });

    // System / non-human actor -> refused (no automatic acceptance).
    await expect(
      completeTask(
        reportTaskId,
        projectId,
        {
          expectedRevision: 3,
          actor: { type: "system", id: null },
          nonCodeAcceptance: {
            runId: reportRunId,
            targetRevision: 2,
            resultRevision: 1,
            resultSha256: reportDigest,
            artifactVersion: `${artifactId}:${artifactSha}`,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "human_acceptance_required" },
    });

    // Non-session external call (sessionConfirmed: false) -> refused.
    await expect(
      completeTask(
        reportTaskId,
        projectId,
        {
          expectedRevision: 3,
          actor: { type: "user", id: memberId },
          sessionConfirmed: false,
          nonCodeAcceptance: {
            runId: reportRunId,
            targetRevision: 2,
            resultRevision: 1,
            resultSha256: reportDigest,
            artifactVersion: `${artifactId}:${artifactSha}`,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "non_code_acceptance_requires_session" },
    });

    const reader = { id: memberId, role: "member" } as const;
    const workReport = async () => (await getWorkTable(reader)).rows.find((row) => row.runId === reportRunId);
    const checkReportState = async (state: "review" | "accepted" | "report") => {
      const task = await getTaskDetail(slug, 2, memberId);
      const run = await getRunDetail(reportRunId);

      expect(task?.runs[0]?.delivery).toEqual({ strategy: null, artifact: { kind: "report", state } });
      expect(run?.reportDeliveryState).toBe(state);
    };
    const reviewRuns = async () => (await getDeskWorkTable(reader, "Review")).rows.map((row) => row.runId);

    expect(await workReport()).toMatchObject({ stage: "Review", promotedKind: null, runStatus: "Done" });
    expect(await reviewRuns()).toContain(reportRunId);
    await checkReportState("review");
    expect((await getBoardData(projectId)).columns.InDelivery.flight.find((card) => card.runId === reportRunId))
      .toMatchObject({ workStage: "Review", workStagePromotedKind: null });

    // Exact session human acceptance succeeds & writes full atomic audit in task_activity.
    const accepted = await completeTask(
      reportTaskId,
      projectId,
      {
        expectedRevision: 3,
        actor: { type: "user", id: memberId },
        nonCodeAcceptance: {
          runId: reportRunId,
          targetRevision: 2,
          resultRevision: 1,
          resultSha256: reportDigest,
          artifactVersion: `${artifactId}:${artifactSha}`,
        },
      },
      db,
    );

    expect(accepted).toMatchObject({
      status: "Done",
      revision: 4,
      runId: reportRunId,
      alreadyDone: false,
    });
    expect(await workReport()).toMatchObject({ stage: "Promoted", promotedKind: "result" });
    expect(await reviewRuns()).not.toContain(reportRunId);
    await checkReportState("accepted");

    const [auditRow] = await db
      .select({
        actorType: schema.taskActivity.actorType,
        actorId: schema.taskActivity.actorId,
        payload: schema.taskActivity.payload,
      })
      .from(schema.taskActivity)
      .where(
        and(
          eq(schema.taskActivity.taskId, reportTaskId),
          eq(schema.taskActivity.eventKind, "task_completed"),
        ),
      );

    expect(auditRow).toMatchObject({
      actorType: "user",
      actorId: memberId,
      payload: {
        runId: reportRunId,
        cause: "non_code_acceptance",
        decision: "accepted",
        actorUserId: memberId,
        targetRevision: 2,
        resultRevision: 1,
        resultSha256: reportDigest,
        artifactVersion: `${artifactId}:${artifactSha}`,
      },
    });
    expect(typeof (auditRow.payload as Record<string, unknown>).acceptedAt).toBe(
      "string",
    );
    // A decision about revision 1 must not follow a later retained result.
    await completion.insertAgentRunResultRow({
      runId: reportRunId, revision: 2, contract, schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      producerRef: reportAgentId, value: { ...reportValue, summary: "Revised specification" },
    });
    await checkReportState("report");
  }, 60_000);

  it("IT-EDGE-DAD-03: rejects changed result/target/run/artifact, invalid/partial/blocked outcome, and viewer/revoked evidence access with zero task closure", async () => {
    const {
      AGENT_TASK_CONTRACT_SHA256,
      buildAgentTaskContract,
    } = await import("@/lib/run-results/agent-task-schema");
    const { computeRetainedResultDigest } = await import(
      "@/lib/run-results/retained-result-digest"
    );

    const projectId = randomUUID();
    const slug = `edgedad03-${projectId.slice(0, 8)}`;
    const memberId = randomUUID();
    const viewerId = randomUUID();
    const runnerId = randomUUID();
    const agentId = `team-${projectId.slice(0, 8)}:designer`;
    const linkId = randomUUID();
    const contract = buildAgentTaskContract();
    const { testPlatformRunnerRow } = await import(
      "@/lib/__tests__/runner-fixtures"
    );

    await db.insert(schema.projects).values({
      id: projectId,
      slug,
      name: slug,
      repoPath: `/tmp/${slug}`,
      maisterYamlPath: `/tmp/${slug}/maister.yaml`,
      taskKey: `EDG${projectId.slice(0, 5)}`.toUpperCase(),
      mainBranch: "main",
    });
    await testDatabase.pool.query(
      `INSERT INTO "users" ("id", "email", "role", "account_status") VALUES
         ($1, $2, 'member', 'active'),
         ($3, $4, 'viewer', 'active')`,
      [
        memberId,
        `${slug}-m@test.local`,
        viewerId,
        `${slug}-v@test.local`,
      ],
    );
    await db.insert(schema.projectMembers).values([
      { projectId, userId: memberId, role: "member" },
      { projectId, userId: viewerId, role: "viewer" },
    ]);
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await testDatabase.pool.query(
      `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "kind", "mode", "triggers", "risk_tier", "source_path", "enabled")
       VALUES ($1, $2, 'v1.0.0', 'git', 'Designer', 'Spec report', 'none', 'code_delivery', 'session', '["manual"]'::jsonb, 'read_only', '/tmp/designer.md', true)`,
      [agentId, `team-${projectId.slice(0, 8)}`],
    );
    await testDatabase.pool.query(
      `INSERT INTO "agent_project_links" ("id", "project_id", "agent_id", "enabled", "task_participation", "link_revision")
       VALUES ($1, $2, $3, true, 'manual', 1)`,
      [linkId, projectId, agentId],
    );

    const taskId = randomUUID();
    const runId = randomUUID();
    const artifactId = `art-${runId}`;
    const v1Value = {
      schemaVersion: 1,
      outcome: "complete",
      summary: "Report v1",
      work: { summary: "v1", changedPaths: [] },
      verification: { reportedChecks: [] },
      limitations: [],
    };
    const v1Digest = computeRetainedResultDigest({
      runId,
      revision: 1,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      value: v1Value,
    });

    await insertAssignedTask(testDatabase.db, {
      id: taskId,
      projectId,
      number: 1,
      title: "Spec",
      prompt: "Write spec",
      status: "InFlight",
      revision: 1,
      assignedAgentLinkId: linkId,
      targetRevision: 5,
      targetSource: "explicit",
      qualificationInputRevision: 1,
    });
    await insertDirectPrimaryAgentRun(testDatabase.pool, {
      status: "Done",
      projectId,
      slug,
      taskId,
      taskNumber: 1,
      targetRevision: 5,
      linkId,
      agentId,
      runnerId,
      userId: memberId,
      workspace: "none",
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        deliveryObligation: "non_code_report",
      },
      contract,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
      runId,
    });
    await completion.insertAgentRunResultRow({
      runId,
      revision: 1,
      contract,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      producerRef: agentId,
      value: v1Value,
    });
    await db.insert(schema.artifactInstances).values({
      id: artifactId,
      runId,
      artifactDefId: "report",
      kind: "report",
      producer: "agent",
      locator: { kind: "inline", text: "v1" },
      requiredFor: [],
      validity: "stale",
    });

    // 1. Viewer lacks editTask + readRepoFiles -> UNAUTHORIZED.
    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: viewerId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 5,
            resultRevision: 1,
            resultSha256: v1Digest,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // 2. Stale targetRevision -> CONFLICT (evidence_changed).
    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 4,
            resultRevision: 1,
            resultSha256: v1Digest,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "evidence_changed" },
    });

    // 3. Wrong resultSha256 -> CONFLICT (evidence_changed).
    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 5,
            resultRevision: 1,
            resultSha256: "0".repeat(64),
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "evidence_changed" },
    });

    // 4. Withdrawn / stale retained artifact -> CONFLICT (evidence_changed).
    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 5,
            resultRevision: 1,
            resultSha256: v1Digest,
            artifactVersion: artifactId,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "evidence_changed" },
    });

    // 5. Partial newer result revision -> old revision is CONFLICT (evidence_changed),
    //    and newer partial revision is PRECONDITION (result_not_complete).
    const v2Partial = { ...v1Value, outcome: "partial", summary: "Partial v2" };
    const v2Digest = computeRetainedResultDigest({
      runId,
      revision: 2,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      value: v2Partial,
    });

    await completion.insertAgentRunResultRow({
      runId,
      revision: 2,
      contract,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      producerRef: agentId,
      value: v2Partial,
    });

    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 5,
            resultRevision: 1,
            resultSha256: v1Digest,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "evidence_changed" },
    });

    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 5,
            resultRevision: 2,
            resultSha256: v2Digest,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "result_not_complete" },
    });

    // Task must remain InFlight with zero task_completed activity.
    const [taskRow] = await db
      .select({ status: schema.tasks.status })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId));
    const completions = await db
      .select({ id: schema.taskActivity.id })
      .from(schema.taskActivity)
      .where(
        and(
          eq(schema.taskActivity.taskId, taskId),
          eq(schema.taskActivity.eventKind, "task_completed"),
        ),
      );

    expect(taskRow.status).toBe("InFlight");
    expect(completions).toHaveLength(0);
  }, 60_000);

  it.each([true, false])("F05: rejects omitted, bare-id, or substituted artifacts with a frozen result (hash pinned: %s)", async (pinned) => {
    const {
      AGENT_TASK_CONTRACT_SHA256,
      buildAgentTaskContract,
    } = await import("@/lib/run-results/agent-task-schema");
    const { computeRetainedResultDigest } = await import(
      "@/lib/run-results/retained-result-digest"
    );
    const { getTaskDetail } = await import("@/lib/queries/task-detail");
    const { testPlatformRunnerRow } = await import(
      "@/lib/__tests__/runner-fixtures"
    );

    const projectId = randomUUID();
    const slug = `f05-evidence-${projectId.slice(0, 8)}`;
    const memberId = randomUUID();
    const runnerId = randomUUID();
    const agentId = `team-${projectId.slice(0, 8)}:analyst`;
    const linkId = randomUUID();
    const taskId = randomUUID();
    const runId = randomUUID();
    const artifactAId = `art-a-${runId.slice(0, 8)}`;
    const artifactBId = `art-b-${runId.slice(0, 8)}`;
    const shaA = "a".repeat(64);
    const shaB = "b".repeat(64);
    const contract = buildAgentTaskContract();

    await db.insert(schema.projects).values({
      id: projectId,
      slug,
      name: slug,
      repoPath: `/tmp/${slug}`,
      maisterYamlPath: `/tmp/${slug}/maister.yaml`,
      taskKey: `F05${projectId.slice(0, 4)}`.toUpperCase(),
      mainBranch: "main",
    });
    await testDatabase.pool.query(
      `INSERT INTO "users" ("id", "email", "role", "account_status") VALUES ($1, $2, 'member', 'active')`,
      [memberId, `${slug}@test.local`],
    );
    await db
      .insert(schema.projectMembers)
      .values({ projectId, userId: memberId, role: "member" });
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await testDatabase.pool.query(
      `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "kind", "mode", "triggers", "risk_tier", "source_path", "enabled")
       VALUES ($1, $2, 'v1.0.0', 'git', 'Analyst', 'Report', 'none', 'code_delivery', 'session', '["manual"]'::jsonb, 'read_only', '/tmp/analyst.md', true)`,
      [agentId, `team-${projectId.slice(0, 8)}`],
    );
    await testDatabase.pool.query(
      `INSERT INTO "agent_project_links" ("id", "project_id", "agent_id", "enabled", "task_participation", "link_revision")
       VALUES ($1, $2, $3, true, 'manual', 1)`,
      [linkId, projectId, agentId],
    );
    await insertAssignedTask(testDatabase.db, {
      id: taskId,
      projectId,
      number: 1,
      title: "Evidence Check",
      prompt: "Produce bound report",
      status: "InFlight",
      revision: 1,
      assignedAgentLinkId: linkId,
      targetRevision: 2,
      targetSource: "explicit",
      qualificationInputRevision: 1,
    });
    await insertDirectPrimaryAgentRun(testDatabase.pool, {
      status: "Done",
      projectId,
      slug,
      taskId,
      taskNumber: 1,
      targetRevision: 2,
      linkId,
      agentId,
      runnerId,
      userId: memberId,
      workspace: "none",
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        deliveryObligation: "non_code_report",
      },
      contract,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
      runId,
    });

    const resultValue = {
      schemaVersion: 1,
      outcome: "complete",
      summary: "Report referencing artifact A",
      work: { summary: "Bound analysis", changedPaths: [] },
      verification: { reportedChecks: [] },
      evidenceReferences: [
        { kind: "artifact", artifactId: artifactAId, ...(pinned ? { sha256: shaA } : {}) },
      ],
      limitations: [],
    };
    const resultDigest = computeRetainedResultDigest({
      runId,
      revision: 1,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      value: resultValue,
    });

    await completion.insertAgentRunResultRow({
      runId,
      revision: 1,
      contract,
      schemaSha256: AGENT_TASK_CONTRACT_SHA256,
      producerRef: agentId,
      value: resultValue,
    });
    await db.insert(schema.artifactInstances).values([
      {
        id: artifactAId,
        runId,
        artifactDefId: "report-a",
        kind: "report",
        producer: "agent",
        hash: shaA,
        locator: { kind: "inline", text: "# Report A", sha256: shaA },
        requiredFor: [],
        validity: "current",
      },
      {
        id: artifactBId,
        runId,
        artifactDefId: "unrelated-b",
        kind: "report",
        producer: "agent",
        hash: shaB,
        locator: { kind: "inline", text: "# Unrelated B", sha256: shaB },
        requiredFor: [],
        validity: "current",
      },
    ]);

    // 1. Omitting artifactVersion when result references artifact A -> MUST fail!
    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 2,
            resultRevision: 1,
            resultSha256: resultDigest,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "evidence_changed" },
    });

    // 2. Bare artifact ID without digest -> MUST fail!
    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 2,
            resultRevision: 1,
            resultSha256: resultDigest,
            artifactVersion: artifactAId,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "evidence_changed" },
    });

    // 3. Substituting unrelated current Artifact B -> MUST fail!
    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 2,
            resultRevision: 1,
            resultSha256: resultDigest,
            artifactVersion: `${artifactBId}:${shaB}`,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "evidence_changed" },
    });

    // 4. Withdraw Artifact A while Artifact B stays current:
    //    getTaskDetail MUST flip canAcceptNonCode=false and artifactVersion=null.
    await db
      .update(schema.artifactInstances)
      .set({ validity: "stale" })
      .where(eq(schema.artifactInstances.id, artifactAId));

    const detailWithdrawn = await getTaskDetail(slug, 1, memberId);

    expect(detailWithdrawn?.latestAgentReport?.canAcceptNonCode).toBe(false);
    expect(detailWithdrawn?.latestAgentReport?.artifactVersion).toBeNull();

    await expect(
      completeTask(
        taskId,
        projectId,
        {
          actor: { type: "user", id: memberId },
          nonCodeAcceptance: {
            runId,
            targetRevision: 2,
            resultRevision: 1,
            resultSha256: resultDigest,
            artifactVersion: `${artifactAId}:${shaA}`,
          },
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "evidence_changed" },
    });

    // Current evidence without a digest has no version the reviewer can accept.
    await db
      .update(schema.artifactInstances)
      .set({ validity: "current", hash: null, locator: { kind: "inline", text: "Changed" } })
      .where(eq(schema.artifactInstances.id, artifactAId));
    const hashless = await getTaskDetail(slug, 1, memberId);

    expect(hashless?.latestAgentReport).toMatchObject({
      canAcceptNonCode: false, artifactVersion: null,
    });
    await expect(completeTask(taskId, projectId, {
      actor: { type: "user", id: memberId },
      nonCodeAcceptance: {
        runId, targetRevision: 2, resultRevision: 1, resultSha256: resultDigest,
        artifactVersion: artifactAId,
      },
    }, db)).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "evidence_changed" },
    });

    // Restore Artifact A -> getTaskDetail binds its exact token and acceptance succeeds.
    await db
      .update(schema.artifactInstances)
      .set({ hash: shaA, locator: { kind: "inline", text: "# Report A", sha256: shaA } })
      .where(eq(schema.artifactInstances.id, artifactAId));

    const detailCurrent = await getTaskDetail(slug, 1, memberId);

    expect(detailCurrent?.latestFlowRun).toMatchObject({ id: runId, hasDiff: false });
    expect((await getBoardData(projectId)).columns.InDelivery.flight.map((card) => card.runId)).toContain(runId);
    expect(detailCurrent?.latestAgentReport?.canAcceptNonCode).toBe(true);
    expect(detailCurrent?.latestAgentReport?.artifactVersion).toBe(
      `${artifactAId}:${shaA}`,
    );

    // While acceptance waits on report evidence, revocation cannot pass its grant lock.
    const blocker = await testDatabase.pool.connect();
    let acceptance: ReturnType<typeof completeTask>;

    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM artifact_instances WHERE id=$1 FOR UPDATE", [artifactAId]);
      acceptance = completeTask(taskId, projectId, {
        actor: { type: "user", id: memberId },
        nonCodeAcceptance: {
          runId, targetRevision: 2, resultRevision: 1, resultSha256: resultDigest,
          artifactVersion: `${artifactAId}:${shaA}`,
        },
      }, db);
      await Promise.race([
        acceptance.then(() => { throw new Error("Acceptance bypassed the artifact lock"); }),
        vi.waitFor(async () => {
          await blocker.query("SELECT pg_stat_clear_snapshot()");
          const waiting = await blocker.query(
            "SELECT pid FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))",
          );

          expect(waiting.rowCount).toBe(1);
        }, { timeout: 5_000 }),
      ]);
      await expect(testDatabase.pool.query(
        "SELECT id FROM project_members WHERE project_id=$1 AND user_id=$2 FOR UPDATE NOWAIT",
        [projectId, memberId],
      )).rejects.toMatchObject({ code: "55P03" });
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    const accepted = await acceptance;

    expect(accepted.status).toBe("Done");
    expect((await getBoardData(projectId)).columns.Done.flight.map((card) => card.runId)).toContain(runId);
  }, 60_000);
});
