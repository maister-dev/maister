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

// A barrier committed after the writer's transaction drains all preceding
// notifications on this listener, including the case where there are none.
async function takeHints(): Promise<unknown[]> {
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

    return hints.splice(0);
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
  });
  await listener.query("listen maister_attention_wake");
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
