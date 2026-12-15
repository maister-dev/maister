import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  browserAuthorizationPayloadDigest,
  browserAuthorizationProofBytes,
} from "../../../../../../../runtime/execution-host-enrollment";

import { POST as challenge } from "@/app/api/execution-host/v1/challenge/route";
import { POST as options } from "@/app/api/execution-host/v1/browser/options/route";
import { POST as candidate } from "@/app/api/host-authorization/candidate/route";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import { consumeBrowserAuthorizationProof } from "@/lib/execution-host/enrollment/redemption";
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

it("IT-HBA-03 consumes a verified browser challenge when the business transaction refuses", async () => {
  const attemptId = randomUUID();
  const reply = await challengeFor("browserStatus", attemptId);

  expect(reply.status).toBe(200);
  const { challengeId, nonce } = await reply.json();
  const key = generateKeyPairSync("ed25519");
  const payload = { authorizationId: randomUUID() };
  const input = {
    instanceId,
    attemptId,
    challengeId,
    hostKey: "fixture-host",
    storeId: randomUUID(),
    displayDigest: "d".repeat(64),
    publicKey: key.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
  };
  const signature = sign(
    null,
    browserAuthorizationProofBytes({
      ...input,
      nonce,
      instanceOrigin: origin,
      action: "browserStatus",
      actionPayloadDigest: browserAuthorizationPayloadDigest(payload),
    }),
    key.privateKey,
  ).toString("base64url");
  const proof = { ...input, signature };
  const invoke = async (requestPayload: {
    authorizationId: string;
  }): Promise<Response> => {
    try {
      await consumeBrowserAuthorizationProof(
        database.db,
        proof,
        { action: "browserStatus", payload: requestPayload },
        async () => {
          throw new EnrollmentProblem(
            410,
            "authorization_expired",
            "Fixture expired",
          );
        },
      );
      throw new Error("Expected authorization to refuse");
    } catch (error) {
      return enrollmentError(error, "browserStatus");
    }
  };

  expect((await invoke({ authorizationId: randomUUID() })).status).toBe(401);
  const verified = await invoke(payload);

  expect(verified.status).toBe(410);
  expect(await verified.json()).toMatchObject({
    reason: "authorization_expired",
  });
  expect((await invoke(payload)).status).toBe(401);
});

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
  await database.pool.query(
    `INSERT INTO execution_host_challenges (id,instance_id,action,attempt_id,nonce,expires_at)
     SELECT gen_random_uuid()::text,$1,'browserStatus',gen_random_uuid()::text,'fixture',now()+interval '1 minute'
     FROM generate_series(1,31)`,
    [instanceId],
  );
  const recovery = await Promise.all([
    challengeFor("browserStatus"),
    challengeFor("browserComplete"),
  ]);
  expect(recovery.map(({ status }) => status).sort()).toEqual([200, 429]);
  expect(await recovery.find(({ status }) => status === 429)?.json()).toMatchObject({ reason: "challenge_limit" });
  await database.pool.query(
    `INSERT INTO execution_host_challenges (id,instance_id,action,attempt_id,nonce,expires_at)
     SELECT gen_random_uuid()::text,$1,'authenticate',gen_random_uuid()::text,'fixture',now()+interval '1 minute'
     FROM generate_series(1,895)`,
    [instanceId],
  );
  expect((await challengeFor("authenticate")).status).toBe(200);
  const full = await challengeFor("beginRotation");
  expect(full.status).toBe(429);
  expect(await full.json()).toMatchObject({ reason: "challenge_limit" });
});

it("IT-EDGE-HBA-04 refuses saturated public intake before waiting on an independent instance lock", async () => {
  for (const [kind, limit] of [["browserChallenge", 384], ["browserOptions", 60], ["browserCandidate", 60]] as const) {
    const key = createHash("sha256").update(JSON.stringify([kind, "shared"])).digest("hex");
    await database.pool.query(
      `INSERT INTO execution_host_browser_rate_limits
      (bucket_kind,bucket_key_hash,window_start,hits,expires_at)
    SELECT $1,$2,start_at,$3,start_at+interval '1 minute'
    FROM generate_series(date_trunc('minute',now()),date_trunc('minute',now())+interval '1 minute',interval '1 minute') AS start_at
    ON CONFLICT (bucket_kind,bucket_key_hash,window_start) DO UPDATE SET hits=excluded.hits`,
      [kind, key, limit],
    );
  }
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
    const routeRequest = (pathname: string, body: unknown) => new Request(origin + pathname, {
      method: "POST",
      headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin", "x-maister-host-auth": "1" },
      body: JSON.stringify(body),
    });
    const results = await Promise.race([
      Promise.all([
        challengeFor("browserBind"),
        options(routeRequest("/api/execution-host/v1/browser/options", { protocolVersions: [1] })),
        candidate(routeRequest("/api/host-authorization/candidate", { publicLaunchRef: "A".repeat(43) })),
      ]),
      timeout,
    ]).finally(() => timer.abort());

    if (!results)
      throw new Error("Rate-limit refusal waited on the instance lock");
    for (const [index, result] of results.entries()) {
      expect(result.status).toBe(429);
      const reason = "browser_auth_rate_limited";
      expect(await result.json()).toMatchObject(index === 2 ? { details: { reason } } : { reason });
      const retry = Number(result.headers.get("Retry-After"));
      expect(retry).toBeGreaterThanOrEqual(1);
      expect(retry).toBeLessThanOrEqual(60);
    }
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
    SELECT 'browserManualAccount',ordinal::text,now(),1,now()+interval '1 hour'
    FROM generate_series(1,4095) AS ordinal
  `);
  await database.pool.query(`
    INSERT INTO execution_host_browser_rate_limits (bucket_kind,bucket_key_hash,window_start,hits,expires_at)
    SELECT 'browserManualAccount','old-'||ordinal,now()-interval '1 day',1,now()-interval '1 hour'
    FROM generate_series(1,100) AS ordinal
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
