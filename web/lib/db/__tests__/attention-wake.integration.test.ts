import type { Notification, PoolClient } from "pg";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { afterAll, beforeAll, expect, it } from "vitest";

import { ATTENTION_PLANE_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import { getCrossProjectHitlInbox } from "@/lib/queries/portfolio";
import {
  seedProject,
  seedRun,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let listener: PoolClient;
let writer: PoolClient;
let project: string;
let other: string;

const hints: unknown[] = [];
const scopes: unknown[] = [];

// A barrier committed after the writer's transaction drains all preceding
// notifications on this listener, including the case where there are none.
async function takeHints(queue: unknown[] = hints): Promise<unknown[]> {
  const barrier = Promise.withResolvers<void>();
  const token = crypto.randomUUID();
  const onBarrier = (message: Notification) => {
    if (
      message.channel === "attention_test_barrier" &&
      message.payload === token
    )
      barrier.resolve();
  };

  listener.on("notification", onBarrier);
  try {
    await database.pool.query(
      "select pg_notify('attention_test_barrier', $1)",
      [token],
    );
    await barrier.promise;

    return queue.splice(0);
  } finally {
    listener.off("notification", onBarrier);
  }
}

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "attention_wake",
  });
  project = await seedProject(database.db);
  other = await seedProject(database.db);
  writer = await database.pool.connect();
  await writer.query(
    `insert into users (id, email, account_status) values ('first', 'first@test.local', 'active'), ('second', 'second@test.local', 'active')`,
  );
  await writer.query(
    `insert into tasks (id, project_id, number, title, prompt, status, stage) values
       ('hidden', $1, 1, 'prerequisite', 'p', 'Backlog', 'Backlog'),
       ('visible', $2, 1, 'dependent', 'p', 'Backlog', 'Backlog')`,
    [other, project],
  );
  listener = await database.pool.connect();
  listener.on("notification", (message: Notification) => {
    if (message.channel === "maister_attention_wake")
      hints.push(JSON.parse(message.payload!));
    if (message.channel === "maister_attention_activity_scope")
      scopes.push(JSON.parse(message.payload!));
  });
  await listener.query("listen maister_attention_wake");
  await listener.query("listen maister_attention_activity_scope");
  await listener.query("listen attention_test_barrier");
}, 300000);

afterAll(async () => {
  listener?.release();
  writer?.release();
  await database?.stop();
});

it("publishes one content-free hint after commit and none on rollback", async () => {
  const append = `insert into task_activity (id, task_id, project_id, actor_type, event_kind, payload)
    select gen_random_uuid()::text, 'visible', $1, 'system', 'comment_added',
           '{"comment":"private comment"}'::jsonb from generate_series(1, 20)`;

  await writer.query("begin");
  await writer.query(append, [project]);
  expect(await takeHints()).toEqual([]);
  await writer.query("rollback");
  expect(await takeHints()).toEqual([]);
  await writer.query("begin");
  await writer.query(append, [project]);
  await writer.query("commit");
  expect(await takeHints()).toEqual([{ kind: "activity", projectId: project }]);
});

it("addresses old and new recipients and refreshes authority on archive, restore and logout", async () => {
  await writer.query(
    `insert into project_members (id, project_id, user_id, role) values ('member', $1, 'first', 'member')`,
    [project],
  );
  expect(await takeHints()).toEqual([{ kind: "authority", userId: "first" }]);
  await writer.query(
    "update project_members set user_id='second' where id='member'",
  );
  expect(await takeHints()).toEqual([
    { kind: "authority", userId: "first" },
    { kind: "authority", userId: "second" },
  ]);
  await writer.query("delete from project_members where id='member'");
  expect(await takeHints()).toEqual([{ kind: "authority", userId: "second" }]);

  await writer.query(
    `insert into user_activity_cursors (user_id, seen_through) values ('first', now())`,
  );
  expect(await takeHints()).toEqual([{ kind: "owner", userId: "first" }]);
  await writer.query("update projects set archived_at=now() where id=$1", [
    project,
  ]);
  expect(await takeHints()).toEqual([{ kind: "policy" }]);
  await writer.query("update projects set archived_at=null where id=$1", [
    project,
  ]);
  expect(await takeHints()).toEqual([{ kind: "policy" }]);

  await writer.query(`insert into oidc_logout_revocations (id, provider, oidc_sid, expires_at)
                      values ('revocation', 'oidc', 'private-session-id', now() + interval '1 hour')`);
  expect(await takeHints()).toEqual([{ kind: "reauth" }]);
});

it("invalidates the dependent project when a hidden prerequisite or either relation endpoint changes", async () => {
  await writer.query(
    `insert into task_relations (id, project_id, from_task_id, kind, to_task_id, actor_type)
     values ('relation', $1, 'hidden', 'blocks', 'visible', 'system')`,
    [other],
  );
  expect(await takeHints()).toEqual([{ kind: "project", projectId: project }]);
  await writer.query("update tasks set status='Done' where id='hidden'");
  const both = [
    { kind: "project", projectId: other },
    { kind: "project", projectId: project },
  ];

  expect(await takeHints()).toEqual(expect.arrayContaining(both));
  await writer.query(
    "update task_relations set kind='requires' where id='relation'",
  );
  expect(await takeHints()).toEqual(expect.arrayContaining(both));
  await writer.query("delete from task_relations where id='relation'");
  expect(await takeHints()).toEqual([{ kind: "project", projectId: other }]);
});

it("keeps progress and counter invalidation separate and ignores lease, sequence and output writes", async () => {
  const id = await seedRun(database.db, {
    projectId: project,
    status: "Running",
  });

  expect(await takeHints()).toEqual([{ kind: "project", projectId: project }]);
  await writer.query(
    `update runs set next_execution_event_sequence=next_execution_event_sequence+1,
     keepalive_until=now() + interval '5 minutes' where id=$1`,
    [id],
  );
  expect(await takeHints()).toEqual([]);
  await writer.query(
    `insert into node_attempts (id,run_id,node_id,node_type,attempt,status,started_at)
     values ('step',$1,'one','cli',1,'Running',now())`,
    [id],
  );
  expect(await takeHints()).toEqual(
    expect.arrayContaining([
      { kind: "activity", projectId: project, runId: id },
      { kind: "project", projectId: project },
    ]),
  );
  await writer.query(
    "update node_attempts set stdout='private execution output' where id='step'",
  );
  expect(await takeHints()).toEqual([]);
  await writer.query("begin");
  await writer.query("update node_attempts set ended_at=now() where id='step'");
  await writer.query("update runs set status='Done' where id=$1", [id]);
  await writer.query("commit");
  expect(await takeHints()).toEqual([{ kind: "project", projectId: project }]);
  await writer.query("update node_attempts set ended_at=now() where id='step'");
  expect(await takeHints()).toEqual([]);
});

it("rechecks an open project question when its Run captures a source the reader cannot access", async () => {
  const { runId } = await seedScratchRun(database.db, {
    projectId: project,
    createdByUserId: "second",
    visibility: "project",
    status: "NeedsInput",
    dialogStatus: "NeedsInput",
  });
  const list = () =>
    getCrossProjectHitlInbox(
      "first",
      "member",
      { projectIds: [project] },
      database.db,
    );

  await writer.query(
    "insert into project_members (id, project_id, user_id, role) values ('question-member',$1,'first','member')",
    [project],
  );
  await writer.query(
    "insert into hitl_requests (id,run_id,step_id,kind,prompt) values ('question',$1,'ask','human','private question')",
    [runId],
  );
  await writer.query(
    `update runs set knowledge_access='{"schemaVersion":1,"state":"complete","generation":1,"restrictions":[]}' where id=$1`,
    [runId],
  );
  expect((await list()).count).toBe(1);
  await takeHints();

  await writer.query("update runs set knowledge_access=$2::jsonb where id=$1", [
    runId,
    JSON.stringify({
      schemaVersion: 1,
      state: "complete",
      generation: 2,
      restrictions: [{ kind: "project_context", projectId: other }],
    }),
  ]);
  expect((await list()).count).toBe(0);
  expect(await takeHints()).toEqual([{ kind: "policy" }]);
});

it("uses the replay domain-event taxonomy and routes optional Brain reviews to their lifetime owner", async () => {
  const {
    rows: [trigger],
  } = await writer.query<{ definition: string }>(
    `select pg_get_triggerdef(oid) as definition from pg_trigger where tgname='attention_domain_event_wake'`,
  );
  const kinds = [...trigger.definition.matchAll(/'([a-z_]+\.[a-z_]+)'/g)].map(
    (match) => match[1],
  );

  expect(kinds.sort()).toEqual([...ATTENTION_PLANE_EVENT_KINDS].sort());
  const {
    rows: [company],
  } = await writer.query<{ id: string }>("select id from companies");

  await writer.query(
    `insert into brain_proposals (id, project_id, kind, actor) values ('proposal',$1,'state','{}')`,
    [project],
  );
  expect(await takeHints()).toEqual([{ kind: "project", projectId: project }]);
  await writer.query(
    `insert into brain_proposals (id, company_id, kind, actor) values ('corp-proposal',$1,'state','{}')`,
    [company.id],
  );
  expect(await takeHints()).toEqual([
    { kind: "company", companyId: company.id },
  ]);
});

it("distinguishes project-local Task writes from other unkeyed activity after commit", async () => {
  await takeHints(scopes);
  const logKinds = async (kinds: string[]): Promise<void> => {
    await writer.query(
      `INSERT INTO task_activity (id,task_id,project_id,actor_type,event_kind,payload)
       SELECT gen_random_uuid()::text, 'visible', $1, 'system', kind, '{}'::jsonb FROM unnest($2::text[]) kind`,
      [project, kinds],
    );
  };

  await writer.query("BEGIN");
  await logKinds(["comment_added", "source_detached"]);
  expect(await takeHints(scopes)).toEqual([]);
  await writer.query("ROLLBACK");
  expect(await takeHints(scopes)).toEqual([]);
  await logKinds([
    "comment_added",
    "statement_accepted",
    "source_detached",
    "agent_summon_suppressed",
  ]);
  expect(await takeHints(scopes)).toEqual([
    { kind: "project_activity", projectId: project },
  ]);
  await logKinds(["comment_added", "relation_added"]);
  expect(await takeHints(scopes)).toEqual([
    { kind: "project_activity", projectId: project },
    { kind: "activity", projectId: project },
  ]);
  await writer.query("SELECT attention_wake_activity($1, NULL)", [project]);
  expect(await takeHints(scopes)).toEqual([
    { kind: "activity", projectId: project },
  ]);
  await takeHints();
});

it("wakes both sides of a relation on create, retarget and removal, without task identifiers", async () => {
  const third = await seedProject(database.db);

  await writer.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt,status,stage) VALUES ('third',$1,1,'third','p','Backlog','Backlog')",
    [third],
  );
  await takeHints(scopes);
  function pair(from: string, to: string) {
    const [projectId, relatedProjectId] = [from, to].sort();

    return { kind: "relation", projectId, relatedProjectId };
  }
  const add = () =>
    writer.query(
      `INSERT INTO task_relations(id,project_id,from_task_id,to_task_id,kind,actor_type)
     VALUES('scope-relation',$1,'visible','hidden','parent_of','system')`,
      [project],
    );

  await writer.query("BEGIN");
  await add();
  await writer.query("ROLLBACK");
  expect(await takeHints(scopes)).toEqual([]);
  await add();
  expect(await takeHints(scopes)).toEqual([pair(project, other)]);
  await writer.query(
    "UPDATE task_relations SET kind='duplicate_of' WHERE id='scope-relation'",
  );
  expect(await takeHints(scopes)).toEqual([pair(project, other)]);
  await writer.query(
    "UPDATE task_relations SET kind=kind WHERE id='scope-relation'",
  );
  expect(await takeHints(scopes)).toEqual([]);
  await writer.query(
    "UPDATE task_relations SET to_task_id='third' WHERE id='scope-relation'",
  );
  expect(await takeHints(scopes)).toEqual([
    pair(project, other),
    pair(project, third),
  ]);
  await writer.query("DELETE FROM task_relations WHERE id='scope-relation'");
  expect(await takeHints(scopes)).toEqual([pair(project, third)]);
  await writer.query(
    "INSERT INTO task_relations(id,project_id,from_task_id,to_task_id,kind,actor_type) VALUES('cascade',$1,'visible','third','parent_of','system')",
    [project],
  );
  await takeHints(scopes);
  await writer.query("DELETE FROM tasks WHERE id='third'");
  expect(await takeHints(scopes)).toEqual([pair(project, third)]);
  await takeHints();
});

it("attributes child attachment, reparenting and detachment to both Run authorities", async () => {
  const parent = await seedRun(database.db, { projectId: project });
  const otherParent = await seedRun(database.db, { projectId: other });
  const { runId: child } = await seedScratchRun(database.db, {
    projectId: other,
    createdByUserId: "first",
    visibility: "private",
  });

  await takeHints(scopes);
  await takeHints();
  function edge(projectId: string, parentRunId: string) {
    return {
      kind: "run_relation",
      projectId,
      relatedProjectId: other,
      parentRunId,
      runId: child,
    };
  }
  const attach = (id: string | null) =>
    writer.query("UPDATE runs SET parent_run_id=$1 WHERE id=$2", [id, child]);

  await writer.query("BEGIN");
  await attach(parent);
  await writer.query("ROLLBACK");
  expect(await takeHints(scopes)).toEqual([]);
  await attach(parent);
  expect(await takeHints(scopes)).toEqual([edge(project, parent)]);
  // The pre-existing counter invalidation addresses only the child's project.
  expect(await takeHints()).toEqual([{ kind: "project", projectId: other }]);
  await attach(parent);
  expect(await takeHints(scopes)).toEqual([]);
  await attach(otherParent);
  expect(await takeHints(scopes)).toEqual([
    edge(project, parent),
    edge(other, otherParent),
  ]);
  await attach(null);
  expect(await takeHints(scopes)).toEqual([edge(other, otherParent)]);
  expect(await takeHints()).toEqual([
    { kind: "project", projectId: other },
    { kind: "project", projectId: other },
  ]);
  const inserted = crypto.randomUUID();

  await writer.query(
    "INSERT INTO runs(id,project_id,run_kind,status,parent_run_id,flow_version,flow_revision) VALUES($1,$2,'agent','Running',$3,'v1','r')",
    [inserted, other, parent],
  );
  const insertedEdge = { ...edge(project, parent), runId: inserted };

  expect(await takeHints(scopes)).toEqual([insertedEdge]);
  await writer.query("DELETE FROM runs WHERE id=$1", [inserted]);
  expect(await takeHints(scopes)).toEqual([insertedEdge]);
  await takeHints();
});
