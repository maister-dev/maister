import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "../access";

import { randomUUID } from "node:crypto";
import { getEventListeners } from "node:events";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { Client } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { spaceDiscussionEvents, spaceDiscussions } from "@/lib/db/schema";
import * as schema from "@/lib/db/schema";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { withQueryCount } from "@/test-support/query-count";

let database: StartedPostgresTestDb;
let mockedSessionUser: SessionUser | null = null;

vi.mock("@/lib/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
  createDbNotificationClient: () =>
    new Client({ connectionString: database.databaseUrl }),
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: vi.fn(async () => {
      if (!mockedSessionUser) {
        const { MaisterError } = await import("@/lib/errors");

        throw new MaisterError("UNAUTHENTICATED", "Not signed in");
      }

      return mockedSessionUser;
    }),
  };
});

let createSpace: typeof import("../store").createSpace;
let setSpaceMember: typeof import("../store").setSpaceMember;
let removeSpaceMember: typeof import("../store").removeSpaceMember;
let appendSpaceDiscussionEventInTx: typeof import("../scoped-turns").appendSpaceDiscussionEventInTx;
let spaceDiscussionStreamFrames: typeof import("../discussion-stream").spaceDiscussionStreamFrames;
let getStreamRoute: typeof import("@/app/api/space-discussions/[discussionId]/stream/route").GET;

async function insertUser(
  role: "admin" | "member" | "viewer" = "member",
  name?: string,
): Promise<SessionUser> {
  const id = randomUUID();
  const email = `${id}@example.test`;
  const displayName = name ?? `User ${id.slice(0, 6)}`;

  await database.pool.query(
    `INSERT INTO users (id, email, name, role, account_status, must_change_password)
     VALUES ($1, $2, $3, $4, 'active', false)`,
    [id, email, displayName, role],
  );

  return {
    id,
    role,
    accountStatus: "active",
    mustChangePassword: false,
    email,
    name: displayName,
  };
}

function parseSseFrame(raw: string): {
  id: string | null;
  data: Record<string, unknown>;
} {
  let id: string | null = null;
  let dataLine = "";

  for (const line of raw.trim().split("\n")) {
    if (line.startsWith("id: ")) id = line.slice(4);
    if (line.startsWith("data: ")) dataLine = line.slice(6);
  }

  return { id, data: JSON.parse(dataLine) as Record<string, unknown> };
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "space-stream-integration-secret");
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "space_stream_it",
    poolMax: 10,
  });

  ({ createSpace, setSpaceMember, removeSpaceMember } =
    await import("../store"));
  ({ appendSpaceDiscussionEventInTx } = await import("../scoped-turns"));
  ({ spaceDiscussionStreamFrames } = await import("../discussion-stream"));
  ({ GET: getStreamRoute } =
    await import("@/app/api/space-discussions/[discussionId]/stream/route"));
}, 240_000);

afterEach(() => {
  mockedSessionUser = null;
});

afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

describe("Space discussion pointer-only SSE stream (T10 / SDS-09, SDS-10, EDGE-SDS-05)", () => {
  it("enforces 401 unauthenticated, 404 unauthorized/non-member (incl. global admin), and 422 invalid cursor", async () => {
    const owner = await insertUser("member", "Stream Owner");
    const outsider = await insertUser("member", "Outsider");
    const globalAdmin = await insertUser("admin", "Global Admin");

    const space = await createSpace(
      database.db as unknown as SpaceDb,
      owner,
      "idem-stream-space-0001",
      {
        slug: "stream-auth-space",
        name: "Stream Auth Space",
        projectIds: [],
      },
    );

    const discussionId = randomUUID();

    await database.db.insert(spaceDiscussions).values({
      id: discussionId,
      scopeKind: "space",
      spaceId: space.id,
      projectId: null,
      ownerUserId: null,
      title: "Private Space Thread",
      status: "open",
      scopeGeneration: 1,
      contextEpoch: 1,
      lastEventSeq: 0n,
      revision: 1,
      createdByUserId: owner.id,
    });

    // 401 unauthenticated.
    mockedSessionUser = null;
    const unauth = await getStreamRoute(
      new NextRequest(
        `http://localhost:3000/api/space-discussions/${discussionId}/stream`,
      ),
      { params: Promise.resolve({ discussionId }) },
    );

    expect(unauth.status).toBe(401);

    // 404 for outsider AND global admin without explicit Space membership.
    for (const denied of [outsider, globalAdmin]) {
      mockedSessionUser = denied;
      const res = await getStreamRoute(
        new NextRequest(
          `http://localhost:3000/api/space-discussions/${discussionId}/stream`,
        ),
        { params: Promise.resolve({ discussionId }) },
      );

      expect(res.status).toBe(404);
    }

    // 422 invalid_cursor for malformed Last-Event-ID or ?lastEventId=.
    mockedSessionUser = owner;
    for (const bad of ["abc", "-1", "01", ""]) {
      const resHeader = await getStreamRoute(
        new NextRequest(
          `http://localhost:3000/api/space-discussions/${discussionId}/stream`,
          { headers: { "last-event-id": bad } },
        ),
        { params: Promise.resolve({ discussionId }) },
      );

      expect(resHeader.status).toBe(422);
      const body = (await resHeader.json()) as {
        code: string;
        details?: { reason?: string };
      };

      expect(body.details?.reason).toBe("invalid_cursor");

      const resQuery = await getStreamRoute(
        new NextRequest(
          `http://localhost:3000/api/space-discussions/${discussionId}/stream?lastEventId=${encodeURIComponent(bad)}`,
        ),
        { params: Promise.resolve({ discussionId }) },
      );

      expect(resQuery.status).toBe(422);
    }
  });

  it("IT-SDS-10 replays strictly after Last-Event-ID with pointer-only frames and emits id-less heartbeats", async () => {
    const owner = await insertUser("member", "Replay Owner");
    const space = await createSpace(
      database.db as unknown as SpaceDb,
      owner,
      "idem-stream-replay-0001",
      {
        slug: "stream-replay-space",
        name: "Stream Replay Space",
        projectIds: [],
      },
    );

    const discussionId = randomUUID();

    await database.db.insert(spaceDiscussions).values({
      id: discussionId,
      scopeKind: "space",
      spaceId: space.id,
      projectId: null,
      ownerUserId: null,
      title: "Replay Thread",
      status: "open",
      scopeGeneration: 1,
      contextEpoch: 1,
      lastEventSeq: 0n,
      revision: 1,
      createdByUserId: owner.id,
    });

    const entity1 = randomUUID();
    const entity2 = randomUUID();
    const entity3 = randomUUID();

    await database.db.transaction(async (tx) => {
      await appendSpaceDiscussionEventInTx(tx as unknown as SpaceDb, {
        discussionId,
        eventType: "discussion.changed",
        changeKind: "message_created",
        entityId: entity1,
        scopeGeneration: 1,
        contextEpoch: 1,
      });
      await appendSpaceDiscussionEventInTx(tx as unknown as SpaceDb, {
        discussionId,
        eventType: "discussion.changed",
        changeKind: "turn_started",
        entityId: entity2,
        scopeGeneration: 1,
        contextEpoch: 1,
      });
      await appendSpaceDiscussionEventInTx(tx as unknown as SpaceDb, {
        discussionId,
        eventType: "discussion.changed",
        changeKind: "turn_settled",
        entityId: entity3,
        scopeGeneration: 1,
        contextEpoch: 1,
      });
    });

    const controller = new AbortController();
    const received: string[] = [];

    for await (const raw of spaceDiscussionStreamFrames({
      db: database.db as unknown as SpaceDb,
      viewer: owner,
      discussionId,
      initialCursor: 1n,
      signal: controller.signal,
      timings: {
        heartbeatMs: 100,
        quietCloseMs: 60_000,
      },
    })) {
      received.push(raw);
      if (received.length >= 3) {
        controller.abort();
      }
    }

    expect(received).toHaveLength(3);

    // First two frames are seq 2 and 3 (strictly after cursor 1).
    const f1 = parseSseFrame(received[0]);
    const f2 = parseSseFrame(received[1]);
    const hb = parseSseFrame(received[2]);

    expect(f1.id).toBe("2");
    expect(Object.keys(f1.data).sort()).toEqual([
      "changeKind",
      "contextEpoch",
      "discussionId",
      "entityId",
      "id",
      "occurredAt",
      "scopeGeneration",
      "spaceId",
      "type",
    ]);
    expect(f1.data).toMatchObject({
      type: "discussion.changed",
      id: "2",
      discussionId,
      spaceId: space.id,
      changeKind: "turn_started",
      entityId: entity2,
      scopeGeneration: 1,
      contextEpoch: 1,
    });

    expect(f2.id).toBe("3");
    expect(f2.data).toMatchObject({
      type: "discussion.changed",
      id: "3",
      changeKind: "turn_settled",
      entityId: entity3,
    });

    // Heartbeat has NO SSE id and ONLY { type, occurredAt }.
    expect(hb.id).toBeNull();
    expect(Object.keys(hb.data).sort()).toEqual(["occurredAt", "type"]);
    expect(hb.data.type).toBe("discussion.heartbeat");

    // Zero leaked abort listeners.
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("IT-EDGE-SDS-05 emits discussion.reset on expired (>90d), scope-drifted, and out-of-range cursors", async () => {
    const owner = await insertUser("member", "Reset Owner");
    const space = await createSpace(
      database.db as unknown as SpaceDb,
      owner,
      "idem-stream-reset-0001",
      {
        slug: "stream-reset-space",
        name: "Stream Reset Space",
        projectIds: [],
      },
    );

    const discussionId = randomUUID();

    await database.db.insert(spaceDiscussions).values({
      id: discussionId,
      scopeKind: "space",
      spaceId: space.id,
      projectId: null,
      ownerUserId: null,
      title: "Reset Thread",
      status: "open",
      scopeGeneration: 2,
      contextEpoch: 1,
      lastEventSeq: 2n,
      revision: 1,
      createdByUserId: owner.id,
    });

    const expiredAt = new Date(Date.now() - 95 * 86_400_000);

    await database.db.insert(spaceDiscussionEvents).values([
      {
        discussionId,
        seq: 1n,
        eventType: "discussion.changed",
        changeKind: "message_created",
        entityId: randomUUID(),
        scopeGeneration: 1,
        contextEpoch: 1,
        occurredAt: expiredAt,
      },
      {
        discussionId,
        seq: 2n,
        eventType: "discussion.changed",
        changeKind: "scope_updated",
        entityId: randomUUID(),
        scopeGeneration: 1,
        contextEpoch: 1,
        occurredAt: new Date(),
      },
    ]);

    const readFirstFrame = async (cursor: bigint) => {
      const controller = new AbortController();

      for await (const raw of spaceDiscussionStreamFrames({
        db: database.db as unknown as SpaceDb,
        viewer: owner,
        discussionId,
        initialCursor: cursor,
        signal: controller.signal,
      })) {
        controller.abort();

        return parseSseFrame(raw);
      }

      return null;
    };

    // 1. Expired (> 90 days) cursor -> cursor_expired.
    const expiredFrame = await readFirstFrame(1n);

    expect(expiredFrame?.id).toBe("2");
    expect(expiredFrame?.data).toMatchObject({
      type: "discussion.reset",
      id: "2",
      reason: "cursor_expired",
      scopeGeneration: 2,
    });
    expect(Object.keys(expiredFrame!.data).sort()).toEqual([
      "contextEpoch",
      "discussionId",
      "id",
      "occurredAt",
      "reason",
      "scopeGeneration",
      "spaceId",
      "type",
    ]);

    // 2. Scope generation drifted since cursor -> scope_resync.
    const scopeFrame = await readFirstFrame(2n);

    expect(scopeFrame?.id).toBe("2");
    expect(scopeFrame?.data).toMatchObject({
      type: "discussion.reset",
      reason: "scope_resync",
      scopeGeneration: 2,
    });

    // 3. Cursor ahead of lastEventSeq -> resume_unavailable.
    const aheadFrame = await readFirstFrame(99n);

    expect(aheadFrame?.id).toBe("2");
    expect(aheadFrame?.data).toMatchObject({
      type: "discussion.reset",
      reason: "resume_unavailable",
    });
  });

  it("notifies idle readers only for relevant commits and closes on a revoked grant", async () => {
    const owner = await insertUser("member", "Primary Owner");
    const reader = await insertUser("member", "Stream Reader");
    const proj = await seedProjectRow(database.db as never, {
      slug: "stream-rev-proj",
    });

    await database.pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, 'owner')`,
      [randomUUID(), proj.id, owner.id],
    );

    const space = await createSpace(
      database.db as unknown as SpaceDb,
      owner,
      "idem-stream-revoke-0001",
      {
        slug: "stream-revoke-space",
        name: "Stream Revoke Space",
        projectIds: [proj.id],
      },
    );

    await setSpaceMember(
      database.db as unknown as SpaceDb,
      owner,
      space.id,
      reader.id,
      space.revision,
      { role: "reader" },
    );

    const discussionId = randomUUID();

    await database.db.insert(spaceDiscussions).values({
      id: discussionId,
      scopeKind: "space",
      spaceId: space.id,
      projectId: null,
      ownerUserId: null,
      title: "Revocation Thread",
      status: "open",
      scopeGeneration: 1,
      contextEpoch: 1,
      lastEventSeq: 0n,
      revision: 1,
      createdByUserId: owner.id,
    });

    const controller = new AbortController();
    const queryTracker = withQueryCount(database.db);
    const stream = spaceDiscussionStreamFrames({
      db: queryTracker.db,
      viewer: reader,
      discussionId,
      initialCursor: null,
      signal: controller.signal,
      timings: { heartbeatMs: 100, quietCloseMs: 60_000 },
    });
    const unrelatedProject = await seedProjectRow(database.db as never, {
      slug: "stream-unrelated-project",
    });

    try {
      const ready = await stream.next();

      expect(parseSseFrame(ready.value!).data.type).toBe(
        "discussion.heartbeat",
      );
      const idleQueryCount = queryTracker.count();
      const idleFrame = await stream.next();

      expect(parseSseFrame(idleFrame.value!).data.type).toBe(
        "discussion.heartbeat",
      );
      expect(queryTracker.count()).toBe(idleQueryCount);

      await database.pool.query(
        "INSERT INTO project_members (id, project_id, user_id, role) VALUES ($1, $2, $3, 'viewer')",
        [randomUUID(), unrelatedProject.id, reader.id],
      );
      const afterUnrelatedGrant = await stream.next();

      expect(parseSseFrame(afterUnrelatedGrant.value!).data.type).toBe(
        "discussion.heartbeat",
      );

      const livePointer = randomUUID();
      const liveFrame = stream.next();

      await drizzle(database.pool, { schema }).transaction((tx) =>
        appendSpaceDiscussionEventInTx(tx, {
          discussionId,
          eventType: "discussion.changed",
          changeKind: "message_created",
          entityId: livePointer,
          scopeGeneration: 1,
          contextEpoch: 1,
        }),
      );
      expect(parseSseFrame((await liveFrame).value!).data).toMatchObject({
        type: "discussion.changed",
        entityId: livePointer,
      });

      const revRow = await database.pool.query(
        "SELECT revision FROM spaces WHERE id = $1",
        [space.id],
      );

      await removeSpaceMember(
        database.db as unknown as SpaceDb,
        owner,
        space.id,
        reader.id,
        Number(revRow.rows[0].revision),
      );
      await database.db.transaction((tx) =>
        appendSpaceDiscussionEventInTx(tx as unknown as SpaceDb, {
          discussionId,
          eventType: "discussion.changed",
          changeKind: "message_created",
          entityId: randomUUID(),
          scopeGeneration: 1,
          contextEpoch: 1,
        }),
      );
      expect(await stream.next()).toEqual({ done: true, value: undefined });
    } finally {
      controller.abort();
      await stream.return(undefined);
    }
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);

    // Verify the discussion actually had the event committed.
    const [disc] = await database.db
      .select({ lastEventSeq: spaceDiscussions.lastEventSeq })
      .from(spaceDiscussions)
      .where(eq(spaceDiscussions.id, discussionId));

    expect(BigInt(disc.lastEventSeq)).toBe(2n);
  });
});
