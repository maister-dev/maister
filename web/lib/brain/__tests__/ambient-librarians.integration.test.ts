import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { KnowledgeTransaction } from "@/lib/brain/knowledge-access";
import type { SpaceDb } from "@/lib/spaces/access";
import type { SupervisorEvent } from "@/lib/supervisor-client";

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  AMBIENT_PROMPT_HEADER,
  resetAmbientFailureCache,
} from "@/lib/brain/ambient-context";
import { ensureEmbeddingIndex } from "@/lib/brain/embedding-index";
import { resetHybridSearchCircuitBreaker } from "@/lib/brain/hybrid-search";
import { createDirectKnowledgeRecord } from "@/lib/brain/knowledge-direct";
import { getKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { updateBrainSettings } from "@/lib/brain/settings";
import {
  librarianTurns,
  spaceDiscussionTurnSources,
  spaceDiscussionTurns,
  spaceDiscussions,
} from "@/lib/db/schema";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { submitOwnerMessage } from "@/lib/librarian/admission";
import { lockOwnerConversation } from "@/lib/librarian/conversation";
import {
  rememberFromLibrarianTurn,
  rememberPersonalMemory,
} from "@/lib/librarian/memory";
import { retrieveLibrarianContext } from "@/lib/librarian/retrieval";
import * as librarianRuntime from "@/lib/librarian/runtime";
import { listSpaceDiscussionMessages } from "@/lib/spaces/conversations";
import { isSpaceCompanyKnowledgeEnabled } from "@/lib/spaces/knowledge-disclosure";
import { dispatchSpaceDiscussionTurn } from "@/lib/spaces/scoped-turns";
import { gatherScopedTurnContext } from "@/lib/spaces/source-context";
import { createSpace, setSpaceMember, updateSpace } from "@/lib/spaces/store";
import { SPACE_LIBRARIAN_CONTEXT_MAX_CHARS } from "@/lib/spaces/types";
import { evaluateVisibilityRefForViewer } from "@/lib/spaces/visibility-refs";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  addProjectMember,
  seedActiveUser,
  seedLibrarianPlatform,
} from "@/test-support/librarian-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let db: NodePgDatabase;
let fake: FakeExecutionHost;
let hosts: ExecutionHosts;
let running: Promise<void>[] = [];
let prompts: string[] = [];

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
}));

function start(turnId: string): Promise<void> {
  const turn = librarianRuntime.startLibrarianTurn(turnId, {
    db: db as unknown as Db,
    hosts,
  });

  return turn;
}

async function settle(): Promise<void> {
  const failures: unknown[] = [];

  for (let i = 0; i < 10 && running.length > 0; i += 1) {
    const batch = running;

    running = [];
    const results = await Promise.allSettled(batch);

    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Librarian turn fixture did not settle");
  }
}

function setReply(text: string): void {
  fake.setStreamEvents([
    {
      type: "session.update",
      sessionId: "fake",
      monotonicId: 1,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    } as SupervisorEvent,
  ]);
}

async function getCompanyId(): Promise<string> {
  const { rows } = await db.execute(sql`SELECT id FROM companies LIMIT 1`);

  return String(rows[0]!.id);
}

async function seedCompanyGrant(
  companyId: string,
  userId: string,
  action: "knowledge:read" | "knowledge:propose" | "knowledge:review",
): Promise<void> {
  await db.execute(sql`
    INSERT INTO company_grants (id, company_id, principal_type, principal_id, action, created_by)
    VALUES (${randomUUID()}, ${companyId}, 'user', ${userId}, ${action}, ${userId})
    ON CONFLICT DO NOTHING
  `);
}

async function insertUserRecord(
  role: "admin" | "member" | "viewer" = "member",
  name = "Member",
): Promise<SessionUser> {
  const id = await seedActiveUser(db, { role });
  const email = `${id}@example.test`;

  await db.execute(sql`UPDATE users SET name = ${name} WHERE id = ${id}`);

  return {
    id,
    role,
    accountStatus: "active",
    mustChangePassword: false,
    email,
    name,
  };
}

async function insertProjectKnowledgeRecord(input: {
  projectId: string;
  title: string;
  content: string;
  createdAt?: Date;
}): Promise<string> {
  const id = randomUUID();
  const createdAt = input.createdAt ?? new Date();

  await db.execute(
    sql`SELECT set_config('maister.knowledge_writer', 'native_v1', true)`,
  );
  await db.execute(sql`
    INSERT INTO brain_items
      (id, project_id, kind, title, content, status, confidence, content_hash,
       visibility, source_restrictions, current_revision, created_at, updated_at)
    VALUES
      (${id}, ${input.projectId}, 'procedure', ${input.title}, ${input.content},
       'active', 0.9, md5(${`${id}:${input.content}`}), 'owner_grants', '[]'::jsonb, 1,
       ${createdAt}, ${createdAt})
  `);

  return id;
}

async function insertCompanyKnowledgeRecord(input: {
  companyId: string;
  title: string;
  content: string;
}): Promise<string> {
  const id = randomUUID();

  await db.execute(
    sql`SELECT set_config('maister.knowledge_writer', 'native_v1', true)`,
  );
  await db.execute(sql`
    INSERT INTO brain_items
      (id, company_id, kind, title, content, status, confidence, content_hash,
       visibility, source_restrictions, current_revision)
    VALUES
      (${id}, ${input.companyId}, 'procedure', ${input.title}, ${input.content},
       'active', 0.92, md5(${`${id}:${input.content}`}), 'owner_grants', '[]'::jsonb, 1)
  `);

  return id;
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "ambient-librarians-it-secret");
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "ambient_librarians_it",
    poolMax: 10,
  });
  db = database.db as unknown as NodePgDatabase;
  fake = createFakeExecutionHost();
  ({ hosts } = await fakeExecutionHosts(db as unknown as Db, { fake }));
  await seedLibrarianPlatform(db);

  const startTurn = librarianRuntime.startLibrarianTurn;

  vi.spyOn(librarianRuntime, "startLibrarianTurn").mockImplementation(
    (...args) => {
      const turn = startTurn(...args);

      running.push(turn);

      return turn;
    },
  );
}, 240_000);

afterAll(async () => {
  try {
    await settle();
  } finally {
    vi.restoreAllMocks();
    await database?.stop();
    vi.unstubAllEnvs();
  }
});

beforeEach(async () => {
  resetResolverForTests();
  prompts = [];
  fake = createFakeExecutionHost();
  ({ hosts } = await fakeExecutionHosts(db as unknown as Db, { fake }));
  setReply("Acknowledged.");
  fake.setPromptBehavior(async (ctx) => {
    prompts.push(ctx.envelope.payload.prompt);

    return { stopReason: "end_turn", meta: null };
  });
});

afterEach(async () => {
  await settle();
});

describe("Task 15: Personal Librarian hybrid ranking, ADR-213 guard & workspace Brain blending", () => {
  it("KW-03 browses, traverses and reads a bound Run result with the active Librarian credential", async () => {
    const ownerId = await seedActiveUser(db, { role: "member" });
    const project = await seedProjectRow(db);
    const runId = await seedRun(db, {
      projectId: project.id,
      runKind: "flow",
      status: "Done",
      workspaceMode: "own",
    });
    const { GET: folders } =
      await import("@/app/api/v1/ext/knowledge/folders/route");
    const { GET: connections } =
      await import("@/app/api/v1/ext/knowledge/[recordId]/connections/route");
    const { GET: result } =
      await import("@/app/api/v1/ext/knowledge/results/[runId]/[revision]/route");

    await addProjectMember(db, {
      projectId: project.id,
      userId: ownerId,
      role: "owner",
    });
    await db.execute(
      sql`UPDATE projects SET brain_enabled=true WHERE id=${project.id}`,
    );
    await db.execute(sql`
      INSERT INTO run_results(id,run_id,revision,validity,schema_ref,schema_version,schema_sha256,value,value_bytes,producer_kind,producer_ref,engine_version)
      VALUES(${randomUUID()},${runId},1,'valid','result',1,${"a".repeat(64)},'{"verified":true}'::jsonb,17,'flow_node','work','3.15.0')
    `);
    const { record } = await createDirectKnowledgeRecord(
      db,
      { kind: "user", userId: ownerId },
      {
        owner: { kind: "project", projectId: project.id },
        kind: "lesson",
        title: "Reviewed result",
        path: "Delivery/Reviewed result",
        content: "Source evidence for the reviewer.",
        sourceSelections: [{ kind: "run_result", id: runId, revision: 1 }],
        idempotencyKey: "librarian-knowledge-navigation",
      },
    );
    const url = "http://localhost:3000/api/v1/ext/knowledge";

    type NavigationPayload = {
      mcpServers?: { env?: { MAISTER_PROJECT_TOKEN?: string } }[];
    };
    let credential: string | undefined;
    let responses: Response[] = [];

    fake.setPromptBehavior(async () => {
      const launch = fake.callsOf("createSession").at(-1)?.envelope?.payload as
        NavigationPayload | undefined;

      credential = launch?.mcpServers?.[0]?.env?.MAISTER_PROJECT_TOKEN;
      if (!credential)
        throw new Error("Expected the Librarian tool credential");
      const headers = { authorization: `Bearer ${credential}` };
      const folderRead = await folders(
        new NextRequest(
          `${url}/folders?ownerKind=project&ownerId=${project.id}&path=Delivery`,
          { headers },
        ),
      );
      const connectionRead = await connections(
        new NextRequest(`${url}/${record.id}/connections?direction=out`, {
          headers,
        }),
        { params: Promise.resolve({ recordId: record.id }) },
      );
      const resultRead = await result(
        new NextRequest(
          `${url}/results/${runId}/1?recordId=${record.id}&recordRevision=1`,
          { headers },
        ),
        { params: Promise.resolve({ runId, revision: "1" }) },
      );

      responses = [folderRead, connectionRead, resultRead];

      return { stopReason: "end_turn", meta: null };
    });

    const sent = await submitOwnerMessage(
      ownerId,
      { clientMessageId: randomUUID(), body: "Hello", subject: null },
      { db: db as unknown as Db, start },
    );

    await settle();

    expect(responses.map((response) => response.status)).toEqual([
      200, 200, 200,
    ]);
    expect(await responses[0]!.json()).toMatchObject({
      items: [{ id: record.id, revision: 1 }],
    });
    expect(await responses[1]!.json()).toMatchObject({
      sources: [{ kind: "run_result", id: runId, revision: 1 }],
    });
    expect(await responses[2]!.json()).toMatchObject({
      runId,
      revision: 1,
      value: { verified: true },
    });
    const [turn] = await db
      .select()
      .from(librarianTurns)
      .where(eq(librarianTurns.id, sent.turn!.id));

    expect(turn?.knowledgeAccess?.restrictions).toContainEqual({
      kind: "record",
      recordId: record.id,
    });
  });

  it("ranks matching personal memory items ahead of unrelated memories via multilingual FTS/trigram", async () => {
    const ownerId = await seedActiveUser(db, { role: "member" });

    await rememberPersonalMemory(
      ownerId,
      {
        kind: "preference",
        scope: "general",
        content: "I always drink espresso at 9am before standup.",
      },
      db as unknown as Db,
    );
    await rememberPersonalMemory(
      ownerId,
      {
        kind: "fact",
        scope: "general",
        content: "Use pgvector cosine distance with HNSW indexes.",
      },
      db as unknown as Db,
    );
    await rememberPersonalMemory(
      ownerId,
      {
        kind: "preference",
        scope: "general",
        content:
          "Я предпочитаю краткие ответы и таблицы при разборе инцидентов.",
      },
      db as unknown as Db,
    );

    const { segment } = await db.transaction((tx) =>
      lockOwnerConversation(tx as unknown as Db, ownerId),
    );

    const rankedRu = await retrieveLibrarianContext(db as unknown as Db, {
      ownerId,
      segmentId: segment.id,
      beforeSeq: 10n,
      forgetGeneration: 0,
      historyGeneration: 0,
      useMemory: true,
      queryText: "разбор инцидентов таблицы",
    });

    expect(rankedRu.memoryItems).toHaveLength(3);
    expect(rankedRu.memoryItems[0]?.text).toContain("таблицы");
  });

  it("injects ## Relevant workspace knowledge on workspace queries, persists snapshot + knowledgeAccess before dispatch, forces mode=new, and blocks remember", async () => {
    const ownerId = await seedActiveUser(db, { role: "member" });
    const companyId = await getCompanyId();
    const project = await seedProjectRow(db, { slug: "lib-ws-proj" });

    await addProjectMember(db, {
      projectId: project.id,
      userId: ownerId,
      role: "member",
    });
    await db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await seedCompanyGrant(companyId, ownerId, "knowledge:read");

    await insertProjectKnowledgeRecord({
      projectId: project.id,
      title: "Testcontainers Migration Lock Rule",
      content:
        "Always run main Drizzle migrations before Brain migrations in Testcontainers.",
    });
    await insertCompanyKnowledgeRecord({
      companyId,
      title: "Stand Worker Restart Procedure",
      content:
        "Drain active stand-worker queues before restarting systemd units.",
    });

    // Establish an ACP session first with a clean greeting so resume would normally apply.
    await submitOwnerMessage(
      ownerId,
      { clientMessageId: randomUUID(), body: "Hello!", subject: null },
      { db: db as unknown as Db, start },
    );
    await settle();

    let snapshotBeforeDispatch: number | undefined;
    let knowledgeAccessBeforeDispatch: unknown;
    let rememberError: unknown;

    fake.setPromptBehavior(async (ctx) => {
      prompts.push(ctx.envelope.payload.prompt);
      const runningTurns = await db
        .select()
        .from(librarianTurns)
        .where(eq(librarianTurns.status, "running"));
      const currentTurn = runningTurns.at(-1);

      if (currentTurn) {
        const snapRes = await db.execute(
          sql`SELECT count(*)::int AS cnt FROM brain_snapshots WHERE surface = 'librarian' AND librarian_turn_id = ${currentTurn.id}`,
        );

        snapshotBeforeDispatch = Number(snapRes.rows[0]?.cnt ?? 0);
        knowledgeAccessBeforeDispatch = currentTurn.knowledgeAccess;

        try {
          await rememberFromLibrarianTurn(
            ownerId,
            currentTurn.id,
            {
              kind: "fact",
              scope: "general",
              content: "Should be blocked by governed_memory_source",
            },
            async () => {},
            db as unknown as Db,
          );
        } catch (err) {
          rememberError = err;
        }
      }

      return { stopReason: "end_turn", meta: null };
    });

    const sent = await submitOwnerMessage(
      ownerId,
      {
        clientMessageId: randomUUID(),
        body: "How do we run Testcontainers migrations?",
        subject: { projectSlug: project.slug },
      },
      { db: db as unknown as Db, start },
    );

    await settle();

    const lastPrompt = prompts.at(-1) ?? "";
    const lastCreate = fake.callsOf("createSession").at(-1)?.envelope
      ?.payload as Record<string, unknown> | undefined;

    expect(lastPrompt).toContain("## Relevant workspace knowledge");
    expect(lastPrompt).toContain(AMBIENT_PROMPT_HEADER);
    expect(lastPrompt).toContain("Testcontainers Migration Lock Rule");
    expect(lastCreate).not.toHaveProperty("resumeSessionId");
    expect(snapshotBeforeDispatch).toBe(1);
    expect(knowledgeAccessBeforeDispatch).toMatchObject({
      schemaVersion: 2,
      state: "complete",
    });
    expect(rememberError).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "governed_memory_source" },
    });

    const [persistedTurn] = await db
      .select()
      .from(librarianTurns)
      .where(eq(librarianTurns.id, sent.turn!.id));

    expect(persistedTurn.knowledgeAccess?.restrictions.length).toBeGreaterThan(
      0,
    );

    // Also verify Company Brain injection in Personal Librarian.
    await submitOwnerMessage(
      ownerId,
      {
        clientMessageId: randomUUID(),
        body: "How do we restart stand-worker units safely?",
        subject: null,
      },
      { db: db as unknown as Db, start },
    );
    await settle();

    expect(prompts.at(-1)).toContain("Stand Worker Restart Procedure");
  });

  it("skips governed Brain injection on pure personal directives, includeWorkspaceKnowledge=false, and sub-floor queries so remember & resume succeed", async () => {
    const ownerId = await seedActiveUser(db, { role: "member" });
    const project = await seedProjectRow(db, { slug: "lib-pure-proj" });

    await addProjectMember(db, {
      projectId: project.id,
      userId: ownerId,
      role: "member",
    });
    await db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await insertProjectKnowledgeRecord({
      projectId: project.id,
      title: "Concise Russian Deploy Summary Standard",
      content:
        "Deployment summaries use Russian bullet points for release logs.",
    });

    // Clean initial turn to establish ACP session for resume check.
    await submitOwnerMessage(
      ownerId,
      { clientMessageId: randomUUID(), body: "Hi", subject: null },
      { db: db as unknown as Db, start },
    );
    await settle();

    let rememberSucceeded = false;

    fake.setPromptBehavior(async (ctx) => {
      prompts.push(ctx.envelope.payload.prompt);
      const runningTurns = await db
        .select()
        .from(librarianTurns)
        .where(eq(librarianTurns.status, "running"));
      const currentTurn = runningTurns.at(-1);

      if (currentTurn) {
        await rememberFromLibrarianTurn(
          ownerId,
          currentTurn.id,
          {
            kind: "preference",
            scope: "general",
            content: "Prefer concise Russian summaries",
          },
          async () => {},
          db as unknown as Db,
        );
        rememberSucceeded = true;
      }

      return { stopReason: "end_turn", meta: null };
    });

    const pureTurn = await submitOwnerMessage(
      ownerId,
      {
        clientMessageId: randomUUID(),
        body: "Remember that I prefer concise Russian summaries",
        subject: null,
      },
      { db: db as unknown as Db, start },
    );

    await settle();

    expect(rememberSucceeded).toBe(true);
    const pureCreate = fake.callsOf("createSession").at(-1)?.envelope
      ?.payload as Record<string, unknown> | undefined;

    expect(pureCreate).toHaveProperty("resumeSessionId");

    const pureSnap = await db.execute(
      sql`SELECT count(*)::int AS cnt FROM brain_snapshots WHERE surface = 'librarian' AND librarian_turn_id = ${pureTurn.turn!.id}`,
    );

    expect(Number(pureSnap.rows[0]?.cnt ?? 0)).toBe(0);

    const [pureRow] = await db
      .select()
      .from(librarianTurns)
      .where(eq(librarianTurns.id, pureTurn.turn!.id));

    expect(pureRow.knowledgeAccess).toBeNull();

    // Now test includeWorkspaceKnowledge: false on a workspace query.
    fake.setPromptBehavior(async (ctx) => {
      prompts.push(ctx.envelope.payload.prompt);

      return { stopReason: "end_turn", meta: null };
    });

    const optOutTurn = await submitOwnerMessage(
      ownerId,
      {
        clientMessageId: randomUUID(),
        body: "What is our Russian deployment summary standard?",
        subject: {
          projectSlug: project.slug,
          includeWorkspaceKnowledge: false,
        },
      },
      { db: db as unknown as Db, start },
    );

    await settle();

    expect(prompts.at(-1)).not.toContain("## Relevant workspace knowledge");
    const [optOutRow] = await db
      .select()
      .from(librarianTurns)
      .where(eq(librarianTurns.id, optOutTurn.turn!.id));

    expect(optOutRow.knowledgeAccess).toBeNull();

    // Now test workspace query with zero Brain hits matching.
    const noMatchTurn = await submitOwnerMessage(
      ownerId,
      {
        clientMessageId: randomUUID(),
        body: "Tell me about xylophone quantum telemetry calibration.",
        subject: { projectSlug: project.slug },
      },
      { db: db as unknown as Db, start },
    );

    await settle();

    expect(prompts.at(-1)).not.toContain("## Relevant workspace knowledge");
    const [noMatchRow] = await db
      .select()
      .from(librarianTurns)
      .where(eq(librarianTurns.id, noMatchTurn.turn!.id));

    expect(noMatchRow.knowledgeAccess).toBeNull();
  });

  it("does not inject orthogonal Project or Company Brain vectors in hybrid mode so unrelated queries and personal directives allow remember", async () => {
    resetAmbientFailureCache();
    resetHybridSearchCircuitBreaker();

    const ownerId = await seedActiveUser(db, { role: "member" });
    const companyId = await getCompanyId();
    const project = await seedProjectRow(db, { slug: "lib-hybrid-ortho" });

    await addProjectMember(db, {
      projectId: project.id,
      userId: ownerId,
      role: "member",
    });
    await db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${project.id}`,
    );
    await seedCompanyGrant(companyId, ownerId, "knowledge:read");

    const dims = 4;
    const model = "probe-ortho-v1";
    const queryVec = [1, 0, 0, 0];
    const orthoVec = [0, 1, 0, 0];

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];

      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as {
        input?: string[];
      };
      const inputs = body.input ?? [];

      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: inputs.map((_t, index) => ({
            index,
            embedding: queryVec,
          })),
        }),
      );
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();

    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }

    const serverUrl = `http://127.0.0.1:${addr.port}`;

    try {
      await updateBrainSettings(
        {
          embeddingBaseUrl: serverUrl,
          embeddingModel: model,
          embeddingDimensions: dims,
          embeddingApiKeyRef: null,
          distillModel: "probe-distill",
        },
        db,
      );
      await ensureEmbeddingIndex(db, model, dims);

      const projItemId = await insertProjectKnowledgeRecord({
        projectId: project.id,
        title: "Kubernetes Project Deployment Runbook",
        content: "Drain pod disruption budgets before upgrading node pools.",
      });
      const compItemId = await insertCompanyKnowledgeRecord({
        companyId,
        title: "Kubernetes Production Ingress Rotation",
        content: "Rotate ingress TLS secrets across regional clusters.",
      });

      const orthoLiteral = `[${orthoVec.join(",")}]`;

      await db.execute(sql`
        INSERT INTO brain_embeddings
          (id, item_id, split_ordinal, vector, embedding_provider, embedding_model, embedding_dimensions, embedding_version, source_hash, content_hash)
        VALUES
          (${randomUUID()}, ${projItemId}, 0, ${orthoLiteral}::vector, 'openai_compatible', ${model}, ${dims}, ${`${model}@${dims}`}, 'sh-p', 'ch-p'),
          (${randomUUID()}, ${compItemId}, 0, ${orthoLiteral}::vector, 'openai_compatible', ${model}, ${dims}, ${`${model}@${dims}`}, 'sh-c', 'ch-c')
      `);

      // Establish initial ACP session for resume check.
      await submitOwnerMessage(
        ownerId,
        { clientMessageId: randomUUID(), body: "Hello!", subject: null },
        { db: db as unknown as Db, start },
      );
      await settle();

      const rememberResults: string[] = [];

      fake.setPromptBehavior(async (ctx) => {
        prompts.push(ctx.envelope.payload.prompt);
        const runningTurns = await db
          .select()
          .from(librarianTurns)
          .where(eq(librarianTurns.status, "running"));
        const currentTurn = runningTurns.at(-1);

        if (currentTurn) {
          await rememberFromLibrarianTurn(
            ownerId,
            currentTurn.id,
            {
              kind: "preference",
              scope: "general",
              content: `Remembered during ${currentTurn.id}`,
            },
            async () => {},
            db as unknown as Db,
          );
          rememberResults.push(currentTurn.id);
        }

        return { stopReason: "end_turn", meta: null };
      });

      // Probe B1a: unrelated conversational query in hybrid mode with orthogonal Brain vectors.
      const jokeTurn = await submitOwnerMessage(
        ownerId,
        {
          clientMessageId: randomUUID(),
          body: "Tell me a funny joke about cats",
          subject: null,
        },
        { db: db as unknown as Db, start },
      );

      await settle();

      expect(prompts.at(-1)).not.toContain("## Relevant workspace knowledge");
      expect(prompts.at(-1)).not.toContain(AMBIENT_PROMPT_HEADER);
      expect(rememberResults).toContain(jokeTurn.turn!.id);
      const [jokeRow] = await db
        .select()
        .from(librarianTurns)
        .where(eq(librarianTurns.id, jokeTurn.turn!.id));

      expect(jokeRow.knowledgeAccess).toBeNull();

      // Probe B1b: EN double-prefix pure personal memory directive in hybrid mode.
      const directiveTurn = await submitOwnerMessage(
        ownerId,
        {
          clientMessageId: randomUUID(),
          body: "Hey, please remember I prefer concise replies",
          subject: null,
        },
        { db: db as unknown as Db, start },
      );

      await settle();

      expect(prompts.at(-1)).not.toContain("## Relevant workspace knowledge");
      expect(prompts.at(-1)).not.toContain(AMBIENT_PROMPT_HEADER);
      expect(rememberResults).toContain(directiveTurn.turn!.id);
      const [directiveRow] = await db
        .select()
        .from(librarianTurns)
        .where(eq(librarianTurns.id, directiveTurn.turn!.id));

      expect(directiveRow.knowledgeAccess).toBeNull();
    } finally {
      server.close();
      await db.execute(sql`
        UPDATE platform_runtime_settings
        SET embedding_base_url = NULL,
            embedding_model = NULL,
            embedding_dimensions = NULL,
            embedding_api_key_ref = NULL
        WHERE id = 'singleton'
      `);
      resetAmbientFailureCache();
      resetHybridSearchCircuitBreaker();
    }
  });
});

describe("Task 15: Space Librarian query-aware hybrid, request-budget reservation & 4 company-knowledge gates", () => {
  it("ranks matching Project Brain item above 15 newer unrelated items and never clips ## Current Request above 60k chars", async () => {
    const owner = await insertUserRecord("member", "Space Owner");
    const proj = await seedProjectRow(db, { slug: "space-hyb-proj" });

    await addProjectMember(db, {
      projectId: proj.id,
      userId: owner.id,
      role: "owner",
    });
    await db.execute(
      sql`UPDATE projects SET brain_enabled = true WHERE id = ${proj.id}`,
    );

    const oldMatchDate = new Date("2025-01-01T00:00:00Z");

    await insertProjectKnowledgeRecord({
      projectId: proj.id,
      title: "Kafka Consumer Rebalance Timeout Fix",
      content:
        "Increase max.poll.interval.ms to avoid spurious Kafka consumer rebalance storms.",
      createdAt: oldMatchDate,
    });

    for (let i = 0; i < 15; i += 1) {
      await insertProjectKnowledgeRecord({
        projectId: proj.id,
        title: `Unrelated UI Padding Note ${i}`,
        content: `Button spacing adjustment number ${i} on settings page.`,
        createdAt: new Date(Date.now() + i * 1000),
      });
    }

    const space = await createSpace(
      db as unknown as SpaceDb,
      owner,
      `idem-space-hyb-${randomUUID()}`,
      {
        slug: `space-hyb-${randomUUID().slice(0, 8)}`,
        name: "Hybrid Space",
        projectIds: [proj.id],
      },
    );

    const discussionId = randomUUID();
    const triggerMsgId = randomUUID();
    const turnId = randomUUID();

    await db.insert(spaceDiscussions).values({
      id: discussionId,
      scopeKind: "space",
      spaceId: space.id,
      projectId: null,
      ownerUserId: null,
      title: "Hybrid & Budget Test",
      status: "open",
      scopeGeneration: 1,
      contextEpoch: 1,
      lastEventSeq: 0n,
      revision: 1,
      createdByUserId: owner.id,
    });

    // Seed 35 large prior messages (~2000 chars each = ~70,000 chars total > 60,000 limit).
    for (let seq = 1; seq <= 35; seq += 1) {
      await db.execute(sql`
        INSERT INTO space_discussion_messages
          (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body, visibility_refs, restricted_on_bind)
        VALUES
          (${randomUUID()}, ${discussionId}, ${seq}, 'user', ${owner.id}, 1, 1,
           ${`Historical message #${seq}: ${"lorem ipsum dolor sit amet ".repeat(75)}`},
           '[]'::jsonb, false)
      `);
    }

    const queryText = "How do we prevent Kafka consumer rebalance storms?";

    await db.execute(sql`
      INSERT INTO space_discussion_messages
        (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body, visibility_refs, restricted_on_bind)
      VALUES
        (${triggerMsgId}, ${discussionId}, 36, 'user', ${owner.id}, 1, 1,
         ${queryText}, '[]'::jsonb, false)
    `);
    await db.insert(spaceDiscussionTurns).values({
      id: turnId,
      discussionId,
      triggerMessageId: triggerMsgId,
      attemptSeq: 1,
      requestedByUserId: owner.id,
      status: "running",
      startedAt: new Date(),
      scopeGeneration: 1,
      contextEpoch: 1,
      selectedProjectIds: [proj.id],
    });

    const gathered = await gatherScopedTurnContext(db as unknown as SpaceDb, {
      turnId,
      discussionId,
      actor: owner,
      selectedProjectIds: [proj.id],
      queryText,
      triggerMessageSeq: 36n,
      expectedScopeGeneration: 1,
    });

    expect(gathered.charCount).toBeLessThanOrEqual(
      SPACE_LIBRARIAN_CONTEXT_MAX_CHARS,
    );
    expect(gathered.truncated).toBe(true);
    expect(gathered.prompt).toContain("Kafka Consumer Rebalance Timeout Fix");
    expect(gathered.prompt).not.toContain("Unrelated UI Padding Note 14");
    expect(gathered.prompt).toContain("## Current Request");
    expect(gathered.prompt).toContain(queryText);

    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holding = db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE brain_items IN ACCESS EXCLUSIVE MODE`);
      locked.resolve();
      await release.promise;
    });
    await Promise.race([locked.promise, holding]);
    const previousTimeout = process.env.MAISTER_AMBIENT_MEMORY_TIMEOUT_MS;
    process.env.MAISTER_AMBIENT_MEMORY_TIMEOUT_MS = "300";
    try {
      const wait = AbortSignal.timeout(3_000);
      const degraded = await Promise.race([
        gatherScopedTurnContext(db as unknown as SpaceDb, {
          turnId,
          discussionId,
          actor: owner,
          selectedProjectIds: [proj.id],
          queryText,
          triggerMessageSeq: 36n,
          expectedScopeGeneration: 1,
        }),
        new Promise<never>((_, reject) =>
          wait.addEventListener(
            "abort",
            () => {
              reject(
                new Error("Space context waited for a locked Brain query"),
              );
            },
            { once: true },
          ),
        ),
      ]);

      expect(degraded.prompt).toContain(queryText);
      expect(degraded.ambientSnapshot).toBeNull();
      expect(degraded.deliveredSources).toEqual([]);
    } finally {
      release.resolve();
      await holding;
      if (previousTimeout === undefined) delete process.env.MAISTER_AMBIENT_MEMORY_TIMEOUT_MS;
      else process.env.MAISTER_AMBIENT_MEMORY_TIMEOUT_MS = previousTimeout;
    }

    await db
      .update(spaceDiscussionTurns)
      .set({ status: "completed", finishedAt: new Date() })
      .where(eq(spaceDiscussionTurns.id, turnId));

    const requestMarker = "?".repeat(128);
    const turnId2 = randomUUID();
    const triggerMsgId2 = randomUUID();
    const queryWithMarker = requestMarker;

    await db.execute(sql`
      INSERT INTO space_discussion_messages
        (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body, visibility_refs, restricted_on_bind)
      VALUES
        (${triggerMsgId2}, ${discussionId}, 37, 'user', ${owner.id}, 1, 1,
         ${queryWithMarker}, '[]'::jsonb, false)
    `);
    await db.insert(spaceDiscussionTurns).values({
      id: turnId2,
      discussionId,
      triggerMessageId: triggerMsgId2,
      attemptSeq: 1,
      requestedByUserId: owner.id,
      status: "running",
      startedAt: new Date(),
      scopeGeneration: 1,
      contextEpoch: 1,
      selectedProjectIds: [proj.id],
    });

    const gatheredBudget = await gatherScopedTurnContext(
      db as unknown as SpaceDb,
      {
        turnId: turnId2,
        discussionId,
        actor: owner,
        selectedProjectIds: [proj.id],
        queryText: queryWithMarker,
        triggerMessageSeq: 37n,
        expectedScopeGeneration: 1,
      },
    );

    expect(gatheredBudget.charCount).toBeLessThanOrEqual(
      SPACE_LIBRARIAN_CONTEXT_MAX_CHARS,
    );
    expect(gatheredBudget.truncated).toBe(true);
    expect(gatheredBudget.prompt).toContain("## Current Request");
    expect(gatheredBudget.prompt).toContain(requestMarker);
    expect(gatheredBudget.ambientSnapshot).toBeNull();
    expect(gatheredBudget.deliveredSources).toEqual([]);
  });

  it("enforces all 4 Company-Knowledge gates, persists company_knowledge source + brain_snapshots, and masks reply for Space member without company grants", async () => {
    const owner = await insertUserRecord("member", "Company Knowledge Owner");
    const bob = await insertUserRecord("member", "Space Member No Grant");
    const companyId = await getCompanyId();
    const proj = await seedProjectRow(db, { slug: "space-ck-proj" });

    await addProjectMember(db, {
      projectId: proj.id,
      userId: owner.id,
      role: "owner",
    });
    await addProjectMember(db, {
      projectId: proj.id,
      userId: bob.id,
      role: "member",
    });
    await seedCompanyGrant(companyId, owner.id, "knowledge:read");

    const companyRecordId = await insertCompanyKnowledgeRecord({
      companyId,
      title: "Production Incident Failover Runbook",
      content: [
        "Switch primary database DNS alias only after replica lag reaches zero.",
        "Wait until the change window has been confirmed. ".repeat(14),
        "This later sentence should not be in the prompt or disclosure.",
      ].join(" "),
    });

    const space = await createSpace(
      db as unknown as SpaceDb,
      owner,
      `idem-space-ck-${randomUUID()}`,
      {
        slug: `space-ck-${randomUUID().slice(0, 8)}`,
        name: "Company Knowledge Space",
        projectIds: [proj.id],
      },
    );

    await setSpaceMember(
      db as unknown as SpaceDb,
      owner,
      space.id,
      bob.id,
      space.revision,
      { role: "contributor" },
    );

    const discussionId = randomUUID();
    const triggerMsgId = randomUUID();
    const turnId = randomUUID();

    await db.insert(spaceDiscussions).values({
      id: discussionId,
      scopeKind: "space",
      spaceId: space.id,
      projectId: null,
      ownerUserId: null,
      title: "Failover Plan",
      status: "open",
      scopeGeneration: 1,
      contextEpoch: 1,
      lastEventSeq: 0n,
      revision: 1,
      createdByUserId: owner.id,
    });
    await db.execute(sql`
      INSERT INTO space_discussion_messages
        (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body, visibility_refs, restricted_on_bind)
      VALUES
        (${triggerMsgId}, ${discussionId}, 1, 'user', ${owner.id}, 1, 1,
         'What is the Production Incident Failover Runbook for replica lag?', '[]'::jsonb, false)
    `);
    await db.insert(spaceDiscussionTurns).values({
      id: turnId,
      discussionId,
      triggerMessageId: triggerMsgId,
      attemptSeq: 1,
      requestedByUserId: owner.id,
      status: "queued",
      scopeGeneration: 1,
      contextEpoch: 1,
      selectedProjectIds: [proj.id],
    });

    let spaceSnapBeforePrompt = 0;

    fake.setPromptBehavior(async (ctx) => {
      prompts.push(ctx.envelope.payload.prompt);
      const snapRes = await db.execute(
        sql`SELECT count(*)::int AS cnt FROM brain_snapshots WHERE surface = 'space_discussion' AND space_discussion_turn_id = ${turnId}`,
      );

      spaceSnapBeforePrompt = Number(snapRes.rows[0]?.cnt ?? 0);

      // Gate 4: authorized viewer can read company record under spaceRead while turn is running.
      const rec = await getKnowledgeRecord(
        db as unknown as Parameters<typeof getKnowledgeRecord>[0],
        { kind: "user", userId: owner.id },
        { recordId: companyRecordId },
        { turnId, userId: owner.id },
      );

      expect(rec.id).toBe(companyRecordId);

      return { stopReason: "end_turn", meta: null };
    });

    setReply("Follow the replica lag failover runbook.");

    const settled = await dispatchSpaceDiscussionTurn(
      db as unknown as SpaceDb,
      turnId,
      { hosts },
    );

    expect(settled?.status).toBe("completed");
    expect(spaceSnapBeforePrompt).toBe(1);
    expect(prompts.at(-1)).toContain("Production Incident Failover Runbook");
    expect(prompts.at(-1)).toContain("Switch primary database DNS alias");
    const snapshot = await db.execute<{
      returned_items: { excerpt: string }[];
    }>(
      sql`SELECT returned_items FROM brain_snapshots WHERE space_discussion_turn_id = ${turnId}`,
    );
    const [captured] = snapshot.rows[0]!.returned_items;
    expect(captured!.excerpt.length).toBeLessThanOrEqual(600);
    expect(prompts.at(-1)).toContain(captured!.excerpt);
    expect(captured!.excerpt).not.toContain("This later sentence");

    const turnSources = await db
      .select()
      .from(spaceDiscussionTurnSources)
      .where(eq(spaceDiscussionTurnSources.turnId, turnId));
    const ckSource = turnSources.find(
      (s) => s.sourceKind === "company_knowledge",
    );

    expect(ckSource).toBeDefined();
    expect(ckSource?.projectId).toBeNull();
    expect(ckSource?.sourceId).toBe(companyRecordId);
    expect(ckSource?.restrictionClass).toBe("company_knowledge_read");
    expect(ckSource?.knowledgeRestrictions?.length).toBeGreaterThan(0);

    // Gate 2: evaluateVisibilityRefForViewer admits owner and rejects Bob (no company grants).
    const allowedForOwner = await db.transaction((tx) =>
      evaluateVisibilityRefForViewer(tx as unknown as SpaceDb, owner, {
        sourceKind: "company_knowledge",
        projectId: null,
        sourceId: companyRecordId,
        sourceRevision: "1",
        restrictionClass: "company_knowledge_read",
        knowledgeRestrictions: ckSource!.knowledgeRestrictions,
      }),
    );

    expect(allowedForOwner).toBe(true);

    const allowedForBob = await db.transaction((tx) =>
      evaluateVisibilityRefForViewer(tx as unknown as SpaceDb, bob, {
        sourceKind: "company_knowledge",
        projectId: null,
        sourceId: companyRecordId,
        sourceRevision: "1",
        restrictionClass: "company_knowledge_read",
        knowledgeRestrictions: ckSource!.knowledgeRestrictions,
      }),
    );

    expect(allowedForBob).toBe(false);

    // Owner sees assistant reply; Bob sees masked message.
    const ownerMsgs = await listSpaceDiscussionMessages(
      db as unknown as SpaceDb,
      owner,
      discussionId,
      { limit: 20 },
    );
    const bobMsgs = await listSpaceDiscussionMessages(
      db as unknown as SpaceDb,
      bob,
      discussionId,
      { limit: 20 },
    );

    expect(ownerMsgs.items.at(-1)).toMatchObject({
      role: "assistant",
      restricted: false,
      body: "Follow the replica lag failover runbook.",
    });
    expect(bobMsgs.items.at(-1)).toMatchObject({
      role: "assistant",
      restricted: true,
      body: "",
    });

    // Disabling spaces.ambient_company_knowledge_enabled skips Company Brain injection & disables Gate 3/4.
    const disabledSpace = await updateSpace(
      db as unknown as SpaceDb,
      owner,
      space.id,
      space.revision + 1,
      {
        action: "rename",
        name: space.name,
        ambientCompanyKnowledgeEnabled: false,
      },
    );
    expect(disabledSpace.ambientCompanyKnowledgeEnabled).toBe(false);

    const triggerMsgId2 = randomUUID();
    const turnId2 = randomUUID();

    await db.execute(sql`
      INSERT INTO space_discussion_messages
        (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body, visibility_refs, restricted_on_bind)
      VALUES
        (${triggerMsgId2}, ${discussionId}, 3, 'user', ${owner.id}, 1, 1,
         'Check Production Incident Failover Runbook again', '[]'::jsonb, false)
    `);
    await db.insert(spaceDiscussionTurns).values({
      id: turnId2,
      discussionId,
      triggerMessageId: triggerMsgId2,
      attemptSeq: 1,
      requestedByUserId: owner.id,
      status: "queued",
      scopeGeneration: 1,
      contextEpoch: 1,
      selectedProjectIds: [proj.id],
    });

    expect(
      await isSpaceCompanyKnowledgeEnabled(
        db as unknown as KnowledgeTransaction,
        turnId2,
      ),
    ).toBe(false);

    let gate4Blocked = false;

    fake.setPromptBehavior(async (ctx) => {
      prompts.push(ctx.envelope.payload.prompt);
      try {
        await getKnowledgeRecord(
          db as unknown as Parameters<typeof getKnowledgeRecord>[0],
          { kind: "user", userId: owner.id },
          { recordId: companyRecordId },
          { turnId: turnId2, userId: owner.id },
        );
      } catch (err) {
        if ((err as { code?: string }).code === "PRECONDITION") {
          gate4Blocked = true;
        }
      }

      return { stopReason: "end_turn", meta: null };
    });

    const settled2 = await dispatchSpaceDiscussionTurn(
      db as unknown as SpaceDb,
      turnId2,
      { hosts },
    );

    expect(settled2?.status).toBe("completed");
    expect(gate4Blocked).toBe(true);
    expect(prompts.at(-1)).not.toContain("Switch primary database DNS alias");
    expect(prompts.at(-1)).not.toContain(
      "## Grounded Project & Company Knowledge",
    );
  });
});
