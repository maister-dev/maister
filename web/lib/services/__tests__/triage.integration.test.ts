// M34 (ADR-089 D13) — the task.triage_requeued emitter (ONE transaction:
// stamp NULL + domain event + activity, M32 same-tx rule) and the web
// verdict PATCH semantics (SET/CLEAR, allow-list validation, no
// triage_status touch).

import { randomUUID } from "node:crypto";

import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schemaModule from "@/lib/db/schema";
import { createTask, updateTask } from "@/lib/services/tasks";
import {
  isValidGitBranchName,
  sendTaskToTriage,
  updateTaskVerdict,
} from "@/lib/services/triage";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase<typeof schemaModule>;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

const fx = { projectId: "", flowId: "", userId: "", taskId: "" };

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "triage_service_test",
  });

  pool = testDatabase.pool;
  db = testDatabase.db;

  fx.projectId = randomUUID();
  fx.flowId = randomUUID();
  fx.userId = randomUUID();

  await db.insert(schema.users).values({
    id: fx.userId,
    email: `u-${fx.userId.slice(0, 8)}@example.test`,
    name: "U",
    role: "member",
    accountStatus: "active",
  });
  await db.insert(schema.projects).values({
    id: fx.projectId,
    slug: "triage-svc",
    name: "Triage Svc",
    repoPath: "/tmp/triage-svc",
    maisterYamlPath: "/tmp/triage-svc/maister.yaml",
    taskKey: "TRS",
  });
  await db.insert(schema.projectMembers).values({
    id: randomUUID(),
    userId: fx.userId,
    projectId: fx.projectId,
    role: "member",
  });
  // ADR-112 (D9): a verdict flow must be launchable NOW (enablement + trust) —
  // updateTaskVerdict/applyTriageVerdict refuse a non-launchable flow. Seed
  // this fixture flow launchable so the verdict-success cases hold.
  await db.insert(schema.flows).values({
    id: fx.flowId,
    projectId: fx.projectId,
    flowRefId: "bugfix",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/bugfix",
    manifest: {
      schemaVersion: 1,
      name: "Bugfix",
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
    enablementState: "Enabled",
    trustStatus: "trusted",
  });

  const created = await createTask(
    { title: "t", prompt: "p" },
    { projectId: fx.projectId, actorUserId: fx.userId },
    db,
  );

  fx.taskId = created.taskId;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

describe("updateTaskVerdict (web card PATCH semantics)", () => {
  it("sets fields, then clears them with explicit nulls — never touching triage_status", async () => {
    await pool.query(
      `UPDATE tasks SET triage_status = 'triaged' WHERE id = $1`,
      [fx.taskId],
    );

    await updateTaskVerdict(
      {
        taskId: fx.taskId,
        projectId: fx.projectId,
        patch: {
          flowId: fx.flowId,
          targetBranch: "main",
          promotionMode: "local_merge",
        },
      },
      db,
    );

    let row = (
      await pool.query(
        `SELECT flow_id, target_branch, promotion_mode, triage_status FROM tasks WHERE id = $1`,
        [fx.taskId],
      )
    ).rows[0];

    expect(row).toMatchObject({
      flow_id: fx.flowId,
      target_branch: "main",
      promotion_mode: "local_merge",
      triage_status: "triaged",
    });

    await updateTaskVerdict(
      {
        taskId: fx.taskId,
        projectId: fx.projectId,
        patch: { targetBranch: null, promotionMode: null },
      },
      db,
    );

    row = (
      await pool.query(
        `SELECT flow_id, target_branch, promotion_mode, triage_status FROM tasks WHERE id = $1`,
        [fx.taskId],
      )
    ).rows[0];

    expect(row).toMatchObject({
      flow_id: fx.flowId,
      target_branch: null,
      promotion_mode: null,
      triage_status: "triaged",
    });
  });

  it("rejects an empty patch and an unknown flow with CONFIG", async () => {
    await expect(
      updateTaskVerdict(
        { taskId: fx.taskId, projectId: fx.projectId, patch: {} },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    await expect(
      updateTaskVerdict(
        {
          taskId: fx.taskId,
          projectId: fx.projectId,
          patch: { flowId: randomUUID() },
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  // Regression for the pre-built-patch trap: this writer snapshots its column
  // set BEFORE validating, so resolution has to reach the value that is
  // actually WRITTEN. If validateVerdictRefs ever reverts to void/in-place
  // mutation, the raw ref lands in tasks.flow_id and this goes red.
  it("resolves a flowId given as a ref and persists the flows.id, never the ref", async () => {
    await updateTaskVerdict(
      {
        taskId: fx.taskId,
        projectId: fx.projectId,
        patch: { flowId: "bugfix" },
      },
      db,
    );

    const row = await pool.query(`SELECT flow_id FROM tasks WHERE id = $1`, [
      fx.taskId,
    ]);

    expect(row.rows[0].flow_id).toBe(fx.flowId);
  });
});

describe("updateTask flow reference (web PATCH/PUT — both funnel here)", () => {
  // The sibling of the updateTaskVerdict trap: `patch` is built by
  // updateColumns() BEFORE validateVerdictRefs runs, and the validated object
  // is a throwaway — so the resolved id must be applied onto the patch that is
  // actually written. Revert that and the raw ref lands in tasks.flow_id.
  it("resolves a flowId given as a ref and persists the flows.id, never the ref", async () => {
    const created = await createTask(
      { title: "upd", prompt: "p" },
      { projectId: fx.projectId, actorUserId: fx.userId },
      db,
    );

    await updateTask(
      created.taskId,
      fx.projectId,
      { flowId: "bugfix" },
      db as never,
    );

    const row = await pool.query(`SELECT flow_id FROM tasks WHERE id = $1`, [
      created.taskId,
    ]);

    expect(row.rows[0].flow_id).toBe(fx.flowId);
  });

  it("still CLEARS the flow when flowId is explicitly null", async () => {
    const created = await createTask(
      { title: "clr", prompt: "p", flowId: "bugfix" },
      { projectId: fx.projectId, actorUserId: fx.userId },
      db,
    );

    await updateTask(
      created.taskId,
      fx.projectId,
      { flowId: null },
      db as never,
    );

    const row = await pool.query(`SELECT flow_id FROM tasks WHERE id = $1`, [
      created.taskId,
    ]);

    expect(row.rows[0].flow_id).toBeNull();
  });
});

describe("createTask flow reference", () => {
  it("resolves a flowId given as a ref and persists the flows.id", async () => {
    const created = await createTask(
      { title: "by-ref", prompt: "p", flowId: "bugfix" },
      { projectId: fx.projectId, actorUserId: fx.userId },
      db,
    );

    const row = await pool.query(`SELECT flow_id FROM tasks WHERE id = $1`, [
      created.taskId,
    ]);

    expect(row.rows[0].flow_id).toBe(fx.flowId);
  });

  it("refuses an unresolvable flowId with CONFIG naming the received value and the project's refs", async () => {
    await expect(
      createTask(
        { title: "bad-ref", prompt: "p", flowId: "no-such-flow" },
        { projectId: fx.projectId, actorUserId: fx.userId },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFIG",
      message: expect.stringContaining("no-such-flow"),
    });
  });
});

describe("sendTaskToTriage (the task.triage_requeued emitter, D13)", () => {
  it("clears the stamp, emits the domain event, and records the activity in one transaction", async () => {
    await sendTaskToTriage(
      {
        taskId: fx.taskId,
        projectId: fx.projectId,
        taskRef: "TRS-1",
        title: "t",
        actor: { type: "user", id: fx.userId },
      },
      db,
    );

    const task = await pool.query(
      `SELECT triage_status FROM tasks WHERE id = $1`,
      [fx.taskId],
    );

    expect(task.rows[0].triage_status).toBeNull();

    const events = await pool.query(
      `SELECT kind, actor_type, actor_id, payload FROM domain_events
       WHERE task_id = $1 AND kind = 'task.triage_requeued'`,
      [fx.taskId],
    );

    expect(events.rows).toHaveLength(1);
    expect(events.rows[0]).toMatchObject({
      actor_type: "user",
      actor_id: fx.userId,
    });
    expect(events.rows[0].payload.taskKey).toBe("TRS-1");

    const activity = await pool.query(
      `SELECT actor_type FROM task_activity
       WHERE task_id = $1 AND event_kind = 'triage_requeued'`,
      [fx.taskId],
    );

    expect(activity.rows).toHaveLength(1);
    expect(activity.rows[0].actor_type).toBe("user");
  });
});

describe("isValidGitBranchName", () => {
  it("accepts normal branch shapes and rejects git-forbidden ones", () => {
    expect(isValidGitBranchName("main")).toBe(true);
    expect(isValidGitBranchName("maister/feature-x.y_z")).toBe(true);

    expect(isValidGitBranchName("")).toBe(false);
    expect(isValidGitBranchName("@")).toBe(false);
    expect(isValidGitBranchName("-leading-dash")).toBe(false);
    expect(isValidGitBranchName("has space")).toBe(false);
    expect(isValidGitBranchName("a..b")).toBe(false);
    expect(isValidGitBranchName("a@{b")).toBe(false);
    expect(isValidGitBranchName("a//b")).toBe(false);
    expect(isValidGitBranchName("/leading")).toBe(false);
    expect(isValidGitBranchName("trailing/")).toBe(false);
    expect(isValidGitBranchName("seg/.hidden")).toBe(false);
    expect(isValidGitBranchName("ref.lock")).toBe(false);
    expect(isValidGitBranchName("tilde~1")).toBe(false);
    expect(isValidGitBranchName("ends.")).toBe(false);
  });
});

it("replays exact requeue consent after abandonment without mutating the task again", async () => {
  const task = await createTask(
    { title: "Consent", prompt: "Check replay" },
    { projectId: fx.projectId, actorUserId: fx.userId },
    db,
  );
  const input = {
    taskId: task.taskId, projectId: fx.projectId, taskRef: `TRS-${task.number}`,
    title: "Consent", actor: { type: "user" as const, id: fx.userId },
    allowReassignment: true, idempotencyKey: randomUUID(),
    expectedInputRevision: 1, expectedTargetRevision: 0,
  };

  await sendTaskToTriage(input, db);
  await pool.query("UPDATE tasks SET status='Abandoned' WHERE id=$1", [task.taskId]);
  await sendTaskToTriage(input, db);
  await expect(sendTaskToTriage({ ...input, expectedInputRevision: 2 }, db)).rejects.toMatchObject({
    code: "CONFLICT", details: { reason: "reassignment_idempotency_conflict" },
  });
  await expect(sendTaskToTriage({ ...input, idempotencyKey: randomUUID() }, db)).rejects.toMatchObject({
    code: "PRECONDITION", details: { reason: "task_terminal" },
  });
  const result = await pool.query(
    `SELECT t.status, t.qualification_input_revision, count(*)::int AS requeues
       FROM tasks t JOIN task_activity a ON a.task_id = t.id
      WHERE t.id = $1 AND a.event_kind = 'triage_requeued' GROUP BY t.id`,
    [task.taskId],
  );
  expect(result.rows).toEqual([{ status: "Abandoned", qualification_input_revision: 2, requeues: 1 }]);
});

it("refuses a revoked triage actor before reminting reassignment consent", async () => {
  const task = await createTask(
    { title: "Revoked", prompt: "No mutation" },
    { projectId: fx.projectId, actorUserId: fx.userId },
    db,
  );

  await pool.query("DELETE FROM project_members WHERE user_id=$1 AND project_id=$2", [fx.userId, fx.projectId]);
  await expect(sendTaskToTriage({
    taskId: task.taskId, projectId: fx.projectId, taskRef: `TRS-${task.number}`,
    title: "Revoked", actor: { type: "user", id: fx.userId },
    allowReassignment: true, idempotencyKey: randomUUID(),
    expectedInputRevision: 1, expectedTargetRevision: 0,
  }, db)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const result = await pool.query(
    "SELECT qualification_input_revision, reassignment_consent FROM tasks WHERE id=$1",
    [task.taskId],
  );

  expect(result.rows[0]).toEqual({ qualification_input_revision: 1, reassignment_consent: null });
});
