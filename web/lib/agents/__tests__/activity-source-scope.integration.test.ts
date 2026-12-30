import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { GET as attempts } from "@/app/api/projects/[slug]/agents/[agentId]/attempts/route";
import {
  getAgentActivityDetail,
  listDetachedProjectAgents,
  resolveAgentActivityAccess,
  withSessionAgentHistory,
} from "@/lib/agents/activity-access";
import { getAgentRunHistory } from "@/lib/agents/activity-queries";
import { insertActivePrincipal } from "@/test-support/active-principal";
import {
  seedProjectRow,
  seedProject,
} from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  removeProjectMember,
} from "@/test-support/librarian-seed";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let userId: string;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
}));
vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: userId } }),
}));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "activity_source_scope",
  });
  userId = (await insertActivePrincipal(database.db, { role: "member" })).id;
  vi.stubEnv("AUTH_SECRET", "activity-source-cursor");
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

async function seedHistory() {
  const { db, pool } = database;
  const { id: projectId, slug } = await seedProjectRow(db);
  const source = { userId, projectId: await seedProject(db) };
  await addProjectMember(db, { userId, projectId, role: "member" });
  await addProjectMember(db, { ...source, role: "member" });
  const add = async (agentId: string, count: number) => {
    const prefix = randomUUID();
    await pool.query(
      `INSERT INTO runs(id,project_id,run_kind,source_agent_id,status,flow_version,
        activity_sort_at,activity_timestamp_provenance,knowledge_access)
      SELECT $1 || '-' || n,$2,'agent',$3,CASE WHEN n <= 2 THEN 'Failed' ELSE 'Done' END,
        'fixture',clock_timestamp()-($4::integer-n)*interval '1 second','legacy_estimate',
        jsonb_build_object('schemaVersion',1,'state','complete','generation',1,
          'restrictions',jsonb_build_array(jsonb_build_object('kind','project_context','projectId',$5::text)))
      FROM generate_series(1,$4::integer) n`,
      [prefix, projectId, agentId, count, source.projectId],
    );
    return prefix;
  };
  const open = (agent: string) =>
    resolveAgentActivityAccess(slug, encodeURIComponent(agent));

  return { projectId, slug, source, add, open };
}

it("IT-AWH-02 pages authorized guarded Runs beyond 500 independently of newer activity and detached neighbors", async () => {
  const { projectId, add, open } = await seedHistory();
  const agentId = "core:first";
  const neighbor = "core:second";
  const prefix = await add(agentId, 501);
  await add(neighbor, 1);
  const access = await open(agentId);
  expect((await getAgentActivityDetail(access)).activity.retainedRunCount).toBe(
    501,
  );
  expect(
    (await listDetachedProjectAgents(projectId)).map((entry) => entry.agentId),
  ).toEqual([agentId, neighbor]);
  const filter = { projectId, agentId, status: "Failed", limit: 1 } as const;
  const first = await getAgentRunHistory(
    database.db,
    filter,
    access.permittedRunIds,
  );
  expect(first.items).toMatchObject([{ runId: prefix + "-2" }]);
  expect(first.nextCursor).not.toBeNull();
  await add(agentId, 1);
  const second = await getAgentRunHistory(
    database.db,
    { ...filter, cursor: first.nextCursor! },
    (await open(agentId)).permittedRunIds,
  );
  expect(second.items).toMatchObject([{ runId: prefix + "-1" }]);
  expect(second.nextCursor).toBeNull();
});

it("IT-AWH-02 keeps the source grant through nested history reads and uses a fresh snapshot on the next request", async () => {
  const { slug, source, add, open } = await seedHistory();
  const agentId = "core:snapshot";
  await add(agentId, 1);
  await withSessionAgentHistory(
    slug,
    encodeURIComponent(agentId),
    async (access) => {
      await expect(
        database.pool.query(
          "SELECT id FROM project_members WHERE project_id=$1 AND user_id=$2 FOR UPDATE NOWAIT",
          [source.projectId, userId],
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      await database.pool.query(
        `INSERT INTO runs(id,project_id,flow_version,run_kind,source_agent_id,status,activity_sort_at,activity_timestamp_provenance)
       VALUES (gen_random_uuid(),$1,'fixture','agent',$2,'Done',now(),'legacy_estimate')`,
        [access.projectId, agentId],
      );
      await access.db.transaction(async (nested) => {
        const snapshot = await getAgentActivityDetail({
          ...access,
          db: nested,
        });
        expect(snapshot.activity.retainedRunCount).toBe(1);
      });
    },
  );
  expect(
    (await getAgentActivityDetail(await open(agentId))).activity
      .retainedRunCount,
  ).toBe(2);
  await removeProjectMember(database.db, source);
  expect(
    (await getAgentActivityDetail(await open(agentId))).activity
      .retainedRunCount,
  ).toBe(1);
});

it("IT-AWH-02 hides only inaccessible linked trigger attempts before discovery, count, evidence and cursor selection", async () => {
  const { projectId, slug, source, add, open } = await seedHistory();
  const agentId = "core:cron";
  const hidden = "core:linked-only";
  const linked = (await add(agentId, 1)) + "-1";
  const only = (await add(hidden, 1)) + "-1";
  const schedule = randomUUID();
  await database.pool.query(
    `INSERT INTO agent_trigger_attempts(id,project_id,source_agent_id,schedule_id,binding_snapshot,fence,
      delivery_key,trigger_source,reserved_run_id,run_id,original_run_id,claimed_at,due_at,settled_at,outcome)
    SELECT id,$1,agent_id,$2,jsonb_build_object('version',1,'scheduleId',$2::text,'triggerType','cron',
      'cronExpr','* * * * *','timezone','UTC','eventKinds','[]'::jsonb),n,id,'cron',coalesce(link,id),link,link,
      now()-n*interval '1 second',now(),now(),CASE WHEN link IS NULL THEN 'refused' ELSE 'launched' END
    FROM (VALUES (1,$3::text,'protected',$4::text),(2,$3,'unlinked',NULL),(3,$5,'linked-only',$6)) a(n,agent_id,id,link)`,
    [projectId, schedule, agentId, linked, hidden, only],
  );
  const readAttempts = () =>
    attempts(new NextRequest("http://localhost/attempts?limit=1"), {
      params: Promise.resolve({ slug, agentId: encodeURIComponent(agentId) }),
    });
  expect(await (await readAttempts()).json()).toMatchObject({
    items: [{ attemptId: "protected", runId: linked }],
    nextCursor: expect.any(String),
  });
  await removeProjectMember(database.db, source);
  const access = await open(agentId);
  expect((await getAgentActivityDetail(access)).activity).toMatchObject({
    retainedRunCount: 0,
    attemptCount: 1,
    lastLaunched: null,
  });
  expect(await (await readAttempts()).json()).toMatchObject({
    items: [{ attemptId: "unlinked", runId: null }],
    nextCursor: null,
  });
  expect(
    (await listDetachedProjectAgents(projectId)).map((entry) => entry.agentId),
  ).toEqual([agentId]);
  await expect(open(hidden)).rejects.toMatchObject({
    details: { reason: "activity_not_found" },
  });
});
