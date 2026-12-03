import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { closeDb } from "@/lib/db/client";
import {
  executionHostEnrollments,
  executionHosts,
  projects,
} from "@/lib/db/schema";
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
import { eq } from "drizzle-orm";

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
    databaseName: "stage_d_project_binding",
  });
  vi.stubEnv("DB_URL", database.databaseUrl);
  vi.stubEnv("AUTH_URL", "https://maister.test");
});
afterAll(async () => {
  await closeDb();
  vi.unstubAllEnvs();
  await database?.stop();
});

it("authorizes only the approved project source and rechecks the offer revision on a new binding", async () => {
  const { GET, PATCH } = await import("../route");
  const { PUT: offer, DELETE: withdraw } =
    await import("@/app/api/me/execution-hosts/[id]/offers/[projectId]/route");
  const owner = await seedActiveUser(database.db);
  const projectAdmin = await seedActiveUser(database.db);
  const project = await seedProjectRow(database.db);
  await database.db
    .update(projects)
    .set({ repoUrl: "https://git.example.test/team/project.git" })
    .where(eq(projects.id, project.id));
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
    await tx
      .insert(executionHosts)
      .values({
        id: hostId,
        hostKey: `eh_${randomUUID()}`,
        displayName: "Personal host",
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
  const origin = "https://maister.test";
  const settingsUrl = `${origin}/api/projects/${project.slug}/settings/execution-host/v2`;
  const params = { params: Promise.resolve({ slug: project.slug }) };
  const offerParams = {
    params: Promise.resolve({ id: hostId, projectId: project.id }),
  };
  const offerUrl = `${origin}/api/me/execution-hosts/${hostId}/offers/${project.id}`;
  function settings() {
    return GET(new Request(settingsUrl), params);
  }
  function change(revision: string, binding: unknown) {
    return PATCH(
      new Request(settingsUrl, {
        method: "PATCH",
        headers: {
          origin,
          "if-match": revision,
          "content-type": "application/json",
        },
        body: JSON.stringify(binding),
      }),
      params,
    );
  }
  const requested = {
    kind: "approveBinding",
    binding: {
      hostId,
      repositoryId: project.id,
      sourceRevision: "0",
      offerId: "1",
    },
  };

  auth.userId = owner;
  expect((await settings()).status).toBe(403);
  auth.userId = projectAdmin;
  const beforeOffer = await settings();
  expect(beforeOffer.status).toBe(200);
  expect(await beforeOffer.json()).toMatchObject({
    placement: { kind: "inherit" },
    bindings: [],
  });
  const unofferedTag = beforeOffer.headers.get("etag");
  if (!unofferedTag) throw new Error("The settings response has no revision");
  expect((await change(unofferedTag, requested)).status).toBe(409);

  auth.userId = owner;
  expect(
    (
      await offer(
        new Request(offerUrl, {
          method: "PUT",
          headers: { origin, "if-match": '"0"' },
        }),
        offerParams,
      )
    ).status,
  ).toBe(200);
  auth.userId = projectAdmin;
  const available = await settings();
  expect(await available.json()).toMatchObject({
    bindings: [{ hostId, offerId: "1", sourceRevision: "0", state: "offered" }],
  });
  const offeredTag = available.headers.get("etag");
  if (!offeredTag) throw new Error("The offer response has no revision");
  expect(offeredTag).not.toBe(unofferedTag);
  expect((await change(unofferedTag, requested)).status).toBe(409);
  expect(
    (
      await change(offeredTag, {
        ...requested,
        binding: { ...requested.binding, repositoryId: randomUUID() },
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await change(offeredTag, {
        ...requested,
        binding: { ...requested.binding, sourceRevision: "1" },
      })
    ).status,
  ).toBe(409);
  await database.db
    .update(projects)
    .set({ repoUrl: "/private/web-only/repository" })
    .where(eq(projects.id, project.id));
  const localOnly = await settings();
  const localOnlyTag = localOnly.headers.get("etag");
  if (!localOnlyTag) throw new Error("The local-only response has no revision");
  expect((await change(localOnlyTag, requested)).status).toBe(409);
  await database.db
    .update(projects)
    .set({ repoUrl: "https://git.example.test/team/project.git" })
    .where(eq(projects.id, project.id));
  const approved = await change(offeredTag, requested);
  expect(approved.status).toBe(200);
  expect(await approved.json()).toEqual({ revision: "1" });
  expect(await (await change(offeredTag, requested)).json()).toEqual({
    revision: "1",
  });
  const pending = await settings();
  expect(await pending.json()).toMatchObject({
    bindings: [
      { hostId, state: "pendingApply", grantRevision: "1", appliedAt: null },
    ],
  });
  const approvedTag = pending.headers.get("etag");
  if (!approvedTag) throw new Error("The approval response has no revision");
  const removal = { kind: "removeBinding", hostId, grantRevision: "1" };
  expect(await (await change(approvedTag, removal)).json()).toEqual({
    revision: "1",
  });
  expect(await (await change(approvedTag, removal)).json()).toEqual({
    revision: "1",
  });
  const removed = await settings();
  expect(await removed.json()).toMatchObject({
    bindings: [{ hostId, offerId: "1", state: "offered" }],
  });
  const removedTag = removed.headers.get("etag");
  if (!removedTag) throw new Error("The removal response has no revision");
  expect(removedTag).not.toBe(offeredTag);
  expect((await change(offeredTag, requested)).status).toBe(409);
  expect(await (await change(removedTag, requested)).json()).toEqual({
    revision: "2",
  });

  auth.userId = owner;
  expect(
    (
      await withdraw(
        new Request(offerUrl, {
          method: "DELETE",
          headers: { origin, "if-match": '"1"' },
        }),
        offerParams,
      )
    ).status,
  ).toBe(200);
  auth.userId = projectAdmin;
  const withdrawn = await settings();
  expect(await withdrawn.json()).toMatchObject({ bindings: [] });
  const withdrawnTag = withdrawn.headers.get("etag");
  if (!withdrawnTag) throw new Error("The withdrawal response has no revision");
  expect(withdrawnTag).not.toBe(unofferedTag);
  expect((await change(withdrawnTag, requested)).status).toBe(409);
});
