import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db } from "@/lib/execution-host/db";
import type { FakeExecutionHost } from "@/test-support/fake-execution-host";

import { getEventListeners } from "node:events";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import Ajv from "ajv";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import * as librarianAdmission from "@/lib/librarian/admission";
import { submitOwnerMessage } from "@/lib/librarian/admission";
import { cardTarget, proposeLibrarianCard } from "@/lib/librarian/cards";
import {
  appendConversationMessage,
  getOrCreateConversation,
  lockOwnerConversation,
} from "@/lib/librarian/conversation";
import {
  forgetPersonalMemory,
  rememberPersonalMemory,
} from "@/lib/librarian/memory";
import * as librarianRuntime from "@/lib/librarian/runtime";
import { librarianStreamFrames } from "@/lib/librarian/stream";
import { updateLibrarianSettings } from "@/lib/librarian/settings";
import {
  seedProjectRow,
  seedRun,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  addProjectMember,
  removeProjectMember,
  seedActiveUser,
  seedLibrarianPlatform,
  seedLibrarianTurn,
  endLibrarianTurn,
} from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

// ADR-185 (T2.12): every librarian session route addresses the SESSION user's
// own conversation. A `userId` is never read from a request, a global admin
// sees only their own rows, and the stream replays by `seq` without a foreign
// frame. The conversation's run stream admits its owner and no one else.

let database: StartedPostgresTestDb;
let db: NodePgDatabase;
let fake: FakeExecutionHost | undefined;
const runningTurns: Promise<void>[] = [];
let session: { id: string; role: "member" | "admin" } | null = null;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => db,
}));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: vi.fn(async () => {
    if (!session) throw new MaisterError("UNAUTHENTICATED", "no session");

    return session;
  }),
}));

type Routes = {
  conversation: typeof import("@/app/api/librarian/conversation/route");
  messages: typeof import("@/app/api/librarian/messages/route");
  message: typeof import("@/app/api/librarian/messages/[messageId]/route");
  runStream: typeof import("@/app/api/runs/[runId]/stream/route");
};

let routes: Routes;
let alice = "";
let bob = "";
let admin = "";

function json(url: string, method: string, body?: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function sendAs(ownerId: string, body: string) {
  return submitOwnerMessage(
    ownerId,
    { clientMessageId: randomUUID(), body, subject: null },
    { db: db as unknown as Db, start: async () => {} },
  );
}

type StreamInput = Parameters<typeof librarianStreamFrames>[0];

function openOwnerStream(
  ownerId: string,
  cursor: bigint | null = null,
  options: Pick<StreamInput, "timings"> & { db?: Db } = {},
) {
  const controller = new AbortController();
  // A missing wake must fail the assertion and release its database listener.
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(20_000),
  ]);
  const frames = librarianStreamFrames({
    db: database.db,
    ownerId,
    cursor,
    signal,
    ...options,
  });

  return {
    frames,
    signal,
    abort: () => controller.abort(),
    close: async () => {
      controller.abort();
      await frames.return(undefined);
    },
  };
}

/** Consume all preceding state frames and leave the stream suspended at this type. */
async function throughFrame(
  frames: AsyncGenerator<string>,
  type: string,
): Promise<string[]> {
  const received: string[] = [];

  for (;;) {
    const next = await frames.next();

    if (next.done)
      throw new Error(
        `Librarian stream closed before ${type}; received ${received.join("")}`,
      );
    received.push(next.value);
    if (next.value.includes(`"type":"${type}"`)) return received;
  }
}

const workFrame = (reason: "sync" | "access" | "work") =>
  `data: {"type":"librarian.work","reason":"${reason}"}\n\n`;

async function expectWork(
  frames: AsyncGenerator<string>,
  reason: "sync" | "access" | "work",
) {
  expect((await throughFrame(frames, "librarian.work")).at(-1)).toBe(
    workFrame(reason),
  );
}

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "librarian_routes",
  });
  vi.stubEnv("DB_URL", database.databaseUrl);
  db = database.db as unknown as NodePgDatabase;
  ({ fake } = await fakeExecutionHosts(db));
  const startTurn = librarianRuntime.startLibrarianTurn;

  vi.spyOn(librarianRuntime, "startLibrarianTurn").mockImplementation(
    (...args) => {
      const turn = startTurn(...args);

      runningTurns.push(turn);

      return turn;
    },
  );
  await seedLibrarianPlatform(db);
  alice = await seedActiveUser(db);
  bob = await seedActiveUser(db);
  admin = await seedActiveUser(db, { role: "admin" });
  routes = {
    conversation: await import("@/app/api/librarian/conversation/route"),
    messages: await import("@/app/api/librarian/messages/route"),
    message: await import("@/app/api/librarian/messages/[messageId]/route"),
    runStream: await import("@/app/api/runs/[runId]/stream/route"),
  };
}, 180_000);

afterAll(async () => {
  try {
    const failures: unknown[] = [];

    // Delivery can promote a queued turn, even after the originating handler returned.
    do {
      const results = await Promise.allSettled(runningTurns.splice(0));

      for (const result of results)
        if (result.status === "rejected") failures.push(result.reason);
      await fake?.waitForCanonicalEvents();
    } while (runningTurns.length > 0);

    if (failures.length > 0)
      throw new AggregateError(
        failures,
        "Librarian route fixture did not settle",
      );
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await database?.stop();
  }
});

it.each([false, true])(
  "saves the private answer at its tagged=%s UTF-8 transport limit before host admission",
  async (tagged) => {
    const owner = await seedActiveUser(db);
    const sent = await sendAs(owner, "Prototype a customer journey");
    const card = randomUUID();
    const turnId = sent.turn!.id;
    const answer = tagged ? { answers: { page: "café" } } : { page: "café" };

    await database.pool.query(
      "UPDATE librarian_turns SET status='awaiting_answer' WHERE id=$1",
      [turnId],
    );
    await database.pool.query(
      `INSERT INTO librarian_cards
         (id, conversation_id, segment_id, kind, status, target, payload,
          payload_digest, requires_owner, expires_at, question_turn_id,
          question_key, question_checkpoint_at)
       VALUES ($1, $2, $3, 'question', 'pending', '{}', $4,
               'test', true, now() + interval '1 day', $5, 'page', now())`,
      [
        card,
        sent.message.conversationId,
        sent.message.segmentId,
        {
          requestKey: "page",
          question: "Which page?",
          schema: tagged ? { kind: "structured_ask", version: 1, sections: [{
            title: "Page", questions: [{ id: "page", type: "text", label: "Page", required: true }],
          }] } : {
            schemaVersion: 1,
            fields: [{ name: "page", type: "string", required: true }],
          },
        },
        turnId,
      ],
    );
    session = { id: owner, role: "member" };
    const { POST } =
      await import("@/app/api/librarian/cards/[cardId]/answer/route");
    const admission = vi
      .spyOn(librarianAdmission, "admitNextLibrarianTurn")
      .mockRejectedValue(
        new MaisterError("EXECUTOR_UNAVAILABLE", "Host offline"),
      );
    const maxBytes = tagged ? 32768 : 65536;
    const data = JSON.stringify({ answer });
    const atLimit = data + " ".repeat(maxBytes - Buffer.byteLength(data));
    const submit = (body = atLimit) =>
      POST(new NextRequest(`http://localhost/api/librarian/cards/${card}/answer`, {
        method: "POST", headers: { "content-type": "application/json" }, body,
      }), { params: Promise.resolve({ cardId: card }) });

    try {
      const overflow = await submit(atLimit + " ");
      expect(overflow.status).toBe(413);
      expect(await overflow.json()).toMatchObject({ details: { reason: "json_body_too_large" } });
      expect(admission).not.toHaveBeenCalled();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await submit();

        expect(response.status).toBe(202);
        expect(await response.json()).toEqual({
          questionId: card,
          state: "accepted",
        });
      }
      expect(
        (
          await database.pool.query(
            `SELECT c.question_answer, t.status, count(m.id)::int AS receipts
           FROM librarian_cards c JOIN librarian_turns t ON t.id = c.question_turn_id
           JOIN librarian_messages m ON m.card_id = c.id AND m.body = 'private_answer_queued'
           WHERE c.id = $1 GROUP BY c.id, t.id`,
            [card],
          )
        ).rows,
      ).toEqual([{ question_answer: answer, status: "queued", receipts: 1 }]);
    } finally {
      admission.mockRestore();
    }
  },
);

it("B1 scopes earlier actions by owner and generation and preserves tied timestamp order", async () => {
  const owner = await seedActiveUser(db);

  session = { id: owner, role: "member" };
  const conversation = await routes.conversation.GET(
    json("/api/librarian/conversation", "GET"),
  );
  const initial = await conversation.json();
  const [older, newer] = ["history-a", "history-b"];

  await database.pool.query(
    `INSERT INTO librarian_operations (id,conversation_id,segment_id,idempotency_key,kind,request_digest,target,status,result,created_at)
      VALUES ($1,$3,$4,$1,'relation_add',$1,'{}','unknown','{"body":{"secret":"private history"}}','2026-01-01T01:00:00.123456Z'),
             ($2,$3,$4,$2,'task_create',$2,'{}','succeeded',NULL,'2026-01-01T01:00:00.123456Z')`,
    [older, newer, initial.conversation.id, initial.segment.id],
  );
  const path = "/api/librarian/history/actions";
  const request = (query: string) => json(`${path}${query}`, "GET");

  const work = await routes.conversation.GET(
    json("/api/librarian/conversation?view=work", "GET"),
  );
  const workBody = await work.json();

  expect(workBody).toMatchObject({
    conversation: { historyGeneration: 0 },
    currentWork: [],
    attention: { count: 1, items: [{ id: older, outcome: "unknown" }] },
  });
  expect(JSON.stringify(workBody)).not.toContain("private history");

  const { GET } = await import("@/app/api/librarian/history/actions/route");
  const first = await GET(request("?limit=1"));
  const firstPage = await first.json();

  expect(first.headers.get("cache-control")).toBe("no-store");
  expect(firstPage).toMatchObject({
    historyGeneration: 0,
    items: [{ id: newer }],
  });
  const cursor = "?limit=1&cursor=" + encodeURIComponent(firstPage.nextCursor);

  expect(await (await GET(request(cursor))).json()).toMatchObject({
    items: [{ id: older, targets: [{ state: "unavailable" }] }],
    nextCursor: null,
  });
  const stream = openOwnerStream(owner, 0n);

  try {
    await expectWork(stream.frames, "sync");
    await database.pool.query(
      "UPDATE librarian_operations SET status='succeeded',settled_at=now() WHERE id=$1",
      [older],
    );
    await expectWork(stream.frames, "work");
  } finally {
    await stream.close();
  }
  session = { id: bob, role: "member" };
  expect((await GET(request(cursor))).status).toBe(404);
  session = { id: owner, role: "member" };
  await database.pool.query(
    "UPDATE librarian_conversations SET history_generation=1 WHERE user_id=$1",
    [owner],
  );
  expect((await GET(request(cursor))).status).toBe(409);
  expect((await GET(request("?limit=1&limit=2"))).status).toBe(422);
});

it("B1 counts unresolved work past the page cap and removes revoked target identities", async () => {
  const owner = await seedActiveUser(db);
  const project = await seedProjectRow(db);
  const taskId = randomUUID();

  session = { id: owner, role: "member" };
  await addProjectMember(db, {
    userId: owner,
    projectId: project.id,
    role: "member",
  });
  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,1,'Private target','Private task prompt')",
    [taskId, project.id],
  );
  const conversation = await routes.conversation.GET(
    json("/api/librarian/conversation", "GET"),
  );
  const initial = await conversation.json();

  await database.pool.query(
    `INSERT INTO librarian_operations (id,conversation_id,segment_id,idempotency_key,kind,request_digest,target,status,created_at)
     SELECT $1 || ':attention:' || n, $1,$2,n::text,'task_create',n::text,jsonb_build_object('taskId',$3::text),'unknown',now() + n * interval '1 second'
     FROM generate_series(1, 31) n`,
    [initial.conversation.id, initial.segment.id, taskId],
  );
  const work = await routes.conversation.GET(
    json("/api/librarian/conversation?view=work", "GET"),
  );
  const { attention } = await work.json();

  expect(attention.count).toBe(31);
  expect(attention.items).toHaveLength(20);
  expect(attention.items[0]).toMatchObject({
    outcome: "unknown",
    targets: [{ title: "Private target", state: "visible" }],
  });
  const path = "/api/librarian/history/actions?collection=attention&limit=20";
  const { GET } = await import("@/app/api/librarian/history/actions/route");
  const first = await (await GET(json(path, "GET"))).json();
  const stream = openOwnerStream(owner, 0n);

  try {
    await expectWork(stream.frames, "sync");
    await removeProjectMember(db, { userId: owner, projectId: project.id });
    await expectWork(stream.frames, "access");
  } finally {
    await stream.close();
  }
  const second = await (
    await GET(
      json(`${path}&cursor=${encodeURIComponent(first.nextCursor)}`, "GET"),
    )
  ).json();

  expect(second.items).toHaveLength(11);
  expect(second.items[0]).toMatchObject({
    outcome: "unknown",
    targets: [{ state: "unavailable" }],
  });
  expect(JSON.stringify(second)).not.toContain(taskId);
  expect(JSON.stringify(second)).not.toContain(project.slug);
  expect(JSON.stringify(second)).not.toContain("Private target");
});

it("B1 invalidates stale confirmations independently of the transcript cursor", async () => {
  const owner = await seedActiveUser(db);

  session = { id: owner, role: "member" };
  const conversation = await routes.conversation.GET(
    json("/api/librarian/conversation", "GET"),
  );
  const initial = await conversation.json();
  const cardId = randomUUID();
  const memory = {
    kind: "preference",
    scope: "general",
    content: "Keep replies brief",
  } as const;
  const proposal = { action: "memory_suggest", memory } as const;
  const remembered = await rememberPersonalMemory(owner, memory, database.db);
  const { revision } = await cardTarget(proposal, owner, database.db);
  const project = await seedProjectRow(db);

  await addProjectMember(db, {
    userId: owner,
    projectId: project.id,
    role: "member",
  });
  const runId = await seedRun(db, {
    projectId: project.id,
    runKind: "flow",
    status: "NeedsInput",
  });
  const hitlRequestId = randomUUID();

  await database.pool.query(
    "INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt) VALUES($1,$2,'review','human','Continue?')",
    [hitlRequestId, runId],
  );
  const hitl = await proposeLibrarianCard(
    {
      conversationId: initial.conversation.id,
      segmentId: initial.segment.id,
      ownerUserId: owner,
      proposal: {
        action: "hitl_respond",
        runId,
        hitlRequestId,
        response: { answer: "yes" },
      },
      recordCreated: async () => {},
    },
    database.db,
  );

  await database.pool.query(
    `INSERT INTO librarian_cards(id,conversation_id,segment_id,kind,status,target,payload,payload_digest,requires_owner,expires_at,target_revision)
     VALUES($1,$2,$3,'memory_suggestion','pending','{}',$4,'fixture',true,now() + interval '1 hour',$5)`,
    [cardId, initial.conversation.id, initial.segment.id, proposal, revision],
  );
  const { GET } = await import("@/app/api/librarian/history/actions/route");
  const response = await GET(
    json("/api/librarian/history/actions?collection=attention", "GET"),
  );
  const result = await response.json();
  const spec = parse(await readFile("../docs/api/web.openapi.yaml", "utf8"));
  const ajv = new Ajv({ strict: false, validateFormats: false });

  ajv.addSchema(spec, "maister-openapi");
  const validate = ajv.compile({
    $ref: "maister-openapi#/components/schemas/LibrarianActionHistoryPage",
  });

  expect(response.status).toBe(200);
  expect(
    result.items.find((item: { id: string }) => item.id === cardId),
  ).toMatchObject({
    id: cardId,
    confirmation: { action: "memory_suggest", available: true },
  });
  expect(
    result.items.find((item: { id: string }) => item.id === hitl.cardId),
  ).toMatchObject({
    confirmation: { action: "hitl_respond", available: true },
  });
  expect(validate(result), JSON.stringify(validate.errors)).toBe(true);
  const stream = openOwnerStream(owner, 0n);

  try {
    await expectWork(stream.frames, "sync");
    await database.pool.query(
      "UPDATE hitl_requests SET prompt='New question' WHERE id=$1",
      [hitlRequestId],
    );
    await expectWork(stream.frames, "work");
    const attention = await (
      await GET(
        json("/api/librarian/history/actions?collection=attention", "GET"),
      )
    ).json();

    expect(attention.items.map((item: { id: string }) => item.id)).toEqual([
      cardId,
    ]);
    await forgetPersonalMemory(owner, remembered, database.db);
    await expectWork(stream.frames, "work");
  } finally {
    await stream.close();
  }
  expect(
    await (
      await GET(
        json("/api/librarian/history/actions?collection=attention", "GET"),
      )
    ).json(),
  ).toMatchObject({ items: [] });
  expect(
    await (
      await routes.conversation.GET(
        json("/api/librarian/conversation?view=work", "GET"),
      )
    ).json(),
  ).toMatchObject({ attention: { count: 0 }, indicator: { state: "none" } });
  expect(
    await (
      await routes.conversation.GET(json("/api/librarian/conversation", "GET"))
    ).json(),
  ).toMatchObject({ pendingCards: [] });
  const history = await (
    await GET(json("/api/librarian/history/actions", "GET"))
  ).json();

  expect(history.items.map((item: { id: string }) => item.id)).toEqual(
    expect.arrayContaining([cardId, hitl.cardId]),
  );
  expect(
    history.items.every(
      (item: { confirmation?: unknown }) => item.confirmation === undefined,
    ),
  ).toBe(true);
});

describe("IT-LAU-01: the owner comes from the session, never the request", () => {
  it("refuses a userId in the message body", async () => {
    session = { id: alice, role: "member" };
    const res = await routes.messages.POST(
      json("/api/librarian/messages", "POST", {
        clientMessageId: randomUUID(),
        body: "hi",
        userId: bob,
      }),
    );

    expect(res.status).toBe(422);
  });

  it("ignores a userId in the query and answers with the caller's own conversation", async () => {
    session = { id: bob, role: "member" };
    await sendAs(bob, "bob's secret question");
    session = { id: alice, role: "member" };
    const res = await routes.messages.GET(
      json(`/api/librarian/messages?userId=${bob}`, "GET"),
    );
    const page = (await res.json()) as { messages: { body: string }[] };

    expect(res.status).toBe(200);
    expect(JSON.stringify(page)).not.toContain("bob's secret question");
  });

  it("stores a posted message for the session user and answers 202, a repeat 200", async () => {
    session = { id: alice, role: "member" };
    const clientMessageId = randomUUID();
    const first = await routes.messages.POST(
      json("/api/librarian/messages", "POST", { clientMessageId, body: "hi" }),
    );
    const again = await routes.messages.POST(
      json("/api/librarian/messages", "POST", { clientMessageId, body: "hi" }),
    );

    expect(first.status).toBe(202);
    expect(again.status).toBe(200);
    expect((await first.json()).message.seq).toMatch(/^[1-9][0-9]*$/);
  });

  it("refuses a subject naming a project the owner cannot see with 404", async () => {
    session = { id: alice, role: "member" };
    const res = await routes.messages.POST(
      json("/api/librarian/messages", "POST", {
        clientMessageId: randomUUID(),
        body: "about that",
        subject: { projectSlug: "nowhere-to-be-seen" },
      }),
    );

    expect(res.status).toBe(404);
  });
});

it("AV-08 pages a reply with retained project authority and masks it after revocation", async () => {
  const ownerId = await seedActiveUser(db);
  const project = await seedProjectRow(db);

  await addProjectMember(db, {
    projectId: project.id,
    userId: ownerId,
    role: "member",
  });
  const submitted = await sendAs(ownerId, "Show the activity in my project.");
  const turnId = submitted.turn!.id;

  await database.pool.query(
    "UPDATE librarian_turns SET knowledge_access = $2 WHERE id = $1",
    [
      turnId,
      {
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [{ kind: "project_visibility", projectId: project.id }],
      },
    ],
  );
  await database.db.transaction(async (tx) => {
    const { conversation, segment } = await lockOwnerConversation(tx, ownerId);

    await appendConversationMessage(tx, {
      conversationId: conversation.id,
      segmentId: segment.id,
      authorKind: "librarian",
      turnId,
      body: "The project milestone is complete.",
    });
  });
  session = { id: ownerId, role: "member" };
  const request = () => json("/api/librarian/messages?view=work", "GET");
  const visible = await routes.messages.GET(request());

  expect(visible.status).toBe(200);
  expect(await visible.json()).toMatchObject({
    messages: expect.arrayContaining([
      expect.objectContaining({
        authorKind: "librarian",
        body: "The project milestone is complete.",
        masked: false,
      }),
    ]),
  });

  await removeProjectMember(db, { projectId: project.id, userId: ownerId });
  const hidden = await routes.messages.GET(request());

  expect(hidden.status).toBe(200);
  expect(await hidden.json()).toMatchObject({
    messages: expect.arrayContaining([
      expect.objectContaining({
        authorKind: "librarian",
        body: null,
        masked: true,
      }),
    ]),
  });
});

describe("IT-LAU-09 IT-EDGE-LAU-02: a global admin reaches only their own conversation", () => {
  it("returns the admin's own conversation and hides every other user's message", async () => {
    const bobMessage = await sendAs(bob, "private to bob");

    session = { id: admin, role: "admin" };
    const view = await routes.conversation.GET();
    const body = (await view.json()) as { conversation: { id: string } };
    const [bobConversation] = (
      (await db.execute(sql`
        SELECT id FROM librarian_conversations WHERE user_id = ${bob}
      `)) as unknown as { rows: { id: string }[] }
    ).rows;

    expect(view.status).toBe(200);
    expect(body.conversation.id).not.toBe(bobConversation.id);
    const list = await routes.messages.GET(
      json("/api/librarian/messages", "GET"),
    );

    expect(JSON.stringify(await list.json())).not.toContain("private to bob");
    const withdraw = await routes.message.DELETE(
      json(`/api/librarian/messages/${bobMessage.message.id}`, "DELETE"),
      { params: Promise.resolve({ messageId: bobMessage.message.id }) },
    );

    expect(withdraw.status).toBe(404);
  });
});

describe("IT-LCV-12: the stream replays by seq and carries no foreign frame", () => {
  it("reports saved runner, readiness and same-id config changes without a message cursor", async () => {
    const owner = await seedActiveUser(db);
    const original = await seedLibrarianPlatform(db);
    const next = await seedLibrarianPlatform(db, { ready: false });

    await updateLibrarianSettings(
      { enabled: true, runnerId: original.runnerId },
      admin,
      db,
    );
    const stream = openOwnerStream(owner, 7n);
    const settingsFrame = 'data: {"type":"librarian.settings"}\n\n';

    try {
      expect((await stream.frames.next()).value).toBe(settingsFrame);
      await expectWork(stream.frames, "sync");
      await updateLibrarianSettings(
        { enabled: true, runnerId: next.runnerId },
        admin,
        db,
      );
      expect((await stream.frames.next()).value).toBe(settingsFrame);
      await db.execute(
        sql`UPDATE platform_acp_runners SET readiness_status = 'Ready' WHERE id = ${next.runnerId}`,
      );
      expect((await stream.frames.next()).value).toBe(settingsFrame);
      await db.execute(
        sql`UPDATE platform_acp_runners SET model = 'claude-opus-4-6', env = '{"TEST_SECRET_REF":"env:PRIVATE"}'::jsonb WHERE id = ${next.runnerId}`,
      );
      expect((await stream.frames.next()).value).toBe(settingsFrame);
    } finally {
      await stream.close();
    }
    const reconnect = openOwnerStream(owner, 7n);

    try {
      expect((await reconnect.frames.next()).value).toBe(settingsFrame);
    } finally {
      await reconnect.close();
    }
  });

  it("shares one listener across two idle owners and runs no SQL through six heartbeats", async () => {
    const owner = await seedActiveUser(db);
    const other = await seedActiveUser(db);
    const unrelated = await seedActiveUser(db);
    const project = await seedProjectRow(db);
    const unselected = await seedLibrarianPlatform(db, { ready: false });

    await seedLibrarianPlatform(db);

    await Promise.all([
      getOrCreateConversation(owner, db),
      getOrCreateConversation(other, db),
    ]);
    const queries: string[] = [];
    const measured = drizzle(database.pool, {
      schema,
      logger: {
        logQuery: (query) => {
          queries.push(query);
        },
      },
    });
    const options = {
      db: measured,
      timings: { heartbeatMs: 40, quietCloseMs: 30_000 },
    };
    const first = openOwnerStream(owner, null, options);
    const second = openOwnerStream(other, null, options);
    const listeners = async () =>
      (
        await database.pool.query<{ pid: number; query_start: Date }>(
          "SELECT pid, query_start FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'maister-librarian-stream'",
        )
      ).rows;
    const heartbeat = 'data: {"type":"librarian.heartbeat"}\n\n';

    try {
      await Promise.all([
        expectWork(first.frames, "sync"),
        expectWork(second.frames, "sync"),
      ]);
      const idleListener = await listeners();

      expect(idleListener).toHaveLength(1);
      expect(queries.length).toBeGreaterThan(0);
      queries.length = 0;
      for (let i = 0; i < 3; i++) {
        const ticks = await Promise.all([
          first.frames.next(),
          second.frames.next(),
        ]);

        expect(ticks.map((tick) => tick.value)).toEqual([heartbeat, heartbeat]);
      }
      expect(await listeners()).toEqual(idleListener);
      expect(queries).toEqual([]);
      await addProjectMember(db, {
        userId: unrelated,
        projectId: project.id,
        role: "member",
      });
      await db.execute(
        sql`UPDATE platform_acp_runners SET readiness_status = 'Ready' WHERE id = ${unselected.runnerId}`,
      );
      const rollback = new Error("intentional stream fixture rollback");

      await expect(
        db.transaction(async (tx) => {
          await tx.execute(
            sql`UPDATE users SET account_status = 'disabled' WHERE id = ${other}`,
          );
          throw rollback;
        }),
      ).rejects.toBe(rollback);
      // Routing unrelated committed writes may query the shared listener, but neither owner re-reads.
      expect((await first.frames.next()).value).toBe(heartbeat);
      expect((await second.frames.next()).value).toBe(heartbeat);
      expect(queries).toEqual([]);
      await db.execute(
        sql`UPDATE users SET account_status = 'disabled' WHERE id = ${other}`,
      );
      for await (const remaining of second.frames)
        expect(remaining).toBe(heartbeat);
      expect(second.signal.aborted).toBe(false);
      expect(await listeners()).toHaveLength(1);
      first.abort();
      // The first iterator is still parked at its last yield; no further pull or return.
      await vi.waitFor(async () => expect(await listeners()).toHaveLength(0));
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
    expect(getEventListeners(first.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(second.signal, "abort")).toHaveLength(0);
  });

  it("refreshes a pending confirmation when its deadline passes without another write", async () => {
    const owner = await seedActiveUser(db);
    const turnId = await seedLibrarianTurn(db, owner);
    const { conversation, segment } = await getOrCreateConversation(owner, db);
    const proposal = {
      action: "memory_suggest",
      memory: {
        kind: "preference",
        scope: "general",
        content: "Short replies",
      },
    } as const;
    const card = await proposeLibrarianCard(
      {
        conversationId: conversation.id,
        segmentId: segment.id,
        ownerUserId: owner,
        proposal,
        turnId,
        recordCreated: async () => {},
      },
      database.db,
    );

    await endLibrarianTurn(db, turnId, "completed");
    const stream = openOwnerStream(owner);

    try {
      const first = await throughFrame(stream.frames, "librarian.work");

      expect(first.join("")).toContain('"state":"action_required"');
      // Start the clock only after the initial snapshot, even on a loaded test host.
      await database.pool.query(
        "UPDATE librarian_cards SET expires_at = clock_timestamp() + interval '2 seconds' WHERE id = $1",
        [card.cardId],
      );
      await expectWork(stream.frames, "work");
      const expired = await throughFrame(stream.frames, "librarian.work");

      expect(expired.join("")).toContain('"type":"librarian.indicator"');
      expect(expired.join("")).not.toContain('"state":"action_required"');
      expect(expired.at(-1)).toBe(workFrame("work"));
    } finally {
      await stream.close();
    }
  });

  it("rechecks a pending card when the target write precedes the card and commits after the snapshot", async () => {
    const owner = await seedActiveUser(db);
    const project = await seedProjectRow(db);

    await addProjectMember(db, {
      userId: owner,
      projectId: project.id,
      role: "owner",
    });
    const { runId } = await seedScratchRun(db, {
      projectId: project.id,
      status: "Running",
      createdByUserId: owner,
      dialogStatus: "Running",
    });
    const { conversation, segment } = await getOrCreateConversation(owner, db);
    const stream = openOwnerStream(owner, null, {
      timings: { pendingRecheckMs: 50 },
    });

    try {
      await expectWork(stream.frames, "sync");
      await db.transaction(async (writer) => {
        // The target trigger has fired before there is a card to notify.
        await writer.execute(
          sql`UPDATE runs SET status = 'Failed' WHERE id = ${runId}`,
        );
        await proposeLibrarianCard(
          {
            conversationId: conversation.id,
            segmentId: segment.id,
            ownerUserId: owner,
            proposal: { action: "run_discard", runId },
            recordCreated: async () => {},
          },
          database.db,
        );
        const first = await throughFrame(stream.frames, "librarian.work");

        expect(first.join("")).toContain('"state":"action_required"');
        expect(first.at(-1)).toBe(workFrame("work"));
      });
      // The target now has a different revision, with no further committed writes.
      const stale = await throughFrame(stream.frames, "librarian.work");

      expect(stale.join("")).toContain('"state":"none"');
      expect(stale.at(-1)).toBe(workFrame("work"));
    } finally {
      await stream.close();
    }
  });

  it("notifies a newly admitted member when an older project archive transaction commits", async () => {
    const owner = await seedActiveUser(db);
    const project = await seedProjectRow(db);
    const stream = openOwnerStream(owner);

    try {
      await expectWork(stream.frames, "sync");
      await db.transaction(async (writer) => {
        await writer.execute(
          sql`UPDATE projects SET archived_at = now() WHERE id = ${project.id}`,
        );
        await addProjectMember(db, {
          projectId: project.id,
          userId: owner,
          role: "member",
        });
        await expectWork(stream.frames, "access");
      });
      await expectWork(stream.frames, "access");
    } finally {
      await stream.close();
    }
  });

  it("reconnects after a lost listener and drains more than one committed replay page in order", async () => {
    const owner = await seedActiveUser(db);
    const { conversation, segment } = await getOrCreateConversation(owner, db);
    const initial = openOwnerStream(owner);

    try {
      await expectWork(initial.frames, "sync");
      const stopped = await database.pool.query<{ stopped: boolean }>(
        "SELECT pg_terminate_backend(pid) AS stopped FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'maister-librarian-stream'",
      );

      expect(stopped.rows).toEqual([{ stopped: true }]);
      expect((await initial.frames.next()).done).toBe(true);
      expect(initial.signal.aborted).toBe(false);
    } finally {
      await initial.close();
    }

    await db.transaction(async (tx) => {
      await tx.execute(sql`
        INSERT INTO librarian_messages (id, conversation_id, segment_id, seq, author_kind, body, delivery_state)
        SELECT gen_random_uuid()::text, ${conversation.id}, ${segment.id}, n, 'librarian', 'replay', 'processed'
        FROM generate_series(1, 205) n
      `);
      await tx.execute(
        sql`UPDATE librarian_conversations SET last_seq = 205 WHERE id = ${conversation.id}`,
      );
    });
    const reconnect = openOwnerStream(owner, 1n);
    let delivered = 1;

    try {
      for await (const frame of reconnect.frames) {
        const id = /^id: (\d+)$/m.exec(frame)?.[1];

        if (frame.includes('"type":"librarian.message"')) {
          expect(Number(id)).toBe(++delivered);
          if (delivered === 205) break;
        } else if (id !== undefined) {
          // A browser reconnecting after a state frame must never skip an unread message.
          expect(Number(id)).toBeLessThanOrEqual(delivered);
        }
      }
      expect(delivered).toBe(205);
    } finally {
      await reconnect.close();
    }
  });

  it("replays the messages after the cursor, then the state frames", async () => {
    const owner = await seedActiveUser(db);
    const other = await seedActiveUser(db);

    await sendAs(owner, "one");
    await sendAs(other, "other user's line");
    await sendAs(owner, "two");
    const stream = openOwnerStream(owner, 1n);
    let frames: string[];

    try {
      frames = await throughFrame(stream.frames, "librarian.work");
    } finally {
      await stream.close();
    }
    const parsed = frames.map((frame) => ({
      id: /^id: (.+)$/m.exec(frame)?.[1] ?? null,
      data: JSON.parse(/^data: (.+)$/m.exec(frame)![1]) as {
        type: string;
        seq?: string;
      },
    }));

    expect(parsed[0]).toMatchObject({
      id: "2",
      data: { type: "librarian.message", seq: "2" },
    });
    expect(parsed.map((f) => f.data.type)).toEqual([
      "librarian.message",
      "librarian.turn",
      "librarian.indicator",
      "librarian.settings",
      "librarian.work",
    ]);
    expect(parsed.at(-1)).toEqual({
      id: null,
      data: { type: "librarian.work", reason: "sync" },
    });
    expect(JSON.stringify(parsed)).not.toContain("other user");
  });

  it("the conversation's run stream admits the owner and refuses another member", async () => {
    const owner = await seedActiveUser(db);
    const other = await seedActiveUser(db);

    await sendAs(owner, "stream me");
    const [run] = (
      (await db.execute(sql`
        SELECT run_id FROM librarian_conversations WHERE user_id = ${owner}
      `)) as unknown as { rows: { run_id: string }[] }
    ).rows;
    const open = async (userId: string) => {
      session = { id: userId, role: "member" };
      const res = await routes.runStream.GET(
        json(`/api/runs/${run.run_id}/stream`, "GET"),
        { params: Promise.resolve({ runId: run.run_id }) },
      );

      await res.body?.cancel().catch(() => undefined);

      return res.status;
    };

    expect(await open(owner)).toBe(200);
    expect(await open(other)).toBe(403);
  });
});
