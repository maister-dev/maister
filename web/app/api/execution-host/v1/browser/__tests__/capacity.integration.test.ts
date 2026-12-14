import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { POST as challenge } from "@/app/api/execution-host/v1/challenge/route";
import {
  chargeHostAuthorizationBudget,
  sweepHostBrowserAuthorization,
} from "@/lib/execution-host/enrollment/browser-limits";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const origin = "https://browser-capacity.example.test";
const instanceId = randomUUID();
let database: StartedPostgresTestDb;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  database = await startMainPostgresTestDb({
    databaseName: "stage_d_browser_capacity",
  });
  await database.pool.query(
    `INSERT INTO execution_host_instances (id,instance_id,origin,personal_registration_enabled)
    VALUES ('singleton',$1,$2,true)`,
    [instanceId, origin],
  );
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

function challengeFor(
  action: string,
  attemptId = randomUUID(),
): Promise<Response> {
  return challenge(
    new Request(origin + "/api/execution-host/v1/challenge", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, attemptId, instanceId }),
    }),
  );
}

it("IT-HBA-02 reserves browser recovery and existing delivery capacity under concurrent issuance", async () => {
  await database.pool.query(
    `INSERT INTO execution_host_challenges (id,instance_id,action,attempt_id,nonce,expires_at)
     SELECT gen_random_uuid()::text,$1,'browserBegin',gen_random_uuid()::text,'fixture',now()+interval '1 minute'
     FROM generate_series(1,95)`,
    [instanceId],
  );
  const competing = await Promise.all([
    challengeFor("browserBegin"),
    challengeFor("browserBegin"),
  ]);

  expect(competing.map(({ status }) => status).sort()).toEqual([200, 429]);
  const blocked = competing.find(({ status }) => status === 429);

  expect(await blocked?.json()).toMatchObject({ reason: "challenge_limit" });
  expect((await challengeFor("browserStatus")).status).toBe(200);
  expect((await challengeFor("authenticate")).status).toBe(200);
});

it("IT-EDGE-HBA-04 refuses a saturated intake bucket before waiting on the instance lock", async () => {
  const key = createHash("sha256")
    .update(JSON.stringify(["browserChallenge", "shared"]))
    .digest("hex");

  await database.pool.query(
    `INSERT INTO execution_host_browser_rate_limits
      (bucket_kind,bucket_key_hash,window_start,hits,expires_at)
    SELECT 'browserChallenge',$1,start_at,384,start_at+interval '1 minute'
    FROM generate_series(date_trunc('minute',now()),date_trunc('minute',now())+interval '1 minute',interval '1 minute') AS start_at
    ON CONFLICT (bucket_kind,bucket_key_hash,window_start) DO UPDATE SET hits=384`,
    [key],
  );
  const client = await database.pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT id FROM execution_host_instances WHERE id='singleton' FOR UPDATE",
    );
    const timer = new AbortController();
    const timeout = delay(1_000, null, { signal: timer.signal }).catch(
      () => null,
    );
    const result = await Promise.race([
      challengeFor("browserBind"),
      timeout,
    ]).finally(() => timer.abort());

    if (!result)
      throw new Error("Rate-limit refusal waited on the instance lock");
    expect(result.status).toBe(429);
    expect(await result.json()).toMatchObject({
      reason: "browser_auth_rate_limited",
    });
    const retry = Number(result.headers.get("Retry-After"));

    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(60);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

it("IT-EDGE-HBA-04 retires bounded batches in expiry order and skips a locked attempt", async () => {
  const { rows } = await database.pool.query<{ id: string }>(
    `
    INSERT INTO execution_host_browser_authorizations (
      id,instance_id,attempt_id,public_launch_ref,host_key,store_id,public_key,key_fingerprint,
      display_label,platform,arch,protocol_version,display_digest,request_digest,discovery_at,policy_revision,
      presentation_mode,state,user_code_lookup_digest,created_at,expires_at
    )
    SELECT id,$1,id,id,'fixture-host',id,'fixture-key',$2,'Fixture','darwin','arm64',1,
      $2,$2,now()-interval '20 minutes',1,'manual','pending',id,now()-interval '20 minutes',
      now()-interval '10 minutes' + ordinal * interval '1 second'
    FROM (SELECT gen_random_uuid()::text AS id,ordinal FROM generate_series(1,102) AS ordinal) attempts
    RETURNING id
  `,
    [instanceId, "d".repeat(64)],
  );
  const oldest = rows[0].id;
  const client = await database.pool.connect();

  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT id FROM execution_host_browser_authorizations WHERE id=$1 FOR UPDATE",
      [oldest],
    );
    expect((await sweepHostBrowserAuthorization(database.db)).expired).toBe(
      100,
    );
    expect(
      (
        await client.query(
          "SELECT state FROM execution_host_browser_authorizations WHERE id=$1",
          [oldest],
        )
      ).rows,
    ).toEqual([{ state: "pending" }]);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  expect((await sweepHostBrowserAuthorization(database.db)).expired).toBe(2);
  const { rows: invalid } = await database.pool.query(
    `
    SELECT id FROM execution_host_browser_authorizations WHERE instance_id=$1
    AND (state<>'expired' OR settled_at IS NULL OR user_code_lookup_digest IS NOT NULL)
  `,
    [instanceId],
  );

  expect(invalid).toHaveLength(0);
});

it("IT-EDGE-HBA-04 bounds distinct database buckets even when expiry cleanup is delayed", async () => {
  await database.pool.query(`
    INSERT INTO execution_host_browser_rate_limits (bucket_kind,bucket_key_hash,window_start,hits,expires_at)
    SELECT 'browserManualAccount',ordinal::text,now()-interval '1 day',1,now()-interval '1 hour'
    FROM generate_series(1,4095) AS ordinal
  `);
  const results = await Promise.allSettled([
    chargeHostAuthorizationBudget(
      database.db,
      "browserManualAccount",
      "fixture-account-a",
    ),
    chargeHostAuthorizationBudget(
      database.db,
      "browserManualAccount",
      "fixture-account-b",
    ),
  ]);

  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const refused = results.find((result) => result.status === "rejected");

  expect(refused?.reason).toMatchObject({
    reason: "browser_auth_rate_limited",
    status: 429,
  });
  expect(
    (await sweepHostBrowserAuthorization(database.db)).deletedBuckets,
  ).toBe(100);
});
