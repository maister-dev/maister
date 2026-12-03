import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";
import {
  seedLocalHost,
  seedProject,
  seedRun,
} from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
const session = vi.hoisted(() => ({ id: "" }));

vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: session.id } }) }));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => {
    if (!session.id) throw new MaisterError("UNAUTHENTICATED", "Sign in");

    return { id: session.id, role: "member" };
  },
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

let getProjectConversations: typeof import("../conversations").getProjectConversations;
let setPersonalRunArchive: typeof import("../preferences").setPersonalRunArchive;

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "product-workspace-pagination-test");
  database = await startMainPostgresTestDb({
    databaseName: "product_work_queries",
  });
  ({ getProjectConversations } = await import("../conversations"));
  ({ setPersonalRunArchive } = await import("../preferences"));
}, 180_000);

afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

it("continues past a fully protected rail page without exposing its cursor position", async () => {
  const projectId = await seedProject(database.db);
  const viewer = randomUUID();

  session.id = viewer;
  await database.pool.query(
    "INSERT INTO users (id,email,account_status) VALUES ($1,$2,'active')",
    [viewer, `${viewer}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO project_members (id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [randomUUID(), projectId, viewer],
  );
  const last = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Done",
  });
  const { rows } = await database.pool.query<{ id: string }>(
    `INSERT INTO runs (id,project_id,run_kind,status,flow_version,flow_revision,started_at,knowledge_access)
     SELECT gen_random_uuid(),$1,'flow','Done','scratch','manual',now() + make_interval(secs => i),
            '{"schemaVersion":1,"state":"unknown","generation":1,"restrictions":[]}'::jsonb
     FROM generate_series(1,100) AS s(i) RETURNING id`,
    [projectId],
  );
  const page = await getProjectConversations(projectId, false, undefined, 1);

  expect(page.items).toEqual([]);
  if (!page.next) throw new Error("Protected scan must provide a continuation");
  const token = Buffer.from(page.next, "base64url").toString("utf8");

  expect(rows.every(({ id }) => !token.includes(id))).toBe(true);
  const continued = await getProjectConversations(
    projectId,
    false,
    page.next,
    1,
  );

  expect(continued.items.map(({ id }) => id)).toEqual([last]);
  expect(continued.next).toBeNull();
  await expect(
    getProjectConversations(projectId, true, page.next),
  ).rejects.toMatchObject({ code: "CONFIG" });
  await expect(
    getProjectConversations(projectId, false, undefined, 101),
  ).rejects.toMatchObject({ code: "CONFIG" });
});

it("refuses unauthenticated malformed feedback and task material before validation", async () => {
  const { POST } =
    await import("@/app/api/projects/[slug]/task-material/route");
  const { submitProductFeedback } = await import("../feedback-actions");

  session.id = "";
  const request = new Request("http://localhost/task-material", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{invalid",
  });

  expect(
    (await POST(request, { params: Promise.resolve({ slug: "test" }) })).status,
  ).toBe(401);
  expect(request.bodyUsed).toBe(false);
  await expect(submitProductFeedback("", null)).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
});

it("PW-02 pages retained Runs at tied sort positions and scopes archive and cursors to the reader", async () => {
  const projectId = await seedProject(database.db);
  const otherProject = await seedProject(database.db);
  const [first, second] = [randomUUID(), randomUUID()] as const;

  await database.pool.query(
    "INSERT INTO users (id, email, account_status) VALUES ($1,$2,'active'),($3,$4,'active')",
    [first, `${first}@example.test`, second, `${second}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO project_members (id,project_id,user_id,role) VALUES ($4,$1,$2,'member'),($5,$1,$3,'member')",
    [projectId, first, second, randomUUID(), randomUUID()],
  );
  const ids = [];

  for (let index = 0; index < 26; index++) {
    ids.push(
      await seedRun(database.db, {
        projectId,
        runKind: "flow",
        status: "Done",
      }),
    );
  }
  await database.pool.query(
    "UPDATE runs SET started_at = '2026-04-01 00:00:00.000123+00' WHERE project_id=$1",
    [projectId],
  );

  session.id = first;
  const { setWorkspaceMode, getWorkspaceMode } = await import("../preferences");

  await setWorkspaceMode("product");
  expect(await getWorkspaceMode(first)).toBe("product");
  expect(await getWorkspaceMode(second)).toBe("engineering");
  const page = await getProjectConversations(projectId, false);

  expect(page.items).toHaveLength(25);
  expect(page.next).toBeTruthy();
  const remaining = await getProjectConversations(
    projectId,
    false,
    page.next ?? undefined,
  );

  expect([...page.items, ...remaining.items].map((row) => row.id)).toEqual(
    ids.sort().reverse(),
  );
  expect(remaining.next).toBeNull();
  await setPersonalRunArchive(ids[0], true);
  await setPersonalRunArchive(ids[0], true);
  expect(
    (await getProjectConversations(projectId, true)).items.map((row) => row.id),
  ).toEqual([ids[0]]);

  session.id = second;
  await expect(
    getProjectConversations(projectId, false, page.next ?? undefined),
  ).rejects.toMatchObject({ code: "CONFIG" });
  expect((await getProjectConversations(projectId, false)).items[0].id).toBe(
    ids[0],
  );
  expect((await getProjectConversations(projectId, true)).items).toEqual([]);
  await expect(
    getProjectConversations(otherProject, false),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  session.id = first;
  await setPersonalRunArchive(ids[0], false);
  expect((await getProjectConversations(projectId, false)).items[0].id).toBe(
    ids[0],
  );
});

it("PW-04 reports the current Flow attempt's measured context alongside the whole conversation", async () => {
  const { readTranscriptPage } = await import("@/lib/runs/transcript-page");
  const { mintAssignment } = await import("@/lib/execution-host/assignments");
  const projectId = await seedProject(database.db);
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Running",
  });
  const { id: hostId } = await seedLocalHost(database.db);
  const assignment = await database.db.transaction((tx) =>
    mintAssignment(tx, { runId, hostId, reason: "launch" }),
  );
  const [member, attempt, runSession, incarnation, hostSession] = Array.from(
    { length: 5 },
    () => randomUUID(),
  );

  session.id = member;
  await database.pool.query(
    "INSERT INTO users (id, email, account_status) VALUES ($1,$2,'active')",
    [member, `${member}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO project_members (id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [randomUUID(), projectId, member],
  );
  await database.pool.query(
    "UPDATE runs SET current_step_id='implementation' WHERE id=$1",
    [runId],
  );
  await database.pool.query(
    "INSERT INTO node_attempts (id,run_id,node_id,node_type,status) VALUES ($1,$2,'implementation','ai_coding','Running')",
    [attempt, runId],
  );
  await database.pool.query(
    "INSERT INTO run_sessions (id,run_id,session_name,execution_assignment_id,host_session_id) VALUES ($1,$2,'implementation',$3,$4)",
    [runSession, runId, assignment.id, hostSession],
  );
  await database.pool.query(
    `INSERT INTO run_session_incarnations (id,run_session_id,run_id,execution_assignment_id,assignment_epoch,execution_host_id,host_session_id,context_node_attempt_id,state,origin)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active','native')`,
    [
      incarnation,
      runSession,
      runId,
      assignment.id,
      assignment.epoch,
      hostId,
      hostSession,
      attempt,
    ],
  );
  await database.pool.query(
    `INSERT INTO run_context_usage (run_id,execution_host_id,assignment_id,assignment_epoch,host_session_id,node_attempt_id,used_tokens,size_tokens,observed_at,usage_run_sequence,last_run_sequence,active_compactions)
    VALUES ($1,$2,$3,$4,$5,$6,1200,4000,now(),1,2,1)`,
    [runId, hostId, assignment.id, assignment.epoch, hostSession, attempt],
  );

  const page = await readTranscriptPage(member, runId, { scope: "run" });

  expect(page.attemptId).toBeNull();
  expect(page.context).toMatchObject({
    nodeAttemptId: attempt,
    usage: { used: 1200, size: 4000 },
    activeCompactions: 1,
  });
  await database.pool.query(
    "UPDATE runs SET current_step_id='review' WHERE id=$1",
    [runId],
  );
  const later = await readTranscriptPage(member, runId, { scope: "run" });

  expect(later.context).toMatchObject({
    nodeAttemptId: null,
    usage: null,
    activeCompactions: 0,
  });
});

it("PW-05 keeps running and queued project work distinct and withholds execution detail from board-only viewers", async () => {
  const { getProductWorkOverview } = await import("../work-overview");
  const projectId = await seedProject(database.db);
  const [member, viewer] = [randomUUID(), randomUUID()] as const;

  await database.pool.query(
    "INSERT INTO users (id, email, account_status) VALUES ($1,$2,'active'),($3,$4,'active')",
    [member, `${member}@example.test`, viewer, `${viewer}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO project_members (id,project_id,user_id,role) VALUES ($4,$1,$2,'member'),($5,$1,$3,'viewer')",
    [projectId, member, viewer, randomUUID(), randomUUID()],
  );
  const working = await seedRun(database.db, { projectId, status: "Running" });
  const idle = await seedRun(database.db, { projectId, status: "Running" });
  const pending = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Pending",
  });

  await database.pool.query(
    "INSERT INTO scratch_runs (run_id,project_id,created_by_user_id,name,initial_prompt,base_branch,base_commit,dialog_status) VALUES ($1,$2,$3,'Review payment schedule','Review','main',$4,'Running'),($5,$2,$3,'Waiting for feedback','Review','main',$4,'WaitingForUser')",
    [working, projectId, member, "0".repeat(40), idle],
  );
  await seedRun(database.db, {
    projectId: await seedProject(database.db),
    status: "Running",
  });
  const [takeover, waiting, children, crashed] = await Promise.all(
    ["HumanWorking", "Waiting", "WaitingOnChildren", "Crashed"].map(
      async (status, index) => {
        const id = await seedRun(database.db, {
          projectId,
          runKind: "flow",
          status,
        });
        const task = randomUUID();

        await database.pool.query(
          "INSERT INTO tasks (id,project_id,number,title,prompt) VALUES ($1,$2,$3,$4,'Review')",
          [task, projectId, index + 1, `Review item ${index + 1}`],
        );
        await database.pool.query("UPDATE runs SET task_id=$2 WHERE id=$1", [
          id,
          task,
        ]);

        return id;
      },
    ),
  );

  await database.pool.query(
    "UPDATE users SET name='Review owner' WHERE id=$1",
    [member],
  );
  await database.pool.query(
    "INSERT INTO node_attempts (id,run_id,node_id,node_type,status,owner_user_id) VALUES ($1,$2,'implement','ai_coding','Running',$3)",
    [randomUUID(), takeover, member],
  );
  session.id = member;
  const detail = await getProductWorkOverview(projectId);

  expect(detail.working.map((row) => row.id)).toEqual([working]);
  expect(detail.working[0].conversationName).toBe("Review payment schedule");
  expect(detail.pending.map((row) => row.id)).toEqual([pending]);
  expect(detail.pending[0].host).toBeNull();
  const byRun = new Map(detail.inProgress.map((item) => [item.id, item]));

  expect(byRun.get(takeover)).toMatchObject({
    status: "HumanWorking",
    owner: "Review owner",
    href: `/runs/${takeover}`,
  });
  expect(byRun.get(waiting)?.status).toBe("Waiting");
  expect(byRun.get(children)?.status).toBe("WaitingOnChildren");
  expect(byRun.get(crashed)?.status).toBe("Crashed");
  await database.pool.query(
    `INSERT INTO runs (id,project_id,run_kind,status,flow_version,flow_revision,started_at)
     SELECT gen_random_uuid(),$1,'flow','Running','scratch','manual',now() + make_interval(secs => i)
     FROM generate_series(1,101) AS s(i)`,
    [projectId],
  );
  const crowded = await getProductWorkOverview(projectId);

  expect(crowded.pending.map(({ id }) => id)).toEqual([pending]);
  expect(new Set(crowded.inProgress.map(({ id }) => id))).toEqual(
    new Set([takeover, waiting, children, crashed]),
  );
  expect(crowded.working).toHaveLength(25);
  session.id = viewer;
  expect(await getProductWorkOverview(projectId)).toEqual({
    inProgress: [],
    pending: [],
    intents: [],
    working: [],
  });
});

it("PW-11 commits one native task and pinned discussion per intent, then rechecks source access", async () => {
  const { POST } =
    await import("@/app/api/projects/[slug]/task-material/route");
  const {
    listProductHandoffTasks,
    productDiscussionSelection,
    readProductTaskMaterials,
  } = await import("../task-material");
  const projectId = await seedProject(database.db);
  const [{ slug }] = (
    await database.pool.query<{ slug: string }>(
      "SELECT slug FROM projects WHERE id = $1",
      [projectId],
    )
  ).rows;
  const actor = randomUUID();
  const taskOnly = randomUUID();

  await database.pool.query(
    "INSERT INTO users (id,email,account_status) VALUES ($1,$2,'active'),($3,$4,'active')",
    [actor, `${actor}@example.test`, taskOnly, `${taskOnly}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO project_members (id,project_id,user_id,role) VALUES ($4,$1,$2,'member'),($5,$1,$3,'viewer')",
    [projectId, actor, taskOnly, randomUUID(), randomUUID()],
  );
  const runId = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Done",
  });
  const messageId = randomUUID();

  await database.pool.query(
    "INSERT INTO run_messages(id,run_id,sequence,role,content) VALUES ($1,$2,1,'assistant','Frozen discussion')",
    [messageId, runId],
  );
  session.id = actor;
  const selected = await productDiscussionSelection(runId);

  expect(selected?.messageIds).toEqual([messageId]);
  const body = {
    runId,
    intentKey: randomUUID(),
    destination: { kind: "create", title: "Review this result" },
    discussion: { messageIds: selected?.messageIds, digest: selected?.digest },
  };

  function write(value: unknown) {
    return POST(
      new Request("http://localhost/task-material", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(value),
      }),
      { params: Promise.resolve({ slug }) },
    );
  }
  const publisher = await database.pool.connect();
  let waiting: Promise<Response> | undefined;

  try {
    await publisher.query("BEGIN");
    await publisher.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE", [
      runId,
    ]);
    let refused: Response | undefined;

    waiting = write(body).then((response) => {
      refused = response;

      return response;
    });
    await expect.poll(() => refused?.status, { timeout: 3_000 }).toBe(409);
    expect(await refused?.json()).toMatchObject({ reason: "run_write_busy" });
    await publisher.query("SELECT id FROM projects WHERE id=$1 FOR SHARE", [
      projectId,
    ]);
  } finally {
    await publisher.query("ROLLBACK");
    publisher.release();
    await waiting;
  }
  const responses = await Promise.all([write(body), write(body)]);

  expect(responses.map((response) => response.status).sort()).toEqual([
    200, 201,
  ]);
  const [first, second] = await Promise.all(
    responses.map((response) => response.json()),
  );

  expect(first).toEqual(second);
  expect(
    (
      await database.pool.query("SELECT id FROM tasks WHERE project_id=$1", [
        projectId,
      ])
    ).rows,
  ).toEqual([{ id: first.taskId }]);
  await database.pool.query(
    "UPDATE run_messages SET content='Later edit' WHERE id=$1",
    [messageId],
  );
  const stale = await write({
    ...body,
    intentKey: randomUUID(),
    destination: { kind: "attach", taskId: first.taskId },
  });

  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    code: "CONFLICT",
    reason: "discussion_selection_changed",
  });
  expect(
    await readProductTaskMaterials(first.taskId, projectId, actor),
  ).toEqual([
    expect.objectContaining({
      state: "available",
      discussion: [
        { id: messageId, role: "assistant", content: "Frozen discussion" },
      ],
    }),
  ]);
  expect(
    await readProductTaskMaterials(first.taskId, projectId, taskOnly),
  ).toEqual([{ id: first.materialIds[0], state: "unavailable" }]);
  expect(
    (
      await write({
        ...body,
        destination: { kind: "create", title: "Different input" },
      })
    ).status,
  ).toBe(409);
  const revisionId = randomUUID();

  await database.pool.query(
    "INSERT INTO artifact_instances(id,run_id,kind,producer,locator) VALUES ($1,$2,'preview','runner',$3)",
    [
      revisionId,
      runId,
      JSON.stringify({ kind: "execution-object", objectId: randomUUID() }),
    ],
  );
  await database.pool.query(
    `INSERT INTO product_artifact_revisions(id,run_id,result_id,revision,intent_key,request_digest,content_digest,assignment_id,assignment_epoch,turn_id,title,object_id,artifact_id)
     VALUES ($1,$2,$1,1,$1,$3,$3,'fixture-owner',1,'fixture-turn','Reviewed design',$4,$1)`,
    [revisionId, runId, "0".repeat(64), randomUUID()],
  );
  await database.pool.query("UPDATE tasks SET status='Done' WHERE id=$1", [
    first.taskId,
  ]);
  const latestDiscussion = await productDiscussionSelection(runId);
  const artifactResponse = await write({
    ...(latestDiscussion
      ? {
          discussion: {
            messageIds: latestDiscussion.messageIds,
            digest: latestDiscussion.digest,
          },
        }
      : {}),
    runId,
    revisionId,
    intentKey: randomUUID(),
    destination: { kind: "attach", taskId: first.taskId },
  });

  expect(artifactResponse.status).toBe(200);
  expect(
    await readProductTaskMaterials(first.taskId, projectId, actor),
  ).toContainEqual(
    expect.objectContaining({
      state: "available",
      revisionId,
      revisionTitle: "Reviewed design",
      revisionNumber: 1,
      href: `/product/shared/${runId}?artifact=${revisionId}`,
    }),
  );
  expect(
    (
      await database.pool.query("SELECT status FROM tasks WHERE id=$1", [
        first.taskId,
      ])
    ).rows,
  ).toEqual([{ status: "Done" }]);

  const longMessageId = randomUUID();
  const longContent = '🧪"\\'.repeat(10_000);

  await database.pool.query(
    "INSERT INTO run_messages(id,run_id,sequence,role,content) VALUES ($1,$2,2,'assistant',$3)",
    [longMessageId, runId, longContent],
  );
  const excerpt = await productDiscussionSelection(runId);

  expect(excerpt).toMatchObject({
    messageIds: [longMessageId],
    count: 1,
    excerpt: true,
  });
  const excerptWrite = await write({
    runId,
    intentKey: randomUUID(),
    discussion: { messageIds: excerpt?.messageIds, digest: excerpt?.digest },
    destination: { kind: "attach", taskId: first.taskId },
  });

  expect(excerptWrite.status).toBe(200);
  const excerptResult = await excerptWrite.json();
  const storedExcerpt = (
    await readProductTaskMaterials(first.taskId, projectId, actor)
  ).find(({ id }) => id === excerptResult.materialIds[0]);

  expect(storedExcerpt?.state).toBe("available");
  if (storedExcerpt?.state !== "available" || !storedExcerpt.discussion)
    throw new Error("Expected a readable bounded discussion");
  expect(
    Buffer.byteLength(JSON.stringify(storedExcerpt.discussion)),
  ).toBeLessThanOrEqual(30_000);
  const text = storedExcerpt.discussion[0].content;

  expect(text.endsWith("…")).toBe(true);
  expect(longContent.startsWith(text.slice(0, -1))).toBe(true);

  const rollback = {
    runId,
    revisionId,
    intentKey: randomUUID(),
    destination: { kind: "create", title: "Retry after write failure" },
  };

  await database.pool.query(
    "ALTER TABLE product_task_materials ADD CONSTRAINT test_refuse_material CHECK (false) NOT VALID",
  );
  try {
    expect((await write(rollback)).status).toBe(500);
    expect(
      (
        await database.pool.query("SELECT id FROM tasks WHERE project_id=$1", [
          projectId,
        ])
      ).rows,
    ).toEqual([{ id: first.taskId }]);
  } finally {
    await database.pool.query(
      "ALTER TABLE product_task_materials DROP CONSTRAINT test_refuse_material",
    );
  }
  expect((await write(rollback)).status).toBe(201);

  await database.pool.query(
    `INSERT INTO tasks (id,project_id,number,title,prompt)
     SELECT gen_random_uuid(),$1,1000+i,'Newer task ' || i,'Review'
     FROM generate_series(1,26) AS items(i)`,
    [projectId],
  );
  expect(await listProductHandoffTasks(slug)).not.toContainEqual(
    expect.objectContaining({ id: first.taskId }),
  );
  expect(
    await listProductHandoffTasks(slug, `${first.taskKey}-${first.number}`),
  ).toEqual([
    { id: first.taskId, number: first.number, title: body.destination.title },
  ]);
  session.id = taskOnly;
  expect(await listProductHandoffTasks(slug, "Review this result")).toBeNull();
  session.id = actor;

  await database.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [projectId, actor],
  );
  expect((await write(body)).status).toBe(403);
});
