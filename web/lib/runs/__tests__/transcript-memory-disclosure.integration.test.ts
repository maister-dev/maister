import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { PreparedSpecialistAssignment } from "@/lib/specialist-assignments/types";
import type { SpaceDb } from "@/lib/spaces/access";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { cp, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve, sep } from "node:path";

import { Ajv } from "ajv";
import { sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { parse } from "yaml";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { agentDefinitionSha256 } from "@/lib/agents/activity-snapshot";
import { reserveCompanyAgentRun } from "@/lib/agents/company-agent-launch";
import { createCompanySpecialistBinding } from "@/lib/agents/company-bindings";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { seedPlatformSettings } from "@/lib/brain/__tests__/helpers";
import { createDirectKnowledgeRecord } from "@/lib/brain/knowledge-direct";
import { createCompanyGrants, revokeCompanyGrant } from "@/lib/company/grants";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import * as librarianRuntime from "@/lib/librarian/runtime";
import { librarianMessageDtos } from "@/lib/librarian/view";
import {
  installPackageRevision,
  trustPackageRevision,
} from "@/lib/packages/attach";
import { getRunNodeTranscript } from "@/lib/runs/run-transcript-projector";
import { readTranscriptPage } from "@/lib/runs/transcript-page";
import { listSpaceDiscussionMessages } from "@/lib/spaces/conversations";
import { createSpace, setSpaceMember } from "@/lib/spaces/store";
import { createSpecialistAssignment } from "@/lib/specialist-assignments/store";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import {
  addProjectMember,
  removeProjectMember,
  seedActiveUser,
  seedLibrarianPlatform,
  seedLibrarianTurn,
} from "@/test-support/librarian-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";

let database: StartedPostgresTestDb;
let session: SessionUser | null = null;
let companyId: string;
let scratchRoot: string;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeSchema);
  if (!value || typeof value !== "object") return value;

  const record = Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "nullable")
      .map(([key, item]) => [key, normalizeSchema(item)]),
  );

  return "nullable" in value && value.nullable === true
    ? { anyOf: [record, { type: "null" }] }
    : record;
}

const apiDocument = parse(
  readFileSync(resolve(process.cwd(), "../docs/api/web.openapi.yaml"), "utf8"),
) as { components: { schemas: Record<string, object> } };
const apiValidator = new Ajv({ strict: false, validateFormats: false });

function expectContract(name: string, value: unknown): void {
  const schemaDef = normalizeSchema({
    components: apiDocument.components,
    $ref: `#/components/schemas/${name}`,
  }) as object;
  const validate = apiValidator.compile(schemaDef);

  expect(validate(value), JSON.stringify(validate.errors)).toBe(true);
}

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/auth", () => ({
  auth: vi.fn(async () => (session ? { user: { id: session.id } } : null)),
  handlers: {},
  signIn: vi.fn(),
  signOut: vi.fn(),
}));
vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();
  const getSession = async (): Promise<SessionUser> => {
    if (!session) throw new MaisterError("UNAUTHENTICATED", "Login required");

    return session;
  };

  return {
    ...actual,
    requireSession: getSession,
    requireActiveSession: getSession,
  };
});

let postLibrarianMessageRoute: typeof import("@/app/api/librarian/messages/route").POST;
let getScratchRunRoute: typeof import("@/app/api/scratch-runs/[runId]/route").GET;
let getRunTranscriptRoute: typeof import("@/app/api/runs/[runId]/transcript/route").GET;

beforeAll(async () => {
  scratchRoot = await mkdtempReal("transcript-memory-disclosure-");
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "transcript_memory_disclosure",
  });
  vi.spyOn(os, "homedir").mockReturnValue(scratchRoot);
  companyId = (
    await database.pool.query<{ id: string }>(
      "SELECT id FROM companies LIMIT 1",
    )
  ).rows[0]!.id;

  ({ POST: postLibrarianMessageRoute } =
    await import("@/app/api/librarian/messages/route"));
  ({ GET: getScratchRunRoute } =
    await import("@/app/api/scratch-runs/[runId]/route"));
  ({ GET: getRunTranscriptRoute } =
    await import("@/app/api/runs/[runId]/transcript/route"));
}, 180_000);

afterAll(async () => {
  await database?.stop();
  vi.restoreAllMocks();
});

beforeEach(async () => {
  await seedPlatformSettings(database.db);
  await seedLibrarianPlatform(database.db);
  vi.spyOn(librarianRuntime, "startLibrarianTurn").mockResolvedValue(undefined);
  session = null;
});

function buildOwnedSnapshotItem(args: {
  scope: "project" | "company";
  ownerId: string;
  recordId: string;
  title: string;
  excerpt: string;
  sourceLabel: string;
}): Record<string, unknown> {
  return {
    scope: args.scope,
    tier: "owned",
    itemId: args.recordId,
    itemKey: `${args.scope}:owned:${args.recordId}`,
    ownerId: args.ownerId,
    recordId: args.recordId,
    revision: 1,
    title: args.title,
    excerpt: args.excerpt,
    statusBadge: "note",
    kind: "lesson",
    sourceLabel: args.sourceLabel,
    score: 0.91,
  };
}

describe("Task 18: 5-surface InjectedMemoryDisclosure & Company Transcript Auth", () => {
  it("Surface 1 (Personal Librarian): attaches injectedMemory only to unmasked librarian messages, masks revoked items, and accepts includeWorkspaceKnowledge on POST /api/librarian/messages", async () => {
    const ownerId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: ownerId,
      role: "member",
    });

    const record = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: ownerId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "LIBRARIAN_SECRET_NOTE",
        content: "Librarian secret content about queue limits.",
        basis: "observed",
        idempotencyKey: `lib_rec_${randomUUID()}`,
      },
    );

    const turnId = await seedLibrarianTurn(database.db, ownerId);

    const [conv] = (
      await database.db.execute(sql`
        SELECT id, current_segment_id FROM librarian_conversations WHERE user_id = ${ownerId} LIMIT 1
      `)
    ).rows;
    const convId = String(conv!.id);
    const segId = String(conv!.current_segment_id);

    const ownerMsgId = randomUUID();
    const replyMsgId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO librarian_messages (id, conversation_id, segment_id, seq, author_kind, body, delivery_state, turn_id)
      VALUES
        (${ownerMsgId}, ${convId}, ${segId}, 1, 'owner', 'Check queue limits', 'processed', ${turnId}),
        (${replyMsgId}, ${convId}, ${segId}, 2, 'librarian', 'Queue limit is 40.', 'processed', ${turnId})
    `);
    await database.db.execute(sql`
      UPDATE librarian_conversations SET last_seq = 2 WHERE id = ${convId}
    `);

    const snapId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, librarian_turn_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${snapId}, ${turnId}, 'librarian', 'user', ${ownerId}, 'ambient',
        'queue limits', ${sha256("queue limits")}, 'lexical-only', NULL,
        ${JSON.stringify([
          buildOwnedSnapshotItem({
            scope: "project",
            ownerId: project.id,
            recordId: record.record.id,
            title: "LIBRARIAN_SECRET_NOTE",
            excerpt: "Librarian secret content about queue limits.",
            sourceLabel: project.slug,
          }),
        ])}::jsonb,
        140, '{"personal":0,"project":1,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    const rows = await database.db
      .select()
      .from(schema.librarianMessages)
      .where(sql`conversation_id = ${convId}`)
      .orderBy(schema.librarianMessages.seq);

    const dtos = await librarianMessageDtos(
      rows,
      ownerId,
      database.db as never,
    );
    const ownerDto = dtos.find((m) => m.id === ownerMsgId)!;
    const replyDto = dtos.find((m) => m.id === replyMsgId)!;

    expect(ownerDto.injectedMemory).toBeNull();
    expect(replyDto.injectedMemory).toMatchObject({
      snapshotId: snapId,
      surface: "librarian",
      retrievalMode: "lexical-only",
      totalFacts: 1,
    });
    expectContract("LibrarianMessage", {
      ...replyDto,
      card: null,
      update: null,
    });

    // Live-RBAC masking: revoke project membership -> item in injectedMemory is masked
    await removeProjectMember(database.db, {
      projectId: project.id,
      userId: ownerId,
    });

    const afterRevoke = await librarianMessageDtos(
      rows,
      ownerId,
      database.db as never,
    );
    const revokedReply = afterRevoke.find((m) => m.id === replyMsgId)!;

    expect(revokedReply.injectedMemory?.items[0]).toMatchObject({
      masked: true,
      maskReason: "project_access_revoked",
    });
    expect(JSON.stringify(revokedReply.injectedMemory)).not.toContain(
      "LIBRARIAN_SECRET_NOTE",
    );

    // When sourceProjectIds triggers full message masking, injectedMemory is suppressed (null)
    await database.db.execute(sql`
      UPDATE librarian_messages SET source_project_ids = ARRAY[${project.id}]::text[] WHERE id = ${replyMsgId}
    `);
    const maskedRows = await database.db
      .select()
      .from(schema.librarianMessages)
      .where(sql`conversation_id = ${convId}`)
      .orderBy(schema.librarianMessages.seq);
    const maskedDtos = await librarianMessageDtos(
      maskedRows,
      ownerId,
      database.db as never,
    );
    const fullyMaskedReply = maskedDtos.find((m) => m.id === replyMsgId)!;

    expect(fullyMaskedReply.masked).toBe(true);
    expect(fullyMaskedReply.injectedMemory).toBeNull();

    await fakeExecutionHosts(database.db as unknown as Db);
    // POST /api/librarian/messages accepts subject.includeWorkspaceKnowledge: false
    session = {
      id: ownerId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const postRes = await postLibrarianMessageRoute(
      new NextRequest("http://localhost/api/librarian/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clientMessageId: randomUUID(),
          body: "Keep this personal only",
          subject: { includeWorkspaceKnowledge: false },
        }),
      }),
    );

    expect(postRes.status, await postRes.clone().text()).toBe(202);
  });

  it("Surface 2 (Space Discussions): attaches injectedMemory only to unrestricted assistant messages and suppresses when restricted", async () => {
    const ownerId = await seedActiveUser(database.db, { role: "member" });
    const colleagueId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: ownerId,
      role: "owner",
    });
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: colleagueId,
      role: "member",
    });

    const space = await createSpace(
      database.db as unknown as SpaceDb,
      {
        id: ownerId,
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
      `space_${randomUUID()}`,
      {
        name: "Disclosure Space",
        slug: `space-${randomUUID().slice(0, 8)}`,
        description: "Space",
      },
    );

    await setSpaceMember(
      database.db as unknown as SpaceDb,
      {
        id: ownerId,
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
      space.id,
      colleagueId,
      1,
      { role: "contributor" },
    );

    const record = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: ownerId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "SPACE_DISCUSSION_FACT",
        content: "Space discussion shared knowledge detail.",
        basis: "observed",
        idempotencyKey: `sp_rec_${randomUUID()}`,
      },
    );

    const discussionId = randomUUID();
    const turnId = randomUUID();
    const restrictedTurnId = randomUUID();
    const userMsgId = randomUUID();
    const restrictedUserMsgId = randomUUID();
    const assistantMsgId = randomUUID();
    const restrictedAssistantMsgId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO space_discussions (id, scope_kind, space_id, owner_user_id, created_by_user_id, title, status, scope_generation, context_epoch, last_event_seq)
      VALUES (${discussionId}, 'space', ${space.id}, ${ownerId}, ${ownerId}, 'Discussion', 'open', 1, 1, 4)
    `);
    await database.db.execute(sql`
      INSERT INTO space_discussion_messages (id, discussion_id, seq, role, author_user_id, turn_id, scope_generation, context_epoch, body, restricted_on_bind)
      VALUES
        (${userMsgId}, ${discussionId}, 1, 'user', ${ownerId}, NULL, 1, 1, 'Question', false),
        (${restrictedUserMsgId}, ${discussionId}, 3, 'user', ${ownerId}, NULL, 1, 1, 'Private question', true)
    `);
    await database.db.execute(sql`
      INSERT INTO space_discussion_turns (id, discussion_id, attempt_seq, status, scope_generation, context_epoch, trigger_message_id)
      VALUES
        (${turnId}, ${discussionId}, 1, 'completed', 1, 1, ${userMsgId}),
        (${restrictedTurnId}, ${discussionId}, 1, 'completed', 1, 1, ${restrictedUserMsgId})
    `);
    await database.db.execute(sql`
      INSERT INTO space_discussion_messages (id, discussion_id, seq, role, author_user_id, turn_id, scope_generation, context_epoch, body, restricted_on_bind)
      VALUES
        (${assistantMsgId}, ${discussionId}, 2, 'assistant', NULL, ${turnId}, 1, 1, 'Answer', false),
        (${restrictedAssistantMsgId}, ${discussionId}, 4, 'assistant', ${ownerId}, ${restrictedTurnId}, 1, 1, 'Private answer', true)
    `);

    const snap1 = randomUUID();
    const snap2 = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, space_discussion_turn_id, surface, actor_type, actor_id, trigger,
        query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES
      (
        ${snap1}, ${turnId}, 'space_discussion', 'user', ${ownerId}, 'ambient',
        'space query', ${sha256("space query")}, 'hybrid', 'text-embedding-3-small',
        ${JSON.stringify([
          buildOwnedSnapshotItem({
            scope: "project",
            ownerId: project.id,
            recordId: record.record.id,
            title: "SPACE_DISCUSSION_FACT",
            excerpt: "Space discussion shared knowledge detail.",
            sourceLabel: project.slug,
          }),
        ])}::jsonb,
        120, '{"personal":0,"project":1,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      ),
      (
        ${snap2}, ${restrictedTurnId}, 'space_discussion', 'user', ${ownerId}, 'ambient',
        'private query', ${sha256("private query")}, 'hybrid', 'text-embedding-3-small',
        ${JSON.stringify([
          buildOwnedSnapshotItem({
            scope: "project",
            ownerId: project.id,
            recordId: record.record.id,
            title: "SPACE_DISCUSSION_FACT",
            excerpt: "Space discussion shared knowledge detail.",
            sourceLabel: project.slug,
          }),
        ])}::jsonb,
        120, '{"personal":0,"project":1,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    const page = await listSpaceDiscussionMessages(
      database.db as unknown as SpaceDb,
      {
        id: colleagueId,
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
      discussionId,
    );

    const userMsg = page.items.find((m) => m.id === userMsgId)!;
    const assistantMsg = page.items.find((m) => m.id === assistantMsgId)!;
    const restrictedMsg = page.items.find(
      (m) => m.id === restrictedAssistantMsgId,
    )!;

    expect(userMsg.injectedMemory).toBeNull();
    expect(assistantMsg.injectedMemory).toMatchObject({
      snapshotId: snap1,
      surface: "space_discussion",
      retrievalMode: "hybrid",
      totalFacts: 1,
    });
    expectContract("SpaceDiscussionMessage", assistantMsg);
    expect(restrictedMsg.restricted).toBe(true);
    expect(restrictedMsg.injectedMemory).toBeNull();

    // Live-RBAC masking on colleague's revoked project membership
    await removeProjectMember(database.db, {
      projectId: project.id,
      userId: colleagueId,
    });
    const afterRevoke = await listSpaceDiscussionMessages(
      database.db as unknown as SpaceDb,
      {
        id: colleagueId,
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
      discussionId,
    );
    const maskedAssistant = afterRevoke.items.find(
      (m) => m.id === assistantMsgId,
    )!;

    expect(maskedAssistant.injectedMemory?.items[0]).toMatchObject({
      masked: true,
      maskReason: "project_access_revoked",
    });
    expect(JSON.stringify(maskedAssistant.injectedMemory)).not.toContain(
      "SPACE_DISCUSSION_FACT",
    );
  });

  it("Surface 3 (Scratch Runs): GET /api/scratch-runs/[runId] joins brain_snapshots via scratch_message_id (including steer scratchTurnSeq=0) and enforces live masking", async () => {
    const memberId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: memberId,
      role: "member",
    });

    const record = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: memberId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "SCRATCH_FACT_TITLE",
        content: "Scratch fact body.",
        basis: "observed",
        idempotencyKey: `scr_rec_${randomUUID()}`,
      },
    );

    const runId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "scratch",
      status: "WaitingForUser",
    });

    await database.db.execute(sql`
      INSERT INTO scratch_runs (run_id, project_id, created_by_user_id, initial_prompt, base_branch, base_commit, dialog_status)
      VALUES (${runId}, ${project.id}, ${memberId}, 'Initial prompt', 'main', 'deadbeef', 'WaitingForUser')
    `);

    const msg1 = randomUUID();
    const msg2 = randomUUID();
    const msg3 = randomUUID();

    await database.db.execute(sql`
      INSERT INTO run_messages (id, run_id, node_attempt_id, sequence, role, content, delivery)
      VALUES
        (${msg1}, ${runId}, NULL, 1, 'user', 'Initial prompt', 'prompted'),
        (${msg2}, ${runId}, NULL, 2, 'assistant', 'Initial reply', NULL),
        (${msg3}, ${runId}, NULL, 3, 'user', 'Steer prompt', 'steered')
    `);

    const snap1 = randomUUID();
    const snap3 = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, scratch_message_id, scratch_turn_seq,
        surface, actor_type, actor_id, trigger, query, query_hash,
        retrieval_mode, embedding_model, returned_items, rendered_chars,
        scope_counts, ranker_version
      ) VALUES
      (
        ${snap1}, ${project.id}, ${runId}, ${msg1}, 1,
        'scratch', 'user', ${memberId}, 'ambient', 'Initial prompt', ${sha256("Initial prompt")},
        'lexical-only', NULL,
        ${JSON.stringify([
          buildOwnedSnapshotItem({
            scope: "project",
            ownerId: project.id,
            recordId: record.record.id,
            title: "SCRATCH_FACT_TITLE",
            excerpt: "Scratch fact body.",
            sourceLabel: project.slug,
          }),
        ])}::jsonb,
        100, '{"personal":0,"project":1,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      ),
      (
        ${snap3}, ${project.id}, ${runId}, ${msg3}, 0,
        'scratch', 'user', ${memberId}, 'ambient', 'Steer prompt', ${sha256("Steer prompt")},
        'lexical-only', NULL,
        ${JSON.stringify([
          buildOwnedSnapshotItem({
            scope: "project",
            ownerId: project.id,
            recordId: record.record.id,
            title: "SCRATCH_FACT_TITLE",
            excerpt: "Scratch fact body.",
            sourceLabel: project.slug,
          }),
        ])}::jsonb,
        100, '{"personal":0,"project":1,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    session = {
      id: memberId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };

    const res = await getScratchRunRoute(
      new Request(`http://localhost/api/scratch-runs/${runId}`),
      { params: Promise.resolve({ runId }) },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      messages: Array<{ id: string; injectedMemory?: unknown }>;
    };

    const m1 = body.messages.find((m) => m.id === msg1)!;
    const m2 = body.messages.find((m) => m.id === msg2)!;
    const m3 = body.messages.find((m) => m.id === msg3)!;

    expect(m1.injectedMemory).toMatchObject({
      snapshotId: snap1,
      surface: "scratch",
    });
    expect(m2.injectedMemory).toBeNull();
    expect(m3.injectedMemory).toMatchObject({
      snapshotId: snap3,
      surface: "scratch",
    });
    expectContract("ScratchMessage", m1);
    expectContract("ScratchMessage", m3);
  });

  it("Surface 4 (Flow & Agent Transcripts + Company Auth): exposes attemptId, attaches injectedMemory, and authorizes company runs via authorizePeekRun with live masking", async () => {
    const adminId = await seedActiveUser(database.db, { role: "admin" });
    const memberId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: memberId,
      role: "member",
    });

    const projRecord = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: memberId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "FLOW_NODE_FACT",
        content: "Flow node fact body.",
        basis: "observed",
        idempotencyKey: `fl_rec_${randomUUID()}`,
      },
    );

    // 4a. Flow run with node_attempt + run_messages + brain_snapshots
    const flowId = randomUUID();
    const manifest = {
      schemaVersion: 1,
      name: "Flow Test",
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "Implement" },
          transitions: { success: "done" },
        },
      ],
    };

    await database.db.execute(sql`
      INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
      VALUES (${flowId}, ${project.id}, ${`flow-${flowId.slice(0, 8)}`}, 'local', 'v1.0.0', 'flows/test.yaml', ${JSON.stringify(manifest)}::jsonb, 1)
    `);
    const flowRunId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Done",
    });

    await database.db.execute(sql`
      UPDATE runs SET flow_id = ${flowId} WHERE id = ${flowRunId}
    `);
    const attemptId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status)
      VALUES (${attemptId}, ${flowRunId}, 'implement', 'ai_coding', 1, 'Succeeded')
    `);
    await database.db.execute(sql`
      INSERT INTO run_messages (id, run_id, node_attempt_id, sequence, role, content, supervisor_event_id)
      VALUES
        (${randomUUID()}, ${flowRunId}, ${attemptId}, 1, 'user', 'Implement feature', '1'),
        (${randomUUID()}, ${flowRunId}, ${attemptId}, 2, 'assistant', 'Implemented.', '2')
    `);
    const flowSnapId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, node_attempt_id, surface, actor_type, actor_id,
        trigger, query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${flowSnapId}, ${project.id}, ${flowRunId}, ${attemptId}, 'flow', 'user', ${memberId},
        'ambient', 'implement', ${sha256("implement")}, 'lexical-only', NULL,
        ${JSON.stringify([
          buildOwnedSnapshotItem({
            scope: "project",
            ownerId: project.id,
            recordId: projRecord.record.id,
            title: "FLOW_NODE_FACT",
            excerpt: "Flow node fact body.",
            sourceLabel: project.slug,
          }),
        ])}::jsonb,
        100, '{"personal":0,"project":1,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    const flowPage = await readTranscriptPage(memberId, flowRunId, {
      node: "implement",
      limit: "20",
    });

    expect(flowPage.attemptId).toBe(attemptId);
    expect(flowPage.messages).toHaveLength(2);
    expect(flowPage.messages[0]!.attemptId).toBe(attemptId);
    expect(flowPage.messages[1]!.attemptId).toBe(attemptId);
    expect(flowPage.messages[1]!.injectedMemory).toMatchObject({
      snapshotId: flowSnapId,
      nodeAttemptId: attemptId,
    });
    expectContract("RunTranscriptPage", flowPage);

    const nodeTranscript = await getRunNodeTranscript(flowRunId, "implement", {
      client: database.db as never,
    });

    expect(nodeTranscript?.attemptId).toBe(attemptId);
    expect(nodeTranscript?.messages[0]?.attemptId).toBe(attemptId);

    // 4b. Company specialist run (projectId === null) -> GET /api/runs/[runId]/transcript
    await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: adminId,
      actions: [
        "knowledge:read",
        "knowledge:propose",
        "knowledge:review",
        "specialists:read",
        "specialists:manage",
      ],
      idempotencyKey: `co_admin_grant_${randomUUID()}`,
    });
    const grantRead = await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: memberId,
      actions: [
        "assignments:read",
        "assignments:submit",
        "assignments:update",
        "knowledge:read",
      ],
      idempotencyKey: `co_grant_${randomUUID()}`,
    });
    const companyRecord = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: adminId },
      {
        owner: { kind: "company", companyId },
        kind: "direction",
        title: "COMPANY_TRANSCRIPT_SECRET",
        content: "Company transcript secret directive.",
        basis: "observed",
        idempotencyKey: `co_dir_${randomUUID()}`,
      },
    );

    const pkgSource = join(scratchRoot, "rah-source");

    await cp(resolve("test-fixtures/rah-native"), pkgSource, {
      recursive: true,
      filter: (p) => !p.split(sep).includes(".git"),
    });
    await writeFile(
      join(pkgSource, "maister-agents/evidence-researcher.md"),
      `---
name: Stand Diagnostic Specialist
description: Diagnose stand services safely
kind: operational
completion: {contract: operational_v1}
specialist:
  responsibilities: [Inspect authorized stand state]
  targetClasses: [stand]
mode: session
workspace: none
triggers: [manual]
risk_tier: read_only
---
Inspect the target stand carefully.
`,
      "utf8",
    );
    await initRepo(pkgSource);
    await git(pkgSource, "add", ".");
    await git(pkgSource, "commit", "-q", "-m", "Add operational specialist");
    await git(
      pkgSource,
      "tag",
      "-a",
      "rah/transcript-v1",
      "-m",
      "Disclosure transcript test",
    );

    const installedPkg = await installPackageRevision({
      db: database.db as unknown as Db,
      source: pkgSource,
      version: "rah/transcript-v1",
    });

    await trustPackageRevision({
      db: database.db as unknown as Db,
      packageInstallId: installedPkg.id,
    });

    const specialistAgentId = "rah:evidence-researcher";
    const specialistDef = await resolveInstalledAgentDefinition(
      database.db as unknown as Db,
      {
        agentId: specialistAgentId,
        packageInstallId: installedPkg.id,
      },
    );

    await createCompanyGrants(database.db, adminId, {
      principalKind: "agent",
      principalId: specialistAgentId,
      actions: ["assignments:read", "knowledge:read"],
      idempotencyKey: `co_agent_grant_${randomUUID()}`,
    });

    const resultContract = buildOperationalContract(specialistDef);
    const binding = await createCompanySpecialistBinding(
      database.db as unknown as Db,
      adminId,
      specialistAgentId,
      {
        owner: { kind: "company", companyId },
        packageInstallId: installedPkg.id,
        packageRevision: specialistDef.resolvedRevision!,
        definitionSha256: agentDefinitionSha256(specialistDef.parsed),
        enabled: true,
        configuration: {},
        grantActions: ["assignments:read", "knowledge:read"],
        idempotencyKey: `bind_${randomUUID()}`,
      },
    );
    const assignmentInput: PreparedSpecialistAssignment = {
      owner: { kind: "company", companyId },
      specialistBindingId: binding.specialist.bindingId,
      responsibleAgentId: specialistAgentId,
      standingDefinition: {
        schemaVersion: 1,
        agentId: specialistAgentId,
        packageInstallId: installedPkg.id,
        packageName: specialistDef.packageName,
        packageRevision: specialistDef.resolvedRevision!,
        definitionSha256: agentDefinitionSha256(specialistDef.parsed),
        definition: specialistDef.parsed,
        configuration: {},
      },
      objectiveInput: {
        objective: "Audit company state",
        expectedOutcome: "Audit reported",
        input: "Check company",
        targetIds: [],
        inputRefs: [],
        constraints: ["Read only"],
        expectedResult: {
          schemaRef: resultContract.schemaRef,
          schemaVersion: resultContract.schemaVersion,
          sha256: resultContract.sha256,
          required: true,
        },
        verification: [],
      },
      scheduledRequest: null,
      sourceRestrictions: [],
      executionPolicy: { preset: "supervised" },
      origin: { kind: "manual", interactionId: randomUUID() },
      destination: { kind: "inbox", userId: memberId },
    };
    const assignment = await createSpecialistAssignment(
      database.db as unknown as Db,
      memberId,
      assignmentInput,
    );
    const { hosts, fake } = await fakeExecutionHosts(
      database.db as unknown as Db,
    );
    const nowIso = new Date().toISOString();

    fake.setDiagnostics({
      kind: "ready",
      diagnostics: {
        status: "ready",
        version: "0.0.1",
        checkedAt: nowIso,
        adapters: [
          {
            id: "claude",
            binary: "claude-agent-acp",
            source: "path",
            path: "/usr/local/bin/claude-agent-acp",
            available: true,
            version: "1.0.0",
            error: null,
            smoke: {
              status: "ok",
              reason: null,
              checkedAt: nowIso,
              protocolVersion: 1,
              readOnlySession: {
                status: "ok",
                reason: null,
                checkedAt: nowIso,
                protocolVersion: 1,
                probeVersion: 1,
                staleReason: null,
              },
              capabilityEnforcement: {
                status: "ok",
                reason: null,
                checkedAt: nowIso,
                protocolVersion: 1,
              },
            },
          },
        ],
        envRefs: [],
      },
    });
    await database.db.execute(sql`
      UPDATE platform_acp_runners SET readiness_status = 'Ready'
    `);
    const reserved = await reserveCompanyAgentRun(
      database.db as unknown as Db,
      memberId,
      {
        companyId,
        assignmentId: assignment.id,
        assignmentRevision: 1,
        inputRevision: 1,
        bindingId: binding.specialist.bindingId,
        bindingRevision: 1,
        triggerSource: "manual",
      },
      hosts,
    );
    const companyRunId = reserved.runId;

    await database.db.execute(sql`
      INSERT INTO run_messages (id, run_id, node_attempt_id, sequence, role, content, supervisor_event_id)
      VALUES (${randomUUID()}, ${companyRunId}, NULL, 1, 'assistant', 'Company audit reply', '1')
    `);

    const companySnapId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, company_id, run_id, node_attempt_id, surface, actor_type, actor_id,
        trigger, query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${companySnapId}, ${companyId}, ${companyRunId}, NULL, 'company_agent', 'agent', ${specialistAgentId},
        'ambient', 'audit', ${sha256("audit")}, 'lexical-only', NULL,
        ${JSON.stringify([
          buildOwnedSnapshotItem({
            scope: "company",
            ownerId: companyId,
            recordId: companyRecord.record.id,
            title: "COMPANY_TRANSCRIPT_SECRET",
            excerpt: "Company transcript secret directive.",
            sourceLabel: "company",
          }),
        ])}::jsonb,
        120, '{"personal":0,"project":0,"company":1,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    session = {
      id: memberId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };

    // Non-paged legacy endpoint: previously crashed on requireProjectAction(null, "readRepoFiles")!
    const coRes = await getRunTranscriptRoute(
      new NextRequest(`http://localhost/api/runs/${companyRunId}/transcript`),
      { params: Promise.resolve({ runId: companyRunId }) },
    );

    expect(coRes.status).toBe(200);
    const coBody = (await coRes.json()) as {
      messages: Array<{ attemptId?: string | null; injectedMemory?: unknown }>;
    };

    expect(coBody.messages).toHaveLength(1);
    expect(coBody.messages[0]!.attemptId).toBeNull();
    expect(coBody.messages[0]!.injectedMemory).toMatchObject({
      snapshotId: companySnapId,
      surface: "company_agent",
    });

    // Paged endpoint also works for company run
    const coPagedRes = await getRunTranscriptRoute(
      new NextRequest(
        `http://localhost/api/runs/${companyRunId}/transcript?limit=20`,
      ),
      { params: Promise.resolve({ runId: companyRunId }) },
    );

    expect(coPagedRes.status).toBe(200);
    const coPagedBody = await coPagedRes.json();

    expectContract("RunTranscriptPage", coPagedBody);

    // Revoke knowledge:read while keeping assignments:read -> item masked cleanly
    const grantRow = (
      await database.db.execute(sql`
        SELECT id, revision FROM company_grants
        WHERE company_id = ${companyId} AND principal_id = ${memberId} AND action = 'knowledge:read' AND revoked_at IS NULL
        LIMIT 1
      `)
    ).rows[0]!;

    await revokeCompanyGrant(database.db, adminId, String(grantRow.id), {
      expectedRevision: Number(grantRow.revision),
      reason: "Revoke read for transcript test",
      idempotencyKey: `rev_${randomUUID()}`,
    });
    void grantRead;

    const coRevokedRes = await getRunTranscriptRoute(
      new NextRequest(`http://localhost/api/runs/${companyRunId}/transcript`),
      { params: Promise.resolve({ runId: companyRunId }) },
    );

    expect(coRevokedRes.status).toBe(200);
    const coRevokedText = await coRevokedRes.text();

    expect(coRevokedText).not.toContain("COMPANY_TRANSCRIPT_SECRET");
    const coRevokedBody = JSON.parse(coRevokedText) as {
      messages: Array<{
        injectedMemory?: {
          items: Array<{ masked: boolean; maskReason?: string }>;
        };
      }>;
    };

    expect(coRevokedBody.messages[0]!.injectedMemory?.items[0]).toMatchObject({
      masked: true,
      maskReason: "company_access_revoked",
    });
  });

  it("Surface 4b (Company Transcript Auth Errors): returns 404 for unauthorized caller and 409 for knowledge_reference_unavailable on both paged and non-paged transcript endpoints", async () => {
    const adminId = await seedActiveUser(database.db, { role: "admin" });
    const authorizedMemberId = await seedActiveUser(database.db, {
      role: "member",
    });
    const outsiderId = await seedActiveUser(database.db, { role: "member" });
    const restrictedProject = await seedProjectRow(database.db);

    await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: adminId,
      actions: [
        "knowledge:read",
        "knowledge:propose",
        "knowledge:review",
        "specialists:read",
        "specialists:manage",
      ],
      idempotencyKey: `co_admin_auth_${randomUUID()}`,
    });
    await createCompanyGrants(database.db, adminId, {
      principalKind: "user",
      principalId: authorizedMemberId,
      actions: [
        "assignments:read",
        "assignments:submit",
        "assignments:update",
        "knowledge:read",
      ],
      idempotencyKey: `co_mem_auth_${randomUUID()}`,
    });

    const pkgSource = join(scratchRoot, `rah-auth-${randomUUID().slice(0, 8)}`);

    await cp(resolve("test-fixtures/rah-native"), pkgSource, {
      recursive: true,
      filter: (p) => !p.split(sep).includes(".git"),
    });
    await writeFile(
      join(pkgSource, "maister-agents/evidence-researcher-auth.md"),
      `---
name: Stand Diagnostic Specialist Auth
description: Diagnose stand services safely
kind: operational
completion: {contract: operational_v1}
specialist:
  responsibilities: [Inspect authorized stand state]
  targetClasses: [stand]
mode: session
workspace: none
triggers: [manual]
risk_tier: read_only
---
Inspect the target stand carefully.
`,
      "utf8",
    );
    await initRepo(pkgSource);
    await git(pkgSource, "add", ".");
    await git(pkgSource, "commit", "-q", "-m", "Add operational specialist");
    await git(
      pkgSource,
      "tag",
      "-a",
      "rah/transcript-auth-v1",
      "-m",
      "Disclosure auth test",
    );

    const installedPkg = await installPackageRevision({
      db: database.db as unknown as Db,
      source: pkgSource,
      version: "rah/transcript-auth-v1",
    });

    await trustPackageRevision({
      db: database.db as unknown as Db,
      packageInstallId: installedPkg.id,
    });

    const specialistAgentId = "rah:evidence-researcher-auth";
    const specialistDef = await resolveInstalledAgentDefinition(
      database.db as unknown as Db,
      {
        agentId: specialistAgentId,
        packageInstallId: installedPkg.id,
      },
    );

    await createCompanyGrants(database.db, adminId, {
      principalKind: "agent",
      principalId: specialistAgentId,
      actions: ["assignments:read", "knowledge:read"],
      idempotencyKey: `co_agent_auth_${randomUUID()}`,
    });

    const resultContract = buildOperationalContract(specialistDef);
    const binding = await createCompanySpecialistBinding(
      database.db as unknown as Db,
      adminId,
      specialistAgentId,
      {
        owner: { kind: "company", companyId },
        packageInstallId: installedPkg.id,
        packageRevision: specialistDef.resolvedRevision!,
        definitionSha256: agentDefinitionSha256(specialistDef.parsed),
        enabled: true,
        configuration: {},
        grantActions: ["assignments:read", "knowledge:read"],
        idempotencyKey: `bind_auth_${randomUUID()}`,
      },
    );
    const assignment = await createSpecialistAssignment(
      database.db as unknown as Db,
      authorizedMemberId,
      {
        owner: { kind: "company", companyId },
        specialistBindingId: binding.specialist.bindingId,
        responsibleAgentId: specialistAgentId,
        standingDefinition: {
          schemaVersion: 1,
          agentId: specialistAgentId,
          packageInstallId: installedPkg.id,
          packageName: specialistDef.packageName,
          packageRevision: specialistDef.resolvedRevision!,
          definitionSha256: agentDefinitionSha256(specialistDef.parsed),
          definition: specialistDef.parsed,
          configuration: {},
        },
        objectiveInput: {
          objective: "Audit company auth",
          expectedOutcome: "Audit reported",
          input: "Check auth",
          targetIds: [],
          inputRefs: [],
          constraints: ["Read only"],
          expectedResult: {
            schemaRef: resultContract.schemaRef,
            schemaVersion: resultContract.schemaVersion,
            sha256: resultContract.sha256,
            required: true,
          },
          verification: [],
        },
        scheduledRequest: null,
        sourceRestrictions: [],
        executionPolicy: { preset: "supervised" },
        origin: { kind: "manual", interactionId: randomUUID() },
        destination: { kind: "inbox", userId: authorizedMemberId },
      },
    );
    const { hosts, fake } = await fakeExecutionHosts(
      database.db as unknown as Db,
    );
    const nowIso = new Date().toISOString();

    fake.setDiagnostics({
      kind: "ready",
      diagnostics: {
        status: "ready",
        version: "0.0.1",
        checkedAt: nowIso,
        adapters: [
          {
            id: "claude",
            binary: "claude-agent-acp",
            source: "path",
            path: "/usr/local/bin/claude-agent-acp",
            available: true,
            version: "1.0.0",
            error: null,
            smoke: {
              status: "ok",
              reason: null,
              checkedAt: nowIso,
              protocolVersion: 1,
              readOnlySession: {
                status: "ok",
                reason: null,
                checkedAt: nowIso,
                protocolVersion: 1,
                probeVersion: 1,
                staleReason: null,
              },
              capabilityEnforcement: {
                status: "ok",
                reason: null,
                checkedAt: nowIso,
                protocolVersion: 1,
              },
            },
          },
        ],
        envRefs: [],
      },
    });
    await database.db.execute(sql`
      UPDATE platform_acp_runners SET readiness_status = 'Ready'
    `);
    const reserved = await reserveCompanyAgentRun(
      database.db as unknown as Db,
      authorizedMemberId,
      {
        companyId,
        assignmentId: assignment.id,
        assignmentRevision: 1,
        inputRevision: 1,
        bindingId: binding.specialist.bindingId,
        bindingRevision: 1,
        triggerSource: "manual",
      },
      hosts,
    );
    const companyRunId = reserved.runId;

    await database.db.execute(sql`
      INSERT INTO run_messages (id, run_id, node_attempt_id, sequence, role, content, supervisor_event_id)
      VALUES (${randomUUID()}, ${companyRunId}, NULL, 1, 'assistant', 'Company audit reply', '1')
    `);

    // Unauthorized caller without company assignments:read -> 404 on both paged and non-paged
    session = {
      id: outsiderId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const outsiderNonPaged = await getRunTranscriptRoute(
      new NextRequest(`http://localhost/api/runs/${companyRunId}/transcript`),
      { params: Promise.resolve({ runId: companyRunId }) },
    );
    const outsiderPaged = await getRunTranscriptRoute(
      new NextRequest(
        `http://localhost/api/runs/${companyRunId}/transcript?limit=20`,
      ),
      { params: Promise.resolve({ runId: companyRunId }) },
    );

    expect(outsiderNonPaged.status).toBe(404);
    expect(outsiderPaged.status).toBe(404);

    // Partial knowledge_access restriction pointing to a project authorizedMemberId cannot read -> 409 on both
    const [runRow] = (
      await database.db.execute<{
        knowledge_access: {
          schemaVersion: number;
          state: "complete";
          generation: number;
          restrictions: Array<Record<string, unknown>>;
        };
      }>(sql`SELECT knowledge_access FROM runs WHERE id = ${companyRunId}`)
    ).rows;
    const updatedKnowledgeAccess = {
      ...runRow!.knowledge_access,
      restrictions: [
        ...runRow!.knowledge_access.restrictions,
        { kind: "project", projectId: restrictedProject.id },
      ],
    };

    await database.db.execute(sql`
      UPDATE runs SET knowledge_access = ${JSON.stringify(updatedKnowledgeAccess)}::jsonb
      WHERE id = ${companyRunId}
    `);

    session = {
      id: authorizedMemberId,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    };
    const restrictedNonPaged = await getRunTranscriptRoute(
      new NextRequest(`http://localhost/api/runs/${companyRunId}/transcript`),
      { params: Promise.resolve({ runId: companyRunId }) },
    );
    const restrictedPaged = await getRunTranscriptRoute(
      new NextRequest(
        `http://localhost/api/runs/${companyRunId}/transcript?limit=20`,
      ),
      { params: Promise.resolve({ runId: companyRunId }) },
    );

    expect(restrictedNonPaged.status).toBe(409);
    expect(restrictedPaged.status).toBe(409);
  });

  it("Surface 4c (Paging Budget & Anchor Consistency): avoids double-counting blockBytes and keeps multi-snapshot forward/reverse paging consistent with mapInjectedMemoryAnchors", async () => {
    const memberId = await seedActiveUser(database.db, { role: "member" });
    const project = await seedProjectRow(database.db);

    await database.db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await addProjectMember(database.db, {
      projectId: project.id,
      userId: memberId,
      role: "member",
    });

    const record = await createDirectKnowledgeRecord(
      database.db,
      { kind: "user", userId: memberId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "PAGING_FACT",
        content: "P".repeat(600),
        basis: "observed",
        idempotencyKey: `pg_rec_${randomUUID()}`,
      },
    );

    const buildSizedItems = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        ...buildOwnedSnapshotItem({
          scope: "project",
          ownerId: project.id,
          recordId: record.record.id,
          title: "PAGING_FACT",
          excerpt: "P".repeat(600),
          sourceLabel: project.slug,
        }),
        itemKey: `project:owned:${record.record.id}:${idx}`,
      }));

    const flowId = randomUUID();
    const manifest = {
      schemaVersion: 1,
      name: "Paging Flow",
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "Implement" },
          transitions: { success: "done" },
        },
      ],
    };

    await database.db.execute(sql`
      INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
      VALUES (${flowId}, ${project.id}, ${`flow-${flowId.slice(0, 8)}`}, 'local', 'v1.0.0', 'flows/paging.yaml', ${JSON.stringify(manifest)}::jsonb, 1)
    `);

    // 1. Single message (335,000 B) + snapshot (~38,500 B): total < 389,120 B,
    //    but 335,000 + 2*38,500 > 389,120 B. Double-counting would return messages: [].
    const singleRunId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Done",
    });

    await database.db.execute(sql`
      UPDATE runs SET flow_id = ${flowId} WHERE id = ${singleRunId}
    `);
    const singleAttemptId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status)
      VALUES (${singleAttemptId}, ${singleRunId}, 'implement', 'ai_coding', 1, 'Succeeded')
    `);
    await database.db.execute(sql`
      INSERT INTO run_messages (id, run_id, node_attempt_id, sequence, role, content, supervisor_event_id)
      VALUES (${randomUUID()}, ${singleRunId}, ${singleAttemptId}, 1, 'assistant', ${"a".repeat(335_000)}, '1')
    `);
    const singleSnapId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, node_attempt_id, surface, actor_type, actor_id,
        trigger, query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version
      ) VALUES (
        ${singleSnapId}, ${project.id}, ${singleRunId}, ${singleAttemptId}, 'flow', 'user', ${memberId},
        'ambient', 'implement', ${sha256("implement")}, 'lexical-only', NULL,
        ${JSON.stringify(buildSizedItems(45))}::jsonb,
        38500, '{"personal":0,"project":45,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2'
      )
    `);

    const singlePage = await readTranscriptPage(memberId, singleRunId, {
      node: "implement",
      limit: "20",
    });

    expect(singlePage.messages).toHaveLength(1);
    expect(singlePage.messages[0]!.preview).toBeUndefined();
    expect(singlePage.messages[0]!.injectedMemory?.snapshotId).toBe(
      singleSnapId,
    );

    // 2. Multi-snapshot reverse & forward paging:
    //    M0 (user, 200 B, seq 1), M1 (assistant, 355,000 B, seq 2), M2 (user, 200 B, seq 3)
    //    with B0 (~400 B, earlier) and B1 (~40,000 B, later) on the same attempt.
    const multiRunId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Done",
    });

    await database.db.execute(sql`
      UPDATE runs SET flow_id = ${flowId} WHERE id = ${multiRunId}
    `);
    const multiAttemptId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status)
      VALUES (${multiAttemptId}, ${multiRunId}, 'implement', 'ai_coding', 1, 'Succeeded')
    `);
    const m0Id = randomUUID();
    const m1Id = randomUUID();
    const m2Id = randomUUID();

    await database.db.execute(sql`
      INSERT INTO run_messages (id, run_id, node_attempt_id, sequence, role, content, supervisor_event_id)
      VALUES
        (${m0Id}, ${multiRunId}, ${multiAttemptId}, 1, 'user', ${"0".repeat(200)}, '1'),
        (${m1Id}, ${multiRunId}, ${multiAttemptId}, 2, 'assistant', ${"m".repeat(355_000)}, '2'),
        (${m2Id}, ${multiRunId}, ${multiAttemptId}, 3, 'user', ${"u".repeat(200)}, '3')
    `);

    const b0Id = randomUUID();
    const b1Id = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, node_attempt_id, surface, actor_type, actor_id,
        trigger, query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version, created_at
      ) VALUES
      (
        ${b0Id}, ${project.id}, ${multiRunId}, ${multiAttemptId}, 'flow', 'user', ${memberId},
        'ambient', 'small', ${sha256("small")}, 'lexical-only', NULL,
        ${JSON.stringify([
          buildOwnedSnapshotItem({
            scope: "project",
            ownerId: project.id,
            recordId: record.record.id,
            title: "PAGING_FACT",
            excerpt: "short",
            sourceLabel: project.slug,
          }),
        ])}::jsonb,
        5, '{"personal":0,"project":1,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2',
        '2026-06-01T00:00:00.000Z'
      ),
      (
        ${b1Id}, ${project.id}, ${multiRunId}, ${multiAttemptId}, 'flow', 'user', ${memberId},
        'ambient', 'large', ${sha256("large")}, 'lexical-only', NULL,
        ${JSON.stringify(buildSizedItems(48))}::jsonb,
        40000, '{"personal":0,"project":48,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2',
        '2026-06-01T00:00:01.000Z'
      )
    `);

    // Reverse: initial page gets M2 in full; ?before gets M1 in full (not truncated to preview!)
    const revPage1 = await readTranscriptPage(memberId, multiRunId, {
      node: "implement",
      limit: "20",
    });

    expect(revPage1.messages.map((m) => m.id)).toEqual([m2Id]);
    expect(revPage1.messages[0]!.preview).toBeUndefined();
    expect(revPage1.hasEarlier).toBe(true);

    const revPage2 = await readTranscriptPage(memberId, multiRunId, {
      node: "implement",
      before: revPage1.beforeCursor!,
      limit: "20",
    });

    expect(revPage2.messages.map((m) => m.id)).toEqual([m1Id]);
    expect(revPage2.messages[0]!.preview).toBeUndefined();
    expect(revPage2.messages[0]!.injectedMemory?.snapshotId).toBe(b0Id);

    // Forward: anchor at M0, ?after gets M1 in full, then M2 in full
    const anchorPage = await readTranscriptPage(memberId, multiRunId, {
      node: "implement",
      anchor: m0Id,
      limit: "1",
    });
    const fwdPage1 = await readTranscriptPage(memberId, multiRunId, {
      node: "implement",
      after: anchorPage.afterCursor!,
      limit: "20",
    });

    expect(fwdPage1.messages.map((m) => m.id)).toEqual([m1Id]);
    expect(fwdPage1.messages[0]!.preview).toBeUndefined();
    expect(fwdPage1.messages[0]!.injectedMemory?.snapshotId).toBe(b0Id);
    expect(fwdPage1.hasLater).toBe(true);

    const fwdPage2 = await readTranscriptPage(memberId, multiRunId, {
      node: "implement",
      after: fwdPage1.afterCursor!,
      limit: "20",
    });

    expect(fwdPage2.messages.map((m) => m.id)).toEqual([m2Id]);
    expect(fwdPage2.messages[0]!.preview).toBeUndefined();
    expect(fwdPage2.hasLater).toBe(false);

    // 3. Forward non-demotion guard: M1 (user, 355,000 B) + M2 (assistant, 200 B)
    //    with B0 (~400 B) and B1 (~40,000 B). Stepping forward from M0 admits M1
    //    in full with B0; adding M2 would reassign B1 onto M1 and demote it to
    //    preview, so the page breaks cleanly after M1.
    const guardRunId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Done",
    });

    await database.db.execute(sql`
      UPDATE runs SET flow_id = ${flowId} WHERE id = ${guardRunId}
    `);
    const guardAttemptId = randomUUID();

    await database.db.execute(sql`
      INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status)
      VALUES (${guardAttemptId}, ${guardRunId}, 'implement', 'ai_coding', 1, 'Succeeded')
    `);
    const gm0Id = randomUUID();
    const gm1Id = randomUUID();
    const gm2Id = randomUUID();

    await database.db.execute(sql`
      INSERT INTO run_messages (id, run_id, node_attempt_id, sequence, role, content, supervisor_event_id)
      VALUES
        (${gm0Id}, ${guardRunId}, ${guardAttemptId}, 1, 'user', ${"0".repeat(200)}, '1'),
        (${gm1Id}, ${guardRunId}, ${guardAttemptId}, 2, 'user', ${"u".repeat(355_000)}, '2'),
        (${gm2Id}, ${guardRunId}, ${guardAttemptId}, 3, 'assistant', ${"a".repeat(200)}, '3')
    `);

    const gb0Id = randomUUID();
    const gb1Id = randomUUID();

    await database.db.execute(sql`
      INSERT INTO brain_snapshots (
        id, project_id, run_id, node_attempt_id, surface, actor_type, actor_id,
        trigger, query, query_hash, retrieval_mode, embedding_model, returned_items,
        rendered_chars, scope_counts, ranker_version, created_at
      ) VALUES
      (
        ${gb0Id}, ${project.id}, ${guardRunId}, ${guardAttemptId}, 'flow', 'user', ${memberId},
        'ambient', 'small', ${sha256("small")}, 'lexical-only', NULL,
        ${JSON.stringify([
          buildOwnedSnapshotItem({
            scope: "project",
            ownerId: project.id,
            recordId: record.record.id,
            title: "PAGING_FACT",
            excerpt: "short",
            sourceLabel: project.slug,
          }),
        ])}::jsonb,
        5, '{"personal":0,"project":1,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2',
        '2026-06-01T00:00:00.000Z'
      ),
      (
        ${gb1Id}, ${project.id}, ${guardRunId}, ${guardAttemptId}, 'flow', 'user', ${memberId},
        'ambient', 'large', ${sha256("large")}, 'lexical-only', NULL,
        ${JSON.stringify(buildSizedItems(48))}::jsonb,
        40000, '{"personal":0,"project":48,"company":0,"vault":0}'::jsonb, 'hybrid-rrf-v2',
        '2026-06-01T00:00:01.000Z'
      )
    `);

    const guardAnchor = await readTranscriptPage(memberId, guardRunId, {
      node: "implement",
      anchor: gm0Id,
      limit: "1",
    });
    const guardFwd1 = await readTranscriptPage(memberId, guardRunId, {
      node: "implement",
      after: guardAnchor.afterCursor!,
      limit: "20",
    });

    expect(guardFwd1.messages.map((m) => m.id)).toEqual([gm1Id]);
    expect(guardFwd1.messages[0]!.preview).toBeUndefined();
    expect(guardFwd1.messages[0]!.injectedMemory?.snapshotId).toBe(gb0Id);

    const guardFwd2 = await readTranscriptPage(memberId, guardRunId, {
      node: "implement",
      after: guardFwd1.afterCursor!,
      limit: "20",
    });

    expect(guardFwd2.messages.map((m) => m.id)).toEqual([gm2Id]);
    expect(guardFwd2.messages[0]!.preview).toBeUndefined();
    expect(guardFwd2.messages[0]!.injectedMemory?.snapshotId).toBe(gb0Id);
  });
});
