import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  browserAuthorizationPayloadDigest as digest,
  browserAuthorizationProofBytes,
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
import { POST as status } from "@/app/api/execution-host/v1/browser/status/route";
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
let activeActor = owner;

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
    hostKey: "fixture-host",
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

  async function start(attachment: {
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

    return begin(
      request("/api/execution-host/v1/browser/begin", {
        ...proof,
        ...display,
        ...discovery,
        presentation: attachment,
      }),
    );
  }

  return { signed, start, launchGeneration };
}

it("IT-HBA-04 negotiates, rotates a presentation once and cancels without creating a host", async () => {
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
  const binding = {
    authorizationId: first.authorizationId,
    launchGeneration,
    candidateChallenge: candidate.publicChallenge,
  };

  expect(
    (
      await bind(
        request("/api/execution-host/v1/browser/bind", {
          ...(await signed("browserBind", binding)),
          ...binding,
        }),
      )
    ).status,
  ).toBe(200);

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
});

it("IT-HBA-05 IT-HBA-06 IT-HBA-11 IT-EDGE-HBA-03 binds approval to the browser session and recovers exactly one personal host", async () => {
  await database.pool.query(
    "INSERT INTO users (id,email,role,account_status) VALUES ($1,$1||'@example.test','member','active'),($2,$2||'@example.test','member','active')",
    [owner.id, other.id],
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
  const verifyPath = "/api/me/host-authorization/review";
  const decidePath = "/api/me/host-authorization/decision";
  const browserHeaders = {
    origin,
    "sec-fetch-site": "same-origin",
    "x-maister-host-auth": "1",
  };
  const enter = { mode: "manual", userCode: pending.userCode };
  const reviewed = await review(request(verifyPath, enter, browserHeaders));

  expect(reviewed.status).toBe(200);
  const confirmation = await reviewed.json();

  expect(confirmation.display.userCode === pending.userCode).toBe(true);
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
  const proof = await signed("browserComplete", payload);
  const finish = () =>
    complete(
      request("/api/execution-host/v1/browser/complete", {
        ...proof,
        ...payload,
      }),
    );
  const results = await Promise.all([finish(), finish()]);

  expect(results.map(({ status }) => status).sort()).toEqual([201, 401]);
  const first = results.find(({ status }) => status === 201);
  const receipt = await first?.json();

  expect(typeof receipt.hostId).toBe("string");

  await database.pool.query(
    "UPDATE execution_host_instances SET personal_registration_enabled=false,personal_registration_policy_revision=personal_registration_policy_revision+1",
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
});
