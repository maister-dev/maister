import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as fullSchema from "@/lib/db/schema";
import { getBoardData } from "@/lib/queries/board";
import {
  completeTask,
  completeTaskFromConfirmedMerge,
} from "@/lib/services/task-completion";
import { updateTask } from "@/lib/services/tasks";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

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
      `INSERT INTO "users" ("id", "email", "role") VALUES ($1, $2, 'member')`,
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

      await testDatabase.pool.query(
        `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
         VALUES ($1, $2, $3, $4, 'Deliver change', 'InFlight', 1, $5, 1, 'explicit', 1)`,
        [taskId, projectId, opts.number, `Agent task ${opts.number}`, linkId],
      );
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

      await testDatabase.pool.query("BEGIN");
      try {
        await testDatabase.pool.query(
          `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
        );
        await testDatabase.pool.query(
          `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
        );
        await testDatabase.pool.query(
          `INSERT INTO "task_launch_intents" (
             "id", "schema_version", "project_id", "task_id", "task_revision", "input_revision",
             "principal_kind", "principal_id", "actor_user_id", "launch_source", "operation",
             "request_key", "payload_digest", "input_digest", "settings_digest",
             "input_snapshot", "settings_snapshot", "basis", "execution_witness",
             "reservation_lane", "state", "due_at"
           , agent_link_id) VALUES (
             $1, 1, $2, $3, 1, 1,
             'session_user', $4, $4, 'web', 'launch',
             $5, $6, $6, $6,
             $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
             'ordinary', 'queued', clock_timestamp()
           , $10::jsonb->>'attachmentId')`,
          [
            intentId,
            projectId,
            taskId,
            userId,
            `rk-${runId}`,
            digest,
            JSON.stringify(inputSnapshot),
            JSON.stringify(settingsSnapshot),
            JSON.stringify({ kind: "manual", userId }),
            JSON.stringify(witness),
          ],
        );
        await testDatabase.pool.query(
          `UPDATE "task_launch_intents"
             SET "state" = 'preparing',
                 "state_version" = 2,
                 "lease_token" = 'lease-1',
                 "lease_expires_at" = clock_timestamp() + interval '50 seconds',
                 "preparation_identity" = $2::jsonb,
                 "preparation_phase" = 'reserved'
           WHERE "id" = $1`,
          [intentId, JSON.stringify(prepIdentity)],
        );
        await testDatabase.pool.query(
          `INSERT INTO "runs" (
             "id", "run_kind", "agent_kind", "project_id", "task_id", "agent_id", "source_agent_id",
             "status", "flow_version", "flow_revision", "agent_workspace",
             "task_launch_intent_id", "task_admission_snapshot",
             "execution_role", "primary_attempt_number", "execution_witness",
             "execution_policy", "delivery_policy_snapshot", "result_contract",
             "launched_at", "activity_sort_at", "activity_timestamp_provenance",
             "agent_activity_snapshot"
           , agent_link_id) VALUES (
             $1, 'agent', 'code_delivery', $2, $3, $4, $4,
             'Pending', 'agent', 'manual', 'worktree',
             $5, $6::jsonb,
             'primary', 1, $7::jsonb,
             '{"preset":"supervised"}'::jsonb, $8::jsonb, $9::jsonb,
             now(), now(), 'launch',
             $10::jsonb
           , $7::jsonb->>'attachmentId')`,
          [
            runId,
            projectId,
            taskId,
            agentId,
            intentId,
            JSON.stringify({
              version: 2,
              policyVersion: 2,
              mode: "manual",
              basis: "manual",
              intentId,
              inputRevision: 1,
              qualificationId: null,
              qualificationRevision: null,
              evidenceTarget: "main",
              evidenceSha: baseCommit,
              parent: null,
            }),
            JSON.stringify(witness),
            JSON.stringify(opts.deliveryPolicySnapshot),
            JSON.stringify(contract),
            JSON.stringify({
              version: 1,
              agentId,
              definitionSha256: defSha,
              packageInstallId: "pkg-1",
              packageName: agentId.split(":")[0],
              versionLabel: "v1.0.0",
            }),
          ],
        );
        await testDatabase.pool.query(
          `UPDATE "task_launch_intents"
             SET "state" = 'run_bound',
                 "state_version" = 3,
                 "run_id" = $2,
                 "original_run_id" = $2,
                 "lease_token" = NULL,
                 "lease_expires_at" = NULL,
                 "preparation_phase" = 'run_bound'
           WHERE "id" = $1`,
          [intentId, runId],
        );
        await testDatabase.pool.query(
          `UPDATE "runs" SET "status" = $2, "review_entered_at" = now() WHERE "id" = $1`,
          [runId, opts.runStatus],
        );
        await testDatabase.pool.query("COMMIT");
      } catch (err) {
        await testDatabase.pool.query("ROLLBACK");
        throw err;
      }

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
        assertAgentTaskPromotionResultReady(tx as any, {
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
        assertAgentTaskPromotionResultReady(tx as any, {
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
      db: db as any,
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
  async function insertDirectPrimaryAgentRun(args: {
    projectId: string;
    slug: string;
    taskId: string;
    taskNumber: number;
    targetRevision: number;
    linkId: string;
    agentId: string;
    runnerId: string;
    userId: string;
    workspace: "worktree" | "repo_read" | "none";
    deliveryPolicySnapshot: Record<string, unknown>;
    contract: Record<string, unknown>;
    contractSha256: string;
    runId?: string;
  }): Promise<string> {
    const { createHash } = await import("node:crypto");
    const runId = args.runId ?? randomUUID();
    const intentId = randomUUID();
    const baseCommit = "a".repeat(40);
    const defSha = "b".repeat(64);
    const digest = createHash("sha256").update(runId).digest("hex");
    const witness = {
      version: 1,
      role: "primary",
      targetKind: "agent",
      flowId: null,
      attachmentId: args.linkId,
      targetRevision: args.targetRevision,
      inputRevision: 1,
      attachmentDigest: digest,
      resultContractSha256: args.contractSha256,
      predecessorRunId: null,
    };
    const effectiveBaseCommit = args.workspace === "none" ? null : baseCommit;
    const settingsSnapshot = {
      version: 2,
      kind: "agent",
      flowId: null,
      flowRefId: null,
      flowRevisionId: null,
      packageInstallId: "pkg-1",
      agentId: args.agentId,
      definitionSha256: defSha,
      workspace: args.workspace,
      baseBranch: "main",
      baseCommit: effectiveBaseCommit,
      targetBranch: "main",
      promotionMode: "local_merge",
      capabilityResolutionDigest: digest,
      resolvedCapabilitySet: null,
      taskSettingsDigest: digest,
      resolutionToken: digest,
      sessions: [
        {
          sessionName: "default",
          runnerId: args.runnerId,
          runnerSnapshot: {
            id: args.runnerId,
            adapter: "claude",
            capabilityAgent: "claude",
            model: "sonnet",
          },
          runnerConfigDigest: digest,
        },
      ],
      autoPromote: false,
      executionPolicy: { preset: "supervised" },
      deliveryPolicy: args.deliveryPolicySnapshot,
    };
    const [taskMeta] = await db
      .select({
        title: schema.tasks.title,
        prompt: schema.tasks.prompt,
        revision: schema.tasks.revision,
      })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, args.taskId));
    const inputSnapshot = {
      version: 2,
      projectId: args.projectId,
      taskId: args.taskId,
      number: args.taskNumber,
      title: taskMeta.title,
      prompt: taskMeta.prompt,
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
      workspace: args.workspace,
      branch: args.workspace === "worktree" ? `maister/${runId}` : null,
      parentRepoPath: args.workspace === "none" ? null : `/tmp/${args.slug}`,
      worktreePath: `/tmp/${args.slug}/${runId}`,
      runtimePath: `/tmp/${args.slug}/rt-${runId}`,
      resourceId: digest,
      incarnationId: randomUUID(),
      baseCommit: effectiveBaseCommit,
      inputDigest: digest,
      settingsDigest: digest,
    };

    await testDatabase.pool.query("BEGIN");
    try {
      await testDatabase.pool.query(
        `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
      );
      await testDatabase.pool.query(
        `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
      );
      await testDatabase.pool.query(
        `INSERT INTO "task_launch_intents" (
           "id", "schema_version", "project_id", "task_id", "task_revision", "input_revision",
           "principal_kind", "principal_id", "actor_user_id", "launch_source", "operation",
           "request_key", "payload_digest", "input_digest", "settings_digest",
           "input_snapshot", "settings_snapshot", "basis", "execution_witness",
           "reservation_lane", "state", "due_at"
         , agent_link_id) VALUES (
           $1, 1, $2, $3, $11, 1,
           'session_user', $4, $4, 'web', 'launch',
           $5, $6, $6, $6,
           $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
           'ordinary', 'queued', clock_timestamp()
         , $10::jsonb->>'attachmentId')`,
        [
          intentId,
          args.projectId,
          args.taskId,
          args.userId,
          `rk-${runId}`,
          digest,
          JSON.stringify(inputSnapshot),
          JSON.stringify(settingsSnapshot),
          JSON.stringify({ kind: "manual", userId: args.userId }),
          JSON.stringify(witness),
          taskMeta.revision,
        ],
      );
      await testDatabase.pool.query(
        `UPDATE "task_launch_intents"
           SET "state" = 'preparing',
               "state_version" = 2,
               "lease_token" = 'lease-1',
               "lease_expires_at" = clock_timestamp() + interval '50 seconds',
               "preparation_identity" = $2::jsonb,
               "preparation_phase" = 'reserved'
         WHERE "id" = $1`,
        [intentId, JSON.stringify(prepIdentity)],
      );
      await testDatabase.pool.query(
        `INSERT INTO "runs" (
           "id", "run_kind", "agent_kind", "project_id", "task_id", "agent_id", "source_agent_id",
           "status", "flow_version", "flow_revision", "agent_workspace",
           "task_launch_intent_id", "task_admission_snapshot",
           "execution_role", "primary_attempt_number", "execution_witness",
           "execution_policy", "delivery_policy_snapshot", "result_contract",
           "launched_at", "activity_sort_at", "activity_timestamp_provenance",
           "agent_activity_snapshot"
         , agent_link_id) VALUES (
           $1, 'agent', 'code_delivery', $2, $3, $4, $4,
           'Pending', 'agent', 'manual', $5,
           $6, $7::jsonb,
           'primary', 1, $8::jsonb,
           '{"preset":"supervised"}'::jsonb, $9::jsonb, $10::jsonb,
           now(), now(), 'launch',
           $11::jsonb
         , $8::jsonb->>'attachmentId')`,
        [
          runId,
          args.projectId,
          args.taskId,
          args.agentId,
          args.workspace,
          intentId,
          JSON.stringify({
            version: 2,
            policyVersion: 2,
            mode: "manual",
            basis: "manual",
            intentId,
            inputRevision: 1,
            qualificationId: null,
            qualificationRevision: null,
            evidenceTarget: "main",
            evidenceSha: effectiveBaseCommit,
            parent: null,
          }),
          JSON.stringify(witness),
          JSON.stringify(args.deliveryPolicySnapshot),
          JSON.stringify(args.contract),
          JSON.stringify({
            version: 1,
            agentId: args.agentId,
            definitionSha256: defSha,
            packageInstallId: "pkg-1",
            packageName: args.agentId.split(":")[0],
            versionLabel: "v1.0.0",
          }),
        ],
      );
      await testDatabase.pool.query(
        `UPDATE "task_launch_intents"
           SET "state" = 'run_bound',
               "state_version" = 3,
               "run_id" = $2,
               "original_run_id" = $2,
               "lease_token" = NULL,
               "lease_expires_at" = NULL,
               "preparation_phase" = 'run_bound'
         WHERE "id" = $1`,
        [intentId, runId],
      );
      await testDatabase.pool.query(
        `UPDATE "runs" SET "status" = 'Done', "ended_at" = now() WHERE "id" = $1`,
        [runId],
      );
      await testDatabase.pool.query("COMMIT");
    } catch (err) {
      await testDatabase.pool.query("ROLLBACK");
      throw err;
    }

    return runId;
  }

  async function insertAgentRunResultRow(args: {
    runId: string;
    revision: number;
    contract: { schemaRef: string };
    schemaSha256: string;
    producerRef: string;
    value: Record<string, unknown>;
  }) {
    if (args.revision > 1) {
      await testDatabase.pool.query(
        `UPDATE "run_results" SET "validity" = 'superseded' WHERE "run_id" = $1 AND "validity" = 'valid'`,
        [args.runId],
      );
    }
    await testDatabase.pool.query(
      `INSERT INTO "run_results" (
         "id", "run_id", "revision", "validity", "schema_ref", "schema_sha256",
         "schema_version", "producer_kind", "producer_ref", "value", "value_bytes",
         "engine_version"
       ) VALUES (
         $1, $2, $3, 'valid', $4, $5, 1, 'agent_session', $6, $7::jsonb, $8, '3.19.0'
       )`,
      [
        randomUUID(),
        args.runId,
        args.revision,
        args.contract.schemaRef,
        args.schemaSha256,
        args.producerRef,
        JSON.stringify(args.value),
        Buffer.byteLength(JSON.stringify(args.value), "utf8"),
      ],
    );
  }

  it("IT-DAD-09: allows non-writing code_delivery sessions, prevents obligation downgrade, and completes non-code report only on exact human acceptance audited in task_activity", async () => {
    const { createHash } = await import("node:crypto");
    const {
      AGENT_TASK_CONTRACT_SHA256,
      buildAgentTaskContract,
    } = await import("@/lib/run-results/agent-task-schema");
    const { computeRetainedResultDigest } = await import(
      "@/lib/run-results/retained-result-digest"
    );
    const { classifyAgentDefinitionForTaskAssignment } = await import(
      "@/lib/tasks/execution-target"
    );
    const { resolveAssignedTaskLaunchSelection } = await import(
      "@/lib/tasks/launch-target-assignment"
    );
    const { testPlatformRunnerRow } = await import(
      "@/lib/__tests__/runner-fixtures"
    );

    // 1. Non-writing code_delivery sessions (repo_read & none) are structurally eligible.
    const baseDef = {
      name: "Spec Designer",
      description: "Writes bounded specifications",
      kind: "code_delivery" as const,
      mode: "session" as const,
      triggers: ["manual" as const],
      riskTier: "read_only" as const,
      flow: null,
      taskQualification: null,
      specialist: undefined,
      workspaceRef: null,
      runner: null,
      model: null,
      skills: undefined,
      config: [],
      routeWhen: null,
      platformMcp: false,
      recommended: undefined,
      body: "Produce a bounded spec.",
    };

    expect(
      classifyAgentDefinitionForTaskAssignment({
        ...baseDef,
        workspace: "repo_read",
      } as any),
    ).toEqual([]);
    expect(
      classifyAgentDefinitionForTaskAssignment({
        ...baseDef,
        workspace: "none",
      } as any),
    ).toEqual([]);

    const projectId = randomUUID();
    const slug = `dad09-${projectId.slice(0, 8)}`;
    const memberId = randomUUID();
    const runnerId = randomUUID();
    const worktreeAgentId = `team-${projectId.slice(0, 8)}:dev`;
    const reportAgentId = `team-${projectId.slice(0, 8)}:designer`;
    const worktreeLinkId = randomUUID();
    const reportLinkId = randomUUID();
    const contract = buildAgentTaskContract();

    await db.insert(schema.projects).values({
      id: projectId,
      slug,
      name: slug,
      repoPath: `/tmp/${slug}`,
      maisterYamlPath: `/tmp/${slug}/maister.yaml`,
      taskKey: `RPT${projectId.slice(0, 5)}`.toUpperCase(),
      mainBranch: "main",
    });
    await testDatabase.pool.query(
      `INSERT INTO "users" ("id", "email", "role", "account_status") VALUES ($1, $2, 'member', 'active')`,
      [memberId, `${slug}-member@test.local`],
    );
    await db.insert(schema.projectMembers).values({
      projectId,
      userId: memberId,
      role: "member",
    });
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));

    await testDatabase.pool.query(
      `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "kind", "mode", "triggers", "risk_tier", "source_path", "enabled")
       VALUES
         ($1, $3, 'v1.0.0', 'git', 'Developer', 'Code delivery', 'worktree', 'code_delivery', 'session', '["manual"]'::jsonb, 'workspace_write', '/tmp/dev.md', true),
         ($2, $3, 'v1.0.0', 'git', 'Designer', 'Spec report', 'repo_read', 'code_delivery', 'session', '["manual"]'::jsonb, 'read_only', '/tmp/designer.md', true)`,
      [worktreeAgentId, reportAgentId, `team-${projectId.slice(0, 8)}`],
    );
    await testDatabase.pool.query(
      `INSERT INTO "agent_project_links" ("id", "project_id", "agent_id", "enabled", "task_participation", "link_revision")
       VALUES
         ($1, $3, $4, true, 'manual', 1),
         ($2, $3, $5, true, 'manual', 1)`,
      [worktreeLinkId, reportLinkId, projectId, worktreeAgentId, reportAgentId],
    );

    // 2. A one-shot workspace override CANNOT downgrade a worktree agent's Git obligation.
    const codeTaskId = randomUUID();

    await testDatabase.pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, 1, 'Code task', 'Ship patch', 'Backlog', 1, $3, 1, 'explicit', 1)`,
      [codeTaskId, projectId, worktreeLinkId],
    );
    const [codeTaskRow] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, codeTaskId));

    await expect(
      resolveAssignedTaskLaunchSelection(
        db as any,
        codeTaskRow as any,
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
    await insertDirectPrimaryAgentRun({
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
      contract: contract as unknown as Record<string, unknown>,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
      runId: codeRunId,
    });
    await insertAgentRunResultRow({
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
        } as any,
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

    await testDatabase.pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, 2, 'Design spec', 'Write spec', 'InFlight', 3, $3, 2, 'explicit', 1)`,
      [reportTaskId, projectId, reportLinkId],
    );
    await insertDirectPrimaryAgentRun({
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
      contract: contract as unknown as Record<string, unknown>,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
      runId: reportRunId,
    });
    await insertAgentRunResultRow({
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
        } as any,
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
        } as any,
        db,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "non_code_acceptance_requires_session" },
    });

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
      } as any,
      db,
    );

    expect(accepted).toMatchObject({
      status: "Done",
      revision: 4,
      runId: reportRunId,
      alreadyDone: false,
    });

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

    await testDatabase.pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, 1, 'Spec', 'Write spec', 'InFlight', 1, $3, 5, 'explicit', 1)`,
      [taskId, projectId, linkId],
    );
    await insertDirectPrimaryAgentRun({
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
      contract: contract as unknown as Record<string, unknown>,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
      runId,
    });
    await insertAgentRunResultRow({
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
        } as any,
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
        } as any,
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
        } as any,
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
        } as any,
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

    await insertAgentRunResultRow({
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
        } as any,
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
        } as any,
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
    await testDatabase.pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "revision", "assigned_agent_link_id", "target_revision", "target_source", "qualification_input_revision")
       VALUES ($1, $2, 1, 'Evidence Check', 'Produce bound report', 'InFlight', 1, $3, 2, 'explicit', 1)`,
      [taskId, projectId, linkId],
    );
    await insertDirectPrimaryAgentRun({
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
      contract: contract as unknown as Record<string, unknown>,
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

    await insertAgentRunResultRow({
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

    expect((await getBoardData(projectId)).columns.InDelivery.flight.map((card) => card.runId)).toContain(runId);
    expect(detailCurrent?.latestAgentReport?.canAcceptNonCode).toBe(true);
    expect(detailCurrent?.latestAgentReport?.artifactVersion).toBe(
      `${artifactAId}:${shaA}`,
    );

    const accepted = await completeTask(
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
    );

    expect(accepted.status).toBe("Done");
    expect((await getBoardData(projectId)).columns.Done.flight.map((card) => card.runId)).toContain(runId);
  }, 60_000);
});
