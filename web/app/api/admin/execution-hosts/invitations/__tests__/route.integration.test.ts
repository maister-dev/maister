import { createHash, randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let actorId: string;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/auth", () => ({ auth: () => ({ user: { id: actorId } }) }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({ databaseName: "stage_d_invites" });
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

it("issues private instance-bound invitations and fences cancellation through the admin routes", async () => {
  const { POST } = await import("../route");
  const { DELETE } = await import("../[inviteId]/route");
  const origin = "https://maister.example.test";
  vi.stubEnv("AUTH_URL", origin);
  const url = origin + "/api/admin/execution-hosts/invitations";
  actorId = randomUUID();
  const ownerId = randomUUID();
  await database.pool.query(
    `INSERT INTO users (id, email, role, account_status)
    VALUES ($1, $2, 'member', 'active'), ($3, $4, 'member', 'active')`,
    [actorId, `${actorId}@example.test`, ownerId, `${ownerId}@example.test`],
  );

  const issue = (requestOrigin: string) =>
    POST(
      new Request(url, {
        method: "POST",
        headers: { origin: requestOrigin, "content-type": "application/json" },
        body: JSON.stringify({
          label: "NAT worker",
          owner: { kind: "personal", userId: ownerId },
          ttlSeconds: 60,
        }),
      }),
    );

  expect((await issue(origin)).status).toBe(403);
  await database.pool.query("UPDATE users SET role='admin' WHERE id=$1", [
    actorId,
  ]);
  expect((await issue("https://foreign.example.test")).status).toBe(403);

  const issued = await issue(origin);
  expect(issued.status).toBe(201);
  expect(issued.headers.get("Cache-Control")).toBe("private, no-store");
  expect(issued.headers.get("ETag")).toBe('"1"');
  const { inviteId, invitation, instanceOrigin, expiresAt } =
    await issued.json();
  const {
    rows: [stored],
  } = await database.pool.query(
    `SELECT invite.instance_id, owner_user_id, secret_digest, i.origin, expires_at, issued_at
      FROM execution_host_invitations invite JOIN execution_host_instances i
      ON invite.instance_id=i.instance_id WHERE invite.id=$1`,
    [inviteId],
  );
  expect(instanceOrigin).toBe(origin);
  expect(invitation.split(".").slice(0, 3)).toEqual([
    "eh1",
    stored.instance_id,
    inviteId,
  ]);
  expect(stored.secret_digest).toBe(
    createHash("sha256").update(invitation).digest("hex"),
  );
  expect(stored.owner_user_id).toBe(ownerId);
  expect(stored.origin).toBe(origin);
  expect(stored.expires_at.toISOString()).toBe(expiresAt);
  expect(stored.expires_at.getTime() - stored.issued_at.getTime()).toBe(60_000);

  const cancel = (revision: string) =>
    DELETE(
      new Request(`${url}/${inviteId}`, {
        method: "DELETE",
        headers: { origin, "if-match": revision },
      }),
      { params: Promise.resolve({ inviteId }) },
    );
  expect((await cancel('"2"')).status).toBe(409);
  const cancelled = await cancel('"1"');
  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toEqual({ revision: "2" });
  expect(await (await cancel('"1"')).json()).toEqual({ revision: "2" });
  await database.pool.query(
    "UPDATE users SET account_status='disabled' WHERE id=$1",
    [actorId],
  );
  expect((await cancel('"1"')).status).toBe(403);
});
