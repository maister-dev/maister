import type { SpaceDb } from "@/lib/spaces/access";
import type { SessionUser } from "@/lib/authz";
import type { TokenScope } from "@/lib/tokens/scopes";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import { Client } from "pg";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { createSpace, setSpaceMember } from "@/lib/spaces/store";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

vi.mock("@/lib/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
  createDbNotificationClient: () =>
    new Client({ connectionString: database.databaseUrl }),
}));
beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", randomUUID());
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "external_spaces",
    poolMax: 14,
  });
}, 180000);
afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

async function member(
  role: SessionUser["role"] = "member",
): Promise<SessionUser> {
  const id = randomUUID();
  const email = id + "@space.test";

  await database.pool.query(
    "INSERT INTO users (id,name,email,role,account_status) VALUES ($1,$1,$2,$3,'active')",
    [id, email, role],
  );

  return {
    id,
    name: id,
    email,
    role,
    accountStatus: "active",
    mustChangePassword: false,
  };
}
async function issue(user: SessionUser, scopes: TokenScope[]) {
  return (
    await issueUserAccessToken(
      { ownerUserId: user.id, name: randomUUID(), scopes },
      database.db,
    )
  ).secret;
}
async function grant(projectId: string, userId: string, role = "owner") {
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,$4)",
    [randomUUID(), projectId, userId, role],
  );
}
async function setup() {
  const owner = await member();
  const reader = await member();
  const visible = await seedProject(database.db, {
    slug: "visible-" + randomUUID().slice(0, 8),
  });
  const hidden = await seedProject(database.db, {
    slug: "secret-" + randomUUID().slice(0, 8),
  });

  await grant(visible, owner.id);
  await grant(hidden, owner.id);
  await grant(visible, reader.id, "viewer");
  const space = await createSpace(database.db, owner, randomUUID(), {
    slug: "pair-" + randomUUID().slice(0, 8),
    name: "Paired",
    projectIds: [visible, hidden],
  });

  await setSpaceMember(
    database.db,
    owner,
    space.id,
    reader.id,
    space.revision,
    { role: "reader" },
  );

  return { owner, reader, visible, hidden, spaceId: space.id };
}
const ctx = (spaceId: string) => ({ params: Promise.resolve({ spaceId }) });
const req = (
  token: string,
  path = "",
  init: Pick<RequestInit, "headers" | "body" | "method"> = {},
) =>
  new NextRequest("http://localhost/api/v1/ext/spaces" + path, {
    ...init,
    headers: { authorization: "Bearer " + token, ...init.headers },
  });

it("IT-EXPW-05 filters projects before search and paging and never infers membership from admin or wildcard", async () => {
  const { owner, reader, visible, hidden, spaceId } = await setup();
  const ownerToken = await issue(owner, ["spaces:read"]);
  const readerToken = await issue(reader, ["spaces:read"]);
  const admin = await issue(await member("admin"), ["spaces:read"]);
  const wildcard = await issue(owner, ["*"]);
  const { GET: list } = await import("@/app/api/v1/ext/spaces/route");
  const { GET: get } = await import("@/app/api/v1/ext/spaces/[spaceId]/route");
  const { GET: overview } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/overview/route");
  const path = "/" + spaceId;

  expect((await list(req(wildcard))).status).toBe(403);
  expect(await (await list(req(admin))).json()).toEqual({ items: [] });
  expect((await get(req(admin, path), ctx(spaceId))).status).toBe(404);
  const details = await get(req(readerToken, path), ctx(spaceId));

  expect(details.status, await details.clone().text()).toBe(200);
  const view = await details.json();

  expect(details.headers.get("etag")).toBe('"' + view.revision + '"');
  expect(view.projects.map((p: { id: string }) => p.id)).toEqual([visible]);
  expect(view.allowedActions).not.toContain("retire");
  const read = async (token: string) =>
    (await overview(req(token, path + "/overview"), ctx(spaceId))).json();
  const partial = await read(readerToken);

  expect(JSON.stringify(partial)).not.toContain(hidden);
  expect(partial.projects).toHaveLength(1);
  expect((await read(ownerToken)).projects).toHaveLength(2);
  expect(await (await list(req(readerToken, "?q=secret-"))).json()).toEqual({
    items: [],
  });
  expect(
    (await (await list(req(ownerToken, "?q=secret-"))).json()).items,
  ).toHaveLength(1);
  await createSpace(database.db, owner, randomUUID(), {
    slug: "third-" + randomUUID().slice(0, 8),
    name: "New",
  });
  const first = await (await list(req(ownerToken, "?limit=1"))).json();

  expect(first.nextCursor).toBeTruthy();
  const cursor = "?limit=1&cursor=" + encodeURIComponent(first.nextCursor);

  expect((await list(req(readerToken, cursor))).status).toBe(409);
  expect(
    (await list(req(await issue(owner, ["spaces:read"]), cursor))).status,
  ).toBe(409);
  expect(
    (await (await list(req(ownerToken, cursor))).json()).items[0].spaceId,
  ).toBe(spaceId);
});

const post = (
  token: string,
  path: string,
  body: object,
  revision?: number,
  key: string = randomUUID(),
) =>
  req(token, path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": key,
      ...(revision ? { "if-match": '"' + revision + '"' } : {}),
    },
    body: JSON.stringify(body),
  });

async function review(
  token: string,
  spaceId: string,
  action: string,
  fields: object = {},
) {
  const { GET } = await import("@/app/api/v1/ext/spaces/[spaceId]/route");
  const { POST } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/impact/route");
  const { revision, scopeGeneration: expectedScopeGeneration } = await (
    await GET(req(token, "/" + spaceId), ctx(spaceId))
  ).json();
  const response = await POST(
    post(token, "/" + spaceId + "/impact", {
      revision,
      expectedScopeGeneration,
      action,
      ...fields,
    }),
    ctx(spaceId),
  );

  expect(response.status, await response.clone().text()).toBe(200);

  return {
    revision,
    guard: {
      expectedScopeGeneration,
      impactDigest: (await response.json()).digest,
    },
  };
}
it("IT-EXPW-06 binds lifecycle, user and project changes to both reviewed versions and the issuer", async () => {
  const { owner, spaceId, reader, hidden } = await setup();
  const scopes: TokenScope[] = [
    "spaces:read",
    "spaces:manage",
    "spaces:members",
    "spaces:projects",
  ];
  const token = await issue(owner, scopes);
  const other = await issue(owner, scopes);
  const { POST: create } = await import("@/app/api/v1/ext/spaces/route");
  const key = randomUUID();
  const make = (pat: string, slug: string, projectIds?: string[]) =>
    create(
      post(pat, "", { name: "Created", slug, projectIds }, undefined, key),
    );

  expect(
    (
      await make(
        token,
        "too-large",
        Array.from({ length: 51 }, () => randomUUID()),
      )
    ).status,
  ).toBe(400);
  const first = await make(token, "first-space");

  expect(first.status, await first.clone().text()).toBe(201);
  expect(await (await make(token, "first-space")).json()).toEqual(
    await first.json(),
  );
  expect((await make(other, "second-space")).status).toBe(201);
  const { POST: rename } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/rename/route");
  const { revision, guard } = await review(token, spaceId, "rename", {
    name: "Next",
  });
  const change = (body: object, v = revision, t = token) =>
    rename(
      post(
        t,
        "/" + spaceId + "/rename",
        { name: "Next", ...guard, ...body },
        v,
        key,
      ),
      ctx(spaceId),
    );

  expect(
    (
      await change({
        expectedScopeGeneration: guard.expectedScopeGeneration + 1,
      })
    ).status,
  ).toBe(409);
  expect((await change({}, revision + 1)).status).toBe(409);
  expect((await change({ name: "Wrong" })).status).toBe(409);
  expect((await change({}, revision, other)).status).toBe(409);
  expect(
    (await change({ action: "orphan_owner_recovery" })).status,
  ).toBe(422);
  const result = await change({});

  expect(result.status, await result.clone().text()).toBe(200);
  expect(await (await change({})).json()).toEqual(await result.json());
  const { POST: role } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/members/[memberId]/role/route");
  const demote = await review(token, spaceId, "member_role", {
    targetId: owner.id,
    role: "reader",
  });

  expect(
    (
      await role(
        post(
          token,
          "/" + spaceId + "/members/" + owner.id + "/role",
          { ...demote.guard, role: "reader" },
          demote.revision,
        ),
        { params: Promise.resolve({ spaceId, memberId: owner.id }) },
      )
    ).status,
  ).toBe(409);
  const { POST: withdraw } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/projects/[projectId]/withdraw/route");
  const drop = async () => {
    const check = await review(token, spaceId, "project_withdraw", {
      projectId: hidden,
    });

    return () =>
      withdraw(
        post(
          token,
          "/" + spaceId + "/projects/" + hidden + "/withdraw",
          check.guard,
          check.revision,
        ),
        { params: Promise.resolve({ spaceId, projectId: hidden }) },
      );
  };
  const stale = await drop();

  await database.pool.query(
    "UPDATE project_members SET role='viewer' WHERE user_id=$1 AND project_id=$2",
    [owner.id, hidden],
  );
  expect((await stale()).status).toBe(404);
  await database.pool.query(
    "UPDATE project_members SET role='owner' WHERE user_id=$1 AND project_id=$2",
    [owner.id, hidden],
  );
  await database.pool.query(
    "UPDATE projects SET archived_at=now() WHERE id=$1",
    [hidden],
  );
  expect((await (await drop())()).status).toBe(200);
  expect((await change({}, revision, await issue(reader, scopes))).status).toBe(
    403,
  );
});
it("IT-EDGE-EXPW-06 serializes deactivation with last owner demotion", async () => {
  const { owner, reader, spaceId } = await setup();

  await setSpaceMember(database.db, owner, spaceId, reader.id, 2, {
    role: "owner",
  });
  const token = await issue(owner, ["spaces:read", "spaces:members"]);
  const change = await review(token, spaceId, "member_role", {
    targetId: owner.id,
    role: "reader",
  });
  const { POST } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/members/[memberId]/role/route");
  const client = await database.pool.connect();

  try {
    await client.query("BEGIN");
    const blockerPid = (await client.query("SELECT pg_backend_pid() AS pid"))
      .rows[0].pid as number;

    await client.query(
      "UPDATE users SET account_status='disabled' WHERE id=$1",
      [reader.id],
    );
    const pending = POST(
      post(
        token,
        "/" + spaceId + "/members/" + owner.id + "/role",
        { ...change.guard, role: "reader" },
        change.revision,
      ),
      { params: Promise.resolve({ spaceId, memberId: owner.id }) },
    );

    await vi.waitFor(
      async () => {
        const blocked = await database.pool.query(
          "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [blockerPid],
        );

        expect(blocked.rows.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5000, interval: 25 },
    );
    await client.query("COMMIT");
    expect((await pending).status).toBe(409);
  } finally {
    client.release();
  }
});

it("IT-EXPW-07 reauthorizes both endpoints and exact reference state on review, write and replay", async () => {
  const { owner, reader, spaceId, visible, hidden } = await setup();
  const token = await issue(owner, ["spaces:read", "spaces:relations"]);
  const partial = await issue(reader, ["spaces:read"]);
  const fromTaskId = randomUUID(),
    toTaskId = randomUUID();
  const pair = { fromTaskId, toTaskId, kind: "blocks" };

  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt,status) VALUES ($1,$2,1,'A','first','Backlog'),($3,$4,1,'B','other','Backlog')",
    [fromTaskId, visible, toTaskId, hidden],
  );
  const path = "/" + spaceId + "/relations";
  const { POST, GET } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/relations/route");
  const change = await review(token, spaceId, "relation_create", pair);
  const key = randomUUID();
  const create = () =>
    POST(
      post(token, path, { ...change.guard, ...pair }, change.revision, key),
      ctx(spaceId),
    );
  const result = await create();

  expect(result.status, await result.clone().text()).toBe(201);
  const relationId = (await result.json()).nativeId;

  expect((await (await create()).json()).nativeId).toBe(relationId);
  expect(await (await GET(req(partial, path), ctx(spaceId))).json()).toEqual({
    items: [],
  });
  expect(
    (await (await GET(req(token, path), ctx(spaceId))).json()).items,
  ).toMatchObject([{ id: relationId, ...pair }]);
  const check = await review(token, spaceId, "relation_delete", {
    targetId: relationId,
  });
  const { POST: remove } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/relations/[relationId]/delete/route");
  const drop = (generation = check.guard.expectedScopeGeneration) =>
    remove(
      post(
        token,
        path + "/" + relationId + "/delete",
        { ...check.guard, expectedScopeGeneration: generation },
        check.revision,
      ),
      { params: Promise.resolve({ spaceId, relationId }) },
    );

  expect((await drop(99)).status).toBe(409);
  await database.pool.query(
    "DELETE FROM project_members WHERE user_id=$1 AND project_id=$2",
    [owner.id, hidden],
  );
  expect((await drop()).status).toBe(404);
  expect((await create()).status).toBe(404);
  await grant(hidden, owner.id);
  const initiative = randomUUID();

  await database.pool.query(
    "INSERT INTO space_initiatives(id,space_id,key_seq,title,outcome_summary,coverage_kind) VALUES ($1,$2,1,'New','goal','deliverable_only')",
    [initiative, spaceId],
  );
  await database.pool.query(
    "UPDATE task_relations SET initiative_id=$1 WHERE id=$2",
    [initiative, relationId],
  );
  expect((await drop()).status).toBe(404);
  await database.pool.query(
    "UPDATE task_relations SET initiative_id=NULL WHERE id=$1",
    [relationId],
  );
  expect((await drop()).status).toBe(200);
  const ref = { refKind: "task", targetId: toTaskId, projectId: hidden };
  const before = await review(token, spaceId, "reference_link", ref);
  const { POST: link, GET: list } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/references/route");
  const refs = "/" + spaceId + "/references";

  await database.pool.query(
    "UPDATE tasks SET revision=revision+1 WHERE id=$1",
    [toTaskId],
  );
  expect(
    (
      await link(
        post(token, refs, { ...ref, ...before.guard }, before.revision),
        ctx(spaceId),
      )
    ).status,
  ).toBe(409);
  const after = await review(token, spaceId, "reference_link", ref);
  const linkKey = randomUUID();
  const linked = await link(
    post(token, refs, { ...ref, ...after.guard }, after.revision, linkKey),
    ctx(spaceId),
  );

  expect(linked.status).toBe(201);
  const linkedReceipt = await linked.json();

  // Regression: editing the referenced task AFTER reference_link commits must
  // NOT break Idempotency-Key replay or operation_get receipt inspection.
  await database.pool.query(
    "UPDATE tasks SET revision=revision+1 WHERE id=$1",
    [toTaskId],
  );
  const replayedLink = await link(
    post(token, refs, { ...ref, ...after.guard }, after.revision, linkKey),
    ctx(spaceId),
  );

  expect(replayedLink.status).toBe(201);
  expect((await replayedLink.json()).operationId).toBe(
    linkedReceipt.operationId,
  );
  const { GET: getOp } =
    await import("@/app/api/v1/ext/operations/[operationId]/route");
  const lookedUp = await getOp(
    new Request(
      "http://localhost/api/v1/ext/operations/" + linkedReceipt.operationId,
      { headers: { authorization: "Bearer " + token } },
    ),
    { params: Promise.resolve({ operationId: linkedReceipt.operationId }) },
  );

  expect(lookedUp.status).toBe(200);
  expect(await (await list(req(partial, refs), ctx(spaceId))).json()).toEqual({
    items: [],
  });
  const race = await review(token, spaceId, "relation_create", pair);
  const { withdrawSpaceProject } = await import("@/lib/spaces/store");
  const { GET: overview } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/overview/route");
  const [summary, write] = await (database.db as SpaceDb).transaction(
    async (tx) => {
      const blockerPid = (
        await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`)
      ).rows[0].pid;

      await withdrawSpaceProject(tx, owner, spaceId, hidden, race.revision);
      const summary = await overview(
        req(token, "/" + spaceId + "/overview"),
        ctx(spaceId),
      );
      const pending = POST(
        post(token, path, { ...race.guard, ...pair }, race.revision),
        ctx(spaceId),
      );

      await vi.waitFor(
        async () => {
          const blocked = await database.pool.query(
            "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
            [blockerPid],
          );

          expect(blocked.rows.length).toBeGreaterThanOrEqual(1);
        },
        { timeout: 5000, interval: 25 },
      );

      return [await summary.json(), pending] as const;
    },
  );

  expect(summary.projects).toHaveLength(2);
  expect((await write).status).toBe(409);
  expect(
    (
      await (
        await overview(req(token, "/" + spaceId + "/overview"), ctx(spaceId))
      ).json()
    ).projects,
  ).toHaveLength(1);
});

function discussionReq(
  token: string,
  path: string,
  input?: object,
  key: string = randomUUID(),
) {
  return new NextRequest(
    "http://localhost/api/v1/ext/space-discussions" + path,
    {
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      ...(input ? { method: "POST", body: JSON.stringify(input) } : {}),
    },
  );
}
it("IT-EXPW-08 scopes discussion turns, native bind review and retry identity to a PAT", async () => {
  const { owner, spaceId, visible } = await setup();
  const token = await issue(owner, ["spaces:discuss", "initiatives:read"]);
  const turns = await import("@/lib/spaces/scoped-turns");
  const dispatch = vi
    .spyOn(turns, "dispatchSpaceDiscussionTurn")
    .mockResolvedValue(null);
  const { POST: start, GET: discover } =
    await import("@/app/api/v1/ext/space-discussions/route");
  const { GET: get } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/route");
  const { POST: send, GET: history } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/messages/route");
  const { POST: preview } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/bind/preview/route");
  const { POST: bind } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/bind/route");
  const { issueLibrarianTurnToken } = await import("@/lib/librarian/authority");
  const { seedLibrarianTurn } = await import("@/test-support/librarian-seed");
  const { LIBRARIAN_READ_SCOPES } = await import("@/types/token-scopes");
  const librarian = await issueLibrarianTurnToken(
    {
      ownerUserId: owner.id,
      turnId: await seedLibrarianTurn(database.db, owner.id),
      scopes: LIBRARIAN_READ_SCOPES,
      expiresAt: new Date(Date.now() + 600000),
    },
    database.db,
  );

  expect((await discover(discussionReq(librarian.secret, ""))).status).toBe(
    403,
  );
  const result = await start(
    discussionReq(token, "", { title: "Deployment plan" }),
  );

  expect(result.status, await result.clone().text()).toBe(201);
  const discussionId = (await result.json()).nativeId;
  const context = { params: Promise.resolve({ discussionId }) };
  const path = "/" + discussionId;
  const read = async () =>
    (await get(discussionReq(token, path), context)).json();

  expect(await read()).toMatchObject({ discussionId, contextEpoch: 1 });
  const target = { targetScopeKind: "space", targetScopeId: spaceId };
  const check = async () =>
    (
      await preview(
        discussionReq(token, path + "/bind/preview", target),
        context,
      )
    ).json();
  const apply = (
    proof: { previewToken: string; expectedScopeGeneration: number },
    pat = token,
  ) =>
    bind(
      discussionReq(pat, path + "/bind", {
        previewToken: proof.previewToken,
        expectedScopeGeneration: proof.expectedScopeGeneration,
      }),
      context,
    );
  const stale = await check();

  await database.pool.query(
    "UPDATE space_discussions SET context_epoch=context_epoch+1 WHERE id=$1",
    [discussionId],
  );
  expect((await apply(stale)).status).toBe(409);
  const proof = await check();

  expect(
    (await apply(proof, await issue(owner, ["spaces:discuss"]))).status,
  ).toBe(409);
  const bound = await apply(proof);

  expect(bound.status, await bound.clone().text()).toBe(200);
  const view = await read();

  expect(view.spaceId).toBe(spaceId);
  const id = randomUUID();
  const submit = (
    clientMessageId: string,
    body = "Make a proposal",
    key = clientMessageId,
  ) =>
    send(
      discussionReq(
        token,
        path + "/messages",
        {
          body,
          clientMessageId,
          expectedScopeGeneration: view.scopeGeneration,
          contextEpoch: view.contextEpoch,
          selectedProjectIds: [visible],
        },
        key,
      ),
      context,
    );
  const answers = await Promise.all([submit(id), submit(id)]);

  expect(answers[0].status, await answers[0].clone().text()).toBe(202);
  expect(await answers[0].json()).toEqual(await answers[1].json());
  expect((await submit(id, "Changed")).status).toBe(409);
  const messages = await history(
    discussionReq(token, path + "/messages"),
    context,
  );

  expect((await messages.json()).items).toMatchObject([
    { text: "Make a proposal", role: "user" },
  ]);
  const { rows } = await database.pool.query(
    "SELECT client_message_id FROM space_discussion_messages WHERE discussion_id=$1 AND role='user'",
    [discussionId],
  );

  expect(rows).toEqual([{ client_message_id: expect.stringMatching(/^ext:/) }]);
  expect((await submit(randomUUID())).status).toBe(409);
  expect(dispatch).toHaveBeenCalledTimes(1);
  const turnId = dispatch.mock.calls[0][1];
  const { spaceProposalOpening } =
    await import("@/lib/spaces/proposal-contract");
  const proposal = {
    title: "Deployment",
    outcomeSummary: "Review first",
    coverageKind: "deliverable_only",
    criteria: [{ criterionId: "c1", summary: "Review" }],
    items: [
      {
        itemId: "t1",
        projectId: visible,
        title: "Review",
        summary: "Review the plan",
      },
    ],
    edges: [],
  };
  const reply =
    "Ready." +
    spaceProposalOpening +
    "\n" +
    JSON.stringify({ expectedRevision: null, proposal }) +
    "\n```";

  await (database.db as SpaceDb).transaction((tx) =>
    turns.settleSpaceDiscussionTurnInTx(tx, {
      turnId,
      fromStatuses: ["queued"],
      outcome: { status: "completed", reply },
    }),
  );
  expect((await read()).proposals).toMatchObject([{ head: "1" }]);
  expect((await submit(id)).status).toBe(202);
  expect(dispatch).toHaveBeenCalledTimes(1);
  const { POST: stop } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/stop/route");

  expect((await submit(randomUUID())).status).toBe(202);
  const attempt = (await read()).attemptId;

  expect(
    (
      await stop(
        discussionReq(token, path + "/stop", { expectedAttemptId: attempt }),
        context,
      )
    ).status,
  ).toBe(202);
  expect((await read()).attemptId).toBeUndefined();
  dispatch.mockRestore();
  await database.pool.query(
    "UPDATE space_members SET role='reader' WHERE space_id=$1 AND user_id=$2",
    [spaceId, owner.id],
  );
  expect([403, 404]).toContain(
    (await submit(id, "Make a proposal", randomUUID())).status,
  );
});
it("IT-EDGE-EXPW-08 and CT-EXPW-08 close the real pointer stream on project loss between frames", async () => {
  const { owner, reader, visible } = await setup();
  const { createSpaceDiscussion, appendSpaceDiscussionMessage } =
    await import("@/lib/spaces/conversations");
  const { GET: stream } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/stream/route");
  const token = await issue(reader, ["spaces:discuss"]);
  const thread = await createSpaceDiscussion(database.db, owner, randomUUID(), {
    scopeKind: "project",
    projectId: visible,
    title: "hidden",
  });
  const discussionId = thread.discussion.id;
  const publish = () =>
    appendSpaceDiscussionMessage(
      database.db,
      owner,
      discussionId,
      randomUUID(),
      {
        body: "never-inline",
        invokeLibrarian: false,
        expectedScopeGeneration: thread.discussion.scopeGeneration,
      },
    );
  const path = "/" + discussionId + "/stream?lastEventId=0";
  const open = () =>
    stream(discussionReq(token, path), {
      params: Promise.resolve({ discussionId }),
    });

  await publish();
  const response = await open();

  expect(response.status).toBe(200);
  const frames = response.body!.getReader();

  try {
    const first = new TextDecoder().decode((await frames.read()).value);

    expect(first).toContain("discussion.changed");
    expect(first).not.toMatch(
      /never-inline|body|prompt|toolOutput|citations|diff/,
    );
    await database.pool.query(
      "DELETE FROM project_members WHERE user_id=$1 AND project_id=$2",
      [reader.id, visible],
    );
    await publish();
    expect((await frames.read()).done).toBe(true);
    expect((await open()).status).toBe(404);
  } finally {
    await frames.cancel();
  }
}, 20000);

it("IT-EXPW-07 excludes private Scratch sources and checks the Space owner before invitation lookup", async () => {
  const { owner, reader, spaceId, visible } = await setup();
  const runId = randomUUID();

  await seedRun(database.db, {
    id: runId,
    projectId: visible,
    runKind: "scratch",
    status: "Running",
  });
  await database.pool.query(
    "INSERT INTO scratch_runs(run_id,project_id,initial_prompt,base_branch,base_commit,dialog_status,created_by_user_id,visibility) VALUES ($1,$2,'private','main','abc1234','WaitingForUser',$3,'private')",
    [runId, visible, reader.id],
  );
  const { POST } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/impact/route");
  const check = (pat: string, input: object) =>
    POST(
      post(pat, "/" + spaceId + "/impact", {
        revision: 2,
        expectedScopeGeneration: 2,
        ...input,
      }),
      ctx(spaceId),
    );
  const invite = await issue(reader, ["spaces:read", "spaces:members"]);
  const attempt = (email: string) =>
    check(invite, { action: "member_invite", email, role: "reader" });

  expect
    .soft((await attempt(owner.email!)).status)
    .toBe((await attempt("missing@example.test")).status);
  const holder = await issue(owner, ["spaces:read", "spaces:relations"]);

  expect(
    (
      await check(holder, {
        action: "reference_link",
        refKind: "discussion",
        targetId: runId,
        projectId: visible,
      })
    ).status,
  ).toBe(404);
});

it("CT-EXPW-08 hides restricted message pointers and sequence numbers from partial Space readers", async () => {
  const { owner, reader, hidden, spaceId } = await setup();
  const { createSpaceDiscussion, appendSpaceDiscussionMessage } =
    await import("@/lib/spaces/conversations");
  const { GET: stream } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/stream/route");
  const { GET: get } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/route");
  const { secret: token, tokenId } = await issueUserAccessToken(
    { ownerUserId: reader.id, name: randomUUID(), scopes: ["spaces:discuss"] },
    database.db,
  );
  const { discussion: d } = await createSpaceDiscussion(
    database.db,
    owner,
    randomUUID(),
    { scopeKind: "space", spaceId, title: "public title" },
  );
  const context = { params: Promise.resolve({ discussionId: d.id }) };
  const read = async () =>
    (await get(discussionReq(token, "/" + d.id), context)).json();
  const before = await read();
  const publish = (projects: string[]) =>
    appendSpaceDiscussionMessage(database.db, owner, d.id, randomUUID(), {
      body: "body",
      invokeLibrarian: false,
      refProjectIds: projects,
      expectedScopeGeneration: d.scopeGeneration,
    });

  await publish([hidden]);
  await publish([hidden]);
  expect.soft((await read()).revision).toBe(before.revision);
  await publish([]);
  const response = await stream(
    discussionReq(token, "/" + d.id + "/stream?lastEventId=0"),
    context,
  );
  const frames = response.body!.getReader();

  try {
    const raw = new TextDecoder().decode((await frames.read()).value);
    const frame = JSON.parse(raw.split("data: ")[1]);
    const { cursorSignature } = await import("@/lib/cursor-signature");

    expect(frame.eventId).toBe(
      cursorSignature(
        "external-discussion-event/v1",
        JSON.stringify([tokenId, d.id, "3", "discussion.changed"]),
      ).toString("hex"),
    );
  } finally {
    await frames.cancel();
  }
});

it("allows spaces:read token without knowledge:read to read /references when a governed run is linked (200 with redaction)", async () => {
  const { owner, spaceId, visible } = await setup();
  const governedRunId = randomUUID();

  await database.pool.query("SET maister.task_launch_writer='v3'");
  await database.pool.query(
    `INSERT INTO runs(id, project_id, run_kind, flow_version, status, knowledge_access)
     VALUES ($1, $2, 'flow', '1', 'Done', $3::jsonb)`,
    [
      governedRunId,
      visible,
      JSON.stringify({
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [],
      }),
    ],
  );
  await database.pool.query(
    `INSERT INTO space_references(id, space_id, ref_kind, target_id, project_id)
     VALUES ($1, $2, 'discussion', $3, $4)`,
    [randomUUID(), spaceId, governedRunId, visible],
  );
  const { GET: listRefs } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/references/route");
  const token = await issue(owner, ["spaces:read"]);
  const res = await listRefs(
    req(token, "/" + spaceId + "/references"),
    ctx(spaceId),
  );

  expect(res.status, await res.clone().text()).toBe(200);
  const body = (await res.json()) as { items: Array<{ targetId?: string }> };

  expect(JSON.stringify(body)).not.toContain(governedRunId);
});
