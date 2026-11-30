import type { SessionUser } from "@/lib/authz";

import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { seedProject } from "@/test-support/execution-host-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb as BrainTestDb,
} from "@/test-support/pg-container";

let database: BrainTestDb;
let mockedSessionUser: SessionUser | null = null;

vi.mock("@/lib/db/client", () => ({
  getDb: () => database.db,
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async () => {
      if (!mockedSessionUser) {
        throw new Error("No mocked session user configured");
      }

      return mockedSessionUser;
    },
  };
});

let createSpace: typeof import("../store").createSpace;
let setSpaceMember: typeof import("../store").setSpaceMember;
let updateSpace: typeof import("../store").updateSpace;

let createSpaceDiscussion: typeof import("../conversations").createSpaceDiscussion;
let listSpaceDiscussions: typeof import("../conversations").listSpaceDiscussions;
let getSpaceDiscussion: typeof import("../conversations").getSpaceDiscussion;
let listSpaceDiscussionMessages: typeof import("../conversations").listSpaceDiscussionMessages;
let updateSpaceDiscussionViewerState: typeof import("../conversations").updateSpaceDiscussionViewerState;
let previewSpaceDiscussionBind: typeof import("../conversations").previewSpaceDiscussionBind;
let confirmSpaceDiscussionBind: typeof import("../conversations").confirmSpaceDiscussionBind;
let appendSpaceDiscussionMessage: typeof import("../conversations").appendSpaceDiscussionMessage;

let routeDiscussionsGET: typeof import("@/app/api/space-discussions/route").GET;
let routeDiscussionsPOST: typeof import("@/app/api/space-discussions/route").POST;
let routeDiscussionGET: typeof import("@/app/api/space-discussions/[discussionId]/route").GET;
let routeViewerStatePUT: typeof import("@/app/api/space-discussions/[discussionId]/viewer-state/route").PUT;
let routeBindPreviewPOST: typeof import("@/app/api/space-discussions/[discussionId]/binding/preview/route").POST;
let routeBindConfirmPOST: typeof import("@/app/api/space-discussions/[discussionId]/binding/confirm/route").POST;
let routeMessagesGET: typeof import("@/app/api/space-discussions/[discussionId]/messages/route").GET;
let routeMessagesPOST: typeof import("@/app/api/space-discussions/[discussionId]/messages/route").POST;

async function insertUser(
  role: "admin" | "member" | "viewer" = "member",
  opts: { name?: string } = {},
): Promise<SessionUser> {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const name = opts.name ?? `User ${id.slice(0, 6)}`;

  await database.pool.query(
    `INSERT INTO users (id, email, name, role, account_status, must_change_password)
     VALUES ($1, $2, $3, $4, 'active', false)`,
    [id, email, name, role],
  );

  return {
    id,
    role,
    accountStatus: "active",
    mustChangePassword: false,
    email,
    name,
  };
}

async function addProjectMember(
  projectId: string,
  userId: string,
  role: "owner" | "admin" | "member" | "viewer",
): Promise<void> {
  await database.pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), projectId, userId, role],
  );
}

async function insertTask(projectId: string, title: string): Promise<string> {
  const id = randomUUID();

  await database.pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt)
     VALUES ($1, $2, 1, $3, $4)`,
    [id, projectId, title, title],
  );

  return id;
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "space-discussions-integration-secret");
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "space_discussions_it",
    poolMax: 10,
  });

  ({ createSpace, setSpaceMember, updateSpace } = await import("../store"));
  ({
    createSpaceDiscussion,
    listSpaceDiscussions,
    getSpaceDiscussion,
    listSpaceDiscussionMessages,
    updateSpaceDiscussionViewerState,
    previewSpaceDiscussionBind,
    confirmSpaceDiscussionBind,
    appendSpaceDiscussionMessage,
  } = await import("../conversations"));

  ({ GET: routeDiscussionsGET, POST: routeDiscussionsPOST } =
    await import("@/app/api/space-discussions/route"));
  ({ GET: routeDiscussionGET } =
    await import("@/app/api/space-discussions/[discussionId]/route"));
  ({ PUT: routeViewerStatePUT } =
    await import("@/app/api/space-discussions/[discussionId]/viewer-state/route"));
  ({ POST: routeBindPreviewPOST } =
    await import("@/app/api/space-discussions/[discussionId]/binding/preview/route"));
  ({ POST: routeBindConfirmPOST } =
    await import("@/app/api/space-discussions/[discussionId]/binding/confirm/route"));
  ({ GET: routeMessagesGET, POST: routeMessagesPOST } =
    await import("@/app/api/space-discussions/[discussionId]/messages/route"));
}, 240_000);

afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

describe("Space discussions store, binding & source-filtered reads (T07 / SDS-01..07)", () => {
  it("creates unbound, project, and space discussions with strict privacy and zero implicit global-admin access", async () => {
    const owner = await insertUser("member", { name: "Owner A" });
    const otherMember = await insertUser("member", { name: "Member B" });
    const projectViewer = await insertUser("viewer", {
      name: "Project Viewer",
    });
    const spaceReader = await insertUser("member", { name: "Space Reader" });
    const globalAdmin = await insertUser("admin", { name: "Global Admin" });

    const projectId = await seedProject(database.db, { slug: "disc-proj-a" });

    await addProjectMember(projectId, owner.id, "admin");
    await addProjectMember(projectId, projectViewer.id, "viewer");

    const space = await createSpace(database.db, owner, "key-space-disc-01", {
      slug: "disc-space-one",
      name: "Discussion Space One",
      projectIds: [projectId],
    });

    await setSpaceMember(database.db, owner, space.id, spaceReader.id, 1, {
      role: "reader",
    });

    // 1. Unbound discussion: only owner can read/list; global admin and other user get 404.
    const queuedTurns: string[] = [];
    const unbound = await createSpaceDiscussion(
      database.db,
      owner,
      "idem-unbound-01",
      {
        scopeKind: "unbound",
        initialMessage: "Private brainstorming thread for Q4",
      },
      { onTurnQueued: (turnId) => queuedTurns.push(turnId) },
    );

    expect(unbound.discussion.scopeKind).toBe("unbound");
    expect(unbound.discussion.title).toBe(
      "Private brainstorming thread for Q4",
    );
    expect(unbound.canSend).toBe(true);
    expect(unbound.canBind).toBe(true);
    expect(unbound.message?.seq).toBe("1");
    expect(unbound.turn?.status).toBe("queued");
    expect(queuedTurns).toEqual([unbound.turn!.turnId]);

    // Replay returns identical result without firing onTurnQueued again.
    const unboundReplay = await createSpaceDiscussion(
      database.db,
      owner,
      "idem-unbound-01",
      {
        scopeKind: "unbound",
        initialMessage: "Private brainstorming thread for Q4",
      },
      { onTurnQueued: (turnId) => queuedTurns.push(turnId) },
    );

    expect(unboundReplay).toEqual(unbound);
    expect(queuedTurns).toHaveLength(1);

    await expect(
      getSpaceDiscussion(database.db, otherMember, unbound.discussion.id),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    await expect(
      getSpaceDiscussion(database.db, globalAdmin, unbound.discussion.id),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // 2. Project discussion: visible to project viewer (canSend=false), hidden from non-member.
    const projDisc = await createSpaceDiscussion(
      database.db,
      owner,
      "idem-proj-disc-01",
      {
        scopeKind: "project",
        projectId,
        title: "Project Architecture Thread",
      },
    );

    expect(projDisc.discussion.scopeKind).toBe("project");
    expect(projDisc.discussion.projectId).toBe(projectId);
    expect(projDisc.canBind).toBe(false);

    const viewerDetail = await getSpaceDiscussion(
      database.db,
      projectViewer,
      projDisc.discussion.id,
    );

    expect(viewerDetail.canSend).toBe(false);
    expect(viewerDetail.canBind).toBe(false);

    await expect(
      getSpaceDiscussion(database.db, otherMember, projDisc.discussion.id),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // 3. Space discussion: reader cannot create (403); global admin without space membership gets 404.
    await expect(
      createSpaceDiscussion(database.db, spaceReader, "idem-reader-create-01", {
        scopeKind: "space",
        spaceId: space.id,
        title: "Reader Attempt",
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    const spaceDisc = await createSpaceDiscussion(
      database.db,
      owner,
      "idem-space-disc-01",
      {
        scopeKind: "space",
        spaceId: space.id,
        title: "Space Planning Thread",
      },
    );

    await expect(
      getSpaceDiscussion(database.db, globalAdmin, spaceDisc.discussion.id),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    await expect(
      listSpaceDiscussions(database.db, globalAdmin, {
        scopeKind: "space",
        scopeId: space.id,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    const adminAll = await listSpaceDiscussions(database.db, globalAdmin, {});

    expect(adminAll.items.map((d) => d.id)).not.toContain(
      spaceDisc.discussion.id,
    );
    expect(adminAll.items.map((d) => d.id)).not.toContain(
      unbound.discussion.id,
    );

    const readerDetail = await getSpaceDiscussion(
      database.db,
      spaceReader,
      spaceDisc.discussion.id,
    );

    expect(readerDetail.canSend).toBe(false);

    // Space reader attempting to append gets 403 UNAUTHORIZED.
    await expect(
      appendSpaceDiscussionMessage(
        database.db,
        spaceReader,
        spaceDisc.discussion.id,
        "idem-reader-msg-01",
        {
          expectedScopeGeneration: 1,
          body: "Should be denied",
          invokeLibrarian: false,
        },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    // Retire space -> contributor/owner send fails with 409 space_retired.
    await updateSpace(database.db, owner, space.id, 2, { action: "retire" });
    await expect(
      appendSpaceDiscussionMessage(
        database.db,
        owner,
        spaceDisc.discussion.id,
        "idem-retired-msg-01",
        {
          expectedScopeGeneration: 1,
          body: "Retired space message",
          invokeLibrarian: false,
        },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "space_retired" },
    });
  });

  it("IT-SDS-02 performs two-account bind preview -> confirm preserving IDs and restricting private-derived messages", async () => {
    const owner = await insertUser("member", { name: "Bind Owner" });
    const reader = await insertUser("member", { name: "New Space Reader" });

    const sharedProjectId = await seedProject(database.db, {
      slug: "bind-shared-proj",
    });
    const privateProjectId = await seedProject(database.db, {
      slug: "bind-private-proj",
    });

    await addProjectMember(sharedProjectId, owner.id, "admin");
    await addProjectMember(sharedProjectId, reader.id, "viewer");
    await addProjectMember(privateProjectId, owner.id, "admin");
    // Notice: reader is NOT a member of privateProjectId!

    const targetSpace = await createSpace(
      database.db,
      owner,
      "key-bind-space-01",
      {
        slug: "bind-target-space",
        name: "Bind Target Space",
        projectIds: [sharedProjectId],
      },
    );

    await setSpaceMember(database.db, owner, targetSpace.id, reader.id, 1, {
      role: "reader",
    });

    // Create unbound discussion with no initial turn so it's idle.
    const created = await createSpaceDiscussion(
      database.db,
      owner,
      "idem-bind-create-01",
      {
        scopeKind: "unbound",
        title: "Unbound Discovery Thread",
      },
    );

    // Seq 1: plain transferable user message.
    const msg1 = await appendSpaceDiscussionMessage(
      database.db,
      owner,
      created.discussion.id,
      "idem-bind-msg-01",
      {
        expectedScopeGeneration: 1,
        body: "Public product goal we want to share",
        invokeLibrarian: false,
      },
    );

    // Seq 2: user message referencing privateProjectId (non-target private source).
    const msg2 = await appendSpaceDiscussionMessage(
      database.db,
      owner,
      created.discussion.id,
      "idem-bind-msg-02",
      {
        expectedScopeGeneration: 1,
        body: "Secret detail from private project",
        refProjectIds: [privateProjectId],
        invokeLibrarian: false,
      },
    );

    // Seq 3: simulate a completed turn with private turn sources and an assistant message.
    const turnId = randomUUID();
    const assistantMsgId = randomUUID();

    await database.pool.query(
      `INSERT INTO space_discussion_turns
         (id, discussion_id, trigger_message_id, attempt_seq, requested_by_user_id, status, scope_generation, context_epoch, selected_project_ids)
       VALUES ($1, $2, $3, 1, $4, 'completed', 1, 1, $5::jsonb)`,
      [
        turnId,
        created.discussion.id,
        msg2.message.id,
        owner.id,
        JSON.stringify([privateProjectId]),
      ],
    );
    await database.pool.query(
      `INSERT INTO space_discussion_turn_sources
         (id, turn_id, project_id, source_kind, source_id, restriction_class, disclosed)
       VALUES ($1, $2, $3, 'repo_file', 'src/secret.ts', 'project_repo', true)`,
      [randomUUID(), turnId, privateProjectId],
    );
    await database.pool.query(
      `INSERT INTO space_discussion_messages
         (id, discussion_id, seq, role, author_user_id, turn_id, scope_generation, context_epoch, body, visibility_refs, restricted_on_bind)
       VALUES ($1, $2, 3, 'assistant', NULL, $3, 1, 1, 'Assistant synthesis from private repo', '[]'::jsonb, false)`,
      [assistantMsgId, created.discussion.id, turnId],
    );

    // Preview bind to targetSpace.
    const preview = await previewSpaceDiscussionBind(
      database.db,
      owner,
      created.discussion.id,
      {
        targetScopeKind: "space",
        targetScopeId: targetSpace.id,
      },
    );

    expect(preview.oldScopeGeneration).toBe(1);
    expect(preview.targetScopeKind).toBe("space");
    expect(preview.targetScopeId).toBe(targetSpace.id);
    expect(preview.watermarkSeq).toBe("3");
    expect(preview.newlyAdmittedUserCount).toBe(1);
    expect(preview.restrictedMessageCount).toBe(2);

    // Confirm bind.
    const receipt = await confirmSpaceDiscussionBind(
      database.db,
      owner,
      created.discussion.id,
      "idem-bind-confirm-01",
      {
        previewToken: preview.previewToken,
        expectedScopeGeneration: 1,
      },
    );

    expect(receipt).toEqual({
      discussionId: created.discussion.id,
      newScopeKind: "space",
      newScopeId: targetSpace.id,
      newScopeGeneration: 2,
      restrictedMessageCount: 2,
    });

    // Idempotent replay of bind confirm returns identical receipt.
    const receiptReplay = await confirmSpaceDiscussionBind(
      database.db,
      owner,
      created.discussion.id,
      "idem-bind-confirm-01",
      {
        previewToken: preview.previewToken,
        expectedScopeGeneration: 1,
      },
    );

    expect(receiptReplay).toEqual(receipt);

    // Verify exact discussion.id retained, scopeGeneration bumped to 2.
    const afterBindDetail = await getSpaceDiscussion(
      database.db,
      reader,
      created.discussion.id,
    );

    expect(afterBindDetail.discussion.id).toBe(created.discussion.id);
    expect(afterBindDetail.discussion.scopeKind).toBe("space");
    expect(afterBindDetail.discussion.spaceId).toBe(targetSpace.id);
    expect(afterBindDetail.discussion.scopeGeneration).toBe(2);
    expect(afterBindDetail.discussion.contextEpoch).toBe(2);
    expect(afterBindDetail.canBind).toBe(false);
    expect(afterBindDetail.canSend).toBe(false);

    // Newly admitted reader sees seq=1 body, but seq=2 and seq=3 are restricted with body="" and zero hidden project IDs!
    const readerMsgs = await listSpaceDiscussionMessages(
      database.db,
      reader,
      created.discussion.id,
    );

    expect(readerMsgs.items.map((m) => m.id)).toEqual([
      msg1.message.id,
      msg2.message.id,
      assistantMsgId,
    ]);
    expect(readerMsgs.items[0]).toMatchObject({
      id: msg1.message.id,
      restricted: false,
      body: "Public product goal we want to share",
    });
    expect(readerMsgs.items[1]).toMatchObject({
      id: msg2.message.id,
      restricted: true,
      body: "",
      citations: [],
    });
    expect(readerMsgs.items[2]).toMatchObject({
      id: assistantMsgId,
      restricted: true,
      body: "",
      citations: [],
    });

    // Original owner still sees all 3 messages unrestricted!
    const ownerMsgs = await listSpaceDiscussionMessages(
      database.db,
      owner,
      created.discussion.id,
    );

    expect(ownerMsgs.items.map((m) => m.restricted)).toEqual([
      false,
      false,
      false,
    ]);
    expect(ownerMsgs.items[1].body).toBe("Secret detail from private project");
    expect(ownerMsgs.items[2].body).toBe(
      "Assistant synthesis from private repo",
    );

    // Source-filtered post-bind message: enroll a second project hidden from reader, cite it in seq=4.
    const restrictedEnrolledProject = await seedProject(database.db, {
      slug: "bind-space-hidden-proj",
    });

    await addProjectMember(restrictedEnrolledProject, owner.id, "admin");
    await database.pool.query(
      `INSERT INTO space_projects (id, space_id, project_id, status, added_in_generation)
       VALUES ($1, $2, $3, 'active', 2)`,
      [randomUUID(), targetSpace.id, restrictedEnrolledProject],
    );

    const msg4 = await appendSpaceDiscussionMessage(
      database.db,
      owner,
      created.discussion.id,
      "idem-bind-msg-04",
      {
        expectedScopeGeneration: 2,
        body: "Mentions hidden enrolled project",
        refProjectIds: [restrictedEnrolledProject],
        invokeLibrarian: false,
      },
    );

    const readerAfter4 = await listSpaceDiscussionMessages(
      database.db,
      reader,
      created.discussion.id,
      { afterSeq: "3" },
    );

    expect(readerAfter4.items).toHaveLength(1);
    expect(readerAfter4.items[0]).toMatchObject({
      id: msg4.message.id,
      restricted: true,
      body: "",
      citations: [
        {
          sourceKind: "board",
          projectId: null,
          sourceId: "restricted",
          sourceRevision: null,
          available: false,
        },
      ],
    });
  });

  it("IT-EDGE-SDS-01 refuses bind confirm with 409 audience_changed when target membership shifts after preview", async () => {
    const owner = await insertUser("member", { name: "Audience Owner" });
    const newcomer = await insertUser("member", { name: "Newcomer" });

    const space = await createSpace(database.db, owner, "key-aud-space-01", {
      slug: "audience-drift-space",
      name: "Audience Drift Space",
    });

    const disc = await createSpaceDiscussion(
      database.db,
      owner,
      "idem-aud-disc-01",
      {
        scopeKind: "unbound",
        title: "Audience Drift Thread",
      },
    );

    const preview = await previewSpaceDiscussionBind(
      database.db,
      owner,
      disc.discussion.id,
      {
        targetScopeKind: "space",
        targetScopeId: space.id,
      },
    );

    // Add a new member to target space between preview and confirm.
    await setSpaceMember(database.db, owner, space.id, newcomer.id, 1, {
      role: "reader",
    });

    await expect(
      confirmSpaceDiscussionBind(
        database.db,
        owner,
        disc.discussion.id,
        "idem-aud-confirm-01",
        {
          previewToken: preview.previewToken,
          expectedScopeGeneration: 1,
        },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "audience_changed" },
    });
  });

  it("IT-EDGE-SDS-01 refuses bind preview and confirm with 409 turn_active while a turn is queued or running", async () => {
    const owner = await insertUser("member", { name: "Turn Active Owner" });
    const space = await createSpace(database.db, owner, "key-turn-space-01", {
      slug: "turn-active-space",
      name: "Turn Active Space",
    });

    // Discussion created with initialMessage has an active queued turn.
    const disc = await createSpaceDiscussion(
      database.db,
      owner,
      "idem-turn-active-01",
      {
        scopeKind: "unbound",
        title: "Active Turn Thread",
        initialMessage: "Start a queued turn right away",
      },
    );

    await expect(
      previewSpaceDiscussionBind(database.db, owner, disc.discussion.id, {
        targetScopeKind: "space",
        targetScopeId: space.id,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "turn_active" },
    });

    // Mark the first turn completed -> preview now succeeds.
    await database.pool.query(
      `UPDATE space_discussion_turns SET status = 'completed' WHERE id = $1`,
      [disc.turn!.turnId],
    );

    const preview = await previewSpaceDiscussionBind(
      database.db,
      owner,
      disc.discussion.id,
      {
        targetScopeKind: "space",
        targetScopeId: space.id,
      },
    );

    // Start a new running turn before confirm -> confirm refuses with 409 turn_active.
    await database.pool.query(
      `INSERT INTO space_discussion_turns
         (id, discussion_id, trigger_message_id, attempt_seq, requested_by_user_id, status, scope_generation, context_epoch, selected_project_ids)
       VALUES ($1, $2, $3, 2, $4, 'running', 1, 1, '[]'::jsonb)`,
      [randomUUID(), disc.discussion.id, disc.message!.id, owner.id],
    );

    await expect(
      confirmSpaceDiscussionBind(
        database.db,
        owner,
        disc.discussion.id,
        "idem-turn-active-confirm-01",
        {
          previewToken: preview.previewToken,
          expectedScopeGeneration: 1,
        },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "turn_active" },
    });
  });

  it("enforces per-viewer archive/restore, monotonic readThroughSeq, and optimistic revision CAS", async () => {
    const owner = await insertUser("member", { name: "Viewer State A" });
    const coworker = await insertUser("member", { name: "Viewer State B" });

    const space = await createSpace(database.db, owner, "key-vs-space-01", {
      slug: "viewer-state-space",
      name: "Viewer State Space",
    });

    await setSpaceMember(database.db, owner, space.id, coworker.id, 1, {
      role: "contributor",
    });

    const disc = await createSpaceDiscussion(
      database.db,
      owner,
      "idem-vs-disc-01",
      {
        scopeKind: "space",
        spaceId: space.id,
        title: "Viewer State Thread",
      },
    );

    // First update with expectedRevision=1 sets archived=true and readThroughSeq="5".
    const v1 = await updateSpaceDiscussionViewerState(
      database.db,
      owner,
      disc.discussion.id,
      {
        expectedRevision: 1,
        archived: true,
        readThroughSeq: "5",
      },
    );

    expect(v1).toEqual({
      discussionId: disc.discussion.id,
      archived: true,
      readThroughSeq: "5",
      revision: 2,
    });

    // Archived filter is per-viewer.
    const ownerActive = await listSpaceDiscussions(database.db, owner, {
      scopeKind: "space",
      scopeId: space.id,
      archived: false,
    });
    const ownerArchived = await listSpaceDiscussions(database.db, owner, {
      scopeKind: "space",
      scopeId: space.id,
      archived: true,
    });
    const coworkerActive = await listSpaceDiscussions(database.db, coworker, {
      scopeKind: "space",
      scopeId: space.id,
      archived: false,
    });

    expect(ownerActive.items.map((d) => d.id)).not.toContain(
      disc.discussion.id,
    );
    expect(ownerArchived.items).toHaveLength(1);
    expect(ownerArchived.items[0]).toMatchObject({
      id: disc.discussion.id,
      archived: true,
      readThroughSeq: "5",
    });
    expect(coworkerActive.items).toHaveLength(1);
    expect(coworkerActive.items[0]).toMatchObject({
      id: disc.discussion.id,
      archived: false,
      readThroughSeq: "0",
    });

    // Stale expectedRevision=1 fails with 409 stale_revision.
    await expect(
      updateSpaceDiscussionViewerState(database.db, owner, disc.discussion.id, {
        expectedRevision: 1,
        archived: false,
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "stale_revision", currentRevision: 2 },
    });

    // Restore + attempt to move readThroughSeq backward ("2" < "5") -> monotonic stays "5"!
    const v2 = await updateSpaceDiscussionViewerState(
      database.db,
      owner,
      disc.discussion.id,
      {
        expectedRevision: 2,
        archived: false,
        readThroughSeq: "2",
      },
    );

    expect(v2).toEqual({
      discussionId: disc.discussion.id,
      archived: false,
      readThroughSeq: "5",
      revision: 3,
    });

    // Moving forward ("9" > "5") advances readThroughSeq.
    const v3 = await updateSpaceDiscussionViewerState(
      database.db,
      owner,
      disc.discussion.id,
      {
        expectedRevision: 3,
        readThroughSeq: "9",
      },
    );

    expect(v3.readThroughSeq).toBe("9");
    expect(v3.revision).toBe(4);
  });

  it("IT-SDS-03 IT-EDGE-SDS-02 enforces message idempotency, single active turn, excluded project 404, and anchor/cursor pagination", async () => {
    const owner = await insertUser("member", { name: "Msg Owner" });
    const enrolledProjectId = await seedProject(database.db, {
      slug: "msg-enrolled-proj",
    });
    const excludedProjectId = await seedProject(database.db, {
      slug: "msg-excluded-proj",
    });

    await addProjectMember(enrolledProjectId, owner.id, "admin");
    await addProjectMember(excludedProjectId, owner.id, "admin");

    const excludedTaskId = await insertTask(
      excludedProjectId,
      "Task in excluded project",
    );

    const space = await createSpace(database.db, owner, "key-msg-space-01", {
      slug: "msg-guard-space",
      name: "Msg Guard Space",
      projectIds: [enrolledProjectId],
    });

    const disc = await createSpaceDiscussion(
      database.db,
      owner,
      "idem-msg-disc-01",
      {
        scopeKind: "space",
        spaceId: space.id,
        title: "Message Semantics Thread",
      },
    );

    // Excluded project in selectedProjectIds, refProjectIds, or refTaskIds -> existence-safe 404.
    await expect(
      appendSpaceDiscussionMessage(
        database.db,
        owner,
        disc.discussion.id,
        "idem-excl-sel-01",
        {
          expectedScopeGeneration: 1,
          body: "Select excluded repo",
          selectedProjectIds: [excludedProjectId],
          invokeLibrarian: true,
        },
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    await expect(
      appendSpaceDiscussionMessage(
        database.db,
        owner,
        disc.discussion.id,
        "idem-excl-ref-01",
        {
          expectedScopeGeneration: 1,
          body: "Ref excluded repo",
          refProjectIds: [excludedProjectId],
          invokeLibrarian: false,
        },
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    await expect(
      appendSpaceDiscussionMessage(
        database.db,
        owner,
        disc.discussion.id,
        "idem-excl-task-01",
        {
          expectedScopeGeneration: 1,
          body: "Ref task in excluded repo",
          refTaskIds: [excludedTaskId],
          invokeLibrarian: false,
        },
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // Append message #1 with invokeLibrarian: true -> creates queued turn and fires onTurnQueued once.
    const queued: string[] = [];
    const first = await appendSpaceDiscussionMessage(
      database.db,
      owner,
      disc.discussion.id,
      "idem-append-01",
      {
        expectedScopeGeneration: 1,
        body: "First message with turn",
        selectedProjectIds: [enrolledProjectId],
        invokeLibrarian: true,
      },
      { onTurnQueued: (turnId) => queued.push(turnId) },
    );

    expect(first.message.seq).toBe("1");
    expect(first.turn?.status).toBe("queued");
    expect(queued).toEqual([first.turn!.turnId]);

    // Same key + same payload replays without firing onTurnQueued again.
    const replay = await appendSpaceDiscussionMessage(
      database.db,
      owner,
      disc.discussion.id,
      "idem-append-01",
      {
        expectedScopeGeneration: 1,
        body: "First message with turn",
        selectedProjectIds: [enrolledProjectId],
        invokeLibrarian: true,
      },
      { onTurnQueued: (turnId) => queued.push(turnId) },
    );

    expect(replay).toEqual(first);
    expect(queued).toHaveLength(1);

    // Same key + changed payload -> 409 idempotency_payload_mismatch.
    await expect(
      appendSpaceDiscussionMessage(
        database.db,
        owner,
        disc.discussion.id,
        "idem-append-01",
        {
          expectedScopeGeneration: 1,
          body: "Mutated payload under same key",
          selectedProjectIds: [enrolledProjectId],
          invokeLibrarian: true,
        },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "idempotency_payload_mismatch" },
    });

    // Single active turn enforcement -> 409 turn_in_progress on different key.
    await expect(
      appendSpaceDiscussionMessage(
        database.db,
        owner,
        disc.discussion.id,
        "idem-append-02",
        {
          expectedScopeGeneration: 1,
          body: "Second turn while first is queued",
          invokeLibrarian: true,
        },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "turn_in_progress" },
    });

    // Append messages 2..7 with invokeLibrarian: false to test anchorMessageId, afterSeq, beforeSeq.
    const msgIds: string[] = [first.message.id];

    for (let i = 2; i <= 7; i += 1) {
      const appended = await appendSpaceDiscussionMessage(
        database.db,
        owner,
        disc.discussion.id,
        `idem-page-msg-0${i}`,
        {
          expectedScopeGeneration: 1,
          body: `Message number ${i}`,
          invokeLibrarian: false,
        },
      );

      msgIds.push(appended.message.id);
    }

    // Anchor on seq=4 (index 3) with limit=3 -> [seq 3, 4, 5], both hasMoreBefore & hasMoreAfter true.
    const anchored = await listSpaceDiscussionMessages(
      database.db,
      owner,
      disc.discussion.id,
      {
        anchorMessageId: msgIds[3],
        limit: 3,
      },
    );

    expect(anchored.items.map((m) => m.seq)).toEqual(["3", "4", "5"]);
    expect(anchored.hasMoreBefore).toBe(true);
    expect(anchored.hasMoreAfter).toBe(true);

    // afterSeq="4" limit=2 -> [seq 5, 6]
    const afterPage = await listSpaceDiscussionMessages(
      database.db,
      owner,
      disc.discussion.id,
      {
        afterSeq: "4",
        limit: 2,
      },
    );

    expect(afterPage.items.map((m) => m.seq)).toEqual(["5", "6"]);
    expect(afterPage.hasMoreBefore).toBe(true);
    expect(afterPage.hasMoreAfter).toBe(true);

    // beforeSeq="4" limit=2 -> [seq 2, 3]
    const beforePage = await listSpaceDiscussionMessages(
      database.db,
      owner,
      disc.discussion.id,
      {
        beforeSeq: "4",
        limit: 2,
      },
    );

    expect(beforePage.items.map((m) => m.seq)).toEqual(["2", "3"]);
    expect(beforePage.hasMoreBefore).toBe(true);
    expect(beforePage.hasMoreAfter).toBe(true);
  });

  it("exposes compliant HTTP route handlers with exact status codes and headers", async () => {
    const owner = await insertUser("member", { name: "Route Owner" });
    const space = await createSpace(database.db, owner, "key-route-space-01", {
      slug: "route-test-space",
      name: "Route Test Space",
    });

    mockedSessionUser = owner;

    const createReq = new NextRequest(
      "http://localhost/api/space-discussions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "route-create-key-01",
        },
        body: JSON.stringify({
          scopeKind: "unbound",
          title: "HTTP Route Discussion",
        }),
      },
    );
    const createRes = await routeDiscussionsPOST(createReq);

    expect(createRes.status).toBe(201);
    expect(createRes.headers.get("cache-control")).toBe("private, no-store");
    const createdBody = await createRes.json();
    const discussionId: string = createdBody.discussion.id;

    // GET list
    const listRes = await routeDiscussionsGET(
      new NextRequest(
        "http://localhost/api/space-discussions?scopeKind=unbound&archived=false",
      ),
    );

    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();

    expect(listBody.items.map((d: { id: string }) => d.id)).toContain(
      discussionId,
    );

    // GET detail
    const detailRes = await routeDiscussionGET(
      new NextRequest(`http://localhost/api/space-discussions/${discussionId}`),
      { params: Promise.resolve({ discussionId }) },
    );

    expect(detailRes.status).toBe(200);
    const detailBody = await detailRes.json();

    expect(Object.keys(detailBody).sort()).toEqual([
      "activeTurn",
      "canBind",
      "canSend",
      "currentProposalId",
      "currentProposalRevision",
      "discussion",
    ]);

    // POST message -> 202
    const msgRes = await routeMessagesPOST(
      new NextRequest(
        `http://localhost/api/space-discussions/${discussionId}/messages`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "route-msg-key-01",
          },
          body: JSON.stringify({
            expectedScopeGeneration: 1,
            body: "Hello from HTTP route",
            invokeLibrarian: false,
          }),
        },
      ),
      { params: Promise.resolve({ discussionId }) },
    );

    expect(msgRes.status).toBe(202);

    // GET messages -> 200
    const msgsRes = await routeMessagesGET(
      new NextRequest(
        `http://localhost/api/space-discussions/${discussionId}/messages?limit=10`,
      ),
      { params: Promise.resolve({ discussionId }) },
    );

    expect(msgsRes.status).toBe(200);
    const msgsBody = await msgsRes.json();

    expect(msgsBody.items).toHaveLength(1);
    expect(msgsBody.items[0].body).toBe("Hello from HTTP route");

    // PUT viewer-state -> 200
    const vsRes = await routeViewerStatePUT(
      new NextRequest(
        `http://localhost/api/space-discussions/${discussionId}/viewer-state`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedRevision: 1, readThroughSeq: "1" }),
        },
      ),
      { params: Promise.resolve({ discussionId }) },
    );

    expect(vsRes.status).toBe(200);

    // POST bind preview -> 200 & confirm -> 200
    const previewRes = await routeBindPreviewPOST(
      new NextRequest(
        `http://localhost/api/space-discussions/${discussionId}/binding/preview`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            targetScopeKind: "space",
            targetScopeId: space.id,
          }),
        },
      ),
      { params: Promise.resolve({ discussionId }) },
    );

    expect(previewRes.status).toBe(200);
    const previewBody = await previewRes.json();

    const confirmRes = await routeBindConfirmPOST(
      new NextRequest(
        `http://localhost/api/space-discussions/${discussionId}/binding/confirm`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": "route-bind-key-01",
          },
          body: JSON.stringify({
            previewToken: previewBody.previewToken,
            expectedScopeGeneration: 1,
          }),
        },
      ),
      { params: Promise.resolve({ discussionId }) },
    );

    expect(confirmRes.status).toBe(200);
    const confirmBody = await confirmRes.json();

    expect(confirmBody.newScopeKind).toBe("space");
    expect(confirmBody.newScopeGeneration).toBe(2);
  });
});
