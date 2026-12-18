import type { TokenScope } from "@/types/token-scopes";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { tasks } from "@/lib/db/schema";
import { issueToken } from "@/lib/tokens/issue";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  seedActiveUser,
  addProjectMember,
} from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

vi.mock("@/lib/db/client", () => ({ getDb: () => pg.db }));

const slug = "automation";
const taskId = randomUUID();
const root = { params: Promise.resolve({ slug }) };
const address = (scheduleId: string) => ({
  params: Promise.resolve({ slug, scheduleId }),
});
let pg: StartedPostgresTestDb;
let owner: string;
let projectId: string;
const scopes: TokenScope[] = [
  "schedules:manage",
  "schedules:trigger",
  "schedules:read",
];

async function token(
  grants: TokenScope[] = scopes,
  user = owner,
  bound = false,
) {
  return (
    await issueToken(
      {
        tokenKind: "user",
        ownerUserId: user,
        name: "schedule",
        projectId: bound ? projectId : null,
        scopes: grants,
      },
      pg.db,
    )
  ).secret;
}
function request(
  secret: string,
  path: string,
  method = "GET",
  body?: unknown,
  key: string = randomUUID(),
  revision?: number,
) {
  return new NextRequest(
    "http://localhost/api/v1/ext/projects/" + slug + "/" + path,
    {
      method,
      headers: {
        authorization: "Bearer " + secret,
        "content-type": "application/json",
        "idempotency-key": key,
        ...(revision !== undefined ? { "if-match": '"' + revision + '"' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
  );
}
beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", randomUUID());
  pg = await startMainPostgresTestDb({ databaseName: "external_schedules" });
  owner = await seedActiveUser(pg.db);
  projectId = (await seedProjectRow(pg.db, { slug })).id;
  await addProjectMember(pg.db, { projectId, userId: owner, role: "admin" });
  await pg.db.insert(tasks).values({
    id: taskId,
    projectId,
    number: 5,
    title: "One",
    prompt: "Scheduled",
  });
}, 120000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await pg?.stop();
});

it("IT-EXAS-05 isolates native keys, checks quoted revisions before edits and retains system reservations", async () => {
  const { POST, GET: list } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/route");
  const { POST: preview } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/preview/route");
  const { GET, PATCH } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/[scheduleId]/route");
  const { POST: cancel } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/[scheduleId]/cancel/route");
  const { POST: rearm } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/[scheduleId]/rearm/route");
  const { POST: now } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/[scheduleId]/run-now/route");
  const { GET: attempts } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/[scheduleId]/attempts/route");
  const a = await token(),
    b = await token(scopes, owner, true);
  const path = "scheduled-launches";
  const key = randomUUID();
  const data = {
    taskId,
    at: "2090-11-05T01:30:00-05:00",
    timezone: "America/New_York",
    targetRevision: "0",
  };
  const create = (secret: string, body = data) =>
    POST(request(secret, path, "POST", body, key), root);
  const checked = await preview(
    request(a, path + "/preview", "POST", data),
    root,
  );

  expect(await checked.json()).toMatchObject({
    nextFireAt: "2090-11-05T06:30:00.000Z",
    blockers: [],
  });
  expect((await create(await token(["schedules:read"]))).status).toBe(403);
  expect((await create(a, { ...data, targetRevision: "1" })).status).toBe(409);
  const [first, second] = await Promise.all([create(a), create(b)]);

  expect([first.status, second.status]).toEqual([201, 201]);
  expect(first.headers.get("etag")).toBe('"1"');
  const one = await first.json(),
    two = await second.json();

  expect(one.nativeId).not.toEqual(two.nativeId);
  expect(await (await create(a)).json()).toEqual(one);
  expect(
    (await (await list(request(a, path), root)).json()).items,
  ).toHaveLength(2);
  const route = address(one.nativeId);
  const item = path + "/" + one.nativeId;
  const other = path + "/" + two.nativeId;
  const edit = { schedule: { ...data, at: "2091-11-05T00:30:00Z" } };
  const patch = () => PATCH(request(a, item, "PATCH", edit, key, 1), route);
  const updated = await patch();

  expect(updated.headers.get("etag")).toBe('"2"');
  expect(await (await patch()).json()).toEqual(await updated.json());
  expect(
    (await PATCH(request(a, item, "PATCH", edit, randomUUID(), 1), route))
      .status,
  ).toBe(409);
  const arm = () =>
    rearm(
      request(b, item + "/rearm", "POST", { schedule: data }, key, 2),
      route,
    );
  const armed = await arm();

  expect(armed.status).toBe(200);
  expect(await (await arm()).json()).toEqual(await armed.json());
  const read = await GET(request(a, item), route);

  expect(await read.json()).toMatchObject({
    revision: 3,
    enabled: true,
    once: { taskId, timezone: data.timezone },
  });
  expect(
    (await cancel(request(a, item + "/cancel", "POST", {}, key, 3), route))
      .status,
  ).toBe(422);
  const stop = () =>
    cancel(request(a, item + "/cancel", "POST", undefined, key, 3), route);
  const stopped = await stop();

  expect(stopped.status).toBe(200);
  expect(await (await stop()).json()).toEqual(await stopped.json());
  const run = (auth: string) =>
    now(
      request(auth, other + "/run-now", "POST", undefined, key, 1),
      address(two.nativeId),
    );

  expect((await run(await token(["schedules:manage"]))).status).toBe(403);
  const sent = await run(b);

  expect(sent.status).toBe(202);
  const manualReceipt = await sent.json();

  expect(await (await run(b)).json()).toEqual(manualReceipt);
  const history = await attempts(
    request(a, other + "/attempts"),
    address(two.nativeId),
  );

  expect((await history.json()).items).toMatchObject([
    {
      attemptId: manualReceipt.nativeId,
      outcome: "launch_failed",
      reason: "unconfigured",
    },
  ]);
  const userId = await seedActiveUser(pg.db);

  await addProjectMember(pg.db, { userId, projectId, role: "admin" });
  const creator = await token(scopes, userId);
  const third = await (await create(creator)).json();

  await pg.db.execute(sql`DELETE FROM project_members WHERE user_id=${userId}`);
  expect([403, 404]).toContain((await create(creator)).status);
  expect([403, 404]).toContain(
    (
      await GET(
        request(creator, path + "/" + third.nativeId),
        address(third.nativeId),
      )
    ).status,
  );
  await pg.db.execute(
    sql`DELETE FROM project_tokens WHERE owner_user_id=${userId}`,
  );
  await pg.db.execute(sql`DELETE FROM users WHERE id=${userId}`);
  const { claimScheduledLaunch } =
    await import("@/lib/scheduled-launches/service");

  await pg.db.execute(
    sql`UPDATE scheduled_task_launches SET next_attempt_at=now()-interval '1 second' WHERE id=${third.nativeId}`,
  );
  const claim = await claimScheduledLaunch({
    projectId,
    scheduledLaunchId: third.nativeId,
    source: "tick",
    db: pg.db,
  });

  expect(claim.reservation.taskId).toBe(taskId);
  const { dispatchClaimedScheduledLaunch } =
    await import("@/lib/scheduled-launches/service");

  expect(
    await dispatchClaimedScheduledLaunch({ ...claim, db: pg.db, projectId }),
  ).toMatchObject({ state: "Failed" });
  const surviving = await GET(
    request(a, path + "/" + third.nativeId),
    address(third.nativeId),
  );

  expect(await surviving.json()).toMatchObject({
    lastAttempt: { outcome: "launch_failed", reason: "unconfigured" },
  });
}, 60000);

it("IT-EXAS-06 version fences pause, resume, trigger, deletion and concurrent edits", async () => {
  const { POST, GET: list } =
    await import("@/app/api/v1/ext/projects/[slug]/schedules/route");
  const { GET, PATCH } =
    await import("@/app/api/v1/ext/projects/[slug]/schedules/[scheduleId]/route");
  const { POST: preview } =
    await import("@/app/api/v1/ext/projects/[slug]/schedules/preview/route");
  const { POST: remove } =
    await import("@/app/api/v1/ext/projects/[slug]/schedules/[scheduleId]/delete/route");
  const { POST: now } =
    await import("@/app/api/v1/ext/projects/[slug]/schedules/[scheduleId]/run-now/route");
  const secret = await token(),
    path = "schedules";
  const schedule = {
    taskId,
    cron: "0 9 * * *",
    name: "Daily",
    enabled: true,
    timezone: "UTC",
    overlapPolicy: "skip",
    targetRevision: "0",
  };
  const checked = await preview(
    request(secret, path + "/preview", "POST", schedule),
    root,
  );

  expect((await checked.json()).occurrences).toHaveLength(5);
  const created = await POST(request(secret, path, "POST", schedule), root);

  expect(created.status).toBe(201);
  const { nativeId } = await created.json();
  const target = address(nativeId),
    item = path + "/" + nativeId;

  expect(
    (await (await list(request(secret, path), root)).json()).items,
  ).toMatchObject([{ scheduleId: nativeId, revision: 1 }]);
  const edit = (expectedRevision: number, enabled: boolean) =>
    PATCH(
      request(secret, item, "PATCH", {
        expectedRevision,
        schedule: { ...schedule, enabled },
      }),
      target,
    );
  const drop = (expectedRevision: number) =>
    remove(
      request(secret, item + "/delete", "POST", { expectedRevision }),
      target,
    );
  const pair = await Promise.all([edit(1, false), edit(1, false)]);

  expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await (await GET(request(secret, item), target)).json()).toMatchObject(
    { enabled: false, revision: 2 },
  );
  expect((await drop(1)).status).toBe(409);
  expect((await edit(2, true)).status).toBe(200);
  const key = randomUUID();
  const run = (expectedRevision: number) =>
    now(
      request(secret, item + "/run-now", "POST", { expectedRevision }, key),
      target,
    );

  expect((await run(2)).status).toBe(409);
  const result = await run(3);

  expect(result.status).toBe(200);
  const receipt = await result.json();

  expect(receipt).toMatchObject({
    status: "refused",
    reason: "skipped_unconfigured",
  });
  expect(await (await run(3)).json()).toEqual(receipt);
  expect((await drop(3)).status).toBe(200);
  expect(await (await run(3)).json()).toEqual(receipt);
  const row = await pg.db.execute(
    sql`SELECT schedule_id,manual_operation_id FROM run_schedule_attempts WHERE original_schedule_id=${nativeId}`,
  );

  expect(row.rows).toEqual([
    { schedule_id: null, manual_operation_id: receipt.operationId },
  ]);
});

it("IT-EXAS-08 pages project automations and rejects foreign cursors and invalid previews", async () => {
  const { POST } =
    await import("@/app/api/v1/ext/projects/[slug]/automations/preview/route");
  const { GET } =
    await import("@/app/api/v1/ext/projects/[slug]/automations/route");
  const secret = await token();
  const path = "automations";
  const check = (body: unknown) =>
    POST(
      request(secret, path + "/preview?from=2026-03-08T05:00:00Z", "POST", {
        schedule: body,
      }),
      root,
    );
  const selection = {
    taskId,
    timezone: "America/New_York",
    targetRevision: "0",
  };
  const task = {
    ...selection,
    cron: "30 2 * * *",
    name: "Daily",
    enabled: true,
    overlapPolicy: "skip",
  };
  const reviewed = await check(task);

  expect(reviewed.status).toBe(200);
  expect(await reviewed.json()).toMatchObject({
    nextFireAt: "2026-03-08T07:30:00.000Z",
    dstPolicy: "croner",
  });
  expect((await check({ ...task, engineJob: "tick" })).status).toBe(422);
  expect((await check({ ...task, targetRevision: "2" })).status).toBe(409);
  const once = await check({ ...selection, at: "2026-11-01T01:30:00-05:00" });

  expect(await once.json()).toMatchObject({
    nextFireAt: "2026-11-01T06:30:00.000Z",
    dstPolicy: "later",
  });
  const { POST: create } =
    await import("@/app/api/v1/ext/projects/[slug]/schedules/route");

  expect(
    (await create(request(secret, "schedules", "POST", task), root)).status,
  ).toBe(201);
  const { POST: one } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/route");

  expect(
    (
      await one(
        request(secret, "scheduled-launches", "POST", {
          ...selection,
          at: "2093-05-01T10:00:00Z",
        }),
        root,
      )
    ).status,
  ).toBe(201);
  const page = async (auth: string, cursor?: string) =>
    GET(
      request(
        auth,
        path +
          "?limit=1" +
          (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""),
      ),
      root,
    );
  let cursor: string | undefined;
  const ids = new Set<string>();
  const kinds = new Set<string>();

  do {
    const response = await page(secret, cursor);

    expect(response.status).toBe(200);
    const result = await response.json();

    expect(result.items).toHaveLength(1);
    const row = result.items[0];

    expect(ids.has(row.scheduleId)).toBe(false);
    ids.add(row.scheduleId);
    kinds.add(row.kind);
    cursor = result.nextCursor;
    if (cursor) expect((await page(await token(), cursor)).status).toBe(422);
  } while (cursor);
  expect(kinds).toEqual(new Set(["once", "task"]));
});
