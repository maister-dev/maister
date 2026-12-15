import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  GET,
  PUT,
} from "@/app/api/admin/execution-hosts/personal-registration/route";
import { issueInvitation } from "@/lib/execution-host/enrollment/invitations";
import { hardDeleteAdminUser } from "@/lib/users";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const origin = "https://browser-registration.example.test";
const endpoint = origin + "/api/admin/execution-hosts/personal-registration";
const adminId = randomUUID();
const memberId = randomUUID();
const pendingId = randomUUID();
const user = { id: adminId };
let database: StartedPostgresTestDb;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/auth", () => ({ auth: () => ({ user }) }));

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", "disposable-browser-registration-fixture");
  database = await startMainPostgresTestDb({
    databaseName: "stage_d_registration_policy",
  });
  await database.pool.query(
    `INSERT INTO users (id,email,role,account_status)
     VALUES ($1,$1||'@example.test','admin','active'),($2,$2||'@example.test','member','pending'),
            ($3,$3||'@example.test','member','active')`,
    [adminId, pendingId, memberId],
  );
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

function settingsRequest(
  revision: string,
  enabled: boolean,
  extra: Record<string, string> = {},
): Request {
  return new Request(endpoint, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      origin,
      "sec-fetch-site": "same-origin",
      "if-match": revision,
      ...extra,
    },
    body: JSON.stringify({ enabled }),
  });
}

it("IT-HBA-01 defaults off and serializes the first enable with the first invitation", async () => {
  const initial = await GET(new Request(endpoint));

  expect(initial.status).toBe(200);
  expect(initial.headers.get("ETag")).toBe('"1"');
  expect(await initial.json()).toMatchObject({
    enabled: false,
    instanceId: null,
    policyRevision: "1",
  });
  expect(
    (
      await GET(
        new Request(endpoint, { headers: { authorization: "Bearer fixture" } }),
      )
    ).status,
  ).toBe(403);
  expect(
    (await PUT(settingsRequest('"1"', true, { "sec-fetch-site": "same-site" })))
      .status,
  ).toBe(403);
  user.id = memberId;
  try {
    expect((await PUT(settingsRequest('"1"', true))).status).toBe(403);
  } finally {
    user.id = adminId;
  }

  for (const [variable, value, reason] of [
    ["AUTH_SECRET", undefined, "enrollment_unavailable"],
    ["MAISTER_UPGRADE_MAINTENANCE", "1", "upgrade_maintenance_fence"],
  ] as const) {
    const before = process.env[variable];
    try {
      vi.stubEnv(variable, value);
      const refused = await PUT(settingsRequest('"1"', true));
      expect(refused.status).toBe(503);
      expect(refused.headers.get("Retry-After")).toBe("5");
      expect(await refused.json()).toMatchObject({ details: { reason } });
    } finally {
      vi.stubEnv(variable, before);
    }
  }
  expect((await GET(new Request(endpoint))).headers.get("ETag")).toBe('"1"');

  const [enabled, invitation] = await Promise.all([
    PUT(settingsRequest('"1"', true)),
    issueInvitation(database.db, adminId, {
      label: "Fixture",
      owner: { kind: "instance" },
      ttlSeconds: 300,
    }),
  ]);

  expect(enabled.status).toBe(200);
  const policy = await enabled.json();

  expect(policy).toMatchObject({
    enabled: true,
    policyRevision: "2",
    instanceOrigin: origin,
  });
  expect(invitation.body.invitation.split(".")[1]).toBe(policy.instanceId);
  expect(enabled.headers.get("ETag")).toBe('"2"');
  const stale = await PUT(settingsRequest('"1"', false));

  expect(stale.status).toBe(412);
  expect(await stale.json()).toMatchObject({
    details: { reason: "policy_revision_mismatch", currentRevision: "2" },
  });
  expect((await PUT(settingsRequest('"2"', false))).headers.get("ETag")).toBe(
    '"3"',
  );
  expect((await PUT(settingsRequest('"3"', true))).headers.get("ETag")).toBe(
    '"4"',
  );

  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_updated_by_user_id=$1 WHERE id='singleton'",
    [pendingId],
  );
  await expect(
    hardDeleteAdminUser({ adminUserId: adminId, targetUserId: pendingId }),
  ).rejects.toMatchObject({
    details: { reason: "admin_user_delete_referenced" },
  });
  await database.pool.query("UPDATE execution_host_instances SET personal_registration_updated_by_user_id=NULL WHERE id='singleton'");

  for (const column of ["reviewed_by_user_id", "approved_by_user_id"] as const) {
    const authorizationId = randomUUID();
    await database.pool.query(`INSERT INTO execution_host_browser_authorizations (
       id,instance_id,attempt_id,public_launch_ref,host_key,store_id,public_key,key_fingerprint,
       display_label,platform,arch,protocol_version,display_digest,request_digest,discovery_at,policy_revision,
       presentation_mode,state,expires_at,settled_at,${column}
     ) VALUES ($1,$2,$1,$1,'fixture-host',$1,'fixture-key',$3,'Fixture','darwin','arm64',1,
       $3,$3,now(),4,'manual','cancelled',now()+interval '1 minute',now(),$4)`,
    [authorizationId, policy.instanceId, "d".repeat(64), pendingId]);
    try {
      await expect(hardDeleteAdminUser({ adminUserId: adminId, targetUserId: pendingId })).rejects.toMatchObject({
        details: { reason: "admin_user_delete_referenced" },
      });
    } finally {
      await database.pool.query("DELETE FROM execution_host_browser_authorizations WHERE id=$1", [authorizationId]);
    }
  }
});
