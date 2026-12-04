import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { closeDb } from "@/lib/db/client";
import { executionHosts, executionHostEnrollments } from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  addProjectMember,
  seedActiveUser,
} from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const auth = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: () => actual.requireActiveUserById(auth.userId),
  };
});

let database: StartedPostgresTestDb;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "stage_d_host_offer",
  });
  vi.stubEnv("DB_URL", database.databaseUrl);
  vi.stubEnv("AUTH_URL", "https://maister.test");
});

afterAll(async () => {
  await closeDb();
  vi.unstubAllEnvs();
  await database?.stop();
});

it("accepts only the owner's current project offer and withdraws its grant while offline", async () => {
  const { PUT, DELETE } = await import("../route");
  const owner = await seedActiveUser(database.db);
  const projectAdmin = await seedActiveUser(database.db);
  const project = await seedProjectRow(database.db);
  await addProjectMember(database.db, {
    projectId: project.id,
    userId: owner,
    role: "member",
  });
  await addProjectMember(database.db, {
    projectId: project.id,
    userId: projectAdmin,
    role: "owner",
  });
  const hostId = randomUUID();
  await database.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHosts).values({
      id: hostId,
      hostKey: `eh_${randomUUID()}`,
      displayName: "Personal workstation",
      kind: "outbound",
      transport: { kind: "outbound" },
      readiness: "unknown",
    });
    await tx
      .insert(executionHostEnrollments)
      .values({
        hostId,
        instanceId: randomUUID(),
        ownerUserId: owner,
        storeId: randomUUID(),
      });
  });
  const path = `/api/me/execution-hosts/${hostId}/offers/${project.id}`;
  const params = {
    params: Promise.resolve({ id: hostId, projectId: project.id }),
  };
  function mutate(method: "PUT" | "DELETE", revision: string) {
    const request = new Request(`https://maister.test${path}`, {
      method,
      headers: { origin: "https://maister.test", "if-match": revision },
    });
    return method === "PUT" ? PUT(request, params) : DELETE(request, params);
  }

  auth.userId = projectAdmin;
  expect((await mutate("PUT", '"0"')).status).toBe(403);
  auth.userId = owner;
  expect((await mutate("PUT", 'W/"0"')).status).toBe(409);
  const offered = await mutate("PUT", '"0"');
  expect(offered.status).toBe(200);
  expect(await offered.json()).toEqual({ revision: "1" });
  expect(await (await mutate("PUT", '"0"')).json()).toEqual({ revision: "1" });

  await database.pool.query(
    `insert into execution_host_project_grants
      (host_id, project_id, revision, offer_revision, approved_by_user_id, repository_id, source_revision, binding_digest)
      values ($1, $2, 1, 1, $3, 'approved-repo', 'approved-source', $4)`,
    [hostId, project.id, projectAdmin, "a".repeat(64)],
  );
  expect((await mutate("DELETE", '"0"')).status).toBe(409);
  expect(await (await mutate("DELETE", '"1"')).json()).toEqual({
    revision: "2",
  });
  expect(await (await mutate("DELETE", '"1"')).json()).toEqual({
    revision: "2",
  });
  expect((await mutate("PUT", '"1"')).status).toBe(409);
  expect(await (await mutate("PUT", '"2"')).json()).toEqual({ revision: "3" });
  expect(
    (
      await database.pool.query(
        `select offer_revision, revoked_at is not null as revoked from execution_host_project_grants
      where host_id=$1 and project_id=$2`,
        [hostId, project.id],
      )
    ).rows,
  ).toEqual([{ offer_revision: "1", revoked: true }]);
});
