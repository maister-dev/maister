import type { SpaceDb } from "@/lib/spaces/access";
import type { SessionUser } from "@/lib/authz";
import type { TokenScope } from "@/lib/tokens/scopes";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { Client } from "pg";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  seedProposal,
  evidenceFixture,
} from "@/test-support/external-proposal";
import { createSpace, setSpaceMember } from "@/lib/spaces/store";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { seedProject } from "@/test-support/execution-host-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let session: SessionUser;

vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => session,
}));

vi.mock("@/lib/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
  createDbNotificationClient: () =>
    new Client({ connectionString: database.databaseUrl }),
}));
beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", randomUUID());
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "external_initiatives",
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

async function draft(
  coverageKind: "release_coupled" | "deliverable_only" = "deliverable_only",
) {
  const pair = await setup();

  return {
    ...pair,
    ...(await seedProposal(database.db as SpaceDb, pair, coverageKind)),
  };
}

it("IT-EXPW-09 hides the entire agreement from a partial reader and distinguishes release holds from missing evidence", async () => {
  const { owner, reader, spaceId, publish } = await draft("release_coupled");
  const { initiativeId } = await publish();
  const { GET: list } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/initiatives/route");
  const { GET: get } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/initiatives/[initiativeId]/route");
  const path = "/" + spaceId + "/initiatives";
  const token = await issue(owner, ["initiatives:read"]);
  const partial = await issue(reader, ["initiatives:read"]);
  const read = (secret: string) =>
    get(req(secret, path + "/" + initiativeId), {
      params: Promise.resolve({ spaceId, initiativeId }),
    });

  expect((await read(await issue(owner, ["*"]))).status).toBe(403);
  expect((await read(partial)).status).toBe(404);
  expect(await (await list(req(partial, path), ctx(spaceId))).json()).toEqual({
    items: [],
  });
  const result = await read(token);

  expect(result.status, await result.clone().text()).toBe(200);
  const view = await result.json();

  expect(view).toMatchObject({
    initiativeId,
    agreementRevision: 1,
    objective: "Verify both services",
    criteria: [{ criterionId: "c1", status: "missing", reviewerId: owner.id }],
    holds: expect.arrayContaining(["release_unverified"]),
    edges: [
      {
        fromItemId: "t0",
        toItemId: "t1",
        kind: "blocks",
        relationId: expect.any(String),
      },
    ],
  });
  expect(view.tasks).toHaveLength(2);
  expect(await (await list(req(token, path), ctx(spaceId))).json()).toEqual({
    items: [view],
  });
});

function proposalReq(
  token: string,
  path: string,
  body?: unknown,
  key: string = randomUUID(),
  method = "POST",
) {
  return new NextRequest(
    "http://localhost/api/v1/ext/space-discussions/" + path,
    {
      method: body ? method : "GET",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: body ? JSON.stringify(body) : undefined,
    },
  );
}
it("IT-EXPW-10 direct author edits persist genuine sources and fence stale assistant settlements by proposal, epoch and head", async () => {
  const {
    owner,
    reader,
    hidden,
    discussionId,
    proposalId,
    proposal,
    start,
    settle,
  } = await draft();
  const web =
    await import("@/app/api/space-discussions/[discussionId]/proposals/[proposalId]/route");

  expect(web.PATCH).toBeTypeOf("function");
  const { GET, PATCH } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/proposals/[proposalId]/route");
  const { POST: preview } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/proposals/[proposalId]/diff/route");
  const token = await issue(owner, ["initiatives:propose", "initiatives:read"]);
  const path = discussionId + "/proposals/" + proposalId;
  const route = { params: Promise.resolve({ discussionId, proposalId }) };
  const read = async (suffix = "") =>
    (await GET(proposalReq(token, path + suffix), route)).json();
  const initial = await read();
  const edit = {
    expectedHead: "1",
    contextEpoch: initial.contextEpoch,
    expectedScopeGeneration: initial.scopeGeneration,
    payload: { ...proposal, title: "Edited by author" },
  };
  const send = (body: unknown, key: string = randomUUID(), secret = token) =>
    PATCH(proposalReq(secret, path, body, key, "PATCH"), route);
  const delta = await preview(proposalReq(token, path + "/diff", edit), route);

  expect(delta.status, await delta.clone().text()).toBe(200);
  expect(await delta.json()).toMatchObject({
    before: proposal,
    after: edit.payload,
  });
  expect(await read()).toEqual(initial);
  await grant(hidden, reader.id, "viewer");
  expect(
    (
      await send(
        edit,
        randomUUID(),
        await issue(reader, ["initiatives:propose"]),
      )
    ).status,
  ).toBe(403);
  expect(
    (await send({ ...edit, contextEpoch: initial.contextEpoch + 1 })).status,
  ).toBe(409);
  const turn = await start();
  const key = randomUUID();
  const result = await send(edit, key);

  expect(result.status, await result.clone().text()).toBe(200);
  expect(await result.json()).toMatchObject({
    head: "2",
    payload: edit.payload,
  });
  const [second] = await Promise.all([
    send({
      ...edit,
      expectedHead: "2",
      payload: { ...proposal, title: "Final" },
    }),
    settle(turn, 1),
  ]);

  expect(second.status, await second.clone().text()).toBe(200);
  expect(await read()).toMatchObject({
    head: "3",
    payload: { title: "Final" },
  });
  expect(await read("?revision=1")).toEqual(initial);
  const { GET: history } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/messages/route");
  const secret = await issue(owner, ["spaces:discuss"]);
  const log = await history(proposalReq(secret, discussionId + "/messages"), {
    params: Promise.resolve({ discussionId }),
  });

  expect(log.status).toBe(200);
  expect(await log.text()).not.toContain("Edited by author");
  expect(await (await send(edit, key)).json()).toMatchObject({
    head: "2",
    payload: edit.payload,
  });
  expect((await send(edit)).status).toBe(409);
  const rows = await database.pool.query(
    "SELECT r.turn_id,m.author_user_id,m.role FROM space_proposal_revisions r JOIN space_discussion_messages m ON m.id=r.source_message_id WHERE r.proposal_id=$1 AND r.revision>1",
    [proposalId],
  );

  expect(rows.rows).toEqual(
    Array(2).fill({ turn_id: null, author_user_id: owner.id, role: "user" }),
  );
  expect(
    (
      await database.pool.query(
        "SELECT status FROM space_discussion_turns WHERE id=$1",
        [turn],
      )
    ).rows[0].status,
  ).toBe("completed");
});
it("IT-EXPW-10 a new draft at the same revision cannot inherit an edit addressed to the confirmed proposal", async () => {
  const {
    owner,
    proposal,
    discussionId,
    proposalId,
    start,
    settle,
    publish,
    discussion,
  } = await draft();

  await publish();
  expect(await settle(await start(), null)).not.toBe(proposalId);
  const token = await issue(owner, ["initiatives:propose"]);
  const { PATCH } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/proposals/[proposalId]/route");

  expect(
    (
      await PATCH(
        proposalReq(
          token,
          discussionId + "/proposals/" + proposalId,
          {
            expectedHead: "1",
            expectedScopeGeneration: discussion.scopeGeneration,
            contextEpoch: discussion.contextEpoch,
            payload: { ...proposal, title: "Wrong target" },
          },
          randomUUID(),
          "PATCH",
        ),
        { params: Promise.resolve({ discussionId, proposalId }) },
      )
    ).status,
  ).toBe(409);
});

it("IT-EXPW-11 IT-EDGE-EXPW-11 binds consent to exact publications and returns historical keys and directed edges across Web and MCP retries", async () => {
  const {
    owner,
    proposal,
    discussionId,
    proposalId,
    spaceId,
    hidden,
    start,
    settle,
    head,
    discussion,
  } = await draft();

  session = owner;
  const token = await issue(owner, ["initiatives:confirm"]);
  const path = discussionId + "/proposals/" + proposalId;
  const route = { params: Promise.resolve({ discussionId, proposalId }) };
  const { POST: preview } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/proposals/[proposalId]/preview/route");
  const { POST: publish } =
    await import("@/app/api/v1/ext/space-discussions/[discussionId]/proposals/[proposalId]/confirm/route");
  const { POST: webPreview } =
    await import("@/app/api/space-discussions/[discussionId]/proposals/[proposalId]/preview/route");
  const { POST: webCommit } =
    await import("@/app/api/space-discussions/[discussionId]/proposals/[proposalId]/confirm/route");
  const expectedScopeGeneration = discussion.scopeGeneration;
  const contextEpoch = discussion.contextEpoch;
  const taskPublications = proposal.items;
  const selection = {
    expectedHead: "1",
    expectedScopeGeneration,
    contextEpoch,
    taskPublications,
  };
  const native = {
    expectedRevision: 1,
    expectedScopeGeneration,
    contextEpoch,
    taskPublications,
    payloadDigest: head.payloadDigest,
  };
  const view = async () => {
    const response = await preview(
      proposalReq(token, path + "/preview", selection),
      route,
    );

    expect(response.status, await response.clone().text()).toBe(200);

    return {
      ...selection,
      previewId: (await response.json()).previewId as string,
    };
  };
  const commit = (body: unknown, key: string = randomUUID(), secret = token) =>
    publish(proposalReq(secret, path + "/confirm", body, key), route);
  const consent = await view();
  const altered = {
    ...consent,
    taskPublications: taskPublications.map((item) => ({
      ...item,
      title: "Swapped",
    })),
  };

  expect((await commit(altered)).status).toBe(409);
  expect((await commit({ ...consent, previewId: "forged" })).status).toBe(409);
  expect(
    (
      await commit(
        consent,
        randomUUID(),
        await issue(owner, ["initiatives:confirm"]),
      )
    ).status,
  ).toBe(409);
  const later = Date.now() + 360000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(later);

  try {
    expect((await commit(consent)).status).toBe(409);
  } finally {
    clock.mockRestore();
  }
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS count FROM tasks WHERE project_id=$1",
        [hidden],
      )
    ).rows[0].count,
  ).toBe(0);
  const key = randomUUID();
  const web = await webPreview(
    proposalReq("", path + "/preview", native),
    route,
  );

  expect(web.status, await web.clone().text()).toBe(200);
  const webBody = { ...native, previewId: (await web.json()).previewId };
  const [first, other] = await Promise.all([
    commit(consent, key),
    webCommit(proposalReq("", path + "/confirm", webBody), route),
  ]);

  expect(first.status, await first.clone().text()).toBe(200);
  expect([200, 201], await other.clone().text()).toContain(other.status);
  const receipt = await first.json();

  expect(receipt.confirmationId).toBe((await other.json()).confirmationId);
  expect(receipt.tasks).toHaveLength(2);
  expect(receipt.tasks[0].taskKey).toMatch(/-\d+$/);
  expect(receipt.edges).toMatchObject([
    { fromItemId: "t0", toItemId: "t1", relationId: expect.any(String) },
  ]);
  expect((await commit(altered, key)).status).toBe(409);
  const { initiativeId } = receipt;
  const next = await settle(await start(), null, initiativeId, {
    ...proposal,
    edges: [],
  });
  const amendRoute = { params: Promise.resolve({ spaceId, initiativeId }) };
  const { POST: amendPreview } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/initiatives/[initiativeId]/amend/preview/route");
  const { POST: amend } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/initiatives/[initiativeId]/amend/route");
  const request = (body: unknown, suffix = "") =>
    req(
      token,
      "/" + spaceId + "/initiatives/" + initiativeId + "/amend" + suffix,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify(body),
      },
    );
  const change = {
    ...selection,
    taskPublications: [],
    proposalId: next,
    agreementRevision: 1,
  };
  const review = await amendPreview(request(change, "/preview"), amendRoute);

  expect(review.status, await review.clone().text()).toBe(200);
  const amendment = { ...change, previewId: (await review.json()).previewId };

  for (const bad of [
    { expectedScopeGeneration: 2 },
    { agreementRevision: 2 },
  ]) {
    expect(
      (await amend(request({ ...amendment, ...bad }), amendRoute)).status,
    ).toBe(409);
  }
  expect((await amend(request(amendment), amendRoute)).status).toBe(200);
  expect(
    (
      await database.pool.query(
        "SELECT id FROM task_relations WHERE initiative_id=$1",
        [initiativeId],
      )
    ).rowCount,
  ).toBe(0);
  const expired = vi.spyOn(Date, "now").mockReturnValue(later);

  try {
    expect(await (await commit(consent, key)).json()).toEqual(receipt);
  } finally {
    expired.mockRestore();
  }
  await database.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [hidden, owner.id],
  );
  expect((await commit(consent, key)).status).toBe(404);
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS count FROM tasks WHERE project_id=$1",
        [hidden],
      )
    ).rows[0].count,
  ).toBe(1);

  // Regression: revoked Space member passing a cursor to initiatives list
  // receives 404 (not 409 external_resync_required).
  const { GET: listInitiatives } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/initiatives/route");
  const readerToken = await issue(owner, ["initiatives:read"]);
  const firstPage = await listInitiatives(
    req(readerToken, "/" + spaceId + "/initiatives?limit=1"),
    { params: Promise.resolve({ spaceId }) },
  );

  expect(firstPage.status).toBe(200);
  await database.pool.query(
    "DELETE FROM space_members WHERE space_id=$1 AND user_id=$2",
    [spaceId, owner.id],
  );
  const revokedWithCursor = await listInitiatives(
    req(readerToken, "/" + spaceId + "/initiatives?limit=1&cursor=stale-token"),
    { params: Promise.resolve({ spaceId }) },
  );

  expect(revokedWithCursor.status).toBe(404);
});

async function watchHolds(owner: SessionUser) {
  const { insertPersonalTarget } =
    await import("@/lib/notifications/subscriptions");
  const issuer = await issueUserAccessToken(
    {
      ownerUserId: owner.id,
      name: "hold",
      scopes: [
        "notifications:subscriptions",
        "notifications:events",
        "initiatives:read",
      ],
    },
    database.db,
  );

  await insertPersonalTarget(database.db, owner.id, {
    purpose: "reference",
    enabled: true,
    issuerTokenId: issuer.tokenId,
    webhook: {
      url: "https://example.org/holds",
      signingSecretRef: "env:WH_TEST_SECRET",
    },
    eventTypes: [],
    filters: { events: ["initiative.hold_changed"], projectIds: [] },
  });

  return async () =>
    (
      await database.pool.query(
        "SELECT data FROM webhook_events WHERE type='initiative.hold_changed' AND data->>'ownerUserId'=$1",
        [owner.id],
      )
    ).rows;
}
it("IT-EXPW-12 IT-EXSG-04 rotates evidence, rejects stale approval, enforces the named reviewer and emits one private pointer", async () => {
  const { db, owner, reader, visible, hidden, spaceId, publish } =
    await draft();
  const { initiativeId, tasks } = await publish();
  const events = await watchHolds(owner);
  const sample = await evidenceFixture(
    database.db,
    owner,
    visible,
    tasks.find((item) => item.projectId === visible)!.taskId,
  );
  const token = await issue(owner, [
    "initiatives:evidence",
    "initiatives:review",
    "initiatives:read",
  ]);
  const { GET } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/initiatives/[initiativeId]/review-inputs/route");
  const { POST: bind } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/initiatives/[initiativeId]/evidence/route");
  const { POST: decide } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/initiatives/[initiativeId]/review/route");
  const context = { params: Promise.resolve({ spaceId, initiativeId }) };
  const path = "/" + spaceId + "/initiatives/" + initiativeId;
  const inputs = async () =>
    (await GET(req(token, path + "/review-inputs"), context)).json();
  const write = (
    suffix: string,
    body: unknown,
    key: string = randomUUID(),
    secret = token,
  ) =>
    req(secret, path + suffix, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
  const first = await sample(1, null, "private evidence");
  const before = await inputs();

  expect(before.candidates).toContainEqual(
    expect.objectContaining({ id: first }),
  );
  const expectedScopeGeneration = before.scopeGeneration;
  const attach = (
    artifactRevisionId: string,
    expectedReviewGeneration: number,
    key: string = randomUUID(),
  ) =>
    bind(
      write(
        "/evidence",
        {
          expectedAgreementRevision: 1,
          expectedReviewGeneration,
          expectedScopeGeneration,
          criterionIds: ["c1"],
          artifactRevisionId,
        },
        key,
      ),
      context,
    );
  const evidenceKey = randomUUID();
  const attached = await attach(first, before.reviewGeneration, evidenceKey);

  expect(attached.status, await attached.clone().text()).toBe(200);
  expect(await attached.json()).toEqual(
    await (await attach(first, before.reviewGeneration, evidenceKey)).json(),
  );
  await database.pool.query(
    "UPDATE tasks SET status='Done' WHERE project_id IN ($1,$2)",
    [visible, hidden],
  );
  const opened = await inputs();
  const decision = {
    expectedScopeGeneration,
    reviewBasisId: opened.reviewBasisId,
    decision: "return",
    comment: "private reason",
    affectedIds: ["c1"],
  };
  const key = randomUUID();
  const send = () => decide(write("/review", decision, key), context);
  const returned = await send();

  expect(returned.status, await returned.clone().text()).toBe(200);
  expect(await returned.json()).toEqual(await (await send()).json());
  expect(await events()).toEqual([
    { data: { ownerUserId: owner.id, reference: expect.any(String) } },
  ]);
  const { lockNotificationSource } =
    await import("@/lib/notifications/connection-authority");
  const {
    rows: [delivery],
  } = await database.pool.query<{ delivery_id: string; issuer: string }>(
    "SELECT delivery_id,source_reference->>'issuer' issuer FROM notification_delivery_receipts WHERE owner_user_id=$1 AND event_type='initiative.hold_changed'",
    [owner.id],
  );

  await db.transaction(async (tx) => {
    expect(
      await lockNotificationSource(
        tx,
        delivery.delivery_id,
        owner.id,
        delivery.issuer,
      ),
    ).toBe(true);
    for (const projectId of [visible, hidden]) {
      await expect(
        database.pool.query(
          "SELECT id FROM projects WHERE id=$1 FOR UPDATE NOWAIT",
          [projectId],
        ),
      ).rejects.toMatchObject({ code: "55P03" });
      await expect(
        database.pool.query(
          "SELECT id FROM project_members WHERE user_id=$1 AND project_id=$2 FOR UPDATE NOWAIT",
          [owner.id, projectId],
        ),
      ).rejects.toMatchObject({ code: "55P03" });
    }
  });
  await database.pool.query(
    "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
    [hidden, owner.id],
  );
  expect((await decide(write("/review", decision), context)).status).toBe(409);
  await database.pool.query(
    "UPDATE project_members SET role='owner' WHERE project_id=$1 AND user_id=$2",
    [hidden, owner.id],
  );
  const second = await sample(2, first, "corrected evidence");

  expect((await attach(second, (await inputs()).reviewGeneration)).status).toBe(
    200,
  );
  const current = await inputs();

  expect(current.reviewBasisId).not.toBe(opened.reviewBasisId);
  const approve = (reviewBasisId: string) =>
    decide(
      write("/review", {
        decision: "accept",
        reviewBasisId,
        expectedScopeGeneration,
      }),
      context,
    );

  expect((await approve(opened.reviewBasisId)).status).toBe(409);
  await database.pool.query(
    "UPDATE space_initiatives SET owner_user_id=$1 WHERE id=$2",
    [reader.id, initiativeId],
  );
  expect((await approve(current.reviewBasisId)).status).toBe(403);
  await database.pool.query(
    "UPDATE space_initiatives SET owner_user_id=$1 WHERE id=$2",
    [owner.id, initiativeId],
  );
  const accepted = await approve(current.reviewBasisId);

  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect(
    (
      await database.pool.query(
        "SELECT decision FROM space_review_decisions WHERE initiative_id=$1 ORDER BY decided_at",
        [initiativeId],
      )
    ).rows,
  ).toEqual([{ decision: "return" }, { decision: "accept" }]);
});
it("IT-EDGE-EXPW-12 withdrawal publishes a hold once to the still authorized audience", async () => {
  const { db, owner, visible, hidden, spaceId, publish } = await draft();
  const { initiativeId, tasks } = await publish();
  const sample = await evidenceFixture(
    database.db,
    owner,
    visible,
    tasks.find((item) => item.projectId === visible)!.taskId,
  );
  const artifactRevisionId = await sample(1, null, "after withdrawal");
  const events = await watchHolds(owner);
  const { withdrawSpaceProject } = await import("@/lib/spaces/store");

  await withdrawSpaceProject(db, owner, spaceId, hidden, 2);
  expect(
    (
      await database.pool.query(
        "SELECT reason FROM initiative_hold_transitions WHERE initiative_id=$1",
        [initiativeId],
      )
    ).rows,
  ).toEqual([{ reason: "project_withdrawn" }]);
  expect(await events()).toHaveLength(1);
  const { bindArtifactCriterionEvidence } =
    await import("@/lib/spaces/evidence");

  await expect(
    bindArtifactCriterionEvidence(db, owner, spaceId, initiativeId, {
      artifactRevisionId,
      criterionIds: ["c1"],
      expectedAgreementRevision: 1,
      expectedReviewGeneration: 1,
    }),
  ).rejects.toMatchObject({ details: { reason: "project_withdrawn" } });
});

it("allows initiatives:read token without knowledge:read to read /initiatives when a task has a governed run", async () => {
  const { owner, visible, spaceId, publish } = await draft();
  const { initiativeId, tasks } = await publish();
  const taskId = tasks.find((item) => item.projectId === visible)!.taskId;
  const governedRunId = randomUUID();

  await database.pool.query("SET maister.task_launch_writer='v3'");
  await database.pool.query(
    `INSERT INTO runs(id, project_id, task_id, run_kind, flow_version, status, knowledge_access)
     VALUES ($1, $2, $3, 'flow', '1', 'Done', $4::jsonb)`,
    [
      governedRunId,
      visible,
      taskId,
      JSON.stringify({
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [],
      }),
    ],
  );
  const { GET: getInit } =
    await import("@/app/api/v1/ext/spaces/[spaceId]/initiatives/[initiativeId]/route");
  const token = await issue(owner, ["initiatives:read"]);
  const res = await getInit(
    req(token, "/" + spaceId + "/initiatives/" + initiativeId),
    { params: Promise.resolve({ spaceId, initiativeId }) },
  );

  expect(res.status, await res.clone().text()).toBe(200);
  expect(JSON.stringify(await res.json())).not.toContain(governedRunId);
});
