// IT-ATN-11 / IT-EDGE-ATN-04 (ADR-171) — `GET /api/attention/stream`.
//
// The wire shape is asserted against the declared contract
// (`docs/api/async/attention-stream.asyncapi.yaml`), which closes its spine with
// `additionalProperties: false` — a route that emits a field the contract does
// not declare is broken even when every consumer happens to cope.
//
// Four properties, and three of them are negatives: no frame may name a project
// outside the reader's visibility (D6), a reconnect must not redeliver what it
// already had (EDGE-ATN-04), an aborted request must close the loop, and the
// stream must not write a single row of run state (D2).
//
// Every negative is asserted BESIDE a positive control. A stream that emitted
// nothing at all would satisfy "no foreign project appeared" while being
// completely broken.

import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";
import { Session } from "node:inspector/promises";
import { setTimeout as delay } from "node:timers/promises";

import { eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { Client, Pool } from "pg";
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

import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { operationalContractFixture } from "@/test-support/operational-agent";
import { MaisterError } from "@/lib/errors";
import { platformAcpRunners, runSessions, runs } from "@/lib/db/schema";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { createHitlRequest } from "@/lib/runs/hitl-create";
import { recordTaskTargetActivity } from "@/lib/social/activity";
import { taskExecutionTargetFromColumns } from "@/lib/tasks/execution-target-schema";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { seedScratchRun } from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;
let GET: typeof import("@/app/api/attention/stream/route").GET;

const fx = {
  member: randomUUID(),
  other: randomUUID(),
  project: randomUUID(),
  foreignProject: randomUUID(),
  flow: randomUUID(),
  foreignFlow: randomUUID(),
  task: randomUUID(),
  foreignTask: randomUUID(),
  run: randomUUID(),
};

let session: { id: string; role: "member" | "admin" } | null = {
  id: fx.member,
  role: "member",
};

vi.mock("@/lib/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/client")>()),
  getDb: () => db,
  createDbNotificationClient: (applicationName: string) =>
    new Client({
      connectionString: testDatabase.databaseUrl,
      application_name: applicationName,
    }),
}));
vi.mock("@/lib/authz", async (importActual) => ({
  // Everything else stays REAL — notably `projectRolesForActions`, which the
  // visible-projects reader derives the decision-queue role floor from. A
  // hand-written stub here would be a second copy of the rank map, which is
  // exactly the drift the derivation exists to prevent.
  ...(await importActual<typeof import("@/lib/authz")>()),
  requireActiveSession: vi.fn(async () => {
    if (!session) throw new MaisterError("UNAUTHENTICATED", "no session");

    return session;
  }),
  // The route re-reads authority on every refresh. The row can change while
  // the socket is open — so a mock returning the connect-time session would
  // assert nothing. This mirrors the real helper: role from the row, refusal
  // when the account is not active.
  requireActiveUserById: vi.fn(async (userId: string) => {
    const rows = await pool.query(
      `select id, role, account_status from users where id = $1`,
      [userId],
    );
    const row = rows.rows[0] as
      | { id: string; role: "member" | "admin"; account_status: string }
      | undefined;

    if (!row) throw new MaisterError("UNAUTHENTICATED", "User not found");
    if (row.account_status !== "active") {
      throw new MaisterError("ACCOUNT_INACTIVE", "account is not active");
    }

    return { id: row.id, role: row.role };
  }),
}));

interface Frame {
  id: string | null;
  event: string | null;
  data: Record<string, unknown> | null;
  comment: boolean;
}

function parseFrame(raw: string): Frame {
  if (raw.startsWith(":")) {
    return { id: null, event: null, data: null, comment: true };
  }

  const frame: Frame = { id: null, event: null, data: null, comment: false };

  for (const line of raw.split("\n")) {
    if (line.startsWith("id: ")) frame.id = line.slice(4);
    if (line.startsWith("event: ")) frame.event = line.slice(7);
    if (line.startsWith("data: ")) {
      frame.data = JSON.parse(line.slice(6)) as Record<string, unknown>;
    }
  }

  return frame;
}

/** Drains the stream for `windowMs`, then aborts it and returns every frame. */
async function collect(
  response: Response,
  controller: AbortController,
  windowMs: number,
): Promise<Frame[]> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buffer = "";
  const deadline = Date.now() + windowMs;

  const timer = setTimeout(() => controller.abort(), windowMs);

  try {
    while (Date.now() <= deadline) {
      const { done, value } = await reader.read();

      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split("\n\n");

      buffer = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim() !== "") frames.push(parseFrame(part));
      }
    }
  } catch {
    /* the abort surfaces here; the frames collected so far are the result */
  } finally {
    clearTimeout(timer);
    controller.abort();
    reader.cancel().catch(() => {});
  }

  return frames;
}

/** Ticks that actually name moved projects — the "something changed" frames. */
function movedFrames(frames: Frame[]): Frame[] {
  return frames.filter(
    (frame) =>
      frame.event === "attention.tick" &&
      ((frame.data?.projectIds as string[] | undefined)?.length ?? 0) > 0,
  );
}

function streamRequest(
  controller: AbortController,
  lastEventId?: string,
  baseline?: {
    decisions: string;
    updates: string;
    reviews?: string;
    reviewVersion?: string;
  },
): NextRequest {
  const url = new URL("http://localhost/api/attention/stream");

  if (lastEventId !== undefined)
    url.searchParams.set("lastEventId", lastEventId);
  if (baseline !== undefined) {
    url.searchParams.set("decisions", baseline.decisions);
    url.searchParams.set("updates", baseline.updates);
    if (baseline.reviews !== undefined) {
      url.searchParams.set("reviewProtocol", "1");
      url.searchParams.set("reviews", baseline.reviews);
    }
    if (baseline.reviewVersion !== undefined)
      url.searchParams.set("reviewVersion", baseline.reviewVersion);
  }

  return new NextRequest(url, { signal: controller.signal });
}

function scopedRequest(controller: AbortController): NextRequest {
  return new NextRequest(
    "http://localhost/api/attention/stream?scopeProtocol=1",
    {
      signal: controller.signal,
    },
  );
}

async function readFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Frame> {
  const { done, value } = await reader.read();

  if (done) throw new Error("Attention stream ended before the expected frame");

  return parseFrame(new TextDecoder().decode(value).trim());
}

async function addActivity(
  projectId: string,
  taskId: string,
  offsetSeconds: number,
): Promise<void> {
  await pool.query(
    `insert into task_activity (id, task_id, project_id, actor_type, actor_id, event_kind, payload, created_at)
     values ($1, $2, $3, 'user', $4, 'comment_added', '{}'::jsonb, now() + ($5 || ' seconds')::interval)`,
    [randomUUID(), taskId, projectId, fx.other, String(offsetSeconds)],
  );
}

async function runStateSnapshot(): Promise<string> {
  const runs = await pool.query(
    `select id, status, ended_at from runs order by id`,
  );
  const cursors = await pool.query(
    `select user_id, seen_through from user_activity_cursors order by user_id`,
  );

  return JSON.stringify({ runs: runs.rows, cursors: cursors.rows });
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "attention_stream_test",
  });
  pool = testDatabase.pool;
  db = testDatabase.db;

  for (const [userId, email] of [
    [fx.member, "as-member@test.local"],
    [fx.other, "as-other@test.local"],
  ] as const) {
    await pool.query(
      `insert into users (id, email, role, account_status)
       values ($1, $2, 'member', 'active')`,
      [userId, email],
    );
  }
  for (const [id, slug, key] of [
    [fx.project, "as-own", "ASO"],
    [fx.foreignProject, "as-foreign", "ASF"],
  ] as const) {
    await pool.query(
      `insert into projects (id, slug, name, repo_path, maister_yaml_path, task_key)
       values ($1, $2, $2, $3, '/tmp/m.yaml', $4)`,
      [id, slug, `/tmp/${slug}`, key],
    );
  }
  await pool.query(
    `insert into project_members (id, project_id, user_id, role)
     values ($1, $2, $3, 'member')`,
    [randomUUID(), fx.project, fx.member],
  );
  for (const [flowId, projectId] of [
    [fx.flow, fx.project],
    [fx.foreignFlow, fx.foreignProject],
  ] as const) {
    await pool.query(
      `insert into flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
       values ($1, $2, 'aif', 'github.com/x/y', 'v1.0.0', '/tmp/flows/aif', $3::jsonb, 1)`,
      [
        flowId,
        projectId,
        JSON.stringify({
          schemaVersion: 1,
          name: "aif",
          nodes: [
            {
              id: "intake",
              type: "form",
              settings: { form_schema: "form.yaml" },
              transitions: { success: "done" },
            },
          ],
        }),
      ],
    );
  }
  let number = 0;

  for (const [taskId, projectId, flowId] of [
    [fx.task, fx.project, fx.flow],
    [fx.foreignTask, fx.foreignProject, fx.foreignFlow],
  ] as const) {
    number += 1;
    await pool.query(
      `insert into tasks (id, project_id, number, title, prompt, flow_id, status, stage)
       values ($1, $2, $3, 'a task', 'p', $4, 'Backlog', 'Backlog')`,
      [taskId, projectId, number, flowId],
    );
  }
  await pool.query(
    `insert into runs (id, task_id, project_id, flow_id, status, flow_version)
     values ($1, $2, $3, $4, 'Review', 'v1.0.0')`,
    [fx.run, fx.task, fx.project, fx.flow],
  );
  const runnerId = randomUUID();
  const runnerSnapshot = testRunnerSnapshot(runnerId);

  await db.insert(platformAcpRunners).values({
    id: runnerId,
    adapter: "claude",
    capabilityAgent: "claude",
    model: runnerSnapshot.model,
    provider: { kind: "anthropic" },
    permissionPolicy: "default",
  });
  await db.insert(runSessions).values({
    id: randomUUID(),
    runId: fx.run,
    sessionName: "default",
    runnerId,
    capabilityAgent: "claude",
    runnerSnapshot,
  });

  ({ GET } = await import("@/app/api/attention/stream/route"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  session = { id: fx.member, role: "member" };
  await pool.query(`delete from task_activity`);
  await pool.query(`delete from user_activity_cursors`);
  await pool.query(`delete from domain_events`);
  await pool.query(`delete from node_attempts`);
});

describe("IT-ATN-11 the stream is user-scoped", () => {
  it("opens with a snapshot tick carrying both counters and no changed region", async () => {
    const controller = new AbortController();
    const response = await GET(streamRequest(controller));

    expect(response.headers.get("content-type")).toBe("text/event-stream");

    const frames = await collect(response, controller, 1500);
    const snapshot = frames.find((frame) => frame.event === "attention.tick");

    expect(snapshot).toBeDefined();
    expect(Object.keys(snapshot?.data ?? {}).sort()).toEqual([
      "changed",
      "decisions",
      "id",
      "occurredAt",
      "projectIds",
      "reviewVersion",
      "reviews",
      "type",
      "updates",
    ]);
    expect(snapshot?.data?.type).toBe("attention.tick");
    expect(typeof snapshot?.data?.decisions).toBe("number");
    expect(typeof snapshot?.data?.updates).toBe("number");
    expect(snapshot?.data?.changed).toEqual([]);
    expect(snapshot?.data?.projectIds).toEqual([]);
    // The frame id is the replay cursor, and it is a decimal STRING on the wire.
    expect(snapshot?.data?.id).toMatch(/^(?:0|[1-9][0-9]{0,18})$/);
    expect(snapshot?.id).toBe(snapshot?.data?.id);
  }, 30_000);

  // The positive control matters more than the negative here: a stream that
  // emitted no change frames at all would "pass" the foreign-project assertion.
  it("names a visible project that moved and never an invisible one", async () => {
    const controller = new AbortController();
    const response = await GET(streamRequest(controller));

    await addActivity(fx.project, fx.task, 5);
    await addActivity(fx.foreignProject, fx.foreignTask, 5);

    const frames = await collect(response, controller, 7000);
    const changes = movedFrames(frames);

    expect(changes.length).toBeGreaterThan(0);
    expect(changes[0].data?.changed).toContain("activity");
    expect(changes.every((frame) => frame.data?.scope === undefined)).toBe(
      true,
    );
    const named = new Set(
      changes.flatMap((frame) => frame.data?.projectIds as string[]),
    );

    expect(named.has(fx.project)).toBe(true);
    expect(named.has(fx.foreignProject)).toBe(false);
  }, 30_000);

  it("emits no project at all for a reader who belongs to none", async () => {
    session = { id: fx.other, role: "member" };
    const controller = new AbortController();
    const response = await GET(streamRequest(controller));

    await addActivity(fx.project, fx.task, 5);

    const frames = await collect(response, controller, 6000);

    expect(
      frames.flatMap((frame) => (frame.data?.projectIds as string[]) ?? []),
    ).toEqual([]);
  }, 30_000);

  it("refuses an unauthenticated caller before opening a stream", async () => {
    session = null;
    const controller = new AbortController();
    const response = await GET(streamRequest(controller));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });
});

describe("IT-EDGE-ATN-04 lastEventId replays the tail once", () => {
  it("replays what is newer than the id and nothing older", async () => {
    const cutoff = Date.now();

    await addActivity(fx.project, fx.task, 5);
    // Older than the cutoff: already delivered before the reconnect.
    await pool.query(
      `insert into task_activity (id, task_id, project_id, actor_type, actor_id, event_kind, payload, created_at)
       values ($1, $2, $3, 'user', $4, 'comment_added', '{}'::jsonb, now() - interval '1 hour')`,
      [randomUUID(), fx.task, fx.project, fx.other],
    );

    const controller = new AbortController();
    const response = await GET(streamRequest(controller, String(cutoff)));
    const frames = await collect(response, controller, 6000);

    // A resume sends no snapshot — the tail IS the answer.
    expect(
      frames.filter(
        (frame) =>
          frame.event === "attention.tick" &&
          (frame.data?.projectIds as string[]).length === 0,
      ),
    ).toHaveLength(0);
    const changes = movedFrames(frames);

    expect(changes.length).toBe(1);
    expect(changes[0].data?.projectIds).toEqual([fx.project]);
    expect(Number(changes[0].id)).toBeGreaterThan(cutoff);
  }, 30_000);

  it("does not redeliver a project once its tail has been sent", async () => {
    const cutoff = Date.now();

    await addActivity(fx.project, fx.task, 3);
    await addActivity(fx.project, fx.task, 4);

    const controller = new AbortController();
    const response = await GET(streamRequest(controller, String(cutoff)));
    const frames = await collect(response, controller, 8000);
    const changes = movedFrames(frames);

    // Two rows, one project, several poll cycles — exactly one change frame.
    expect(changes.length).toBe(1);
  }, 30_000);

  it("clamps an unusable id to a snapshot rather than erroring", async () => {
    for (const raw of [
      "not-a-number",
      "-7",
      "0",
      "9".repeat(18),
      "9".repeat(25),
    ]) {
      const controller = new AbortController();
      const response = await GET(streamRequest(controller, raw));

      expect(response.status).toBe(200);
      const frames = await collect(response, controller, 1200);
      const snapshot = frames.find((frame) => frame.event === "attention.tick");

      expect(snapshot?.data?.changed, `cursor ${raw}`).toEqual([]);
    }
  }, 60_000);
});

// ADR-171 D7: the render is the first cursor. A connect without one answers
// with the snapshot, and the client refreshes on it even when the page is
// already current; with the render's cursor and counters the stream stays
// silent until something moves. The reader has no project, so no row of
// another test can move under the cursor — only the counters are in play.
describe("IT-ATN-17 a render that is current gets no tick", () => {
  async function rendered(): Promise<{
    cursor: string;
    decisions: number;
    updates: number;
    reviews: number;
    reviewVersion: string;
  }> {
    const controller = new AbortController();
    const frames = await collect(
      await GET(streamRequest(controller)),
      controller,
      1200,
    );
    const snapshot = frames.find((frame) => frame.event === "attention.tick");

    expect(snapshot).toBeDefined();

    return {
      cursor: snapshot?.data?.id as string,
      decisions: snapshot?.data?.decisions as number,
      updates: snapshot?.data?.updates as number,
      reviews: snapshot?.data?.reviews as number,
      reviewVersion: snapshot?.data?.reviewVersion as string,
    };
  }

  function ticks(frames: Frame[]): Frame[] {
    return frames.filter((frame) => frame.event === "attention.tick");
  }

  beforeEach(() => {
    session = { id: fx.other, role: "member" };
  });

  it("stays silent for a reader whose render is current", async () => {
    const render = await rendered();
    const controller = new AbortController();
    const response = await GET(
      streamRequest(controller, render.cursor, {
        decisions: String(render.decisions),
        updates: String(render.updates),
      }),
    );

    const frames = await collect(response, controller, 1200);

    expect(ticks(frames)).toEqual([]);
    expect(frames.map((frame) => frame.event)).toEqual(["attention.heartbeat"]);
  }, 30_000);

  it("refreshes every authorized region once after losing a previously connected stream", async () => {
    const render = await rendered();
    const controller = new AbortController();
    const request = streamRequest(controller, render.cursor, {
      decisions: String(render.decisions),
      updates: String(render.updates),
      reviews: String(render.reviews),
      reviewVersion: render.reviewVersion,
    });
    const url = new URL(request.url);

    url.searchParams.set("resync", "1");
    const response = await GET(
      new NextRequest(url, { signal: controller.signal }),
    );

    expect(ticks(await collect(response, controller, 1500))).toMatchObject([
      {
        id: render.cursor,
        data: {
          changed: [
            "decisions",
            "work",
            "activity",
            "reviews",
            "conversations",
          ],
          projectIds: [],
        },
      },
    ]);
  });

  it("still ticks, naming the counter, when the render's count is stale", async () => {
    const render = await rendered();
    const controller = new AbortController();
    const response = await GET(
      streamRequest(controller, render.cursor, {
        decisions: String(render.decisions + 1),
        updates: String(render.updates),
      }),
    );
    const moved = ticks(await collect(response, controller, 3000));

    expect(moved).toHaveLength(1);
    expect(moved[0].data?.changed).toEqual(["decisions"]);
  }, 30_000);

  it("reconciles an equal-count review version once and keeps the project cursor", async () => {
    const render = await rendered();
    const controller = new AbortController();
    const response = await GET(
      streamRequest(controller, render.cursor, {
        decisions: String(render.decisions),
        updates: String(render.updates),
        reviews: String(render.reviews),
        reviewVersion: "f".repeat(64),
      }),
    );
    const changes = ticks(await collect(response, controller, 2800));

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      id: render.cursor,
      data: {
        reviews: render.reviews,
        reviewVersion: render.reviewVersion,
        changed: ["reviews"],
        projectIds: [],
        decisions: render.decisions,
      },
    });
  }, 30_000);

  it("ignores a baseline it cannot read, and ticks as a resume always did", async () => {
    const render = await rendered();

    for (const bad of ["-1", "one", "9".repeat(12)]) {
      const controller = new AbortController();
      const response = await GET(
        streamRequest(controller, render.cursor, {
          decisions: bad,
          updates: String(render.updates),
        }),
      );

      expect(
        ticks(await collect(response, controller, 3000)),
        `decisions=${bad}`,
      ).toHaveLength(1);
    }
  }, 60_000);
});

describe("IT-ATN-11 the stream is a read path", () => {
  it("closes when the request is aborted", async () => {
    const controller = new AbortController();
    const request = streamRequest(controller);
    const response = await GET(request);
    const reader = response.body!.getReader();

    await reader.read();
    controller.abort();

    // A closed stream ends rather than hanging: `done` arrives without a timer.
    let done = false;

    for (let attempt = 0; attempt < 10 && !done; attempt += 1) {
      done = (await reader.read()).done;
    }
    expect(done).toBe(true);
    expect(getEventListeners(request.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  }, 30_000);

  it("closes on disconnect after the route has returned its only Request reference", async () => {
    const controller = new AbortController();
    const response = await GET(streamRequest(controller));
    const reader = response.body!.getReader();
    const inspector = new Session();

    inspector.connect();
    try {
      await readFrame(reader);
      await inspector.post("HeapProfiler.collectGarbage");
      controller.abort();
      expect(await Promise.race([reader.read(), delay(2_000, "still open")]))
        .toMatchObject({ done: true });
    } finally {
      inspector.disconnect();
      await reader.cancel();
    }
  });

  it("removes abort listeners when the response stream is cancelled while the request signal stays live", async () => {
    const controller = new AbortController();
    const request = streamRequest(controller);
    // `new NextRequest(..., { signal })` attaches Fetch's own `abortSignalFollowers`
    // forwarding listener onto `controller.signal`; `GET` receives `request.signal`.
    const baselineControllerListeners = getEventListeners(
      controller.signal,
      "abort",
    );
    const response = await GET(request);
    const reader = response.body!.getReader();

    await reader.read();
    await reader.cancel();

    expect(controller.signal.aborted).toBe(false);
    expect(request.signal.aborted).toBe(false);
    await vi.waitFor(() => {
      expect(getEventListeners(request.signal, "abort")).toHaveLength(0);
      expect(getEventListeners(controller.signal, "abort")).toEqual(
        baselineControllerListeners,
      );
    });
  }, 30_000);

  it("writes no run state and advances no cursor", async () => {
    await pool.query(
      `insert into user_activity_cursors (user_id, seen_through)
       values ($1, now() - interval '2 hours')`,
      [fx.member],
    );
    const before = await runStateSnapshot();
    const controller = new AbortController();
    const response = await GET(streamRequest(controller));

    await addActivity(fx.project, fx.task, 5);
    await collect(response, controller, 6000);

    expect(await runStateSnapshot()).toBe(before);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// IT-ATN-15 (ADR-171 D6) — an SSE connection outlives the decision that opened
// it, so authority is re-read per poll rather than captured at connect.
//
// The loop used the role from the connect-time session. A global admin sees
// every project BY ROLE, so demoting one mid-stream left the see-everything
// bypass active for as long as they held the socket, and deactivating an
// account did not close its stream at all. Neither is bounded by the quiet cap
// while events keep arriving.
// ---------------------------------------------------------------------------
describe("IT-ATN-15 revocation reaches an already-open stream", () => {
  // These two mutate the reader's own row; put it back so neither test can
  // leak a demoted or disabled account into anything that runs after it.
  afterEach(async () => {
    await pool.query(
      `update users set role = 'member', account_status = 'active' where id = $1`,
      [fx.member],
    );
    session = { id: fx.member, role: "member" };
  });

  it("stops naming non-member projects after the admin is demoted", async () => {
    await pool.query(`update users set role = 'admin' where id = $1`, [
      fx.member,
    ]);
    session = { id: fx.member, role: "admin" };

    const controller = new AbortController();
    const response = await GET(streamRequest(controller));
    // Collection has to be RUNNING while the mutations land: frames produced
    // before a reader attaches are never observed, which would make the
    // positive control below vacuous.
    const collected = collect(response, controller, 12_000);

    await new Promise((resolve) => setTimeout(resolve, 1500));
    await addActivity(fx.foreignProject, fx.foreignTask, 5);
    await new Promise((resolve) => setTimeout(resolve, 3500));

    // Demote mid-stream. The connect-time session still says admin.
    await pool.query(`update users set role = 'member' where id = $1`, [
      fx.member,
    ]);
    const demotedAt = Date.now();

    // Move BOTH projects. The member-visible one guarantees a tick actually
    // fires after the demotion, so the negative assertion cannot pass by the
    // stream simply having gone quiet.
    await addActivity(fx.foreignProject, fx.foreignTask, 5);
    await addActivity(fx.project, fx.task, 5);

    const frames = await collected;
    const ticks = frames.filter((frame) => frame.event === "attention.tick");
    const named = ticks.flatMap(
      (frame) => (frame.data?.projectIds as string[]) ?? [],
    );

    // Positive control: the admin window really did reach the project they are
    // not a member of, so an empty result cannot pass this test by accident.
    expect(named).toContain(fx.foreignProject);

    const after = ticks.filter(
      (frame) =>
        new Date(String(frame.data?.occurredAt)).getTime() >= demotedAt,
    );
    const namedAfter = after.flatMap(
      (frame) => (frame.data?.projectIds as string[]) ?? [],
    );

    expect(namedAfter).toContain(fx.project);
    expect(namedAfter).not.toContain(fx.foreignProject);
  }, 40_000);

  it("closes the stream when the account stops being active", async () => {
    await pool.query(
      `update users set role = 'member', account_status = 'active' where id = $1`,
      [fx.member],
    );
    session = { id: fx.member, role: "member" };

    const controller = new AbortController();
    const response = await GET(streamRequest(controller));

    await new Promise((resolve) => setTimeout(resolve, 2500));
    await pool.query(
      `update users set account_status = 'disabled' where id = $1`,
      [fx.member],
    );

    const frames = await collect(response, controller, 7000);
    const closed = frames.find(
      (frame) => frame.event === "attention.stream_timeout",
    );

    expect(closed).toBeDefined();
    expect(closed?.data?.reason).toBe("access_revoked");
  }, 40_000);
});

// ---------------------------------------------------------------------------
// IT-ATN-16 — invalidation is not the same question as counting.
//
// The changed-project scan borrowed `ATTENTION_EVENT_KINDS`, which is the
// `updates` POPULATION and therefore excludes both decision-opening kinds by
// design. A top-level run entering Review or NeedsInput moved nothing the scan
// could see, and `node_attempts` was never scanned at all — so `/work` could
// show `Executing` and a frozen progress bar while the connection reported
// Live, refreshed only by unrelated activity or a reconnect.
//
// Both cases below deliberately write NOTHING to `task_activity`, `workspaces`
// or `webhook_deliveries`: the row under test is the only thing that moved.
// ---------------------------------------------------------------------------
describe("IT-ATN-16 work invalidation covers run transitions and node progress", () => {
  it("publishes a form on the next scan when its decision event preceded the NeedsInput commit", async () => {
    const hitlRequestId = randomUUID();
    const controller = new AbortController();

    try {
      await db
        .update(runs)
        .set({ status: "Running" })
        .where(eq(runs.id, fx.run));
      await db.transaction(async (tx) => {
        await createHitlRequest(tx, {
          id: hitlRequestId,
          runId: fx.run,
          stepId: "intake",
          kind: "form",
          prompt: "Course details",
          schema: {
            schemaVersion: 1,
            fields: [{ name: "topic", type: "text", label: "Topic" }],
          },
        });
      });

      const response = await GET(streamRequest(controller));
      const reader = response.body!.getReader();
      const first = await reader.read();
      const initial = parseFrame(new TextDecoder().decode(first.value).trim());

      reader.releaseLock();
      expect(initial.data?.decisions).toBe(0);

      // The runner parks after preparing pause artifacts. No new HITL/domain
      // event or webhook delivery is created by this later transaction.
      await db.transaction(async (tx) => {
        await tx
          .update(runs)
          .set({ status: "NeedsInput", currentStepId: "intake" })
          .where(eq(runs.id, fx.run));
        await emitWebhookEvent({
          db: tx,
          type: "run.needs_input",
          projectId: fx.project,
          runId: fx.run,
          data: { nodeId: "intake", reason: "form" },
        });
      });
      await emitWebhookEvent({
        db,
        type: "run.needs_input",
        projectId: fx.foreignProject,
        runId: fx.run,
        data: { nodeId: "intake", reason: "form" },
      });

      const changes = movedFrames(await collect(response, controller, 6000));

      expect(changes).toHaveLength(1);
      expect(changes[0].data?.decisions).toBe(1);
      expect(changes[0].data?.changed).toContain("decisions");
      expect(changes[0].data?.projectIds).toEqual([fx.project]);
    } finally {
      controller.abort();
      await pool.query(`delete from hitl_requests where id = $1`, [
        hitlRequestId,
      ]);
      await pool.query(
        `delete from webhook_events where type = 'run.needs_input'`,
      );
      await db
        .update(runs)
        .set({ status: "Review", currentStepId: null })
        .where(eq(runs.id, fx.run));
    }
  }, 30_000);

  async function addEvent(kind: string, projectId: string): Promise<void> {
    await pool.query(
      `insert into domain_events (kind, project_id, run_id, payload, occurred_at)
       values ($1, $2, $3, '{}'::jsonb, now() + interval '5 seconds')`,
      [kind, projectId, projectId === fx.project ? fx.run : null],
    );
  }

  for (const kind of ["run.needs_input", "run.review_opened"] as const) {
    it(`names the project a ${kind} event moved`, async () => {
      const controller = new AbortController();
      const response = await GET(streamRequest(controller));

      await addEvent(kind, fx.project);
      await addEvent(kind, fx.foreignProject);

      const changes = movedFrames(await collect(response, controller, 7000));
      const named = new Set(
        changes.flatMap((frame) => frame.data?.projectIds as string[]),
      );

      expect(changes.length).toBeGreaterThan(0);
      expect(changes[0].data?.changed).toContain("work");
      expect(named.has(fx.project)).toBe(true);
      // Scoping is unchanged by the widening.
      expect(named.has(fx.foreignProject)).toBe(false);
    }, 30_000);
  }

  it("names the project whose in-flight run advanced a node", async () => {
    const controller = new AbortController();
    const response = await GET(streamRequest(controller));

    // `fx.run` is `Review` — in `ACTIVE_RUN_STATUSES`, so its progress is still
    // rendered on `/work` and still worth invalidating for.
    await pool.query(
      `insert into node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
       values ($1, $2, 'implement', 'ai_coding', 1, 'Running', now() + interval '5 seconds')`,
      [randomUUID(), fx.run],
    );

    const changes = movedFrames(await collect(response, controller, 7000));

    expect(changes.length).toBeGreaterThan(0);
    expect(changes[0].data?.changed).toContain("work");
    expect(
      new Set(changes.flatMap((frame) => frame.data?.projectIds as string[])),
    ).toContain(fx.project);
  }, 30_000);
});

it("IT-EDGE-OPL-08 equal-count operational reason replacement invalidates decisions", async () => {
  const runId = randomUUID();
  const terminal = {
    version: 1,
    status: "Abandoned",
    cause: "operational_cancelled",
    effectiveOutcome: "cancelled",
    successful: false,
    validation: "unchecked",
    integrity: "unchecked",
    baselineGeneration: null,
    resultRevision: null,
    reasonCodes: [],
    evidenceIds: [],
  };
  const cleanup = {
    version: 1,
    resourceKind: "plain_directory",
    workspace: "none",
    state: "exhausted",
    revision: 6,
    armedAt: new Date().toISOString(),
    attempts: 5,
    dueAt: null,
    errorCode: "first_failure",
    evidenceIds: [],
    removedAt: null,
    releasedAt: null,
    lease: null,
    rearmReceipt: null,
  };

  await pool.query(
    `INSERT INTO runs (id,project_id,run_kind,agent_kind,agent_workspace,status,flow_version,result_contract,operational_terminal,operational_cleanup,ended_at) VALUES ($1,$2,'agent','operational','none','Abandoned','agent',$3::jsonb,$4::jsonb,$5::jsonb,now())`,
    [
      runId,
      fx.project,
      JSON.stringify(operationalContractFixture("none")),
      JSON.stringify(terminal),
      JSON.stringify(cleanup),
    ],
  );
  const controller = new AbortController();

  try {
    const response = await GET(streamRequest(controller));
    const reader = response.body!.getReader();
    const first = await reader.read();
    const initial = parseFrame(new TextDecoder().decode(first.value).trim());

    reader.releaseLock();
    await db.transaction(async (tx) => {
      await tx
        .update(runs)
        .set({
          operationalCleanup: {
            ...cleanup,
            state: "exhausted",
            resourceKind: "plain_directory",
            workspace: "none",
            version: 1,
            revision: 7,
            errorCode: "replacement_failure",
          },
        })
        .where(eq(runs.id, runId));
      await emitDomainEvent({
        db: tx,
        kind: "run.operational_cleanup_changed",
        projectId: fx.project,
        runId,
        payload: { runId, revision: 7, state: "exhausted" },
      });
    });
    const changes = movedFrames(await collect(response, controller, 6000));

    expect(
      changes.some(
        (frame) =>
          frame.data?.decisions === initial.data?.decisions &&
          (frame.data?.changed as string[]).includes("decisions"),
      ),
    ).toBe(true);
  } finally {
    controller.abort();
    await pool.query("DELETE FROM runs WHERE id=$1", [runId]);
  }
}, 30_000);

it("IT-UX-09 agent episode content refreshes the existing group without changing its count or ID", async () => {
  const episodeId = randomUUID();

  await pool.query(
    "INSERT INTO agent_incident_episodes(id,project_id,source_agent_id,scope_key,scope_kind,fingerprint,reason_code) VALUES ($1,$2,'core:scan','unknown','unknown',$3,'runner_unavailable')",
    [episodeId, fx.project, "a".repeat(64)],
  );
  await pool.query(
    "INSERT INTO agent_incident_occurrences(episode_id,source_fact_key,fingerprint,channel,observed_at) VALUES ($1,$2,$3,'admission_refusal',now())",
    [episodeId, `attempt:${episodeId}`, "a".repeat(64)],
  );
  const controller = new AbortController();

  try {
    const response = await GET(streamRequest(controller));
    const reader = response.body!.getReader();
    const first = await reader.read();
    const initial = parseFrame(new TextDecoder().decode(first.value).trim());

    reader.releaseLock();
    await db.transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE agent_incident_episodes SET content_revision=content_revision+1,last_at=clock_timestamp() WHERE id=${episodeId}`,
      );
      await emitDomainEvent({
        db: tx,
        kind: "agent.incident_changed",
        projectId: fx.project,
        payload: { projectId: fx.project, agentId: "core:scan", revision: 2 },
      });
    });
    const changes = movedFrames(await collect(response, controller, 6000));

    expect(
      changes.some(
        (frame) =>
          frame.data?.decisions === initial.data?.decisions &&
          (frame.data?.changed as string[]).includes("decisions"),
      ),
    ).toBe(true);
  } finally {
    controller.abort();
    await pool.query("DELETE FROM agent_incident_episodes WHERE id=$1", [
      episodeId,
    ]);
  }
}, 30_000);

describe("attention updates without a database write at the 24-hour boundary", () => {
  it.each([
    { cursor: "rolling", expectedChanges: 1 },
    { cursor: "saved", expectedChanges: 0 },
  ])(
    "honors the $cursor cutoff on an open connection",
    async ({ cursor, expectedChanges }) => {
      const controller = new AbortController();

      // Freeze only the application's Date. PostgreSQL I/O and wake timers use real time.
      vi.useFakeTimers({ toFake: ["Date"] });
      const start = Date.now();

      vi.setSystemTime(start);
      try {
        const activityTime = new Date(start - 86_400_000 + 500);

        await pool.query(
          `INSERT INTO task_activity (id,task_id,project_id,actor_type,actor_id,event_kind,payload,created_at)
         VALUES ($1,$2,$3,'user',$4,'comment_added','{}',$5)`,
          [randomUUID(), fx.task, fx.project, fx.other, activityTime],
        );
        if (cursor === "saved") {
          await pool.query(
            "INSERT INTO user_activity_cursors(user_id,seen_through) VALUES ($1,$2)",
            [fx.member, new Date(activityTime.getTime() - 1000)],
          );
        }
        const response = await GET(scopedRequest(controller));
        const reader = response.body!.getReader();
        const first = await reader.read();
        const initial = parseFrame(
          new TextDecoder().decode(first.value).trim(),
        );

        reader.releaseLock();
        expect(initial.data?.updates).toBe(1);

        vi.setSystemTime(start + 501);
        const changes = (await collect(response, controller, 1700)).filter(
          (frame) => frame.event === "attention.tick",
        );

        expect(changes).toHaveLength(expectedChanges);
        if (cursor === "rolling") {
          expect(changes[0].data).not.toHaveProperty("scope");
          expect(changes[0]).toMatchObject({
            id: initial.id,
            data: { updates: 0, changed: ["activity"], projectIds: [] },
          });
        }
      } finally {
        controller.abort();
        vi.useRealTimers();
      }
    },
  );
});

it("delivers committed activity older than the stream cursor and ignores a rolled-back project hint", async () => {
  const controller = new AbortController();
  const membership = randomUUID();

  await pool.query(
    "INSERT INTO project_members (id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [membership, fx.foreignProject, fx.member],
  );
  try {
    const response = await GET(scopedRequest(controller));
    const reader = response.body!.getReader();

    try {
      const initial = parseFrame(
        new TextDecoder().decode((await reader.read()).value).trim(),
      );
      const client = await pool.connect();

      try {
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO task_activity (id,task_id,project_id,actor_type,actor_id,event_kind,payload,created_at)
           VALUES ($1,$2,$3,'user',$4,'comment_added','{}',now()-interval '1 hour')`,
          [randomUUID(), fx.foreignTask, fx.foreignProject, fx.other],
        );
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      await addActivity(fx.project, fx.task, -3600);
      const next = parseFrame(
        new TextDecoder().decode((await reader.read()).value).trim(),
      );

      expect(next).toMatchObject({
        event: "attention.tick",
        id: initial.id,
        data: { updates: 1, projectIds: [fx.project], scope: "projects" },
      });
      expect(next.data?.changed).toContain("activity");
    } finally {
      await reader.cancel();
    }
  } finally {
    controller.abort();
    await pool.query("DELETE FROM project_members WHERE id=$1", [membership]);
  }
}, 10000);

it("checks live run activity against scratch visibility even for older commits", async () => {
  const controller = new AbortController();
  const membership = randomUUID();
  const privateEventId = randomUUID();
  const visibleEventId = randomUUID();
  const { runId } = await seedScratchRun(db, {
    projectId: fx.foreignProject,
    createdByUserId: fx.other,
    visibility: "private",
  });

  await pool.query(
    "INSERT INTO project_members (id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [membership, fx.foreignProject, fx.member],
  );
  try {
    const response = await GET(scopedRequest(controller));
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    try {
      const initial = parseFrame(
        decoder.decode((await reader.read()).value).trim(),
      );

      await pool.query(
        `INSERT INTO webhook_events (id, project_id, run_id, type, data, occurred_at)
         VALUES ($1, $2, $3, 'run.needs_input', '{}', now()-interval '1 hour'),
                ($4, $5, $6, 'run.needs_input', '{}', now()-interval '1 hour')`,
        [
          privateEventId,
          fx.foreignProject,
          runId,
          visibleEventId,
          fx.project,
          fx.run,
        ],
      );
      const next = parseFrame(
        decoder.decode((await reader.read()).value).trim(),
      );

      expect(next).toMatchObject({
        event: "attention.tick",
        id: initial.id,
        data: { projectIds: [fx.project] },
      });
      expect(next.data?.changed).toContain("activity");
    } finally {
      await reader.cancel();
    }
  } finally {
    controller.abort();
    await pool.query("DELETE FROM webhook_events WHERE id IN ($1, $2)", [
      privateEventId,
      visibleEventId,
    ]);
    await pool.query("DELETE FROM runs WHERE id=$1", [runId]);
    await pool.query("DELETE FROM project_members WHERE id=$1", [membership]);
  }
}, 10000);

it("invalidates a teammate's conversation lists on hide and re-share", async () => {
  const controller = new AbortController();
  const cutoff = setTimeout(() => controller.abort(), 5000);
  const { runId } = await seedScratchRun(db, {
    projectId: fx.project,
    createdByUserId: fx.other,
    visibility: "project",
  });

  try {
    const response = await GET(scopedRequest(controller));
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    try {
      expect((await reader.read()).done).toBe(false);
      for (const visibility of ["private", "project"]) {
        await pool.query(
          "UPDATE scratch_runs SET visibility=$1 WHERE run_id=$2",
          [visibility, runId],
        );
        const frame = parseFrame(
          decoder.decode((await reader.read()).value).trim(),
        );

        expect(frame).toMatchObject({
          event: "attention.tick",
          data: {
            projectIds: [fx.project],
            changed: expect.arrayContaining(["conversations"]),
          },
        });
        expect(frame.data).not.toHaveProperty("scope");
        expect(JSON.stringify(frame)).not.toContain(runId);
      }
    } finally {
      await reader.cancel();
    }
  } finally {
    clearTimeout(cutoff);
    controller.abort();
    await pool.query("DELETE FROM runs WHERE id=$1", [runId]);
  }
}, 10000);

it("refreshes region permissions after losing a project role with the same counts and visible project IDs", async () => {
  const controller = new AbortController();
  const membership = randomUUID();

  await pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [membership, fx.foreignProject, fx.member],
  );
  try {
    const response = await GET(scopedRequest(controller));
    const reader = response.body!.getReader();

    try {
      const initial = parseFrame(
        new TextDecoder().decode((await reader.read()).value).trim(),
      );

      await pool.query("UPDATE project_members SET role='viewer' WHERE id=$1", [
        membership,
      ]);
      const changed = parseFrame(
        new TextDecoder().decode((await reader.read()).value).trim(),
      );

      expect(changed.data).not.toHaveProperty("scope");
      expect(changed).toMatchObject({
        event: "attention.tick",
        id: initial.id,
        data: {
          decisions: initial.data?.decisions,
          updates: initial.data?.updates,
          reviews: initial.data?.reviews,
          changed: [
            "decisions",
            "work",
            "activity",
            "reviews",
            "conversations",
          ],
          projectIds: [],
        },
      });
    } finally {
      await reader.cancel();
    }
  } finally {
    controller.abort();
    await pool.query("DELETE FROM project_members WHERE id=$1", [membership]);
  }
}, 10000);

it("certifies isolated Task and ordinary Run activity but keeps a mixed batch broad", async () => {
  const controller = new AbortController();
  const nodeId = randomUUID();

  await pool.query(
    `insert into node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     values ($1, $2, 'scope-proof', 'ai_coding', 1, 'Running', now() - interval '1 hour')`,
    [nodeId, fx.run],
  );
  const response = await GET(scopedRequest(controller));
  const reader = response.body!.getReader();

  try {
    expect((await readFrame(reader)).data).not.toHaveProperty("scope");
    await pool.query("update node_attempts set ended_at=now() where id=$1", [
      nodeId,
    ]);
    expect((await readFrame(reader)).data).toMatchObject({
      scope: "projects",
      projectIds: [fx.project],
    });
    await pool.query(
      `UPDATE runs SET knowledge_access='{"schemaVersion":1,"generation":1,"state":"capturing","restrictions":[]}' WHERE id=$1`,
      [fx.run],
    );
    await pool.query("update node_attempts set ended_at=now() where id=$1", [
      nodeId,
    ]);
    const governed = await readFrame(reader);

    expect(governed.data?.projectIds).toEqual([fx.project]);
    expect(governed.data).not.toHaveProperty("scope");

    const insertActivity = (kinds: string[]) =>
      pool.query(
        `insert into task_activity(id,task_id,project_id,actor_type,actor_id,event_kind,payload)
       select gen_random_uuid()::text,$1,$2,'user',$3,kind,'{}' from unnest($4::text[]) kind`,
        [fx.task, fx.project, fx.other, kinds],
      );

    await insertActivity(["statement_accepted", "source_detached"]);
    expect((await readFrame(reader)).data).toMatchObject({
      scope: "projects",
      projectIds: [fx.project],
    });
    await insertActivity(["comment_added", "relation_added"]);
    const mixed = await readFrame(reader);

    expect(mixed.data).toMatchObject({
      changed: expect.arrayContaining(["activity"]),
      projectIds: [fx.project],
    });
    expect(mixed.data).not.toHaveProperty("scope");
    await pool.query(
      `WITH cursor_change AS (
         INSERT INTO user_activity_cursors(user_id, seen_through)
         VALUES ($1, now() - interval '2 days') RETURNING user_id
       )
       INSERT INTO task_activity(id,task_id,project_id,actor_type,actor_id,event_kind,payload)
       SELECT gen_random_uuid()::text,$2,$3,'user',$4,'comment_added','{}' FROM cursor_change`,
      [fx.member, fx.task, fx.project, fx.other],
    );
    const ownerAndProject = await readFrame(reader);

    expect(ownerAndProject.data?.projectIds).toEqual([fx.project]);
    expect(ownerAndProject.data).not.toHaveProperty("scope");
  } finally {
    controller.abort();
    await reader.cancel();
    await pool.query("UPDATE runs SET knowledge_access=NULL WHERE id=$1", [
      fx.run,
    ]);
  }
}, 10_000);

it("delivers relationship changes only to a viewer with both projects", async () => {
  const controller = new AbortController();
  const membershipId = randomUUID();
  const relationId = randomUUID();
  const response = await GET(scopedRequest(controller));
  const reader = response.body!.getReader();

  try {
    await readFrame(reader);
    const addRelation = () =>
      pool.query(
        `insert into task_relations(id,project_id,from_task_id,to_task_id,kind,actor_type)
       values ($1,$2,$3,$4,'parent_of','system')`,
        [relationId, fx.project, fx.task, fx.foreignTask],
      );

    await addRelation();
    // Give a spurious concealed-relation frame a chance to arrive before the control write.
    const next = readFrame(reader);

    expect(
      await Promise.race([
        next,
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]),
    ).toBeUndefined();
    await addActivity(fx.project, fx.task, 0);
    expect((await next).data).toMatchObject({
      projectIds: [fx.project],
      scope: "projects",
    });
    await pool.query(
      "insert into project_members(id,user_id,project_id,role) values ($1,$2,$3,'member')",
      [membershipId, fx.member, fx.foreignProject],
    );
    expect((await readFrame(reader)).data?.changed).toContain("conversations");
    await pool.query("delete from task_relations where id=$1", [relationId]);
    const removed = await readFrame(reader);

    expect(new Set(removed.data?.projectIds as string[])).toEqual(
      new Set([fx.project, fx.foreignProject]),
    );
    expect(removed.data).not.toHaveProperty("scope");
  } finally {
    controller.abort();
    await reader.cancel();
    await pool.query("delete from task_relations where id=$1", [relationId]);
    await pool.query("delete from project_members where id=$1", [membershipId]);
  }
}, 10_000);

it("rechecks both Runs before naming newly linked projects", async () => {
  const controller = new AbortController();
  const membershipId = randomUUID();
  const ordinary = randomUUID();
  const { runId: privateChild } = await seedScratchRun(db, {
    projectId: fx.foreignProject,
    createdByUserId: fx.other,
    visibility: "private",
  });

  await pool.query(
    "insert into project_members(id,user_id,project_id,role) values ($1,$2,$3,'member')",
    [membershipId, fx.member, fx.foreignProject],
  );
  await pool.query(
    "insert into runs(id,task_id,project_id,flow_id,status,flow_version) values ($1,$2,$3,$4,'Done','v1.0.0')",
    [ordinary, fx.foreignTask, fx.foreignProject, fx.foreignFlow],
  );
  const response = await GET(scopedRequest(controller));
  const reader = response.body!.getReader();

  try {
    await readFrame(reader);
    await pool.query("update runs set parent_run_id=$1 where id=$2", [
      fx.run,
      privateChild,
    ]);
    const next = readFrame(reader);

    expect(
      await Promise.race([
        next,
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]),
    ).toBeUndefined();
    await pool.query("update runs set parent_run_id=$1 where id=$2", [
      fx.run,
      ordinary,
    ]);
    const linked = await next;

    expect(new Set(linked.data?.projectIds as string[])).toEqual(
      new Set([fx.project, fx.foreignProject]),
    );
    expect(linked.data).not.toHaveProperty("scope");
    expect(JSON.stringify(linked)).not.toContain(privateChild);
    await pool.query("update runs set parent_run_id=NULL where id=$1", [
      ordinary,
    ]);
    const detached = await readFrame(reader);

    expect(new Set(detached.data?.projectIds as string[])).toEqual(
      new Set([fx.project, fx.foreignProject]),
    );
    expect(detached.data).not.toHaveProperty("scope");
  } finally {
    controller.abort();
    await reader.cancel();
    await pool.query("delete from runs where id in ($1,$2)", [
      ordinary,
      privateChild,
    ]);
    await pool.query("delete from project_members where id=$1", [membershipId]);
  }
}, 10_000);

async function changeAssignment(
  taskId: string,
  next: { flowId: string; assignedAgentLinkId: null } | { flowId: null; assignedAgentLinkId: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    const { rows: [previous] } = await tx.execute<{
      projectId: string;
      flowId: string | null;
      assignedAgentLinkId: string | null;
      targetRevision: number;
    }>(sql`
      SELECT project_id AS "projectId", flow_id AS "flowId",
             assigned_agent_link_id AS "assignedAgentLinkId", target_revision AS "targetRevision"
      FROM tasks WHERE id = ${taskId} FOR UPDATE
    `);

    if (!previous) throw new Error("Missing task for attention target edit");
    if (previous.flowId === next.flowId && previous.assignedAgentLinkId === next.assignedAgentLinkId)
      return;

    const nextTargetRevision = previous.targetRevision + 1;

    await tx.execute(sql`
      UPDATE tasks SET flow_id = ${next.flowId}, assigned_agent_link_id = ${next.assignedAgentLinkId},
        target_revision = ${nextTargetRevision}, target_source = 'explicit'
      WHERE id = ${taskId}
    `);
    await recordTaskTargetActivity(tx, {
      projectId: previous.projectId,
      taskId,
      actor: { type: "system", id: null },
      payload: {
        previousTarget: taskExecutionTargetFromColumns(previous),
        nextTarget: taskExecutionTargetFromColumns(next),
        previousTargetRevision: previous.targetRevision,
        nextTargetRevision,
        targetSource: "explicit",
        viaLegacyFlowId: false,
      },
    });
  });
}

it("IT-DTA-09 wakes authorized open pages on target-only task edits and participation/disable link edits without disclosing foreign or revoked projects", async () => {
  const controller = new AbortController();
  const cutoff = setTimeout(() => controller.abort(), 10_000);
  const agentId = `it-dta-09-${randomUUID().slice(0, 8)}:coder`;
  const linkId = randomUUID();
  const foreignLinkId = randomUUID();

  await pool.query(
    `INSERT INTO agents
       (id, package_name, version_label, origin, name, description, workspace, mode, triggers, risk_tier, source_path)
     VALUES ($1, 'it-dta-09-pkg', 'v1.0.0', 'git', 'DTA-09 Coder', 'test', 'worktree', 'session', '["manual"]'::jsonb, 'standard', '/tmp/it-dta-09.md')`,
    [agentId],
  );
  await pool.query(
    `INSERT INTO agent_project_links (id, agent_id, project_id, enabled, task_participation)
     VALUES ($1, $2, $3, true, 'off'), ($4, $2, $5, true, 'off')`,
    [linkId, agentId, fx.project, foreignLinkId, fx.foreignProject],
  );

  // Keep the legacy Review decision intact and remove witnesses with their owning tasks.
  const independentTask = randomUUID();
  const foreignTask = randomUUID();

  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, 999, 'Unstarted task', 'p', $3, 'Backlog', 'Backlog'),
            ($4, $5, 999, 'Foreign task', 'p', $6, 'Backlog', 'Backlog')`,
    [independentTask, fx.project, fx.flow, foreignTask, fx.foreignProject, fx.foreignFlow],
  );
  const response = await GET(scopedRequest(controller));
  const reader = response.body!.getReader();

  try {
    const initial = await readFrame(reader);
    const initialDecisions = initial.data?.decisions;
    const initialUpdates = initial.data?.updates;

    // 1. Isolate the target-only wake with a Flow clear. Agent changes require
    // the activity in the same transaction, which could mask a missing trigger.
    const cleared = await pool.query<{ target_revision: number }>(
      `UPDATE tasks
          SET flow_id = NULL,
              target_revision = target_revision + 1,
              target_source = 'explicit'
        WHERE id = $1 AND flow_id = $2 RETURNING target_revision`,
      [independentTask, fx.flow],
    );
    expect(cleared.rowCount).toBe(1);
    const targetTick = await readFrame(reader);

    expect(targetTick).toMatchObject({
      event: "attention.tick",
      data: {
        decisions: initialDecisions,
        updates: initialUpdates,
        scope: "projects",
        projectIds: [fx.project],
        changed: expect.arrayContaining(["work", "activity"]),
      },
    });
    expect(JSON.stringify(targetTick)).not.toContain(linkId);
    expect(JSON.stringify(targetTick)).not.toContain(agentId);

    // 2. Exercise the independent project-scoped activity wake, then the
    // witnessed agent transition with both triggers in the same commit.
    const nextTargetRevision = cleared.rows[0].target_revision;
    await db.transaction((tx) =>
      recordTaskTargetActivity(tx, {
        projectId: fx.project,
        taskId: independentTask,
        actor: { type: "user", id: fx.member },
        payload: {
          previousTarget: { kind: "flow", flowId: fx.flow },
          nextTarget: { kind: "unassigned" },
          previousTargetRevision: nextTargetRevision - 1,
          nextTargetRevision,
          targetSource: "explicit",
          viaLegacyFlowId: false,
        },
      }),
    );
    const activityTick = await readFrame(reader);

    expect(activityTick.data).toMatchObject({
      scope: "projects",
      projectIds: [fx.project],
      changed: expect.arrayContaining(["work", "activity"]),
    });
    await changeAssignment(independentTask, { flowId: null, assignedAgentLinkId: linkId });
    const assignmentTick = await readFrame(reader);

    expect(assignmentTick.data).toMatchObject({
      scope: "projects",
      projectIds: [fx.project],
      changed: expect.arrayContaining(["work", "activity"]),
    });
    expect(JSON.stringify(assignmentTick)).not.toContain(linkId);
    expect(JSON.stringify(assignmentTick)).not.toContain(agentId);
    const updatesAfterActivity = assignmentTick.data?.updates;

    // 3. Participation-only edit on agent_project_links wakes open pages with equal counters.
    await pool.query(
      `UPDATE agent_project_links SET task_participation = 'manual' WHERE id = $1`,
      [linkId],
    );
    const participationTick = await readFrame(reader);

    expect(participationTick.data).toMatchObject({
      decisions: initialDecisions,
      updates: updatesAfterActivity,
      scope: "projects",
      projectIds: [fx.project],
      changed: expect.arrayContaining(["work", "activity"]),
    });

    await pool.query("UPDATE agent_project_links SET max_concurrent_runs=2 WHERE id=$1", [linkId]);
    const capacityTick = await readFrame(reader);
    expect(capacityTick.data).toMatchObject({
      decisions: initialDecisions, updates: updatesAfterActivity, scope: "projects",
      projectIds: [fx.project], changed: expect.arrayContaining(["work", "activity"]),
    });
    expect(JSON.stringify(capacityTick)).not.toContain(linkId);

    // Prompt changes invalidate an armed link revision even without an active reservation.
    const otherReader = (await GET(scopedRequest(controller))).body!.getReader();
    let staleRevision: number;

    try {
      await readFrame(otherReader);
      const changed = await pool.query<{ link_revision: number }>(
        "UPDATE agent_project_links SET prompt_override=$2 WHERE id=$1 RETURNING link_revision",
        [linkId, "private-routing-edit"],
      );

      staleRevision = changed.rows[0].link_revision;
      const ticks = await Promise.all([readFrame(reader), readFrame(otherReader)]);

      for (const tick of ticks) {
        expect(tick.data).toMatchObject({
          decisions: initialDecisions, updates: updatesAfterActivity, scope: "projects",
          projectIds: [fx.project], changed: expect.arrayContaining(["work", "activity"]),
        });
        expect(JSON.stringify(tick)).not.toContain("private-routing-edit");
      }
    } finally {
      await otherReader.cancel();
    }

    // 4. Link disable edit on agent_project_links wakes open pages with equal counters.
    await pool.query(
      `UPDATE agent_project_links SET enabled = false WHERE id = $1`,
      [linkId],
    );
    const disableTick = await readFrame(reader);

    expect(disableTick.data).toMatchObject({
      decisions: initialDecisions,
      updates: updatesAfterActivity,
      scope: "projects",
      projectIds: [fx.project],
      changed: expect.arrayContaining(["work", "activity"]),
    });

    // 5. A second editor still has the revision from before disablement.
    // Neither its no-op nor foreign edits should emit a frame.
    const stale = await pool.query(
      "UPDATE agent_project_links SET prompt_override=$2 WHERE id=$1 AND link_revision=$3",
      [linkId, "stale-edit", staleRevision],
    );

    expect(stale.rowCount).toBe(0);
    await changeAssignment(foreignTask, {
      flowId: null,
      assignedAgentLinkId: foreignLinkId,
    });
    await pool.query(
      `UPDATE agent_project_links SET task_participation = 'manual', enabled = false WHERE id = $1`,
      [foreignLinkId],
    );
    const nextAfterForeign = readFrame(reader);

    expect(
      await Promise.race([
        nextAfterForeign,
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]),
    ).toBeUndefined();

    // Positive control on visible project arrives cleanly with no foreign project ID.
    await pool.query(
      `UPDATE agent_project_links SET enabled = true WHERE id = $1`,
      [linkId],
    );
    const controlTick = await nextAfterForeign;

    expect(controlTick.data).toMatchObject({
      scope: "projects",
      projectIds: [fx.project],
    });
    expect(JSON.stringify(controlTick)).not.toContain(fx.foreignProject);

    // 6. Revoking project membership stops subsequent target wakes on that project.
    await pool.query(
      `DELETE FROM project_members WHERE project_id = $1 AND user_id = $2`,
      [fx.project, fx.member],
    );
    const revokedScopeTick = await readFrame(reader);

    expect(revokedScopeTick.data).not.toHaveProperty("scope");

    await changeAssignment(independentTask, { flowId: fx.flow, assignedAgentLinkId: null });
    const afterRevoke = readFrame(reader);

    expect(
      await Promise.race([
        afterRevoke,
        new Promise((resolve) => setTimeout(resolve, 350)),
      ]),
    ).toBeUndefined();
  } finally {
    clearTimeout(cutoff);
    controller.abort();
    await reader.cancel();
    await pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, 'member')
       ON CONFLICT DO NOTHING`,
      [randomUUID(), fx.project, fx.member],
    );
    await pool.query("DELETE FROM tasks WHERE id IN ($1, $2)", [independentTask, foreignTask]);
    await pool.query(`DELETE FROM agent_project_links WHERE id IN ($1, $2)`, [
      linkId,
      foreignLinkId,
    ]);
    await pool.query(`DELETE FROM agents WHERE id = $1`, [agentId]);
  }
}, 15_000);

it("invalidates the legacy Review decision when its task target changes", async () => {
  const controller = new AbortController();
  const isolatedTask = randomUUID();
  const isolatedRun = randomUUID();

  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, 998, 'Isolated legacy task', 'p', $3, 'Backlog', 'Backlog')`,
    [isolatedTask, fx.project, fx.flow],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, flow_version)
     VALUES ($1, $2, $3, $4, 'Review', 'v1.0.0')`,
    [isolatedRun, isolatedTask, fx.project, fx.flow],
  );

  const response = await GET(scopedRequest(controller));
  const reader = response.body!.getReader();

  try {
    expect((await readFrame(reader)).data?.decisions).toBe(2);
    await pool.query(
      "UPDATE tasks SET flow_id = NULL, target_revision = target_revision + 1, target_source = 'explicit' WHERE id = $1",
      [isolatedTask],
    );
    const tick = await readFrame(reader);

    expect(tick.data).toMatchObject({
      decisions: 1,
      changed: expect.arrayContaining(["decisions", "work", "activity"]),
    });
    expect(tick.data).not.toHaveProperty("scope");
  } finally {
    controller.abort();
    await reader.cancel();
    await pool.query("DELETE FROM runs WHERE id = $1", [isolatedRun]);
    await pool.query("DELETE FROM tasks WHERE id = $1", [isolatedTask]);
  }
});

it("keeps selectedReviewVersion silent on Attention SSE for a source-revoked conversation export", async () => {
  const controller = new AbortController();
  const cutoff = setTimeout(() => controller.abort(), 8000);
  const agentId = `sse-revoked:${randomUUID().slice(0, 8)}`;
  const linkId = randomUUID();
  const vaultId = randomUUID();
  const opId = randomUUID();
  const proposalId = randomUUID();

  await pool.query(
    `INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled)
     VALUES ($1,'sse','v1','git','SSE Agent','Fixture','none','session','[]','read_only','/unused/sse.md',true)`,
    [agentId],
  );
  await pool.query(
    `INSERT INTO agent_project_links(id,project_id,agent_id,enabled,memory_enabled)
     VALUES ($1,$2,$3,true,true)`,
    [linkId, fx.project, agentId],
  );
  await pool.query(
    `UPDATE project_members SET role='admin' WHERE project_id=$1 AND user_id=$2`,
    [fx.project, fx.member],
  );
  await pool.query(
    `INSERT INTO agent_memory_vaults(id,project_id,agent_id)
     VALUES ($1,$2,$3)`,
    [vaultId, fx.project, agentId],
  );
  await pool.query(
    `INSERT INTO agent_memory_operations(id,vault_id,principal_key,request_key,command_kind,command_digest,outcome)
     VALUES ($1,$2,'reviewed-project-vault:'||$3,$1,'create',repeat('a',64),'pending')`,
    [opId, vaultId, linkId],
  );
  await pool.query(
    `INSERT INTO agent_memory_proposals(id,vault_id,operation_id,state,version,changes,author,source_project_ids,source_restrictions)
     VALUES ($1,$2,$3,'pending',1,'[{"path":"/memories/revoked.md","kind":"created","beforeRevisionId":null}]'::jsonb,
       jsonb_build_object('kind','human','userId',$4::text),ARRAY[$5::text],'[]'::jsonb)`,
    [proposalId, vaultId, opId, fx.member, fx.project],
  );
  // No valid conversation receipt exists for this reviewed-conversation proposal,
  // so authorizedReviewPolicy withholds it as source-revoked.
  const response = await GET(
    new NextRequest(
      `http://localhost/api/attention/stream?reviewProtocol=1&reviewKind=vault&reviewId=${proposalId}`,
      { signal: controller.signal },
    ),
  );
  const reader = response.body!.getReader();

  try {
    const initial = await readFrame(reader);

    expect(initial.data?.reviews).toBe(0);

    await pool.query(
      `UPDATE agent_memory_proposals
       SET state = 'rejected', version = 2, decided_at = now(), reviewer_id = $2, decision_key = $3
       WHERE id = $1`,
      [proposalId, fx.member, randomUUID()],
    );
    await pool.query(
      `SELECT pg_notify('maister_attention_wake', '{"kind":"policy"}')`,
    );

    const unexpected = readFrame(reader);

    expect(
      await Promise.race([
        unexpected,
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]),
    ).toBeUndefined();
  } finally {
    clearTimeout(cutoff);
    controller.abort();
    await reader.cancel();
    await pool.query(
      `UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2`,
      [fx.project, fx.member],
    );
    await pool.query("DELETE FROM agent_memory_proposals WHERE id=$1", [
      proposalId,
    ]);
    await pool.query("DELETE FROM agent_memory_operations WHERE id=$1", [opId]);
    await pool.query("DELETE FROM agent_memory_vaults WHERE id=$1", [vaultId]);
    await pool.query("DELETE FROM agent_project_links WHERE id=$1", [linkId]);
    await pool.query("DELETE FROM agents WHERE id=$1", [agentId]);
  }
}, 15_000);
