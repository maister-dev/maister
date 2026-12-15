import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import {
  browserAuthorizationPayloadDigest as digest,
  browserAuthorizationProofBytes,
  enrollmentProofBytes,
  type BrowserAuthorizationAction,
} from "../../../../../../../runtime/execution-host-enrollment";

import { POST as createCandidate } from "@/app/api/host-authorization/candidate/route";
import { POST as challenge } from "@/app/api/execution-host/v1/challenge/route";
import { POST as begin } from "@/app/api/execution-host/v1/browser/begin/route";
import { POST as bind } from "@/app/api/execution-host/v1/browser/bind/route";
import { POST as cancel } from "@/app/api/execution-host/v1/browser/cancel/route";
import { POST as options } from "@/app/api/execution-host/v1/browser/options/route";
import { POST as complete } from "@/app/api/execution-host/v1/browser/complete/route";
import { POST as review } from "@/app/api/me/host-authorization/review/route";
import { POST as decision } from "@/app/api/me/host-authorization/decision/route";
import { GET as stream } from "@/app/api/me/host-authorization/stream/route";
import * as schema from "@/lib/db/schema";
import { POST as status } from "@/app/api/execution-host/v1/browser/status/route";
import { POST as enroll } from "@/app/api/execution-host/v1/enroll/route";
import { sweepHostBrowserAuthorization } from "@/lib/execution-host/enrollment/browser-limits";
import { hostReviewSessionTag } from "@/lib/execution-host/enrollment/browser-review";
import { issueInvitation } from "@/lib/execution-host/enrollment/invitations";
import { recordHostRevocation } from "@/lib/execution-host/enrollment/revoke";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const origin = "https://browser-authorization.example.test";
const instanceId = randomUUID();
let database: StartedPostgresTestDb;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
const owner = { id: randomUUID(), sessionIssuedAtMs: Date.now() };
const other = { id: randomUUID(), sessionIssuedAtMs: Date.now() };
let activeActor: {
  id: string;
  sessionIssuedAtMs: number;
  authProvider?: string;
  oidcSub?: string;
  oidcSid?: string;
} = owner;
const browserHeaders = {
  origin,
  "sec-fetch-site": "same-origin",
  "x-maister-host-auth": "1",
  get "x-maister-review-session"() {
    return hostReviewSessionTag({
      id: activeActor.id,
      issuedAt: activeActor.sessionIssuedAtMs,
      provider: activeActor.authProvider,
      oidcSub: activeActor.oidcSub,
      oidcSid: activeActor.oidcSid,
    });
  },
};
const verifyPath = "/api/me/host-authorization/review";
const decidePath = "/api/me/host-authorization/decision";

vi.mock("@/auth", () => ({ auth: () => ({ user: activeActor }) }));

function request(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return new Request(origin + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", "disposable-browser-authorization-fixture");
  database = await startMainPostgresTestDb({
    databaseName: "stage_d_browser_authorization",
  });
  await database.pool.query(
    "INSERT INTO execution_host_instances (id,instance_id,origin) VALUES ('singleton',$1,$2)",
    [instanceId, origin],
  );
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

beforeEach(async () => {
  activeActor = owner;
  await database.pool.query("DELETE FROM execution_host_browser_rate_limits");
});

function createConnector(serverTime: string, policyRevision: string) {
  const key = generateKeyPairSync("ed25519");
  const attemptId = randomUUID();
  const display = {
    label: "Fixture computer",
    platform: "darwin",
    arch: "arm64",
    protocolVersion: 1,
  };
  const identity = {
    instanceId,
    attemptId,
    hostKey: `fixture-${randomUUID()}`,
    storeId: randomUUID(),
    displayDigest: digest(display),
    publicKey: key.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
  };

  async function signed(
    action: BrowserAuthorizationAction,
    payload: Readonly<Record<string, unknown>>,
  ) {
    const issued = await challenge(
      request("/api/execution-host/v1/challenge", {
        instanceId,
        attemptId,
        action,
      }),
    );

    expect(issued.status).toBe(200);
    const { challengeId, nonce } = await issued.json();
    const signature = sign(
      null,
      browserAuthorizationProofBytes({
        ...identity,
        instanceOrigin: origin,
        challengeId,
        nonce,
        action,
        actionPayloadDigest: digest(payload),
      }),
      key.privateKey,
    ).toString("base64url");

    return { ...identity, challengeId, signature };
  }
  const launchGeneration = randomBytes(32).toString("base64url");
  const discovery = { discoveryAt: serverTime, policyRevision };

  async function prepareStart(attachment: {
    mode: "manual" | "loopback";
    previousLaunchGeneration: string | null;
    launchGeneration?: string;
    loopbackPort?: number;
  }) {
    const proof = await signed("browserBegin", {
      ...discovery,
      presentationMode: attachment.mode,
      launchGeneration: attachment.launchGeneration ?? null,
      loopbackPort: attachment.loopbackPort ?? null,
      previousLaunchGeneration: attachment.previousLaunchGeneration,
    });

    return { ...proof, ...display, ...discovery, presentation: attachment };
  }

  async function start(attachment: Parameters<typeof prepareStart>[0]) {
    return begin(
      request(
        "/api/execution-host/v1/browser/begin",
        await prepareStart(attachment),
      ),
    );
  }

  async function prepareInvitation(invitation: string) {
    const issued = await challenge(
      request("/api/execution-host/v1/challenge", {
        instanceId,
        attemptId,
        action: "enroll",
      }),
    );

    expect(issued.status).toBe(200);
    const { challengeId, nonce } = await issued.json();
    const { hostKey, storeId, publicKey } = identity;
    const proof = {
      instanceId,
      attemptId,
      challengeId,
      hostKey,
      storeId,
      publicKey,
    };
    const signature = sign(
      null,
      enrollmentProofBytes({
        ...proof,
        instanceOrigin: origin,
        nonce,
        invitationDigest: createHash("sha256").update(invitation).digest("hex"),
      }),
      key.privateKey,
    ).toString("base64url");

    return { ...proof, signature, invitation };
  }

  return {
    signed,
    start,
    prepareStart,
    prepareInvitation,
    launchGeneration,
    attemptId,
  };
}

async function saturateMutationBudget(kind: string) {
  const hash = createHash("sha256")
    .update(JSON.stringify([kind, "shared"]))
    .digest("hex");

  await database.pool.query(
    `INSERT INTO execution_host_browser_rate_limits (bucket_kind,bucket_key_hash,window_start,hits,expires_at)
    SELECT $1,$2,bucket,10,bucket+interval '1 minute'
    FROM generate_series(date_trunc('minute',now()),date_trunc('minute',now())+interval '1 minute',interval '1 minute') bucket
    ON CONFLICT (bucket_kind,bucket_key_hash,window_start) DO UPDATE SET hits=excluded.hits`,
    [kind, hash],
  );
}

async function browserDiscovery(): Promise<{
  serverTime: string;
  policyRevision: string;
}> {
  const response = await options(
    request("/api/execution-host/v1/browser/options", {
      protocolVersions: [1],
    }),
  );

  expect(response.status).toBe(200);

  return response.json();
}

async function waitForEnrollmentLocks(
  queryTable: string,
  expected: number,
): Promise<void> {
  await expect
    .poll(async () => {
      const { rows } = await database.pool.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1`,
        [`%${queryTable}%`],
      );

      return rows[0].waiting;
    })
    .toBe(expected);
}

async function orderEnrollmentMutations(
  firstOperation: () => Promise<Response>,
  secondOperation: () => Promise<Response>,
): Promise<Response[]> {
  const client = await database.pool.connect();
  const responses: Promise<Response>[] = [];

  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT id FROM execution_host_instances WHERE id='singleton' FOR UPDATE",
    );
    responses.push(firstOperation());
    await waitForEnrollmentLocks("execution_host_instances", 1);
    responses.push(secondOperation());
    await waitForEnrollmentLocks("execution_host_instances", 2);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }

  return Promise.all(responses);
}

it("IT-HBA-04 IT-EDGE-HBA-02 negotiates, binds one browser and fences stale or cancelled attempts", async () => {
  const optionsPath = "/api/execution-host/v1/browser/options";

  expect(
    (await options(request(optionsPath, { protocolVersions: [1] }))).status,
  ).toBe(403);
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true WHERE id='singleton'",
  );
  expect(
    (await options(request(optionsPath, { protocolVersions: [9] }))).status,
  ).toBe(426);
  const secret = process.env.AUTH_SECRET;

  try {
    vi.stubEnv("AUTH_SECRET", undefined);
    const unavailable = await options(
      request(optionsPath, { protocolVersions: [1] }),
    );

    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("Retry-After")).toBe("5");
    expect(await unavailable.json()).toMatchObject({
      reason: "enrollment_unavailable",
    });
  } finally {
    vi.stubEnv("AUTH_SECRET", secret);
  }
  const negotiated = await options(
    request(optionsPath, { protocolVersions: [1, 9] }),
  );

  expect(negotiated.status).toBe(200);
  const { serverTime, policyRevision } = await negotiated.json();

  const { signed, start, launchGeneration } = createConnector(
    serverTime,
    policyRevision,
  );
  const initial = {
    mode: "loopback",
    previousLaunchGeneration: null,
    launchGeneration,
    loopbackPort: 51902,
  } as const;
  const created = await start(initial);

  expect(created.status).toBe(201);
  const first = await created.json();
  const repeated = await start(initial);

  expect(repeated.status).toBe(200);
  const retry = await repeated.json();

  expect(retry.authorizationId).toBe(first.authorizationId);
  expect(retry.userCode === first.userCode).toBe(true);

  const candidateHeaders = {
    origin,
    "sec-fetch-site": "same-origin",
    "x-maister-host-auth": "1",
  };
  const candidatePath = "/api/host-authorization/candidate";

  expect(
    (
      await createCandidate(
        request(
          candidatePath,
          { publicLaunchRef: first.publicLaunchRef },
          { origin },
        ),
      )
    ).status,
  ).toBe(403);
  const candidateResponse = await createCandidate(
    request(
      candidatePath,
      { publicLaunchRef: first.publicLaunchRef },
      candidateHeaders,
    ),
  );

  expect(candidateResponse.status).toBe(201);
  const attributes = new Set(
    candidateResponse.headers
      .get("set-cookie")
      ?.split(";")
      .slice(1)
      .map((attribute) => attribute.trim().toLowerCase()),
  );

  expect(
    ["secure", "httponly", "samesite=lax", "path=/"].every((attribute) =>
      attributes.has(attribute),
    ),
  ).toBe(true);
  const candidate = await candidateResponse.json();
  const createForLaunch = () =>
    createCandidate(
      request(
        candidatePath,
        { publicLaunchRef: first.publicLaunchRef },
        candidateHeaders,
      ),
    );
  const additional = await Promise.all([
    createForLaunch(),
    createForLaunch(),
    createForLaunch(),
  ]);

  expect(additional.map(({ status }) => status).sort()).toEqual([
    201, 201, 429,
  ]);
  const limited = additional.find(({ status }) => status === 429)!;

  expect(limited.headers.get("retry-after")).toBe("5");
  const secondCandidate = await additional
    .find(({ status }) => status === 201)!
    .json();
  const bindCandidate = async (candidateChallenge: string) => {
    const binding = {
      authorizationId: first.authorizationId,
      launchGeneration,
      candidateChallenge,
    };

    return bind(
      request("/api/execution-host/v1/browser/bind", {
        ...(await signed("browserBind", binding)),
        ...binding,
      }),
    );
  };
  const winner = await bindCandidate(candidate.publicChallenge);

  expect(winner.status).toBe(200);
  const bound = await winner.json();

  expect((await bindCandidate(secondCandidate.publicChallenge)).status).toBe(
    409,
  );
  expect(await (await bindCandidate(candidate.publicChallenge)).json()).toEqual(
    bound,
  );

  const manual = {
    mode: "manual",
    previousLaunchGeneration: launchGeneration,
  } as const;
  const replacement = await start(manual);

  expect(replacement.status).toBe(200);
  const replaced = await replacement.json();

  expect(replaced.presentationGeneration).toBe(2);
  expect(replaced.expiresAt).toBe(first.expiresAt);
  expect(replaced.userCode === first.userCode).toBe(false);
  expect(
    (
      await createCandidate(
        request(
          candidatePath,
          { publicLaunchRef: first.publicLaunchRef },
          candidateHeaders,
        ),
      )
    ).status,
  ).toBe(404);

  const selection = { authorizationId: first.authorizationId };

  expect(
    await (
      await cancel(
        request("/api/execution-host/v1/browser/cancel", {
          ...(await signed("browserCancel", selection)),
          ...selection,
        }),
      )
    ).json(),
  ).toEqual({ state: "cancelled" });
  expect(
    await (
      await status(
        request("/api/execution-host/v1/browser/status", {
          ...(await signed("browserStatus", selection)),
          ...selection,
        }),
      )
    ).json(),
  ).toEqual({ state: "terminal", reason: "authorization_cancelled" });
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS count FROM execution_host_enrollments WHERE instance_id=$1",
        [instanceId],
      )
    ).rows,
  ).toEqual([{ count: 0 }]);
  const expired = createConnector(
    new Date(Date.parse(serverTime) - 90_000).toISOString(),
    policyRevision,
  );
  const expiredResponse = await expired.start({
    mode: "manual",
    previousLaunchGeneration: null,
  });

  expect(expiredResponse.status).toBe(409);
  expect(await expiredResponse.json()).toMatchObject({
    reason: "discovery_window_expired",
  });
  const stopped = createConnector(serverTime, policyRevision);
  const empty = { authorizationId: null };
  const earlyCancel = await cancel(
    request("/api/execution-host/v1/browser/cancel", {
      ...(await stopped.signed("browserCancel", empty)),
      ...empty,
    }),
  );

  expect(await earlyCancel.json()).toEqual({ state: "cancelled" });
  const refused = await stopped.start({
    mode: "manual",
    previousLaunchGeneration: null,
  });

  expect(refused.status).toBe(410);
  expect(await refused.json()).toMatchObject({
    reason: "authorization_cancelled",
  });
});

it("IT-HBA-05 IT-HBA-06 IT-HBA-11 IT-EDGE-HBA-03 binds approval to the browser session and recovers exactly one personal host", async () => {
  await database.pool.query(
    "INSERT INTO users (id,email,role,account_status) VALUES ($1,$1||'@example.test','member','active'),($2,$2||'@example.test','member','active')",
    [owner.id, other.id],
  );
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true WHERE id='singleton'",
  );
  const { serverTime, policyRevision } = await (
    await options(
      request("/api/execution-host/v1/browser/options", {
        protocolVersions: [1],
      }),
    )
  ).json();
  const { signed, start } = createConnector(serverTime, policyRevision);
  const started = await start({
    mode: "manual",
    previousLaunchGeneration: null,
  });

  expect(started.status).toBe(201);
  const pending = await started.json();
  const enter = { mode: "manual", userCode: pending.userCode };
  const renderedPage = { ...browserHeaders };

  activeActor = other;
  const stale = await review(request(verifyPath, enter, renderedPage));

  activeActor = owner;
  expect(stale.status).toBe(403);
  expect(
    (
      await database.pool.query(
        "SELECT state FROM execution_host_browser_authorizations WHERE id=$1",
        [pending.authorizationId],
      )
    ).rows[0].state,
  ).toBe("pending");
  const reviewed = await review(request(verifyPath, enter, browserHeaders));

  expect(reviewed.status).toBe(200);
  const confirmation = await reviewed.json();

  expect(confirmation.display.userCode === pending.userCode).toBe(true);
  expect(confirmation.owner).toBe(owner.id + "@example.test");
  expect(confirmation.display.label).toBe("Fixture computer");
  const cookie = reviewed.headers.get("set-cookie")?.split(";")[0];

  if (!cookie) throw new Error("Review cookie missing");

  activeActor = other;
  try {
    const wrong = await review(request(verifyPath, enter, browserHeaders));

    expect(wrong.status).toBe(404);
    expect(await wrong.json()).toMatchObject({
      details: { reason: "authorization_unavailable" },
    });
  } finally {
    activeActor = owner;
  }

  const approval = {
    reviewId: confirmation.reviewId,
    reviewRevision: confirmation.reviewRevision,
    decisionNonce: confirmation.decisionNonce,
    expectedDisplayDigest: confirmation.displayDigest,
    decision: "connect",
  };

  owner.sessionIssuedAtMs++;
  try {
    expect(
      (
        await decision(
          request(decidePath, approval, { ...browserHeaders, cookie }),
        )
      ).status,
    ).toBe(404);
  } finally {
    owner.sessionIssuedAtMs--;
  }
  expect(
    (
      await decision(
        request(decidePath, approval, {
          ...browserHeaders,
          cookie,
          origin: "https://unrelated.example.test",
        }),
      )
    ).status,
  ).toBe(403);
  for (const [change, reason] of [
    [{ expectedDisplayDigest: "0".repeat(64) }, "review_revision_stale"],
    [{ decisionNonce: "A".repeat(43) }, "decision_nonce_invalid"],
  ] as const) {
    const refused = await decision(
      request(
        decidePath,
        { ...approval, ...change },
        { ...browserHeaders, cookie },
      ),
    );

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ details: { reason } });
  }
  const accepted = await decision(
    request(decidePath, approval, { ...browserHeaders, cookie }),
  );

  expect(accepted.status).toBe(200);
  const approved = await accepted.json();

  expect(approved.state).toBe("approved");
  expect(
    await (
      await decision(
        request(decidePath, approval, { ...browserHeaders, cookie }),
      )
    ).json(),
  ).toEqual(approved);
  expect(
    (
      await decision(
        request(
          decidePath,
          { ...approval, decision: "reject" },
          { ...browserHeaders, cookie },
        ),
      )
    ).status,
  ).toBe(409);

  const lookup = { authorizationId: pending.authorizationId };
  const poll = await status(
    request("/api/execution-host/v1/browser/status", {
      ...(await signed("browserStatus", lookup)),
      ...lookup,
    }),
  );

  expect(poll.status).toBe(200);
  const { decisionWitness } = await poll.json();
  const payload = { ...lookup, decisionWitness };
  const completePath = "/api/execution-host/v1/browser/complete";
  const foreignWitness = {
    ...lookup,
    decisionWitness: randomBytes(32).toString("base64url"),
  };
  const invalidWitness = await complete(
    request(completePath, {
      ...(await signed("browserComplete", foreignWitness)),
      ...foreignWitness,
    }),
  );

  expect(invalidWitness.status).toBe(409);
  expect(await invalidWitness.json()).toMatchObject({
    reason: "authorization_not_approved",
  });
  const maintenance = process.env.MAISTER_UPGRADE_MAINTENANCE;

  try {
    vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", "1");
    const paused = await complete(
      request(completePath, {
        ...(await signed("browserComplete", payload)),
        ...payload,
      }),
    );

    expect(paused.status).toBe(503);
    expect(paused.headers.get("Retry-After")).toBe("5");
    expect(await paused.json()).toMatchObject({
      reason: "upgrade_maintenance_fence",
    });
  } finally {
    vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", maintenance);
  }
  const superseded = await signed("browserComplete", payload);
  const proof = await signed("browserComplete", payload);
  const finish = (requestProof: typeof proof) =>
    complete(
      request("/api/execution-host/v1/browser/complete", {
        ...requestProof,
        ...payload,
      }),
    );

  expect((await finish(superseded)).status).toBe(401);
  const results = await Promise.all([finish(proof), finish(proof)]);

  expect(results.map(({ status }) => status).sort()).toEqual([201, 401]);
  const first = results.find(({ status }) => status === 201);
  const receipt = await first?.json();

  expect(typeof receipt.hostId).toBe("string");
  const alreadyCommitted = await decision(
    request(decidePath, approval, { ...browserHeaders, cookie }),
  );

  expect(alreadyCommitted.status).toBe(200);
  expect(await alreadyCommitted.json()).toEqual(approved);

  const abandoned = createConnector(serverTime, policyRevision);
  const noAttempt = { authorizationId: null };

  expect(
    (
      await cancel(
        request("/api/execution-host/v1/browser/cancel", {
          ...(await abandoned.signed("browserCancel", noAttempt)),
          ...noAttempt,
        }),
      )
    ).status,
  ).toBe(200);
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=false,personal_registration_policy_revision=personal_registration_policy_revision+1",
  );
  // Insert a historical snapshot of this fixture receipt while preserving identity and foreign keys.
  await database.pool.query(
    `WITH snapshot AS (
    DELETE FROM execution_host_browser_authorizations WHERE id=$1 RETURNING *
  ) INSERT INTO execution_host_browser_authorizations
    SELECT (jsonb_populate_record(NULL::execution_host_browser_authorizations,
      to_jsonb(snapshot) || jsonb_build_object('created_at',now()-interval '25 hours',
        'expires_at',now()-interval '24 hours'))).* FROM snapshot`,
    [lookup.authorizationId],
  );
  const recovered = await status(
    request("/api/execution-host/v1/browser/status", {
      ...(await signed("browserStatus", lookup)),
      ...lookup,
    }),
  );

  expect(await recovered.json()).toEqual({
    state: "committed",
    credential: receipt,
  });
  const again = await complete(
    request("/api/execution-host/v1/browser/complete", {
      ...(await signed("browserComplete", payload)),
      ...payload,
    }),
  );

  expect(again.status).toBe(200);
  expect(await again.json()).toEqual(receipt);
  await database.pool.query(
    `UPDATE execution_host_browser_authorizations SET settled_at=now()-interval '25 hours'
    WHERE id=$1 OR attempt_id=$2`,
    [lookup.authorizationId, abandoned.attemptId],
  );
  expect(
    (await sweepHostBrowserAuthorization(database.db)).deletedAttempts,
  ).toBe(1);
  expect(
    (
      await database.pool.query(
        "SELECT state FROM execution_host_browser_authorizations WHERE id=$1 OR attempt_id=$2",
        [lookup.authorizationId, abandoned.attemptId],
      )
    ).rows,
  ).toEqual([{ state: "committed" }]);
  expect(
    (
      await database.pool.query(
        `SELECT owner_user_id,
     (SELECT count(*)::int FROM execution_host_credentials c WHERE c.host_id=e.host_id) AS credentials,
     (SELECT count(*)::int FROM execution_host_project_offers o WHERE o.host_id=e.host_id) AS offers,
     (SELECT count(*)::int FROM execution_host_project_grants g WHERE g.host_id=e.host_id) AS grants
     FROM execution_host_enrollments e WHERE e.instance_id=$1`,
        [instanceId],
      )
    ).rows,
  ).toEqual([
    { owner_user_id: owner.id, credentials: 1, offers: 0, grants: 0 },
  ]);

  await database.pool.query(
    "UPDATE users SET account_status='disabled' WHERE id=$1",
    [owner.id],
  );
  const suspended = await status(
    request("/api/execution-host/v1/browser/status", {
      ...(await signed("browserStatus", lookup)),
      ...lookup,
    }),
  );

  expect(suspended.status).toBe(403);
  expect(await suspended.json()).toMatchObject({
    reason: "host_owner_inactive",
  });
  await database.pool.query(
    "UPDATE users SET account_status='active' WHERE id=$1",
    [owner.id],
  );
  const recoveryProof = await signed("browserComplete", payload);
  const acquired = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const revocation = drizzle(database.pool, { schema }).transaction(
    async (tx) => {
      await tx
        .select({ hostId: schema.executionHostEnrollments.hostId })
        .from(schema.executionHostEnrollments)
        .where(eq(schema.executionHostEnrollments.hostId, receipt.hostId))
        .for("update");
      acquired.resolve();
      await release.promise;
      await recordHostRevocation(tx, receipt.hostId, 1n, new Date());
    },
  );
  let replayAfterRevocation: Promise<Response>;

  try {
    await Promise.race([acquired.promise, revocation]);
    replayAfterRevocation = complete(
      request(completePath, { ...recoveryProof, ...payload }),
    );
    await waitForEnrollmentLocks("execution_host_enrollments", 1);
  } finally {
    release.resolve();
    await revocation;
  }
  const replayed = await replayAfterRevocation;

  expect(replayed.status).toBe(403);
  expect(await replayed.json()).toMatchObject({ reason: "credential_revoked" });
  const revoked = await status(
    request("/api/execution-host/v1/browser/status", {
      ...(await signed("browserStatus", lookup)),
      ...lookup,
    }),
  );

  expect(revoked.status).toBe(403);
  expect(await revoked.json()).toMatchObject({ reason: "credential_revoked" });
}, 15_000);

it("IT-EDGE-HBA-04 limits new attempt creation independently of invalid proofs and idempotent presentations", async () => {
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true WHERE id='singleton'",
  );
  const { serverTime, policyRevision } = await browserDiscovery();
  const owner = createConnector(serverTime, policyRevision);
  const next = createConnector(serverTime, policyRevision);
  const manual = { mode: "manual", previousLaunchGeneration: null } as const;
  const first = await owner.start(manual);

  expect(first.status).toBe(201);
  const presentation = await first.json();

  await saturateMutationBudget("browserBegin");

  const pending = await next.prepareStart(manual);
  const invalid = await begin(
    request("/api/execution-host/v1/browser/begin", {
      ...pending,
      challengeId: randomUUID(),
    }),
  );

  expect(invalid.status).toBe(401);
  const refused = await begin(
    request("/api/execution-host/v1/browser/begin", pending),
  );

  expect(refused.status).toBe(429);
  expect(await refused.json()).toMatchObject({
    reason: "browser_auth_rate_limited",
  });
  expect(
    (await begin(request("/api/execution-host/v1/browser/begin", pending)))
      .status,
  ).toBe(401);

  const replay = await owner.start(manual);

  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(presentation);
});

it("IT-EDGE-HBA-04 avoids unused cancellation storage while disabled and bounds cancellation markers separately", async () => {
  const cancelPath = "/api/execution-host/v1/browser/cancel";

  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=false WHERE id='singleton'",
  );
  const payload = { authorizationId: null };
  const connector = createConnector(new Date().toISOString(), "1");
  const audit = () =>
    database.pool.query(
      "SELECT 1 FROM execution_host_browser_authorizations WHERE attempt_id=$1",
      [connector.attemptId],
    );
  const disabled = await cancel(
    request(cancelPath, {
      ...(await connector.signed("browserCancel", payload)),
      ...payload,
    }),
  );

  expect(disabled.status).toBe(200);
  expect(await disabled.json()).toEqual({ state: "cancelled" });
  expect((await audit()).rowCount).toBe(0);

  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true WHERE id='singleton'",
  );
  await saturateMutationBudget("browserCancelBeforeBegin");
  const saturated = await cancel(
    request(cancelPath, {
      ...(await connector.signed("browserCancel", payload)),
      ...payload,
    }),
  );

  expect(saturated.status).toBe(429);
  expect(await saturated.json()).toMatchObject({
    reason: "browser_auth_rate_limited",
  });
  expect((await audit()).rowCount).toBe(0);
});

it("IT-EDGE-HBA-07 permits a signed request to settle a retired unused authorization", async () => {
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true WHERE id='singleton'",
  );
  const { serverTime, policyRevision } = await browserDiscovery();
  const connector = createConnector(serverTime, policyRevision);
  const presentation = await connector.start({
    mode: "manual",
    previousLaunchGeneration: null,
  });

  expect(presentation.status).toBe(201);
  const { authorizationId } = await presentation.json();
  const lookup = { authorizationId };
  const requestStatus = () =>
    connector.signed("browserStatus", lookup).then((proof) =>
      status(
        request("/api/execution-host/v1/browser/status", {
          ...proof,
          ...lookup,
        }),
      ),
    );
  const requestCancel = () =>
    connector.signed("browserCancel", lookup).then((proof) =>
      cancel(
        request("/api/execution-host/v1/browser/cancel", {
          ...proof,
          ...lookup,
        }),
      ),
    );

  expect(await (await requestCancel()).json()).toEqual({ state: "cancelled" });
  await database.pool.query(
    "UPDATE execution_host_browser_authorizations SET settled_at=now()-interval '25 hours' WHERE id=$1",
    [authorizationId],
  );
  expect(
    (await sweepHostBrowserAuthorization(database.db)).deletedAttempts,
  ).toBe(1);
  const current = await requestStatus();

  expect(current.status).toBe(200);
  expect(await current.json()).toEqual({
    state: "terminal",
    reason: "authorization_expired",
  });
  const cancelled = await requestCancel();

  expect(cancelled.status).toBe(200);
  expect(await cancelled.json()).toEqual({ state: "expired" });
  expect(
    (
      await database.pool.query(
        "SELECT 1 FROM execution_host_browser_authorizations WHERE attempt_id=$1",
        [connector.attemptId],
      )
    ).rowCount,
  ).toBe(0);
});

it("IT-EDGE-HBA-04 excludes expired and invalidated attempts from active capacity", async () => {
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true, personal_registration_policy_revision=5 WHERE id='singleton'",
  );
  function seedOpenAttempts(
    count: number,
    revision: number,
    expiresAt: string,
  ) {
    return database.pool.query(
      `INSERT INTO execution_host_browser_authorizations (
      id,instance_id,attempt_id,public_launch_ref,host_key,store_id,public_key,key_fingerprint,
      display_label,platform,arch,protocol_version,display_digest,request_digest,discovery_at,policy_revision,
      presentation_mode,state,user_code_lookup_digest,created_at,expires_at
    ) SELECT id,$1,id,id,'fixture-host',id,'fixture-key',$2,'Fixture','darwin','arm64',1,
        $2,$2,now()-interval '2 minutes',$3,'manual','pending',id,now()-interval '2 minutes',now()+$4::interval
      FROM (SELECT gen_random_uuid()::text AS id FROM generate_series(1,$5)) attempts`,
      [instanceId, "d".repeat(64), revision, expiresAt, count],
    );
  }
  await seedOpenAttempts(128, 5, "-1 minute");
  await seedOpenAttempts(128, 4, "1 minute");
  try {
    const { serverTime, policyRevision } = await browserDiscovery();
    const connector = createConnector(serverTime, policyRevision);
    const first = await connector.start({
      mode: "manual",
      previousLaunchGeneration: null,
    });

    expect(first.status).toBe(201);
    await seedOpenAttempts(128, 5, "1 minute");
    const extra = await createConnector(serverTime, policyRevision).start({
      mode: "manual",
      previousLaunchGeneration: null,
    });

    expect(extra.status).toBe(429);
    expect(await extra.json()).toMatchObject({
      reason: "browser_auth_rate_limited",
    });
    expect((await sweepHostBrowserAuthorization(database.db)).expired).toBe(
      100,
    );
    expect(
      (await sweepHostBrowserAuthorization(database.db)).invalidated,
    ).toBeGreaterThan(0);
    expect(
      (
        await database.pool
          .query(`SELECT 1 FROM execution_host_browser_authorizations
      WHERE public_key='fixture-key' AND state='policy_invalid' AND user_code_lookup_digest IS NULL`)
      ).rowCount,
    ).toBeGreaterThan(0);
  } finally {
    await database.pool.query(
      "DELETE FROM execution_host_browser_authorizations WHERE public_key='fixture-key'",
    );
  }
});

async function approvedBrowserConnector() {
  const actor = { id: randomUUID(), sessionIssuedAtMs: Date.now() };

  await database.pool.query(
    "INSERT INTO users (id,email,role,account_status) VALUES ($1,$1||'@example.test','admin','active')",
    [actor.id],
  );
  activeActor = actor;
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true WHERE id='singleton'",
  );
  const { serverTime, policyRevision } = await browserDiscovery();
  const connector = createConnector(serverTime, policyRevision);
  const attempt = await connector.start({
    mode: "manual",
    previousLaunchGeneration: null,
  });

  expect(attempt.status).toBe(201);
  const { userCode, authorizationId } = await attempt.json();
  const claimed = await review(
    request(verifyPath, { mode: "manual", userCode }, browserHeaders),
  );

  expect(claimed.status).toBe(200);
  const { reviewId, reviewRevision, decisionNonce, displayDigest } =
    await claimed.json();
  const cookie = claimed.headers.get("set-cookie")!.split(";")[0];

  expect(
    (
      await decision(
        request(
          decidePath,
          {
            reviewId,
            reviewRevision,
            decisionNonce,
            expectedDisplayDigest: displayDigest,
            decision: "connect",
          },
          { ...browserHeaders, cookie },
        ),
      )
    ).status,
  ).toBe(200);
  const lookup = { authorizationId };
  const { decisionWitness } = await (
    await status(
      request("/api/execution-host/v1/browser/status", {
        ...(await connector.signed("browserStatus", lookup)),
        ...lookup,
      }),
    )
  ).json();
  const activation = { ...lookup, decisionWitness };

  return { actor, connector, lookup, activation };
}

it.each(["complete", "cancel"] as const)(
  "IT-EDGE-HBA-03 holds cancellation and completion behind the instance lock (%s first)",
  async (firstOperation) => {
    const { actor, connector, lookup, activation } =
      await approvedBrowserConnector();
    const [approving, cancelling] = await Promise.all([
      connector.signed("browserComplete", activation),
      connector.signed("browserCancel", lookup),
    ]);
    const operations = {
      complete: () =>
        complete(
          request("/api/execution-host/v1/browser/complete", {
            ...approving,
            ...activation,
          }),
        ),
      cancel: () =>
        cancel(
          request("/api/execution-host/v1/browser/cancel", {
            ...cancelling,
            ...lookup,
          }),
        ),
    };
    const [first, second] = await orderEnrollmentMutations(
      operations[firstOperation],
      operations[firstOperation === "complete" ? "cancel" : "complete"],
    );
    const [approved, cancelled] =
      firstOperation === "complete" ? [first, second] : [second, first];

    expect(cancelled.status).toBe(200);
    const owned = (
      await database.pool.query(
        "SELECT host_id FROM execution_host_enrollments WHERE owner_user_id=$1",
        [actor.id],
      )
    ).rows;

    if (firstOperation === "complete") {
      expect(approved.status).toBe(201);
      const receipt = await approved.json();

      expect(await cancelled.json()).toEqual(receipt);
      expect(owned).toEqual([{ host_id: receipt.hostId }]);
    } else {
      expect(approved.status).toBe(410);
      expect(await approved.json()).toMatchObject({
        reason: "authorization_cancelled",
      });
      expect(await cancelled.json()).toEqual({ state: "cancelled" });
      expect(owned).toEqual([]);
    }
  },
  15_000,
);

it.each(["browser", "invitation"] as const)(
  "IT-EDGE-HBA-03 browser and invitation serialize enrollment of the same identity (%s first)",
  async (firstOperation) => {
    const { actor, connector, activation } = await approvedBrowserConnector();
    const issued = await issueInvitation(database.db, actor.id, {
      label: "Fixture computer",
      owner: { kind: "personal", userId: actor.id },
      ttlSeconds: 300,
    });
    const [browser, invitation] = await Promise.all([
      connector.signed("browserComplete", activation),
      connector.prepareInvitation(issued.body.invitation),
    ]);
    const operations = {
      browser: () =>
        complete(
          request("/api/execution-host/v1/browser/complete", {
            ...browser,
            ...activation,
          }),
        ),
      invitation: () =>
        enroll(request("/api/execution-host/v1/enroll", invitation)),
    };
    const [accepted, refused] = await orderEnrollmentMutations(
      operations[firstOperation],
      operations[firstOperation === "browser" ? "invitation" : "browser"],
    );

    expect(accepted.status).toBe(201);
    const receipt = await accepted.json();

    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      reason: "enrollment_identity_conflict",
    });
    const { rows } = await database.pool.query(
      `SELECT e.host_id,c.id AS credential_id FROM execution_host_enrollments e
    JOIN execution_host_credentials c ON e.host_id=c.host_id WHERE e.owner_user_id=$1`,
      [actor.id],
    );

    expect(rows).toEqual([
      { host_id: receipt.hostId, credential_id: receipt.credentialId },
    ]);
    const stored = await database.pool.query(
      "SELECT redeemed_host_id FROM execution_host_invitations WHERE id=$1",
      [issued.body.inviteId],
    );

    expect(stored.rows).toEqual([
      {
        redeemed_host_id:
          firstOperation === "invitation" ? receipt.hostId : null,
      },
    ]);
  },
  15_000,
);

it("IT-EDGE-HBA-01 IT-EDGE-HBA-06 claims the bound browser once and fences password changes before activation", async () => {
  const reviewer = { id: randomUUID(), sessionIssuedAtMs: Date.now() };
  const viewer = { id: randomUUID(), sessionIssuedAtMs: Date.now() };
  const observer = { id: randomUUID(), sessionIssuedAtMs: Date.now() };

  await database.pool.query(
    `INSERT INTO users (id,email,role,account_status,password_hash)
    VALUES ($1,$1||'@example.test','member','active','fixture-password'),
           ($2,$2||'@example.test','viewer','active',NULL),($3,$3||'@example.test','member','active',NULL)`,
    [reviewer.id, viewer.id, observer.id],
  );
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true WHERE id='singleton'",
  );
  const { serverTime, policyRevision } = await (
    await options(
      request("/api/execution-host/v1/browser/options", {
        protocolVersions: [1],
      }),
    )
  ).json();
  const connector = createConnector(serverTime, policyRevision);
  const start = await connector.start({
    mode: "loopback",
    loopbackPort: 41234,
    launchGeneration: connector.launchGeneration,
    previousLaunchGeneration: null,
  });

  expect(start.status).toBe(201);
  const { authorizationId, publicLaunchRef } = await start.json();
  const candidate = await createCandidate(
    request(
      "/api/host-authorization/candidate",
      { publicLaunchRef },
      browserHeaders,
    ),
  );

  expect(candidate.status).toBe(201);
  const candidateCookie = candidate.headers.get("set-cookie")!.split(";")[0];
  const { flowToken } = await candidate.json();
  const binding = {
    authorizationId,
    launchGeneration: connector.launchGeneration,
    candidateChallenge: flowToken,
  };

  expect(
    (
      await bind(
        request("/api/execution-host/v1/browser/bind", {
          ...(await connector.signed("browserBind", binding)),
          ...binding,
        }),
      )
    ).status,
  ).toBe(200);
  const input = { mode: "bound", flowToken };
  const browserTab = () => ({ ...browserHeaders, cookie: candidateCookie });

  activeActor = viewer;
  expect((await review(request(verifyPath, input, browserTab()))).status).toBe(
    403,
  );
  activeActor = reviewer;
  await database.pool.query(
    "UPDATE users SET must_change_password=true WHERE id=$1",
    [reviewer.id],
  );
  expect((await review(request(verifyPath, input, browserTab()))).status).toBe(
    403,
  );
  await database.pool.query(
    "UPDATE users SET must_change_password=false WHERE id=$1",
    [reviewer.id],
  );
  expect(
    (await review(request(verifyPath, input, browserHeaders))).status,
  ).toBe(404);
  expect(
    (
      await review(
        request(verifyPath, input, {
          ...browserTab(),
          authorization: "Bearer fixture",
        }),
      )
    ).status,
  ).toBe(403);
  const claimed = await review(request(verifyPath, input, browserTab()));

  expect(claimed.status).toBe(200);
  const reviewCookie = claimed.headers.get("set-cookie")!.split(";")[0];

  expect(reviewCookie.startsWith("__Host-maister-host-review-")).toBe(true);
  expect(reviewCookie === candidateCookie).toBe(false);
  const { reviewId, reviewRevision, decisionNonce, displayDigest } =
    await claimed.json();

  activeActor = observer;
  const unavailable = await review(request(verifyPath, input, browserTab()));

  expect(unavailable.status).toBe(404);
  expect(await unavailable.json()).toMatchObject({
    details: { reason: "authorization_unavailable" },
  });
  activeActor = reviewer;
  const approval = {
    reviewId,
    reviewRevision,
    decisionNonce,
    expectedDisplayDigest: displayDigest,
    decision: "connect",
  };

  expect(
    (
      await decision(
        request(decidePath, approval, {
          ...browserHeaders,
          cookie: reviewCookie,
        }),
      )
    ).status,
  ).toBe(200);
  const lookup = { authorizationId };
  const statusOf = async () =>
    status(
      request("/api/execution-host/v1/browser/status", {
        ...(await connector.signed("browserStatus", lookup)),
        ...lookup,
      }),
    );
  const { decisionWitness } = await (await statusOf()).json();

  await database.pool.query(
    "UPDATE users SET password_hash='different-fixture-password' WHERE id=$1",
    [reviewer.id],
  );
  const completion = { ...lookup, decisionWitness };
  const refused = await complete(
    request("/api/execution-host/v1/browser/complete", {
      ...(await connector.signed("browserComplete", completion)),
      ...completion,
    }),
  );

  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ reason: "host_owner_inactive" });
  expect(
    (
      await database.pool.query(
        "SELECT 1 FROM execution_host_enrollments WHERE owner_user_id=$1",
        [reviewer.id],
      )
    ).rowCount,
  ).toBe(0);
  for (const enabled of [false, true]) {
    await database.pool.query(
      `UPDATE execution_host_instances SET personal_registration_enabled=$1,
      personal_registration_policy_revision=personal_registration_policy_revision+1 WHERE id='singleton'`,
      [enabled],
    );
  }
  expect(await (await statusOf()).json()).toEqual({
    state: "terminal",
    reason: "personal_registration_disabled",
  });

  const rateKey = createHash("sha256")
    .update(JSON.stringify(["browserManualAccount", reviewer.id]))
    .digest("hex");
  const sharedKey = createHash("sha256")
    .update(JSON.stringify(["browserManual", "shared"]))
    .digest("hex");
  const sharedHits = async () =>
    (
      await database.pool.query<{ hits: number }>(
        `SELECT coalesce(sum(hits),0)::int AS hits
    FROM execution_host_browser_rate_limits WHERE bucket_kind='browserManual' AND bucket_key_hash=$1`,
        [sharedKey],
      )
    ).rows[0].hits;
  const previousSharedHits = await sharedHits();

  await database.pool.query(
    `INSERT INTO execution_host_browser_rate_limits (bucket_kind,bucket_key_hash,window_start,hits,expires_at)
    SELECT 'browserManualAccount',$1,bucket,5,bucket+interval '10 minutes'
    FROM generate_series(date_bin('10 minutes',now(),TIMESTAMP WITH TIME ZONE '1970-01-01 UTC'),
      date_bin('10 minutes',now(),TIMESTAMP WITH TIME ZONE '1970-01-01 UTC')+interval '10 minutes',interval '10 minutes') bucket`,
    [rateKey],
  );
  const lockingConnection = await database.pool.connect();
  const timeout = new AbortController();

  try {
    await lockingConnection.query("BEGIN");
    await lockingConnection.query(
      "SELECT id FROM execution_host_instances WHERE id='singleton' FOR UPDATE",
    );
    const response = await Promise.race([
      review(
        request(
          verifyPath,
          { mode: "manual", userCode: "111111111111" },
          browserHeaders,
        ),
      ),
      delay(1_000, null, { signal: timeout.signal }).catch(() => null),
    ]);

    expect(response?.status).toBe(429);
    expect(response?.headers.get("Retry-After")).not.toBeNull();
    expect(await sharedHits()).toBe(previousSharedHits);
  } finally {
    timeout.abort();
    await lockingConnection.query("ROLLBACK");
    lockingConnection.release();
  }
});

it("IT-EDGE-HBA-06 the owner stream bounds its lifetime, reports review changes and clears authority", async () => {
  const actor = { id: randomUUID(), sessionIssuedAtMs: Date.now() };

  await database.pool.query(
    "INSERT INTO users (id,email,role,account_status) VALUES ($1,$1||'@example.test','member','active')",
    [actor.id],
  );
  activeActor = actor;
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true WHERE id='singleton'",
  );
  const { serverTime, policyRevision } = await (
    await options(
      request("/api/execution-host/v1/browser/options", {
        protocolVersions: [1],
      }),
    )
  ).json();
  const connector = createConnector(serverTime, policyRevision);
  const started = await connector.start({
    mode: "manual",
    previousLaunchGeneration: null,
  });

  expect(started.status).toBe(201);
  const { userCode } = await started.json();
  const claimed = await review(
    request(verifyPath, { mode: "manual", userCode }, browserHeaders),
  );

  expect(claimed.status).toBe(200);
  const { reviewId, reviewRevision, decisionNonce, displayDigest } =
    await claimed.json();
  const cookie = claimed.headers.get("set-cookie")!.split(";")[0];
  const streamURL = `${origin}/api/me/host-authorization/stream?review=${reviewId}`;
  const headers = { "sec-fetch-site": "same-origin", cookie };
  const decoder = new TextDecoder();
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];

  async function openStream(signal?: AbortSignal) {
    const response = await stream(new Request(streamURL, { headers, signal }));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const reader = response.body!.getReader();

    readers.push(reader);

    return reader;
  }
  async function frame(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const result = await reader.read();

    expect(result.done).toBe(false);

    return decoder.decode(result.value);
  }
  function data(text: string) {
    return JSON.parse(text.match(/^data: (.+)$/mu)?.[1] ?? "null");
  }
  let clock = Date.now();
  const time = vi.spyOn(Date, "now").mockImplementation(() => clock);

  try {
    expect((await stream(new Request(streamURL))).status).toBe(404);
    const bounded = await openStream();
    const first = data(await frame(bounded));

    expect(first).toEqual({
      type: "hostAuthorizationState",
      state: "reviewing",
      revision: String(reviewRevision),
      occurredAt: expect.any(String),
    });
    clock += 61_000;
    expect((await bounded.read()).done).toBe(true);

    const aborted = new AbortController();
    const abandoned = await openStream(aborted.signal);

    await frame(abandoned);
    aborted.abort();
    expect((await abandoned.read()).done).toBe(true);

    const interrupted = await openStream();

    expect(data(await frame(interrupted)).state).toBe("reviewing");
    const unavailable = vi
      .spyOn(database.db, "transaction")
      .mockRejectedValueOnce(new Error("Fixture database unavailable"));

    try {
      expect(await interrupted.read()).toEqual({
        done: true,
        value: undefined,
      });
      expect(unavailable).toHaveBeenCalledOnce();
    } finally {
      unavailable.mockRestore();
    }

    const listening = await openStream();

    expect(data(await frame(listening)).state).toBe("reviewing");
    clock += 16_000;
    expect(await frame(listening)).toBe(": heartbeat\n\n");
    expect(
      (
        await decision(
          request(
            decidePath,
            {
              reviewId,
              reviewRevision,
              decisionNonce,
              expectedDisplayDigest: displayDigest,
              decision: "connect",
            },
            { ...browserHeaders, cookie },
          ),
        )
      ).status,
    ).toBe(200);
    expect(data(await frame(listening))).toEqual({
      type: "hostAuthorizationState",
      state: "approved",
      revision: String(reviewRevision + 1),
      occurredAt: expect.any(String),
    });

    const fresh = createConnector(serverTime, policyRevision);
    const freshPresentation = await (
      await fresh.start({ mode: "manual", previousLaunchGeneration: null })
    ).json();
    const expiringReview = await review(
      request(
        verifyPath,
        { mode: "manual", userCode: freshPresentation.userCode },
        browserHeaders,
      ),
    );

    expect(expiringReview.status).toBe(200);
    const expiringId = (await expiringReview.json()).reviewId;
    const expiringCookie = expiringReview.headers
      .get("set-cookie")!
      .split(";")[0];

    await database.pool.query(
      `WITH snapshot AS (
      DELETE FROM execution_host_browser_authorizations WHERE id=$1 RETURNING *
    ) INSERT INTO execution_host_browser_authorizations
      SELECT (jsonb_populate_record(NULL::execution_host_browser_authorizations,
        to_jsonb(snapshot) || jsonb_build_object('created_at',now()-interval '11 minutes',
          'expires_at',now()-interval '1 minute'))).* FROM snapshot`,
      [expiringId],
    );
    const expiredStream = await stream(
      new Request(
        `${origin}/api/me/host-authorization/stream?review=${expiringId}`,
        {
          headers: { ...headers, cookie: expiringCookie },
        },
      ),
    );

    expect(expiredStream.status).toBe(200);
    const expiredReader = expiredStream.body!.getReader();

    readers.push(expiredReader);
    expect(data(await frame(expiredReader))).toMatchObject({
      type: "hostAuthorizationState",
      state: "expired",
    });

    await database.pool.query(
      "UPDATE users SET account_status='disabled' WHERE id=$1",
      [actor.id],
    );
    expect(data(await frame(listening))).toEqual({
      type: "hostAuthorizationAccessEnded",
      reason: "authority_ended",
    });
    expect((await listening.read()).done).toBe(true);
  } finally {
    await Promise.allSettled(readers.map((reader) => reader.cancel()));
    time.mockRestore();
  }
}, 15_000);

it("IT-HBA-05 refuses OIDC logout committed while the approval waits for the instance lock", async () => {
  const actor = {
    id: randomUUID(),
    sessionIssuedAtMs: Date.now(),
    authProvider: "fixture",
    oidcSid: randomUUID(),
    oidcSub: randomUUID(),
  };

  activeActor = actor;
  await database.pool.query(
    "INSERT INTO users (id,email,role,account_status) VALUES ($1,$1||'@example.test','member','active')",
    [actor.id],
  );
  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=true WHERE id='singleton'",
  );
  const { serverTime, policyRevision } = await browserDiscovery();
  const connector = createConnector(serverTime, policyRevision);
  const { userCode } = await (
    await connector.start({ mode: "manual", previousLaunchGeneration: null })
  ).json();
  const claimed = await review(
    request(verifyPath, { mode: "manual", userCode }, browserHeaders),
  );

  expect(claimed.status).toBe(200);
  const { reviewId, reviewRevision, decisionNonce, displayDigest } =
    await claimed.json();
  const cookie = claimed.headers.get("set-cookie")!.split(";")[0];
  const client = await database.pool.connect();
  let pending: Promise<Response>;

  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT id FROM execution_host_instances WHERE id='singleton' FOR UPDATE",
    );
    pending = decision(
      request(
        decidePath,
        {
          reviewId,
          reviewRevision,
          decisionNonce,
          expectedDisplayDigest: displayDigest,
          decision: "connect",
        },
        { ...browserHeaders, cookie },
      ),
    );
    await waitForEnrollmentLocks("execution_host_instances", 1);
    await database.db.insert(schema.oidcLogoutRevocations).values({
      id: randomUUID(),
      provider: actor.authProvider,
      providerAccountId: actor.oidcSub,
      oidcSid: actor.oidcSid,
      revokedBefore: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  expect((await pending).status).toBe(401);
  const result = await database.pool.query(
    "SELECT state,approved_by_user_id FROM execution_host_browser_authorizations WHERE id=$1",
    [reviewId],
  );

  expect(result.rows).toEqual([
    { state: "reviewing", approved_by_user_id: null },
  ]);
});
