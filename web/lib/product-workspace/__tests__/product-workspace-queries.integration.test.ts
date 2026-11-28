import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
const session = vi.hoisted(() => ({ id: "" }));

vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: session.id } }) }));
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: session.id, role: "member" }),
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

let getProjectConversations: typeof import("../conversations").getProjectConversations;
let setPersonalRunArchive: typeof import("../preferences").setPersonalRunArchive;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "product_work_queries",
  });
  ({ getProjectConversations } = await import("../conversations"));
  ({ setPersonalRunArchive } = await import("../preferences"));
}, 180_000);

afterAll(async () => {
  await database?.stop();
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
    ids.push(await seedRun(database.db, { projectId, status: "Done" }));
  }
  await database.pool.query(
    "UPDATE runs SET started_at = '2026-04-01 00:00:00.000123+00' WHERE project_id=$1",
    [projectId],
  );

  session.id = first;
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
  const pending = await seedRun(database.db, { projectId, status: "Pending" });
  await seedRun(database.db, {
    projectId: await seedProject(database.db),
    status: "Running",
  });
  session.id = member;
  const detail = await getProductWorkOverview(projectId);
  expect(detail.working.map((row) => row.id)).toEqual([working]);
  expect(detail.pending.map((row) => row.id)).toEqual([pending]);
  expect(detail.pending[0].host).toBeNull();
  session.id = viewer;
  expect(await getProductWorkOverview(projectId)).toEqual({
    inProgress: [],
    pending: [],
    intents: [],
    working: [],
  });
});
