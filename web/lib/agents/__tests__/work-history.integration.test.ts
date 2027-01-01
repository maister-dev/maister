import type { PoolClient } from "pg";
import type { Db } from "@/lib/execution-host/db";
import type {
  AgentTargetIdentity,
  AgentTargetWitness,
} from "@/lib/tasks/execution-witness-types";
import type { DelegationSeedCtx } from "@/test-support/delegation-seed";
import type { PostgresTestDbTemplate } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { DELETE as detach } from "@/app/api/projects/[slug]/agents/[agentId]/route";
import {
  getAgentActivityDetail,
  listDetachedProjectAgents,
  requireAgentWorkAccess,
  resolveAgentActivityAccess,
} from "@/lib/agents/activity-access";
import { utcTimestamp } from "@/lib/agents/activity-queries";
import { readWorkReference } from "@/lib/agent-conversations/work-reference";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { detachAgent } from "@/lib/agents/project-links";
import { searchProjectAgentWork } from "@/lib/agents/work-history";
import { projectAgentWorkBatchSql } from "@/lib/agents/work-history-query";
import { getProjectAgentWork } from "@/lib/agents/work-outcomes";
import * as schema from "@/lib/db/schema";
import {
  getTaskDetail,
  readTaskAgentParticipants,
} from "@/lib/queries/task-detail";
import { createTask, updateTask } from "@/lib/services/tasks";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import {
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { insertActivePrincipal } from "@/test-support/active-principal";
import {
  insertAssignedTask,
  insertAssignedTaskInTransaction,
} from "@/test-support/assigned-task";
import {
  seedAgent,
  startDelegationCase,
  startGitDelegationCase,
} from "@/test-support/delegation-seed";
import { seedProject } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  addProjectMember,
  removeProjectMember,
} from "@/test-support/librarian-seed";
import { startMainPostgresTestDbTemplate } from "@/test-support/pg-container";
import { pinCompletionAgents } from "@/test-support/agent-completion";
import { seedAgentPublication } from "@/test-support/project-agent-publication";
import { expectWebApiContract } from "@/test-support/web-api-contract";

let template: PostgresTestDbTemplate;
let ctx: DelegationSeedCtx;
let actorUserId: string;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => ctx.db,
}));
vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: actorUserId } }),
}));

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "project_agent_work_history",
  });
}, 180_000);

afterAll(async () => {
  await template?.stop();
});

async function seedDeveloper(id: string): Promise<AgentTargetIdentity> {
  const agentId = await seedAgent(ctx, { id });

  await writeFile(
    join(ctx.agentsRoot, "maister-agents", `${id}.md`),
    `---
name: ${id}
description: d
kind: code_delivery
workspace: worktree
mode: session
triggers: [manual]
risk_tier: read_only
---
Do the thing.
`,
  );
  await ctx.pool.query(
    "UPDATE agents SET workspace = 'worktree' WHERE id = $1",
    [agentId],
  );
  const {
    rows: [link],
  } = await ctx.pool.query<{ id: string }>(
    "UPDATE agent_project_links SET task_participation = 'manual' WHERE agent_id = $1 RETURNING id",
    [agentId],
  );

  return { agentId, linkId: link.id };
}

function transition(
  previousTargetRevision: number,
  previous: AgentTargetIdentity | null,
  next: AgentTargetIdentity | null,
): AgentTargetWitness {
  return {
    version: 1,
    previousTargetRevision,
    nextTargetRevision: previousTargetRevision + 1,
    previous,
    next,
  };
}

async function rejectWrite(
  constraint: string,
  write: (client: PoolClient) => Promise<void>,
): Promise<void> {
  const client = await ctx.pool.connect();

  try {
    await client.query("BEGIN");
    const commit = async () => {
      await write(client);
      await client.query("COMMIT");
    };

    await expect(commit()).rejects.toMatchObject({
      code:
        constraint === "task_activity_agent_target_revision_uq"
          ? "23505"
          : "23514",
      constraint,
    });
  } finally {
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  }
}

async function verifyProtectedTransition(
  taskId: string,
  first: AgentTargetIdentity,
  second: AgentTargetIdentity,
): Promise<void> {
  const foreignProject = await seedProject(ctx.db);
  const {
    rows: [foreign],
  } = await ctx.pool.query<{ id: string }>(
    `INSERT INTO agent_project_links(id, project_id, agent_id)
      VALUES (gen_random_uuid(), $1, $2) RETURNING id`,
    [foreignProject, first.agentId],
  );
  const assign = async (client: PoolClient) => {
    const { rowCount } = await client.query(
      `UPDATE tasks SET assigned_agent_link_id = $2, target_revision = 3,
           revision = revision + 1 WHERE id = $1 AND target_revision = 2`,
      [taskId, first.linkId],
    );

    expect(rowCount).toBe(1);
  };

  await rejectWrite(
    "project_agent_work_history_writer_capability",
    async (client) => {
      await client.query(
        "SET LOCAL maister.project_agent_work_history_writer = 'v0'",
      );
      await assign(client);
    },
  );
  await rejectWrite("task_agent_target_witness_required", assign);
  await rejectWrite(
    "task_activity_agent_target_revision_uq",
    async (client) => {
      await client.query(
        `INSERT INTO task_activity(id, task_id, project_id, actor_type, actor_id, event_kind, payload, agent_target_witness)
         SELECT gen_random_uuid(), task_id, project_id, actor_type, actor_id, event_kind, payload, agent_target_witness
         FROM task_activity WHERE task_id = $1 AND event_kind = 'execution_target_changed'
         AND payload->>'nextTargetRevision' = '2'`,
        [taskId],
      );
    },
  );
  for (const patch of [
    "agent_target_witness = NULL",
    "created_at = created_at + interval '1 day'",
    'payload = payload || \'{"reason":"forged"}\'::jsonb',
  ]) {
    await rejectWrite("task_agent_target_witness_immutable", async (client) => {
      await client.query(
        `UPDATE task_activity SET ${patch}
         WHERE task_id = $1 AND event_kind = 'execution_target_changed'`,
        [taskId],
      );
    });
  }
  const valid = transition(2, null, first);

  for (const [constraint, witness, projectId] of [
    ["task_agent_target_witness_required", null, ctx.projectId],
    [
      "task_agent_target_witness_shape",
      { ...valid, unexpected: 1 },
      ctx.projectId,
    ],
    [
      "task_agent_target_witness_binding",
      transition(2, null, { ...first, agentId: second.agentId }),
      ctx.projectId,
    ],
    [
      "task_agent_target_witness_binding",
      transition(2, null, { ...first, linkId: foreign.id }),
      ctx.projectId,
    ],
    ["task_agent_target_witness_binding", valid, foreignProject],
  ] as const) {
    await rejectWrite(constraint, async (client) => {
      await assign(client);
      const payload = {
        previousTarget: { kind: "unassigned" },
        nextTarget: {
          kind: "agent",
          attachmentId: witness?.next?.linkId ?? first.linkId,
        },
        previousTargetRevision: 2,
        nextTargetRevision: 3,
        targetSource: "explicit",
        viaLegacyFlowId: false,
      };

      await client.query(
        `INSERT INTO task_activity(id, task_id, project_id, actor_type, event_kind, payload, agent_target_witness)
         VALUES (gen_random_uuid(), $1, $2, 'system', 'execution_target_changed', $3, $4)`,
        [taskId, projectId, payload, witness],
      );
    });
  }
}

it("IT-AWH-01 preserves both identities through reassignment, clear and reviewed detach without a Run", async () => {
  ctx = await startDelegationCase(template);
  const { pool, db, projectId } = ctx;
  const owner = await insertActivePrincipal(db, { role: "member" });

  actorUserId = owner.id;
  await addProjectMember(db, { projectId, userId: owner.id, role: "owner" });
  const {
    rows: [project],
  } = await pool.query<{ slug: string }>(
    "SELECT slug FROM projects WHERE id = $1",
    [projectId],
  );
  const first = await seedDeveloper("first");
  const second = await seedDeveloper("second");
  const create = (linkId: string) =>
    createTask(
      {
        title: "Unattempted task",
        prompt: "Check the deployment process",
        executionTarget: { kind: "agent", attachmentId: linkId },
      },
      { projectId, actorUserId },
      db,
    );
  const assigned = await create(first.linkId);
  const cleared = await create(first.linkId);

  await updateTask(
    assigned.taskId,
    projectId,
    {
      expectedTargetRevision: 1,
      executionTarget: { kind: "agent", attachmentId: second.linkId },
      actorUserId,
    },
    db,
  );
  await updateTask(
    cleared.taskId,
    projectId,
    {
      expectedTargetRevision: 1,
      executionTarget: { kind: "unassigned" },
      actorUserId,
    },
    db,
  );

  const { guard } = await readBindingImpact(db, {
    projectId,
    agentId: second.agentId,
  });
  const params = {
    slug: project.slug,
    agentId: encodeURIComponent(second.agentId),
  };
  const origin = "http://localhost";

  vi.stubEnv("AUTH_URL", origin);
  const response = await detach(
    new NextRequest(
      `${origin}/api/projects/${params.slug}/agents/${params.agentId}`,
      {
        method: "DELETE",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ review: guard, clearAssignedTasks: true }),
      },
    ),
    { params: Promise.resolve(params) },
  );

  expect(response.status, await response.text()).toBe(204);
  expect((await pool.query("SELECT id FROM runs")).rows).toEqual([]);
  const history = async (taskId: string) => {
    const { rows } = await pool.query<{ witness: AgentTargetWitness | null }>(
      `SELECT to_jsonb(a)->'agent_target_witness' AS witness FROM task_activity a
       WHERE task_id = $1 AND event_kind = 'execution_target_changed'
       ORDER BY (payload->>'nextTargetRevision')::int`,
      [taskId],
    );

    return rows.map(({ witness }) => witness);
  };

  expect(await history(assigned.taskId)).toEqual([
    transition(0, null, first),
    transition(1, first, second),
    transition(2, second, null),
  ]);
  expect(await history(cleared.taskId)).toEqual([
    transition(0, null, first),
    transition(1, first, null),
  ]);
  const detail = await getTaskDetail(
    project.slug,
    assigned.number,
    actorUserId,
  );
  const targets = detail?.timeline.filter(
    (item) =>
      item.kind === "activity" && item.eventKind === "execution_target_changed",
  );

  expect(targets).toHaveLength(3);
  expect(JSON.stringify(targets)).not.toMatch(
    /agentTargetWitness|agent_target_witness|test-pkg:/,
  );
  await verifyProtectedTransition(cleared.taskId, first, second);
});

async function seedHistoryOwner(): Promise<{ db: Db; owner: { id: string } }> {
  const db = drizzle(ctx.pool, { schema });
  const owner = await insertActivePrincipal(ctx.db, { role: "member" });

  vi.stubEnv("AUTH_SECRET", "work-history-cursor-test");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await addProjectMember(ctx.db, {
    projectId: ctx.projectId,
    userId: owner.id,
    role: "owner",
  });

  return { db, owner };
}

/** Run the actual first batch for assignments and for many Runs on one task. */
async function expectBatchRows(
  db: Db,
  request: { projectId: string; agentId: string; userId: string },
  expectedRows: number,
): Promise<void> {
  const access = await requireAgentWorkAccess(db, request);
  const {
    rows: [clock],
  } = await db.execute<{ at: string }>(
    sql`SELECT ${utcTimestamp(sql`clock_timestamp()`)} AS at`,
  );
  const query = projectAgentWorkBatchSql({
    ...request,
    ...access,
    highWater: clock.at,
    filters: {},
    allowedRunIds: [],
  });
  const { rows } = await db.execute<{
    "QUERY PLAN": { Plan: { "Node Type": string; "Actual Rows": number } }[];
  }>(sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);

  expect(rows[0]["QUERY PLAN"][0].Plan).toMatchObject({
    "Node Type": "Limit",
    "Actual Rows": expectedRows,
  });
}

it("IT-AWH-02 pages tied tasks by visible evidence and keeps former assignments discoverable", async () => {
  ctx = await startDelegationCase(template);
  const { projectId, pool } = ctx;
  const { db, owner } = await seedHistoryOwner();
  const viewer = await insertActivePrincipal(ctx.db, { role: "member" });

  actorUserId = viewer.id;
  await addProjectMember(ctx.db, {
    projectId,
    userId: viewer.id,
    role: "viewer",
  });
  const agent = await seedDeveloper("history");
  const { agentId } = agent;
  const {
    rows: [project],
  } = await pool.query<{ slug: string; task_key: string }>(
    "SELECT slug, task_key FROM projects WHERE id = $1",
    [projectId],
  );

  // Each batch shares one database timestamp, down to the microsecond.
  const assign = (start: number, end: number) =>
    db.transaction(async (tx) => {
      for (let number = start; number <= end; number++) {
        await insertAssignedTaskInTransaction(tx, {
          id: `tied-${number}`,
          projectId,
          number,
          title: number < 3 ? `Deployment ${number}` : "Maintenance",
          prompt: "Restricted input",
          assignedAgentLinkId: agent.linkId,
          targetRevision: 1,
          targetSource: "explicit",
        });
      }
    });

  await assign(1, 2);
  const request = { projectId, agentId, userId: viewer.id };

  await expectBatchRows(db, request, 2);
  const filters = {
    limit: 1,
    role: "assigned",
    outcome: "unattempted",
  } as const;
  const first = await searchProjectAgentWork(db, { ...request, filters });

  expect(first.items).toMatchObject([
    {
      taskId: "tied-2",
      roles: ["assigned"],
      outcomes: ["unattempted"],
      latestPrimaryRunId: null,
      canInspect: false,
    },
  ]);
  if (!first.nextCursor) throw new Error("Missing first-page continuation");
  const continuation = { ...filters, cursor: first.nextCursor };
  const next = await searchProjectAgentWork(db, {
    ...request,
    filters: continuation,
  });

  expect(next.items).toMatchObject([
    { taskId: "tied-1", lastActivityAt: first.items[0].lastActivityAt },
  ]);
  expect(next.nextCursor).toBeNull();
  for (const page of [
    { ...request, filters: { ...continuation, cursor: "broken" } },
    {
      ...request,
      filters: { ...continuation, cursor: `x${first.nextCursor}` },
    },
    { ...request, userId: owner.id, filters: continuation },
    { ...request, filters: { ...continuation, query: "Deployment" } },
  ]) {
    await expect(searchProjectAgentWork(db, page)).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "invalid_cursor" },
    });
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await expect(
      searchProjectAgentWork(db, { ...request, filters: continuation }),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "invalid_cursor" },
    });
  } finally {
    vi.useRealTimers();
  }
  const recovered = await searchProjectAgentWork(db, { ...request, filters });

  expect(recovered.items).toEqual(first.items);
  const boundary = first.items[0].lastActivityAt;

  if (!boundary) throw new Error("The witnessed assignment must have a date");
  const title = await searchProjectAgentWork(db, {
    ...request,
    filters: { query: "ployment 1", from: boundary },
  });
  const earlier = await searchProjectAgentWork(db, {
    ...request,
    filters: { to: boundary },
  });
  const hidden = await searchProjectAgentWork(db, {
    ...request,
    filters: { query: "Restricted input" },
  });

  expect(title.items).toMatchObject([
    { taskId: "tied-1", title: "Deployment 1" },
  ]);
  expect(earlier).toEqual({ items: [], nextCursor: null, limitation: null });
  expect(hidden).toEqual(earlier);
  await expect(listDetachedProjectAgents(projectId)).resolves.toEqual([]);
  await assign(3, 501);
  // Later assignments cannot reappear as undated facts past the cursor boundary.
  await expect(
    searchProjectAgentWork(db, { ...request, filters: continuation }),
  ).resolves.toEqual(next);
  const { guard } = await readBindingImpact(db, { projectId, agentId });

  await detachAgent(
    {
      projectId,
      agentId,
      review: guard,
      clearAssignedTasks: true,
      actorUserId: owner.id,
    },
    db,
  );
  await expect(
    resolveAgentActivityAccess(project.slug, encodeURIComponent(agentId)),
  ).resolves.toMatchObject({
    attachmentState: "detached",
    agentId,
  });
  await expect(listDetachedProjectAgents(projectId)).resolves.toEqual([
    { agentId, displayName: "history" },
  ]);
  await expectBatchRows(db, { ...request, userId: owner.id }, 100);
  const detached = await searchProjectAgentWork(db, {
    ...request,
    userId: owner.id,
    filters: { query: `${project.task_key}-1`, role: "previously_assigned" },
  });

  expect(detached.items).toMatchObject([
    { taskId: "tied-1", roles: ["previously_assigned"] },
  ]);
  const capped = await searchProjectAgentWork(db, {
    ...request,
    userId: owner.id,
    filters: { role: "previously_assigned", delivery: "merged" },
  });

  expect(capped).toEqual({
    items: [],
    nextCursor: null,
    limitation: "scan_budget",
  });
  await removeProjectMember(ctx.db, { projectId, userId: viewer.id });
  const revoked = {
    code: "PRECONDITION",
    details: { reason: "conversation_resource_not_found" },
  };

  await expect(
    searchProjectAgentWork(db, { ...request, filters: continuation }),
  ).rejects.toMatchObject(revoked);
  await expect(listDetachedProjectAgents(projectId)).rejects.toMatchObject(
    revoked,
  );
});

it("IT-AWH-05 scopes each participation to its source, task and timestamp even after reassignment and source revocation", async () => {
  ctx = await startDelegationCase(template);
  const { projectId, pool } = ctx;
  const { db, owner } = await seedHistoryOwner();
  actorUserId = owner.id;
  const { agentId, linkId } = await seedDeveloper("reviewer");
  const other = await seedDeveloper("unrelated");
  await pool.query("UPDATE agents SET name='reviewer' WHERE id=$1", [
    other.agentId,
  ]);
  const source = { projectId: await seedProject(ctx.db), userId: owner.id };
  await addProjectMember(ctx.db, { ...source, role: "member" });
  const scope = { projectId, agentId, userId: owner.id };
  const search = (
    filters: Parameters<typeof searchProjectAgentWork>[1]["filters"],
  ) => searchProjectAgentWork(db, { ...scope, filters });
  const ids = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const [task, carrier, origin, foreign, flowTask] = ids;
  await db.insert(schema.tasks).values(
    ids.map((id, index) => ({
      id,
      projectId,
      number: index + 1,
      title: "Activity " + index,
      prompt: "Inspect",
    })),
  );
  const when = new Date("2025-01-10T00:00:00Z");
  const base = {
    projectId,
    agentId,
    sourceAgentId: agentId,
    agentLinkId: linkId,
    runKind: "agent",
    status: "Done",
    executionRole: "auxiliary",
    launchedAt: when,
    activitySortAt: when,
    activityTimestampProvenance: "launch",
    flowVersion: "agent",
  } as const;
  const helper = randomUUID();
  const qualifier = randomUUID();
  const flow = randomUUID();
  const assignedRun = randomUUID();
  const hiddenRun = randomUUID();
  await db.insert(schema.runs).values([
    { ...base, id: helper, taskId: task, endedAt: when },
    {
      ...base,
      id: qualifier,
      taskId: task,
      status: "Running",
      agentKind: "operational",
      agentWorkspace: "repo_read",
      resultContract: sql`jsonb_build_object('kind','agent_operational','schemaVersion',1,'semanticVersion',1,
        'required',true,'sha256',repeat('a',64),'schema','{}'::jsonb,'definition','{}'::jsonb,'provenance','{}'::jsonb)`,
      taskQualificationSnapshot: {
        version: 1,
        role: "qualifier",
        taskId: task,
        target: "main",
        sha: "a".repeat(40),
      },
    },
    {
      ...base,
      id: flow,
      taskId: flowTask,
      runKind: "flow",
      agentId: other.agentId,
      sourceAgentId: other.agentId,
      agentLinkId: null,
    },
    { ...base, id: assignedRun, taskId: carrier, endedAt: when },
    { ...base, id: hiddenRun, taskId: foreign },
  ]);
  await db.insert(schema.nodeAttempts).values({
    id: randomUUID(),
    runId: flow,
    nodeId: "review",
    nodeType: "ai_coding",
    status: "Succeeded",
    startedAt: new Date("2025-01-11T12:00:00Z"),
    knowledgeActor: {
      schemaVersion: 1,
      agentId,
      packageName: "test-pkg",
      packageInstallId: "fixture",
      definitionSha256: "a".repeat(64),
    },
  });
  await updateTask(
    task,
    projectId,
    {
      expectedTargetRevision: 0,
      executionTarget: { kind: "agent", attachmentId: linkId },
      actorUserId,
    },
    ctx.db,
  );
  const commentId = randomUUID();
  await pool.query(
    "INSERT INTO task_comments(id,project_id,task_id,actor_type,actor_id,body) VALUES($1,$2,$3,'user',$4,'Please investigate')",
    [commentId, projectId, origin, owner.id],
  );
  const actor = {
    kind: "user",
    id: owner.id,
    runId: null,
    attemptId: null,
  } as const;
  const assignment = async (
    runId: string,
    carrierTaskId: string,
    sourceProject: string,
  ) => {
    const id = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(schema.specialistAssignments).values({
        id,
        projectId,
        projectTaskId: carrierTaskId,
        specialistBindingId: linkId,
        requester: actor,
        responsible: { ...actor, kind: "agent", id: agentId },
        origin: {
          kind: "task_comment",
          projectId: sourceProject,
          taskId: origin,
          commentId,
        },
        destination: {
          kind: "task_comment",
          projectId: sourceProject,
          taskId: origin,
          threadCommentId: commentId,
        },
      });
      const request = {
        objective: "Inspect",
        expectedOutcome: "Report",
        input: "",
        targetIds: [],
        inputRefs: [],
        constraints: [],
        expectedResult: {},
        verification: [],
      };
      const standing = {
        schemaVersion: 1,
        definition: {},
        agentId,
        packageInstallId: "fixture",
        packageRevision: "v1",
        definitionSha256: "a".repeat(64),
      };
      const authority = {
        schemaVersion: 1,
        actor,
        witnesses: [],
        executionPolicy: {},
      };
      await tx.execute(sql`INSERT INTO specialist_input_revisions
        (assignment_id,revision,objective_input,standing_definition,authority_snapshot,source_restrictions,actor,digest)
        SELECT ${id},revision,${JSON.stringify(request)}::jsonb,${JSON.stringify(standing)}::jsonb,${JSON.stringify(authority)}::jsonb,
          CASE WHEN revision=1 THEN ${JSON.stringify([{ kind: "project_context", projectId: source.projectId }])}::jsonb ELSE '[]'::jsonb END,
          ${JSON.stringify(actor)}::jsonb,repeat(revision::text,64) FROM generate_series(1,2) revision`);
      await tx.execute(sql`INSERT INTO specialist_run_links(assignment_id,run_id,input_revision,role)
        VALUES(${id},${runId},1,'specialist')`);
      await tx.execute(
        sql`UPDATE specialist_assignments SET input_revision=2,revision=revision+1 WHERE id=${id}`,
      );
    });
    return id;
  };
  const assignmentId = await assignment(assignedRun, carrier, projectId);
  await assignment(hiddenRun, foreign, source.projectId);
  const { rows: [project] } = await pool.query<{ slug: string }>(
    "SELECT slug FROM projects WHERE id=$1",
    [projectId],
  );
  const activity = async () =>
    (await getAgentActivityDetail(
      await resolveAgentActivityAccess(project.slug, encodeURIComponent(agentId)),
    )).activity;

  expect((await activity()).retainedRunCount).toBe(3);
  const reference = (taskId: string, runId: string) =>
    db.transaction((tx) =>
      readWorkReference(
        tx,
        { ...scope, agentLinkId: linkId },
        { kind: "settled_run", taskId, runId },
      ),
    );
  expect((await reference(task, helper)).sources[0].excerpt).toContain(
    '"role":"helper"',
  );
  const specialist = await reference(origin, assignedRun);
  expect(specialist.sources[0].excerpt).toContain('"role":"specialist"');
  expect(specialist.manifest.restrictions).toContainEqual({
    kind: "assignment_input",
    assignmentId,
    inputRevision: 1,
    inputSha256: "1".repeat(64),
  });
  await expect(reference(task, assignedRun)).rejects.toMatchObject({
    details: { reason: "conversation_resource_not_found" },
  });
  const participants = (taskId: string) =>
    readTaskAgentParticipants({ projectId, userId: owner.id, taskId });
  expect(await participants(origin)).toEqual([{ agentId, role: "specialist" }]);
  expect(await participants(foreign)).toEqual([]);
  expect(await participants(flowTask)).toEqual(
    expect.arrayContaining([
      { agentId: other.agentId, role: "flow_initiator" },
      { agentId, role: "node_participant" },
    ]),
  );
  expect((await search({ role: "helper" })).items).toMatchObject([
    {
      taskId: task,
      roles: ["assigned", "helper", "qualifier"],
      latestPrimaryRunId: null,
    },
  ]);
  expect((await search({ role: "specialist" })).items).toMatchObject([
    { taskId: origin, roles: ["specialist"] },
  ]);
  expect((await search({ role: "carrier" })).items).toMatchObject([
    { taskId: carrier, roles: ["carrier"] },
  ]);
  for (const [taskId, role] of [
    [origin, "specialist"],
    [carrier, "carrier"],
  ]) {
    const detail = await getProjectAgentWork(db, { ...scope, taskId });
    expect(detail.attempts.items).toMatchObject([
      {
        runId: assignedRun,
        role,
        primaryAttemptNumber: null,
        specialist: {
          assignmentId,
          role: "specialist",
          inputRevision: 1,
          sourceTaskId: origin,
          carrierTaskId: carrier,
          sourceTaskNumber: 3,
          carrierTaskNumber: 2,
        },
      },
    ]);
  }
  expect((await search({ role: "flow_initiator" })).items).toEqual([]);
  const times = { from: "2025-01-11T00:00:00Z", to: "2025-01-12T00:00:00Z" };
  expect((await search(times)).items).toMatchObject([
    { taskId: flowTask, roles: ["node_participant"] },
  ]);
  expect(
    (
      await searchProjectAgentWork(db, {
        ...scope,
        agentId: other.agentId,
        filters: {},
      })
    ).items,
  ).toMatchObject([{ taskId: flowTask, roles: ["flow_initiator"] }]);
  await removeProjectMember(ctx.db, source);
  expect((await activity()).retainedRunCount).toBe(2);
  await expect(reference(origin, assignedRun)).rejects.toMatchObject({
    details: { reason: "conversation_resource_not_found" },
  });
  expect(await participants(origin)).toEqual([]);
  expect((await search({ role: "specialist" })).items).toEqual([]);
  expect((await search({ role: "carrier" })).items).toEqual([]);
  await expect(
    getProjectAgentWork(db, { ...scope, taskId: carrier }),
  ).rejects.toMatchObject({
    details: { reason: "conversation_resource_not_found" },
  });
  const nodeOnly = await seedDeveloper("node-only");
  await db.insert(schema.nodeAttempts).values({
    id: randomUUID(),
    runId: flow,
    nodeId: "remediate",
    nodeType: "ai_coding",
    status: "Succeeded",
    startedAt: when,
    knowledgeActor: {
      schemaVersion: 1,
      agentId: nodeOnly.agentId,
      packageName: "test-pkg",
      packageInstallId: "fixture",
      definitionSha256: "b".repeat(64),
    },
  });
  await pool.query("DELETE FROM agent_project_links WHERE id=$1", [
    nodeOnly.linkId,
  ]);
  expect(await listDetachedProjectAgents(projectId)).toContainEqual(
    expect.objectContaining({ agentId: nodeOnly.agentId }),
  );
  expect(
    (
      await resolveAgentActivityAccess(
        project.slug,
        encodeURIComponent(nodeOnly.agentId),
      )
    ).attachmentState,
  ).toBe("detached");
});

it("IT-EDGE-AWH-01 binds verification to the successor's exact PR head after a stale merge and drops revoked feedback", async () => {
  const database = await template.createDatabase();
  onTestFinished(() => database.stop());
  const { db, pool } = database;
  const {
    request,
    runId,
    successorId,
    priorHead,
    head,
    feedbackSource,
    linkId,
  } = await seedAgentPublication(database);
  const { taskId, projectId, agentId } = request;
  const helper = randomUUID();
  await db.insert(schema.runs).values({
    id: helper,
    projectId,
    taskId,
    agentId,
    sourceAgentId: agentId,
    agentLinkId: linkId,
    executionRole: "auxiliary",
    runKind: "agent",
    status: "Done",
    flowVersion: "agent",
    activitySortAt: sql`statement_timestamp()`,
    launchedAt: sql`statement_timestamp()`,
    activityTimestampProvenance: "launch",
  });
  const detail = () => getProjectAgentWork(db, request);
  const history = await detail();
  expect(history).toMatchObject({
    task: { resolvingRunId: null, latestPrimaryRunId: successorId },
    closures: { items: [{ runId, current: false, cause: "pr_merged" }] },
    attempts: {
      items: [
        { runId, delivery: "merged" },
        {
          runId: successorId,
          delivery: "pull_request",
          samePullRequest: {
            predecessorRunId: runId,
            predecessorAttemptNumber: 1,
            predecessorGeneration: null,
            prNumber: 42,
            priorHead,
            head,
          },
        },
        { runId: helper, role: "helper" },
      ],
    },
  });
  expectWebApiContract("ProjectAgentWorkDetail", history);
  await pool.query(
    `UPDATE workspaces SET branch_delivery=jsonb_set(branch_delivery,'{continuationReceipt,observedHead}',to_jsonb($2::text))
    WHERE run_id=$1`,
    [successorId, priorHead],
  );
  expect((await detail()).attempts.items[1].samePullRequest).toBeUndefined();
  await removeProjectMember(db, feedbackSource);
  const hidden = await detail();
  expect(hidden.closures.items).toEqual(history.closures.items);
  expect(hidden.task.resolvingRunId).toBeNull();
  expect(JSON.stringify(hidden)).not.toContain(successorId);
  expect(JSON.stringify(hidden)).not.toContain(head);
});

it("IT-EDGE-AWH-01 links an authorized reassigned successor without attributing its execution to the prior agent", async () => {
  const database = await template.createDatabase();
  onTestFinished(() => database.stop());
  const { db } = database;
  const { request, runId, successorId, successorAgentId, feedbackSource } =
    await seedAgentPublication(database, "designer");
  const { projectId, agentId, userId } = request;
  const history = () =>
    searchProjectAgentWork(db, {
      projectId,
      agentId,
      userId,
      filters: { outcome: "returned" },
    });
  const detail = () => getProjectAgentWork(db, request);
  const outcomes = expect.arrayContaining(["returned", "reopened"]);

  expect((await history()).items).toMatchObject([
    { latestPrimaryRunId: runId, outcomes },
  ]);
  expect(await detail()).toMatchObject({
    task: { latestPrimaryRunId: runId, outcomes },
    currentAgentId: successorAgentId,
    attempts: {
      items: [
        { runId, outcomes, corrections: [{ successorRunId: successorId }] },
      ],
    },
  });

  await removeProjectMember(db, feedbackSource);
  expect((await history()).items).toEqual([]);
  const hidden = await detail();
  expect(hidden.task.outcomes).not.toContain("reopened");
  expect(hidden.attempts.items[0].corrections).toEqual([]);
  expect(JSON.stringify(hidden)).not.toContain(successorId);
});

it("IT-AWH-02 filters each PR reopening by its own timestamp and gates discussion on current eligibility", async () => {
  const database = await template.createDatabase();
  onTestFinished(() => database.stop());
  const { db, pool } = database;
  const { request, runId, feedbackSource } =
    await seedAgentPublication(database);
  const { projectId, taskId, agentId } = request;
  await removeProjectMember(db, feedbackSource);
  const from = "2025-06-02T10:00:00.000Z";
  const to = "2025-06-03T10:00:00.000Z";
  const reopen = (occurredAt: string) =>
    db.insert(schema.domainEvents).values({
      kind: "run.review_opened",
      projectId,
      taskId,
      runId,
      payload: { cause: "pr_reopened" },
      occurredAt: new Date(occurredAt),
    });
  await reopen("2100-01-01T00:00:00.000Z");
  const detail = () => getProjectAgentWork(db, request);
  expect((await detail()).attempts.items[0].canDiscuss).toBe(false);
  await pinCompletionAgents(database, projectId);
  const initial = await detail();

  expect(initial.attempts.items[0].canDiscuss).toBe(true);
  expect(initial.attempts.items[0].outcomes).not.toContain("reopened");
  await reopen(from);
  await reopen(to);
  const page = await searchProjectAgentWork(db, {
    projectId,
    agentId,
    userId: request.userId,
    filters: { outcome: "reopened", from, to },
  });

  expect(page.items).toMatchObject([
    { taskId, lastActivityAt: "2025-06-02T10:00:00.000000Z" },
  ]);
  await pool.query("UPDATE agents SET quarantined_at=now() WHERE id=$1", [
    agentId,
  ]);
  const quarantined = await detail();
  expect(quarantined.attempts.items[0].canDiscuss).toBe(false);
  expect(quarantined.attempts.items[0].outcomes).toContain("reopened");
  await pool.query(
    `UPDATE agents SET quarantined_at=NULL,kind='operational',
       completion_contract='{"contract":"operational_v1"}'::jsonb WHERE id=$1`,
    [agentId],
  );
  expect((await detail()).attempts.items[0].canDiscuss).toBe(false);
});

it("keeps eleven failed and interrupted primaries distinct from a later helper", async () => {
  ctx = await startGitDelegationCase(template);
  const { projectId, pool } = ctx;
  const { db, owner } = await seedHistoryOwner();

  actorUserId = owner.id;
  vi.stubEnv("MAISTER_RUNTIME_ROOT", join(ctx.agentsRoot, "runtime"));
  await fakeExecutionHosts(db);
  const agent = await seedDeveloper("attempts");
  const taskId = randomUUID();

  await insertAssignedTask(db, {
    id: taskId,
    projectId,
    number: 1,
    title: "Deployment",
    prompt: "Restricted input",
    // Attempt counters can predate the retained primary history.
    attemptNumber: 7,
    assignedAgentLinkId: agent.linkId,
    targetRevision: 1,
    targetSource: "explicit",
  });
  const principal = await interactiveTaskLaunchPrincipal();
  const primaries: {
    runId: string;
    primaryAttemptNumber: number;
    role: "primary";
  }[] = [];

  for (let attempt = 1; attempt <= 11; attempt++) {
    const {
      rows: [task],
    } = await pool.query<{ revision: number }>(
      "SELECT revision FROM tasks WHERE id = $1",
      [taskId],
    );
    const receipt = await acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId,
        expectedTaskRevision: task.revision,
        expectedTargetRevision: 1,
        expectedSettingsToken: await taskLaunchSettingsToken(db, taskId),
      },
      randomUUID(),
    );
    const prepared = await prepareTaskLaunchIntent(db, receipt.intentId);

    if (!prepared.runId)
      throw new Error(
        `No bound Run for attempt ${attempt} in state ${prepared.state}`,
      );
    const {
      rows: [stamp],
    } = await pool.query<{ primary_attempt_number: number }>(
      "UPDATE runs SET status = $2, ended_at = clock_timestamp() WHERE id = $1 RETURNING primary_attempt_number",
      [prepared.runId, attempt === 1 ? "Crashed" : "Failed"],
    );

    primaries.push({
      runId: prepared.runId,
      primaryAttemptNumber: stamp.primary_attempt_number,
      role: "primary",
    });
  }

  expect(primaries[0].primaryAttemptNumber).toBeGreaterThan(1);
  const helperId = randomUUID();

  await pool.query(
    `INSERT INTO runs (id, project_id, task_id, run_kind, agent_id, source_agent_id,
       agent_link_id, status, flow_version, execution_role, launched_at, activity_sort_at, activity_timestamp_provenance)
       VALUES ($1, $2, $3, 'agent', $4, $4, $5, 'Done', 'agent', 'auxiliary', now(), now(), 'launch')`,
    [helperId, projectId, taskId, agent.agentId, agent.linkId],
  );
  const request = { projectId, agentId: agent.agentId, userId: owner.id };
  const page = await searchProjectAgentWork(db, { ...request, filters: {} });

  expect(page.items).toMatchObject([
    {
      taskId,
      latestPrimaryRunId: primaries.at(-1)?.runId,
      canInspect: true,
      roles: expect.arrayContaining(["primary", "helper", "assigned"]),
      outcomes: expect.arrayContaining(["failed", "interrupted"]),
    },
  ]);
  const viewer = await insertActivePrincipal(ctx.db, { role: "member" });

  await addProjectMember(ctx.db, {
    projectId,
    userId: viewer.id,
    role: "viewer",
  });
  const restricted = await searchProjectAgentWork(db, {
    ...request,
    userId: viewer.id,
    filters: {},
  });

  expect(restricted.items).toMatchObject([
    {
      taskId,
      canInspect: false,
      latestPrimaryRunId: null,
      resolvingRunId: null,
    },
  ]);
  expect(JSON.stringify(restricted)).not.toContain(helperId);
  const detail = { ...request, taskId, limit: 10 };
  const first = await getProjectAgentWork(db, detail);

  expect(first).toMatchObject({
    attempts: {
      items: primaries.slice(0, 10),
      nextCursor: expect.any(String),
    },
  });
  const attemptCursor = first.attempts.nextCursor;

  if (!attemptCursor) throw new Error("Missing attempt continuation");
  const second = await getProjectAgentWork(db, { ...detail, attemptCursor });

  expect(second.attempts).toMatchObject({
    items: [
      primaries.at(-1),
      { runId: helperId, primaryAttemptNumber: null, role: "helper" },
    ],
    nextCursor: null,
  });
  expect(second.assignments).toEqual(first.assignments);
  await expect(
    getProjectAgentWork(db, { ...detail, assignmentCursor: attemptCursor }),
  ).rejects.toMatchObject({
    code: "CONFIG",
    details: { reason: "invalid_cursor" },
  });
  await expect(
    getProjectAgentWork(db, { ...detail, userId: viewer.id }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "conversation_resource_not_found" },
  });

  const freshAssignments = () =>
    searchProjectAgentWork(db, {
      ...request,
      filters: { role: "assigned", outcome: "unattempted" },
    });

  expect((await freshAssignments()).items).toEqual([]);
  const replacement = await seedDeveloper("replacement");

  for (const [index, attachmentId] of [
    replacement.linkId,
    agent.linkId,
  ].entries()) {
    await updateTask(
      taskId,
      projectId,
      {
        expectedTargetRevision: index + 1,
        executionTarget: { kind: "agent", attachmentId },
        actorUserId,
      },
      ctx.db,
    );
  }
  expect((await freshAssignments()).items).toMatchObject([
    {
      taskId,
      latestPrimaryRunId: primaries.at(-1)?.runId,
      roles: expect.arrayContaining([
        "assigned",
        "previously_assigned",
        "primary",
      ]),
    },
  ]);
});

it("groups unnumbered legacy work by frozen source and labels its estimated date", async () => {
  ctx = await startDelegationCase(template);
  const { projectId, pool } = ctx;
  const { db, owner } = await seedHistoryOwner();

  actorUserId = owner.id;
  const { agentId } = await seedDeveloper("archive");

  await pool.query(
    `INSERT INTO tasks(id, project_id, number, title, prompt)
       VALUES ('related', $1, 1, 'Archive', 'Related task'),
              ('stranger', $1, 2, 'Archive', 'Different agent'),
              ('restricted', $1, 3, 'Restricted', 'Another project context')`,
    [projectId],
  );
  // Both agents have the same display name, only one source matches.
  await pool.query(
    `INSERT INTO runs (id, project_id, task_id, run_kind, source_agent_id, status, flow_version,
       activity_sort_at, activity_timestamp_provenance, agent_activity_snapshot)
     SELECT gen_random_uuid(), $1, task_id, 'agent', source_id, 'Done', 'agent',
       now() - n * interval '1 hour', 'legacy_estimate',
       jsonb_build_object('version', 1, 'agentId', source_id, 'displayName', 'archive',
                          'definitionSha256', repeat('a', 64))
     FROM (
       SELECT 'related' AS task_id, $2::text AS source_id, n FROM generate_series(1, 1000) AS n
       UNION ALL SELECT 'stranger', 'other:archive', 0
     ) AS activity`,
    [projectId, agentId],
  );
  const source = { projectId: await seedProject(ctx.db), userId: owner.id };
  const restrictedId = randomUUID();
  const hiddenAgentId = "other:protected";

  await addProjectMember(ctx.db, { ...source, role: "member" });
  await db.insert(schema.runs).values({
    id: restrictedId,
    projectId,
    taskId: "restricted",
    runKind: "agent",
    sourceAgentId: agentId,
    flowVersion: "agent",
    status: "Done",
    activitySortAt: new Date(),
    activityTimestampProvenance: "legacy_estimate",
    knowledgeAccess: {
      schemaVersion: 1,
      state: "complete",
      generation: 1,
      restrictions: [{ kind: "project_context", projectId: source.projectId }],
    },
  });
  const copyRestricted = async (
    target: string,
    count: number,
  ): Promise<void> => {
    await pool.query(
      `INSERT INTO runs (id, project_id, task_id, run_kind, source_agent_id, status, flow_version,
         activity_sort_at, activity_timestamp_provenance, knowledge_access)
       SELECT gen_random_uuid(), project_id, task_id, run_kind, $2, status, flow_version,
         activity_sort_at, activity_timestamp_provenance, knowledge_access
       FROM runs CROSS JOIN generate_series(1,$3::int) WHERE id=$1`,
      [restrictedId, target, count],
    );
  };

  await copyRestricted(hiddenAgentId, 1);
  const request = { projectId, agentId, userId: owner.id };

  await expectBatchRows(db, request, 1);
  const searchRestricted = () =>
    searchProjectAgentWork(db, {
      ...request,
      filters: { query: "Restricted" },
    });

  expect((await searchRestricted()).items).toMatchObject([
    { taskId: "restricted" },
  ]);
  const detachedIds = async (): Promise<string[]> =>
    (await listDetachedProjectAgents(projectId)).map((item) => item.agentId);

  expect(await detachedIds()).toContain(hiddenAgentId);
  const {
    rows: [project],
  } = await pool.query<{ slug: string }>(
    "SELECT slug FROM projects WHERE id=$1",
    [projectId],
  );
  const openAgent = (id: string) =>
    resolveAgentActivityAccess(project.slug, encodeURIComponent(id));

  expect(
    (await getAgentActivityDetail(await openAgent(agentId))).activity
      .retainedRunCount,
  ).toBe(1001);
  await removeProjectMember(ctx.db, source);
  expect(await detachedIds()).not.toContain(hiddenAgentId);
  await expect(openAgent(hiddenAgentId)).rejects.toMatchObject({
    details: { reason: "activity_not_found" },
  });
  const visible = await getAgentActivityDetail(await openAgent(agentId));

  expect(visible.activity.retainedRunCount).toBe(1000);
  expect(visible.activity.lastLaunched?.runId).not.toBe(restrictedId);
  await expect(
    searchProjectAgentWork(db, {
      ...request,
      agentId: hiddenAgentId,
      filters: {},
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "conversation_resource_not_found" },
  });
  // Hidden source matches must not be detectable through the scan limit.
  await copyRestricted(agentId, 500);
  await pool.query(
    `INSERT INTO runs (id, project_id, task_id, run_kind, source_agent_id, status, flow_version,
       activity_sort_at, activity_timestamp_provenance, parent_run_id)
     SELECT gen_random_uuid(), project_id, task_id, run_kind, source_agent_id, status, flow_version,
       activity_sort_at, activity_timestamp_provenance, id
     FROM runs CROSS JOIN generate_series(1,501) WHERE id=$1`,
    [restrictedId],
  );
  await expect(searchRestricted()).resolves.toEqual({
    items: [],
    nextCursor: null,
    limitation: null,
  });
  const page = await searchProjectAgentWork(db, {
    ...request,
    filters: { limit: 1 },
  });

  expect(page).toMatchObject({
    items: [
      {
        taskId: "related",
        roles: ["helper"],
        estimated: true,
        attribution: "partial",
        latestPrimaryRunId: null,
        resolvingRunId: null,
      },
    ],
    nextCursor: null,
    limitation: null,
  });
});

it("IT-AWH-02 finds undated assignments behind >500 non-matching rows without false scan_budget and applies outcome + delivery combinations", async () => {
  ctx = await startDelegationCase(template);
  const { projectId, pool } = ctx;
  const { db, owner } = await seedHistoryOwner();
  actorUserId = owner.id;
  const developer = await seedDeveloper("history-filter-combo");

  // 1. Seed 520 non-matching dated tasks plus 1 undated currently-assigned task
  //    that DOES match the query. Must find the undated task with limitation=null.
  const undatedTaskId = randomUUID();
  await insertAssignedTask(db, {
    id: undatedTaskId,
    projectId,
    number: 700,
    title: "Undated needle task",
    prompt: "Find me behind 520 dated rows",
    assignedAgentLinkId: developer.linkId,
    targetRevision: 1,
  });
  await pool.query(
    "UPDATE tasks SET updated_at = '2024-01-01T00:00:00Z' WHERE id = $1",
    [undatedTaskId],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, status, priority, revision, target_revision, created_at, updated_at)
     SELECT 'bulk-' || g::text, $1, 1000 + g, 'Noise task ' || g::text, 'noise', 'Done', 'normal', 1, 0,
            now() - (g * interval '1 second'), now() - (g * interval '1 second')
     FROM generate_series(1, 520) g`,
    [projectId],
  );
  await pool.query(
    `INSERT INTO runs (id, project_id, task_id, run_kind, agent_id, source_agent_id, agent_link_id, status, flow_version, execution_role, launched_at, activity_sort_at, activity_timestamp_provenance)
     SELECT gen_random_uuid(), $1, 'bulk-' || g::text, 'agent', $2, $2, $3, 'Done', 'agent', 'auxiliary',
            now() - (g * interval '1 second'), now() - (g * interval '1 second'), 'launch'
     FROM generate_series(1, 520) g`,
    [projectId, developer.agentId, developer.linkId],
  );

  const undatedSearch = await searchProjectAgentWork(db, {
    projectId,
    agentId: developer.agentId,
    userId: owner.id,
    filters: { role: "assigned", outcome: "unattempted" },
  });
  expect(undatedSearch.items.map((item) => item.taskId)).toEqual([
    undatedTaskId,
  ]);
  expect(undatedSearch.limitation).toBeNull();

  // When >500 dated in-scope tasks precede the undated row without role narrowing,
  // the bounded 5x100 scan honestly reports scan_budget.
  const boundedSearch = await searchProjectAgentWork(db, {
    projectId,
    agentId: developer.agentId,
    userId: owner.id,
    filters: { outcome: "unattempted" },
  });
  expect(boundedSearch.limitation).toBe("scan_budget");

  // 2. Outcome + delivery combinations require the SAME attempt/fact to satisfy
  //    both filters (attempt 1 is returned + merged; attempt 2 is completed + pull_request).
  const pubDb = await template.createDatabase();
  onTestFinished(() => pubDb.stop());
  const pub = await seedAgentPublication(pubDb);

  const returnedMerged = await searchProjectAgentWork(pubDb.db, {
    projectId: pub.request.projectId,
    agentId: pub.request.agentId,
    userId: pub.request.userId,
    filters: { outcome: "returned", delivery: "merged" },
  });
  expect(returnedMerged.items.map((item) => item.taskId)).toEqual([
    pub.request.taskId,
  ]);
  expect(returnedMerged.limitation).toBeNull();

  for (const delivery of ["pull_request", "branch"] as const) {
    const comboMiss = await searchProjectAgentWork(pubDb.db, {
      projectId: pub.request.projectId,
      agentId: pub.request.agentId,
      userId: pub.request.userId,
      filters: { outcome: "returned", delivery },
    });
    expect(comboMiss.items).toEqual([]);
  }
});
