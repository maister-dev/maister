// ADR-083 social-board domain semantics against real Postgres: numbering
// allocation (incl. concurrency), relations validation/idempotency/blockers,
// and the single-transaction comment pipeline (activity, subscriptions
// first-wins, inbox fanout excluding the actor, D8 mention rule).
//
// Consolidates the plan's T3.1 numbering, T3.4 relations, and T3.6 comment
// suites into one container for speed; T4.1's route tests cover authz/HTTP.

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// FIXME(any): dual drizzle-orm peer-dep variants (matches schema.integration.test.ts).
import * as fullSchema from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { issueToken } from "@/lib/tokens/issue";
import { createTask } from "@/lib/services/tasks";
import { addTaskComment, listTaskComments } from "@/lib/social/comments";
import {
  addTaskRelation,
  getOpenRelationBlockers,
  getTaskRelations,
  removeTaskRelation,
} from "@/lib/social/relations";
import { resolveTaskByKeyRef } from "@/lib/social/task-lookup";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;

function newId(): string {
  return randomUUID();
}

async function seedUser(): Promise<string> {
  const id = newId();

  await db.insert(schema.users).values({
    id,
    email: `social-${id.slice(0, 8)}@example.test`,
    role: "member",
    accountStatus: "active",
  });

  return id;
}

async function seedProject(taskKey: string): Promise<{
  projectId: string;
  flowId: string;
  slug: string;
}> {
  const projectId = newId();
  const flowId = newId();
  const slug = `social-${projectId.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    id: projectId,
    slug,
    name: `Social ${taskKey}`,
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
    taskKey,
  });
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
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
  });

  return { projectId, flowId, slug };
}

// ADR-151: attach an agent to the project, optionally with the enabled mention
// binding that makes it summonable.
async function seedSummonableAgent(
  projectId: string,
  packageName: string,
  stem: string,
  opts: { mentionBinding?: boolean } = {},
): Promise<string> {
  const id = `${packageName}:${stem}`;

  await pool.query(
    `insert into agents
       (id, package_name, version_label, origin, name, description, workspace,
        mode, triggers, risk_tier, source_path)
     values ($1, $2, 'v1.0.0', 'git', $3, 'd', 'none', 'session',
             '["domain_event"]'::jsonb, 'read_only', '/tmp/a.md')
     on conflict (id) do nothing`,
    [id, packageName, stem],
  );
  await pool.query(
    `insert into agent_project_links (id, agent_id, project_id) values ($1, $2, $3)`,
    [newId(), id, projectId],
  );
  if (opts.mentionBinding !== false) {
    await pool.query(
      `insert into agent_schedules (id, agent_id, project_id, trigger_type)
       values ($1, $2, $3, 'mention')`,
      [newId(), id, projectId],
    );
  }

  return id;
}

async function rowsOf(table: string, where: string): Promise<any[]> {
  const result = await pool.query(`select * from ${table} where ${where}`);

  return result.rows;
}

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

describe("createTask numbering (ADR-078 D1)", () => {
  it("allocates sequential numbers and returns the task key", async () => {
    const { projectId, flowId } = await seedProject("SEQ");
    const creator = await seedUser();

    const first = await createTask(
      { title: "first", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );
    const second = await createTask(
      { title: "second", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    expect(first).toMatchObject({ number: 1, taskKey: "SEQ" });
    expect(second).toMatchObject({ number: 2, taskKey: "SEQ" });

    const project = await rowsOf("projects", `id = '${projectId}'`);

    expect(project[0].next_task_number).toBe(3);
  });

  it("allocates N distinct sequential numbers under concurrency — zero 23505", async () => {
    const { projectId, flowId } = await seedProject("PAR");
    const creator = await seedUser();

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        createTask(
          { title: `parallel ${i}`, prompt: "p", flowId },
          { projectId, actorUserId: creator },
          db,
        ),
      ),
    );

    const numbers = results.map((r) => r.number).sort((a, b) => a - b);

    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("advances a lagging counter above existing numbers without renumbering tasks", async () => {
    const { projectId } = await seedProject("DRIFT");
    const existingIds = [newId(), newId()];

    await pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt)
       VALUES ($1, $3, 6, 'Six', 'p'), ($2, $3, 7, 'Seven', 'p')`,
      [...existingIds, projectId],
    );
    await pool.query("UPDATE projects SET next_task_number = 6 WHERE id = $1", [
      projectId,
    ]);

    const created = await createTask(
      { title: "Imported", prompt: "p" },
      { projectId },
      db,
    );
    const rows = await pool.query(
      "SELECT id, number FROM tasks WHERE project_id = $1 ORDER BY number",
      [projectId],
    );
    const project = await pool.query(
      "SELECT next_task_number FROM projects WHERE id = $1",
      [projectId],
    );

    expect(created).toMatchObject({ number: 8, deduped: false });
    expect(rows.rows).toEqual([
      { id: existingIds[0], number: 6 },
      { id: existingIds[1], number: 7 },
      { id: created.taskId, number: 8 },
    ]);
    expect(project.rows[0].next_task_number).toBe(9);
  });

  it("serializes concurrent creates while repairing a lagging counter", async () => {
    const { projectId } = await seedProject("DRIFTPAR");

    await pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt)
       VALUES ($1, $3, 6, 'Six', 'p'), ($2, $3, 7, 'Seven', 'p')`,
      [newId(), newId(), projectId],
    );
    await pool.query("UPDATE projects SET next_task_number = 6 WHERE id = $1", [
      projectId,
    ]);

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        createTask({ title: `parallel ${i}`, prompt: "p" }, { projectId }, db),
      ),
    );
    const project = await pool.query(
      "SELECT next_task_number FROM projects WHERE id = $1",
      [projectId],
    );

    expect(
      results.map((result) => result.number).sort((a, b) => a - b),
    ).toEqual([8, 9, 10, 11, 12, 13, 14, 15]);
    expect(project.rows[0].next_task_number).toBe(16);
  });

  it("never lowers the counter when it is ahead of existing tasks", async () => {
    const { projectId } = await seedProject("HIGH");

    await pool.query(
      "UPDATE projects SET next_task_number = 100 WHERE id = $1",
      [projectId],
    );
    const created = await createTask(
      { title: "After deleted tasks", prompt: "p" },
      { projectId },
      db,
    );

    expect(created.number).toBe(100);
  });

  it("IT-EXTI-02 dedupes parallel and sequential auto-task redeliveries with one event and activity", async () => {
    const { projectId } = await seedProject("CLAIM");
    const agentId = await seedSummonableAgent(
      projectId,
      "test",
      "counter-claim",
      {
        mentionBinding: false,
      },
    );
    const issue = (projectId: string) =>
      issueToken(
        {
          projectId,
          tokenKind: "project",
          name: "app",
          scopes: ["agents:trigger"],
        },
        db,
      );
    const input = {
      title: "Auto-task",
      prompt: "p",
      agentId,
      triggerEventId: 42,
      agentTrigger: {
        source: "webhook",
        eventId: 42,
        issuer: {
          kind: "S" as const,
          ownerUserId: null,
          tokenId: (await issue(projectId)).tokenId,
        },
      },
    };
    const results = await Promise.all(
      Array.from({ length: 8 }, () => createTask(input, { projectId }, db)),
    );
    const repeated = await createTask(input, { projectId }, db);
    const winner = results.find((result) => !result.deduped)!;
    const events = await pool.query(
      "SELECT id FROM domain_events WHERE task_id = $1 AND kind = 'task.created'",
      [winner.taskId],
    );
    const activity = await pool.query(
      "SELECT id FROM task_activity WHERE task_id = $1 AND event_kind = 'task_created'",
      [winner.taskId],
    );
    const tasks = await pool.query(
      "SELECT id FROM tasks WHERE project_id = $1",
      [projectId],
    );

    expect(results.filter((result) => !result.deduped)).toHaveLength(1);
    expect(new Set(results.map((result) => result.taskId))).toEqual(
      new Set([winner.taskId]),
    );
    expect(repeated).toEqual({ ...winner, deduped: true });
    const other = await seedProject("OTHER");
    const otherInput = {
      ...input,
      agentTrigger: {
        ...input.agentTrigger,
        issuer: {
          ...input.agentTrigger.issuer,
          tokenId: (await issue(other.projectId)).tokenId,
        },
      },
    };
    const independent = await createTask(
      otherInput,
      { projectId: other.projectId },
      db,
    );

    expect(independent.taskId).not.toBe(winner.taskId);
    expect(
      (await createTask(otherInput, { projectId: other.projectId }, db)).taskId,
    ).toBe(independent.taskId);
    expect(events.rows).toHaveLength(1);
    expect(activity.rows).toHaveLength(1);
    expect(tasks.rows).toHaveLength(1);
  });

  it("reports an unrelated unique constraint and rolls back allocation", async () => {
    const { projectId } = await seedProject("UNIQUE");
    const ctx = { projectId, librarianOperationId: newId() };
    const input = { title: "Operation task", prompt: "p" };

    await createTask(input, ctx, db);
    const failed = createTask(input, ctx, db);

    await expect(failed).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("tasks_created_via_operation_uq"),
      details: {
        projectId,
        number: 2,
        constraint: "tasks_created_via_operation_uq",
        sqlState: "23505",
      },
    });
    await expect(failed).rejects.toSatisfy(
      (error: unknown) =>
        pgErrorOf(error)?.constraint === "tasks_created_via_operation_uq",
    );
    const project = await pool.query(
      "SELECT next_task_number FROM projects WHERE id = $1",
      [projectId],
    );
    const events = await pool.query(
      "SELECT id FROM domain_events WHERE project_id = $1 AND kind = 'task.created'",
      [projectId],
    );

    expect(project.rows[0].next_task_number).toBe(2);
    expect(events.rows).toHaveLength(1);
  });

  it("writes task_created activity and the creator subscription in the same operation", async () => {
    const { projectId, flowId } = await seedProject("ACT");
    const creator = await seedUser();

    const { taskId } = await createTask(
      { title: "with activity", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    const activity = await rowsOf(
      "task_activity",
      `task_id = '${taskId}' and event_kind = 'task_created'`,
    );

    expect(activity).toHaveLength(1);
    expect(activity[0].actor_type).toBe("user");
    expect(activity[0].actor_id).toBe(creator);

    const subs = await rowsOf("task_subscribers", `task_id = '${taskId}'`);

    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      subscriber_type: "user",
      subscriber_id: creator,
      reason: "creator",
    });
  });

  it("records a system actor and no subscription for creator-less automation", async () => {
    const { projectId, flowId } = await seedProject("SYS");

    const { taskId } = await createTask(
      { title: "automation", prompt: "p", flowId },
      { projectId, actorUserId: null },
      db,
    );

    const activity = await rowsOf(
      "task_activity",
      `task_id = '${taskId}' and event_kind = 'task_created'`,
    );

    expect(activity[0].actor_type).toBe("system");
    expect(activity[0].actor_id).toBeNull();

    const subs = await rowsOf("task_subscribers", `task_id = '${taskId}'`);

    expect(subs).toHaveLength(0);
  });

  it("rejects createTask against a missing project with PRECONDITION", async () => {
    const { flowId, projectId } = await seedProject("GONE");

    // Flow validation passes for the real project; then point at a ghost.
    await expect(
      createTask(
        { title: "ghost", prompt: "p", flowId },
        { projectId: newId(), actorUserId: null },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // Same project, flow from elsewhere → CONFIG too.
    const other = await seedProject("GONE2");

    await expect(
      createTask(
        { title: "wrong flow", prompt: "p", flowId: other.flowId },
        { projectId, actorUserId: null },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });
});

describe("task relations (ADR-078 D4/D5)", () => {
  async function seedPair(taskKey: string) {
    const { projectId, flowId, slug } = await seedProject(taskKey);
    const creator = await seedUser();
    const a = await createTask(
      { title: "task A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );
    const b = await createTask(
      { title: "task B", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    return { projectId, flowId, slug, creator, a, b };
  }

  const userActor = (id: string) => ({ type: "user" as const, id });

  it("adds a relation with relation_added activity carrying KEY-N refs", async () => {
    const { projectId, creator, a, b } = await seedPair("REL");

    const result = await addTaskRelation(
      {
        projectId,
        fromTaskId: a.taskId,
        kind: "blocks",
        toTaskId: b.taskId,
        actor: userActor(creator),
      },
      db,
    );

    expect(result.created).toBe(true);

    const activity = await rowsOf(
      "task_activity",
      `task_id = '${a.taskId}' and event_kind = 'relation_added'`,
    );

    expect(activity).toHaveLength(1);
    expect(activity[0].payload).toMatchObject({
      kind: "blocks",
      fromRef: "REL-1",
      toRef: "REL-2",
    });
  });

  it("duplicate add is an idempotent no-op without a second activity row", async () => {
    const { projectId, creator, a, b } = await seedPair("DUP");
    const input = {
      projectId,
      fromTaskId: a.taskId,
      kind: "blocks" as const,
      toTaskId: b.taskId,
      actor: userActor(creator),
    };

    expect((await addTaskRelation(input, db)).created).toBe(true);
    expect((await addTaskRelation(input, db)).created).toBe(false);

    const activity = await rowsOf(
      "task_activity",
      `task_id = '${a.taskId}' and event_kind = 'relation_added'`,
    );

    expect(activity).toHaveLength(1);
  });

  it("rejects self-relations and a mis-owned from-end with CONFIG", async () => {
    const first = await seedPair("XPA");
    const second = await seedPair("XPB");

    await expect(
      addTaskRelation(
        {
          projectId: first.projectId,
          fromTaskId: first.a.taskId,
          kind: "blocks",
          toTaskId: first.a.taskId,
          actor: userActor(first.creator),
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // ADR-155 superseded the same-project refusal: the surviving ownership rule
    // is that the row belongs to the FROM-task's project, so a mis-owned
    // projectId is the refusal — the to-end may legitimately differ.
    await expect(
      addTaskRelation(
        {
          projectId: second.projectId,
          fromTaskId: first.a.taskId,
          kind: "blocks",
          toTaskId: second.a.taskId,
          actor: userActor(first.creator),
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("rejects a missing counterpart with PRECONDITION", async () => {
    const { projectId, creator, a } = await seedPair("MIS");

    await expect(
      addTaskRelation(
        {
          projectId,
          fromTaskId: a.taskId,
          kind: "blocks",
          toTaskId: newId(),
          actor: userActor(creator),
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
  });

  it("remove deletes the row, writes relation_removed, and is idempotent", async () => {
    const { projectId, creator, a, b } = await seedPair("REM");
    const input = {
      projectId,
      fromTaskId: a.taskId,
      kind: "blocks" as const,
      toTaskId: b.taskId,
      actor: userActor(creator),
    };

    await addTaskRelation(input, db);
    expect((await removeTaskRelation(input, db)).removed).toBe(true);
    expect((await removeTaskRelation(input, db)).removed).toBe(false);

    const removedActivity = await rowsOf(
      "task_activity",
      `task_id = '${a.taskId}' and event_kind = 'relation_removed'`,
    );

    expect(removedActivity).toHaveLength(1);
  });

  it("computes open blockers per the D5 predicate (Done AND Abandoned release)", async () => {
    const { projectId, creator, a, b } = await seedPair("BLK");

    // A blocks B → B is blocked while A is Backlog/InFlight.
    await addTaskRelation(
      {
        projectId,
        fromTaskId: a.taskId,
        kind: "blocks",
        toTaskId: b.taskId,
        actor: userActor(creator),
      },
      db,
    );

    let blockers = await getOpenRelationBlockers([b.taskId], db);

    expect(blockers.get(b.taskId)).toEqual([
      { taskId: a.taskId, key: "BLK", number: 1 },
    ]);

    // Done releases.
    await db
      .update(schema.tasks)
      .set({ status: "Done" })
      .where(eq(schema.tasks.id, a.taskId));
    blockers = await getOpenRelationBlockers([b.taskId], db);
    expect(blockers.get(b.taskId)).toBeUndefined();

    // Abandoned releases too — a discarded blocker must not deadlock.
    await db
      .update(schema.tasks)
      .set({ status: "Abandoned" })
      .where(eq(schema.tasks.id, a.taskId));
    blockers = await getOpenRelationBlockers([b.taskId], db);
    expect(blockers.get(b.taskId)).toBeUndefined();
  });

  it("depends_on gates the from-end; parent_of never gates", async () => {
    const { projectId, flowId, creator, a, b } = await seedPair("DEP");
    const c = await createTask(
      { title: "task C", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    await addTaskRelation(
      {
        projectId,
        fromTaskId: a.taskId,
        kind: "depends_on",
        toTaskId: b.taskId,
        actor: userActor(creator),
      },
      db,
    );
    await addTaskRelation(
      {
        projectId,
        fromTaskId: a.taskId,
        kind: "parent_of",
        toTaskId: c.taskId,
        actor: userActor(creator),
      },
      db,
    );

    const blockers = await getOpenRelationBlockers(
      [a.taskId, b.taskId, c.taskId],
      db,
    );

    // A depends_on B (B open) blocks A; parent_of never blocks anyone.
    expect(blockers.get(a.taskId)).toEqual([
      { taskId: b.taskId, key: "DEP", number: 2 },
    ]);
    expect(blockers.get(b.taskId)).toBeUndefined();
    expect(blockers.get(c.taskId)).toBeUndefined();
  });

  it("requires is SUCCESS-gated — only Done releases (Abandoned still blocks), unlike depends_on", async () => {
    const { projectId, creator, a, b } = await seedPair("REQ");

    // B requires A → B blocked until A is Done.
    await addTaskRelation(
      {
        projectId,
        fromTaskId: b.taskId,
        kind: "requires",
        toTaskId: a.taskId,
        actor: userActor(creator),
      },
      db,
    );

    // Backlog (the default) blocks.
    let blockers = await getOpenRelationBlockers([b.taskId], db);

    expect(blockers.get(b.taskId)).toEqual([
      { taskId: a.taskId, key: "REQ", number: 1 },
    ]);

    // InFlight blocks.
    await db
      .update(schema.tasks)
      .set({ status: "InFlight" })
      .where(eq(schema.tasks.id, a.taskId));
    blockers = await getOpenRelationBlockers([b.taskId], db);
    expect(blockers.get(b.taskId)).toEqual([
      { taskId: a.taskId, key: "REQ", number: 1 },
    ]);

    // Abandoned STILL blocks — the success-gate keeps a failed dependency from
    // releasing the dependent (the contrast with depends_on).
    await db
      .update(schema.tasks)
      .set({ status: "Abandoned" })
      .where(eq(schema.tasks.id, a.taskId));
    blockers = await getOpenRelationBlockers([b.taskId], db);
    expect(blockers.get(b.taskId)).toEqual([
      { taskId: a.taskId, key: "REQ", number: 1 },
    ]);

    // Done is the ONLY release.
    await db
      .update(schema.tasks)
      .set({ status: "Done" })
      .where(eq(schema.tasks.id, a.taskId));
    blockers = await getOpenRelationBlockers([b.taskId], db);
    expect(blockers.get(b.taskId)).toBeUndefined();
  });

  // ADR-112 dedup substrate: `duplicate_of` is a non-blocking annotation —
  // the CHECK accepts it, add/remove are idempotent, and it is NEVER a launch
  // blocker (a task that is ONLY duplicate_of-linked stays launchable).
  it("duplicate_of persists (CHECK accepts), removes idempotently, and is NEVER a blocker", async () => {
    const { projectId, creator, a, b } = await seedPair("DUPOF");

    const input = {
      projectId,
      fromTaskId: a.taskId,
      kind: "duplicate_of" as const,
      toTaskId: b.taskId,
      actor: userActor(creator),
    };

    // CHECK accepts the new kind; activity recorded.
    expect((await addTaskRelation(input, db)).created).toBe(true);

    const persisted = await rowsOf(
      "task_relations",
      `from_task_id = '${a.taskId}' and kind = 'duplicate_of' and to_task_id = '${b.taskId}'`,
    );

    expect(persisted).toHaveLength(1);

    // duplicate_of is queried by neither the incoming (blocks) nor the
    // outgoing (depends_on/requires) blocker arm → never gates launch, in
    // EITHER direction, regardless of counterpart status.
    let blockersA = await getOpenRelationBlockers([a.taskId], db);
    let blockersB = await getOpenRelationBlockers([b.taskId], db);

    expect(blockersA.get(a.taskId)).toBeUndefined();
    expect(blockersB.get(b.taskId)).toBeUndefined();

    // Even with the counterpart Backlog/InFlight (the statuses that gate
    // blocks/depends_on/requires), a duplicate_of edge stays non-blocking.
    await db
      .update(schema.tasks)
      .set({ status: "InFlight" })
      .where(eq(schema.tasks.id, b.taskId));
    blockersA = await getOpenRelationBlockers([a.taskId], db);
    expect(blockersA.get(a.taskId)).toBeUndefined();

    await db
      .update(schema.tasks)
      .set({ status: "InFlight" })
      .where(eq(schema.tasks.id, a.taskId));
    blockersB = await getOpenRelationBlockers([b.taskId], db);
    expect(blockersB.get(b.taskId)).toBeUndefined();

    // Remove is idempotent.
    expect((await removeTaskRelation(input, db)).removed).toBe(true);
    expect((await removeTaskRelation(input, db)).removed).toBe(false);
  });

  it("tasks.triage_status accepts and round-trips 'flagged'", async () => {
    const { a } = await seedPair("FLAG");

    await db
      .update(schema.tasks)
      .set({ triageStatus: "flagged", triageFlagOrigin: "explicit" })
      .where(eq(schema.tasks.id, a.taskId));

    const rows = await rowsOf("tasks", `id = '${a.taskId}'`);

    expect(rows).toHaveLength(1);
    expect(rows[0].triage_status).toBe("flagged");
    expect(rows[0].triage_flag_origin).toBe("explicit");
  });

  it("getTaskRelations returns both directions with the counterpart ref", async () => {
    const { projectId, creator, a, b } = await seedPair("DIR");

    await addTaskRelation(
      {
        projectId,
        fromTaskId: a.taskId,
        kind: "blocks",
        toTaskId: b.taskId,
        actor: userActor(creator),
      },
      db,
    );

    const ofA = await getTaskRelations(a.taskId, db);
    const ofB = await getTaskRelations(b.taskId, db);

    expect(ofA).toHaveLength(1);
    expect(ofA[0]).toMatchObject({
      direction: "out",
      kind: "blocks",
      other: { taskId: b.taskId, key: "DIR", number: 2, title: "task B" },
    });
    expect(ofB).toHaveLength(1);
    expect(ofB[0]).toMatchObject({
      direction: "in",
      kind: "blocks",
      other: { taskId: a.taskId, key: "DIR", number: 1 },
    });
  });
});

describe("comment pipeline (ADR-078 D6/D7/D8/D9)", () => {
  it("stores the body with resolvable mentions expanded; unresolved stay literal", async () => {
    const { projectId, flowId, slug } = await seedProject("EXP");
    const creator = await seedUser();
    const a = await createTask(
      { title: "commented", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );
    const b = await createTask(
      { title: "mentioned", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    const { comment } = await addTaskComment(
      {
        taskId: a.taskId,
        body: `depends on EXP-${b.number} and GHOST-99 but not \`EXP-${b.number}\``,
        actor: { type: "user", id: creator },
      },
      db,
    );

    expect(comment.body).toBe(
      `depends on [EXP-2](/projects/${slug}/tasks/2) and GHOST-99 but not \`EXP-2\``,
    );
  });

  it("writes comment_added on the task and task_mentioned on each mentioned task", async () => {
    const { projectId, flowId } = await seedProject("EVT");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );
    const b = await createTask(
      { title: "B", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    const { comment } = await addTaskComment(
      {
        taskId: a.taskId,
        body: `see EVT-${b.number}`,
        actor: { type: "user", id: creator },
      },
      db,
    );

    const added = await rowsOf(
      "task_activity",
      `task_id = '${a.taskId}' and event_kind = 'comment_added'`,
    );

    expect(added).toHaveLength(1);
    expect(added[0].payload).toMatchObject({ commentId: comment.id });

    const mentioned = await rowsOf(
      "task_activity",
      `task_id = '${b.taskId}' and event_kind = 'task_mentioned'`,
    );

    expect(mentioned).toHaveLength(1);
    expect(mentioned[0].payload).toMatchObject({
      fromTaskId: a.taskId,
      fromKey: "EVT-1",
      commentId: comment.id,
    });
  });

  it("auto-subscribes commenter (first reason wins) and the mentioned task's creator (D8)", async () => {
    const { projectId, flowId } = await seedProject("SUB");
    const creatorA = await seedUser();
    const creatorB = await seedUser();
    const commenter = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creatorA },
      db,
    );
    const b = await createTask(
      { title: "B", prompt: "p", flowId },
      { projectId, actorUserId: creatorB },
      db,
    );

    await addTaskComment(
      {
        taskId: a.taskId,
        body: `cc SUB-${b.number}`,
        actor: { type: "user", id: commenter },
      },
      db,
    );

    const subs = await rowsOf(
      "task_subscribers",
      `task_id = '${a.taskId}' order by created_at, id`,
    );
    const byId = new Map(subs.map((s) => [s.subscriber_id, s.reason]));

    expect(byId.get(creatorA)).toBe("creator");
    expect(byId.get(commenter)).toBe("commenter");
    // D8 mention rule: B's creator joins task A's audience.
    expect(byId.get(creatorB)).toBe("mentioned");

    // First reason wins: the creator commenting later keeps reason=creator.
    await addTaskComment(
      {
        taskId: a.taskId,
        body: "follow-up",
        actor: { type: "user", id: creatorA },
      },
      db,
    );
    const after = await rowsOf(
      "task_subscribers",
      `task_id = '${a.taskId}' and subscriber_id = '${creatorA}'`,
    );

    expect(after).toHaveLength(1);
    expect(after[0].reason).toBe("creator");
  });

  it("fans out to subscribers excluding the actor, with source_ref", async () => {
    const { projectId, flowId } = await seedProject("FAN");
    const creator = await seedUser();
    const watcher1 = await seedUser();
    const watcher2 = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    // Manual watchers join the audience.
    for (const watcher of [watcher1, watcher2]) {
      await db.insert(schema.taskSubscribers).values({
        id: newId(),
        taskId: a.taskId,
        subscriberType: "user",
        subscriberId: watcher,
        reason: "manual",
      });
    }

    const { comment } = await addTaskComment(
      {
        taskId: a.taskId,
        body: "ping",
        actor: { type: "user", id: creator },
      },
      db,
    );

    const items = await rowsOf(
      "inbox_items",
      `task_id = '${a.taskId}' and event_kind = 'comment_added'`,
    );

    // creator (actor) excluded; both watchers notified.
    expect(items).toHaveLength(2);
    expect(new Set(items.map((i) => i.recipient_id))).toEqual(
      new Set([watcher1, watcher2]),
    );
    for (const item of items) {
      expect(item.recipient_type).toBe("user");
      expect(item.read_at).toBeNull();
      expect(item.source_ref).toMatchObject({
        kind: "comment",
        taskId: a.taskId,
        commentId: comment.id,
      });
    }
  });

  it("fans task_mentioned out to the MENTIONED task's subscribers", async () => {
    const { projectId, flowId } = await seedProject("MFN");
    const creatorA = await seedUser();
    const creatorB = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creatorA },
      db,
    );
    const b = await createTask(
      { title: "B", prompt: "p", flowId },
      { projectId, actorUserId: creatorB },
      db,
    );

    await addTaskComment(
      {
        taskId: a.taskId,
        body: `relates to MFN-${b.number}`,
        actor: { type: "user", id: creatorA },
      },
      db,
    );

    const items = await rowsOf(
      "inbox_items",
      `task_id = '${b.taskId}' and event_kind = 'task_mentioned'`,
    );

    // B's audience is its creator; the actor (creatorA) is excluded anyway.
    expect(items).toHaveLength(1);
    expect(items[0].recipient_id).toBe(creatorB);
    expect(items[0].source_ref).toMatchObject({
      kind: "mention",
      taskId: b.taskId,
    });
  });

  it("system actors comment without subscribing; fanout reaches every subscriber", async () => {
    const { projectId, flowId } = await seedProject("SYC");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    const { comment } = await addTaskComment(
      {
        taskId: a.taskId,
        body: "automated note",
        actor: { type: "system", id: null },
        activityPayloadExtra: { via: "ext", tokenId: "tok-1" },
      },
      db,
    );

    expect(comment.actorType).toBe("system");
    expect(comment.actorId).toBeNull();

    const added = await rowsOf(
      "task_activity",
      `task_id = '${a.taskId}' and event_kind = 'comment_added'`,
    );

    expect(added[0].payload).toMatchObject({ via: "ext", tokenId: "tok-1" });

    const subs = await rowsOf(
      "task_subscribers",
      `task_id = '${a.taskId}' and reason = 'commenter'`,
    );

    expect(subs).toHaveLength(0);

    const items = await rowsOf(
      "inbox_items",
      `task_id = '${a.taskId}' and event_kind = 'comment_added'`,
    );

    // The creator subscriber is notified; the system actor matches nobody.
    expect(items).toHaveLength(1);
    expect(items[0].recipient_id).toBe(creator);
  });

  it("self-mention expands the link but produces no extra activity or fanout", async () => {
    const { projectId, flowId, slug } = await seedProject("SLF");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    const { comment } = await addTaskComment(
      {
        taskId: a.taskId,
        body: `this is SLF-${a.number}`,
        actor: { type: "user", id: creator },
      },
      db,
    );

    expect(comment.body).toBe(`this is [SLF-1](/projects/${slug}/tasks/1)`);

    const mentioned = await rowsOf(
      "task_activity",
      `task_id = '${a.taskId}' and event_kind = 'task_mentioned'`,
    );

    expect(mentioned).toHaveLength(0);
  });

  // ADR-151 — agent mentions ride the same transaction and MUST NOT touch the
  // human notification substrate.
  it("expands an agent mention, records it on the activity + event, and creates NO inbox or subscriber row", async () => {
    const { projectId, flowId } = await seedProject("AGM");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    await seedSummonableAgent(projectId, "core", "triager");

    const inboxBefore = (await rowsOf("inbox_items", `task_id = '${a.taskId}'`))
      .length;
    const { comment, mentionedAgents } = await addTaskComment(
      {
        taskId: a.taskId,
        body: "@core:triager and @ghost please look",
        actor: { type: "user", id: creator },
      },
      db,
    );

    expect(comment.body).toBe(
      "[@core:triager](/agents/core:triager) and @ghost please look",
    );
    expect(mentionedAgents).toEqual([
      { id: "core:triager", name: "triager", summonable: true },
    ]);

    const activity = await rowsOf(
      "task_activity",
      `task_id = '${a.taskId}' and event_kind = 'comment_added'`,
    );

    expect(activity[0].payload).toMatchObject({
      commentId: comment.id,
      mentionedAgents: [
        { id: "core:triager", name: "triager", summonable: true },
      ],
    });

    const events = await rowsOf(
      "domain_events",
      `task_id = '${a.taskId}' and kind = 'task.comment_added'`,
    );

    expect(events[0].payload.mentionedAgentIds).toEqual(["core:triager"]);

    // The agent is never a notification recipient (Expectation 8).
    const inboxAfter = await rowsOf("inbox_items", `task_id = '${a.taskId}'`);
    const subscribers = await rowsOf(
      "task_subscribers",
      `task_id = '${a.taskId}'`,
    );

    expect(inboxAfter).toHaveLength(inboxBefore);
    expect(
      subscribers.every((row: any) => row.subscriber_type === "user"),
    ).toBe(true);
  });

  it("omits mentionedAgents / mentionedAgentIds entirely when nothing resolved", async () => {
    const { projectId, flowId } = await seedProject("NOM");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    const { comment, mentionedAgents } = await addTaskComment(
      {
        taskId: a.taskId,
        body: "plain text",
        actor: { type: "user", id: creator },
      },
      db,
    );

    expect(mentionedAgents).toEqual([]);

    const activity = await rowsOf(
      "task_activity",
      `task_id = '${a.taskId}' and event_kind = 'comment_added'`,
    );
    const events = await rowsOf(
      "domain_events",
      `task_id = '${a.taskId}' and kind = 'task.comment_added'`,
    );

    expect(activity[0].payload).toEqual({ commentId: comment.id });
    expect("mentionedAgentIds" in events[0].payload).toBe(false);
  });

  it("dedupes a doubly-mentioned agent to one id while expanding both occurrences", async () => {
    const { projectId, flowId } = await seedProject("DPA");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    await seedSummonableAgent(projectId, "core", "triager");

    const { comment, mentionedAgents } = await addTaskComment(
      {
        taskId: a.taskId,
        // The canonical id and the bare stem name the SAME agent.
        body: "@core:triager then @triager",
        actor: { type: "user", id: creator },
      },
      db,
    );

    expect(comment.body).toBe(
      "[@core:triager](/agents/core:triager) then [@core:triager](/agents/core:triager)",
    );
    expect(mentionedAgents.map((m) => m.id)).toEqual(["core:triager"]);
  });

  it("reports summonable:false for an attached agent with no mention binding", async () => {
    const { projectId, flowId } = await seedProject("NSU");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    await seedSummonableAgent(projectId, "core", "reviewer", {
      mentionBinding: false,
    });

    const { comment, mentionedAgents } = await addTaskComment(
      {
        taskId: a.taskId,
        body: "@core:reviewer fyi",
        actor: { type: "user", id: creator },
      },
      db,
    );

    // The chip still renders — the footnote is what explains the difference.
    expect(comment.body).toBe("[@core:reviewer](/agents/core:reviewer) fyi");
    expect(mentionedAgents).toEqual([
      { id: "core:reviewer", name: "reviewer", summonable: false },
    ]);
  });

  // ADR-151 D11 — the `summonable` flag is ASYMMETRIC and the response is a
  // write-time report, never an acceptance receipt. A self-mention is the
  // cheapest proof: the write path legitimately reports `summonable: true`
  // (the handle resolved, the operator grant is in place) while the consumer
  // skips the launch outright. The no-run half is decision-table row 3 in
  // lib/agents/__tests__/triggers.integration.test.ts — asserted THERE, so
  // this case owns only the write-time half.
  it("reports summonable:true for a self-mention the consumer will skip", async () => {
    const { projectId, flowId } = await seedProject("SLM");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );
    const agentId = await seedSummonableAgent(projectId, "core", "triager");

    const { comment, mentionedAgents } = await addTaskComment(
      {
        taskId: a.taskId,
        // The agent mentions ITSELF.
        body: "@core:triager ping",
        actor: { type: "agent", id: agentId },
      },
      db,
    );

    expect(comment.actorType).toBe("agent");
    expect(comment.body).toBe("[@core:triager](/agents/core:triager) ping");
    expect(mentionedAgents).toEqual([
      { id: "core:triager", name: "triager", summonable: true },
    ]);

    // The event still carries the id — the consumer, not the write path, is
    // what declines to act on it.
    const events = await rowsOf(
      "domain_events",
      `task_id = '${a.taskId}' and kind = 'task.comment_added'`,
    );

    expect(events[0].payload.mentionedAgentIds).toEqual(["core:triager"]);
    expect(events[0].actor_type).toBe("agent");
    expect(events[0].actor_id).toBe(agentId);
  });

  it("rejects a comment on a missing task with PRECONDITION", async () => {
    await expect(
      addTaskComment(
        { taskId: newId(), body: "x", actor: { type: "system", id: null } },
        db,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
  });

  it("lists comments ascending with paging", async () => {
    const { projectId, flowId } = await seedProject("LST");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    for (let i = 1; i <= 5; i += 1) {
      await addTaskComment(
        {
          taskId: a.taskId,
          body: `comment ${i}`,
          actor: { type: "user", id: creator },
        },
        db,
      );
    }

    const all = await listTaskComments(a.taskId, undefined, db);

    expect(all.map((c) => c.body)).toEqual([
      "comment 1",
      "comment 2",
      "comment 3",
      "comment 4",
      "comment 5",
    ]);

    const page = await listTaskComments(a.taskId, { limit: 2, offset: 2 }, db);

    expect(page.map((c) => c.body)).toEqual(["comment 3", "comment 4"]);
  });

  it("runs the whole pipeline atomically — a poisoned step leaves no partial writes", async () => {
    const { projectId, flowId } = await seedProject("ATM");
    const creator = await seedUser();
    const a = await createTask(
      { title: "A", prompt: "p", flowId },
      { projectId, actorUserId: creator },
      db,
    );

    // Sabotage the fanout target inside the tx by violating the CHECK: an
    // actor pair with type system + non-null id cannot be inserted, so the
    // comment insert itself fails — assert nothing else committed.
    await expect(
      addTaskComment(
        {
          taskId: a.taskId,
          body: "poisoned",
          // FIXME(any): deliberately invalid pair to trip the DB CHECK.
          actor: { type: "system", id: "not-null" } as never,
        },
        db,
      ),
    ).rejects.toThrow();

    const comments = await rowsOf("task_comments", `task_id = '${a.taskId}'`);
    const activity = await rowsOf(
      "task_activity",
      `task_id = '${a.taskId}' and event_kind = 'comment_added'`,
    );
    const items = await rowsOf("inbox_items", `task_id = '${a.taskId}'`);

    expect(comments).toHaveLength(0);
    expect(activity).toHaveLength(0);
    expect(items).toHaveLength(0);
  });
});

describe("cross-project relations (ADR-155)", () => {
  const userActor = (id: string) => ({ type: "user" as const, id });

  async function seedCrossPair(fromKey: string, toKey: string) {
    const creator = await seedUser();
    const src = await seedProject(fromKey);
    const dst = await seedProject(toKey);
    const a = await createTask(
      { title: "task A", prompt: "p", flowId: src.flowId },
      { projectId: src.projectId, actorUserId: creator },
      db,
    );
    const b = await createTask(
      { title: "task B", prompt: "p", flowId: dst.flowId },
      { projectId: dst.projectId, actorUserId: creator },
      db,
    );

    return { creator, src, dst, a, b };
  }

  it("creates a cross-project relation owned by the from-task's project", async () => {
    const { creator, src, dst, a, b } = await seedCrossPair("XVA", "XVB");

    await expect(
      addTaskRelation(
        {
          projectId: src.projectId,
          fromTaskId: a.taskId,
          kind: "blocks",
          toTaskId: b.taskId,
          actor: userActor(creator),
        },
        db,
      ),
    ).resolves.toEqual({ created: true });

    const rows = await rowsOf("task_relations", `from_task_id = '${a.taskId}'`);

    expect(rows).toHaveLength(1);
    expect(rows[0].project_id).toBe(src.projectId);
    expect(rows[0].project_id).not.toBe(dst.projectId);
  });

  it("renders each end with the counterpart's OWN task_key", async () => {
    const { creator, src, a, b } = await seedCrossPair("XQA", "XQB");

    await addTaskRelation(
      {
        projectId: src.projectId,
        fromTaskId: a.taskId,
        kind: "blocks",
        toTaskId: b.taskId,
        actor: userActor(creator),
      },
      db,
    );

    const ofA = await getTaskRelations(a.taskId, db);
    const ofB = await getTaskRelations(b.taskId, db);

    expect(ofA[0]).toMatchObject({
      direction: "out",
      other: { taskId: b.taskId, key: "XQB" },
    });
    expect(ofB[0]).toMatchObject({
      direction: "in",
      other: { taskId: a.taskId, key: "XQA" },
    });
  });

  it("reports a cross-project blocker carrying the blocker's own KEY-N", async () => {
    const { creator, src, a, b } = await seedCrossPair("XRA", "XRB");

    await addTaskRelation(
      {
        projectId: src.projectId,
        fromTaskId: a.taskId,
        kind: "blocks",
        toTaskId: b.taskId,
        actor: userActor(creator),
      },
      db,
    );

    const blockers = await getOpenRelationBlockers([b.taskId], db);

    expect(blockers.get(b.taskId)).toEqual([
      { taskId: a.taskId, key: "XRA", number: 1 },
    ]);
  });

  it("keeps `requires` success-gated across projects: Abandoned still blocks", async () => {
    const { creator, dst, a, b } = await seedCrossPair("XSA", "XSB");

    // B (project XSB) requires A (project XSA): A must SUCCEED to release B.
    await addTaskRelation(
      {
        projectId: dst.projectId,
        fromTaskId: b.taskId,
        kind: "requires",
        toTaskId: a.taskId,
        actor: userActor(creator),
      },
      db,
    );

    await db
      .update(schema.tasks)
      .set({ status: "Abandoned" })
      .where(eq(schema.tasks.id, a.taskId));

    const blockers = await getOpenRelationBlockers([b.taskId], db);

    expect(blockers.get(b.taskId)).toEqual([
      { taskId: a.taskId, key: "XSA", number: 1 },
    ]);
  });

  it("resolves a KEY-N ref against the platform-unique projects.task_key", async () => {
    const { dst, b } = await seedCrossPair("XTA", "XTB");

    const hit = await resolveTaskByKeyRef("XTB-1", db);

    expect(hit).not.toBeNull();
    expect(hit!.task.id).toBe(b.taskId);
    expect(hit!.project.id).toBe(dst.projectId);
    expect(hit!.project.taskKey).toBe("XTB");
  });

  it("returns null for an unknown key and for an unknown number", async () => {
    await seedCrossPair("XUA", "XUB");

    await expect(resolveTaskByKeyRef("NOSUCH-1", db)).resolves.toBeNull();
    await expect(resolveTaskByKeyRef("XUB-9999", db)).resolves.toBeNull();
  });
});
