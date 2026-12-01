import type { AddressInfo } from "node:net";

import { createServer, type Server } from "node:http";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { NextRequest } from "next/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { resetAuthConfigCache } from "@/lib/auth/config";
import { clearDiscoveryCache } from "@/lib/auth/oidc-discovery";
import * as schemaModule from "@/lib/db/schema";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const BACKCHANNEL_EVENT = "http://schemas.openid.net/event/backchannel-logout";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schemaModule>;
let jwksServer: Server;
let issuerUrl: string;
let privateKey: CryptoKey;
let wrongPrivateKey: CryptoKey;
let kid: string;

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
}));

function makeFormRequest(
  providerId: string,
  body: string,
  contentType = "application/x-www-form-urlencoded",
): NextRequest {
  return new NextRequest(
    `http://localhost:3000/api/auth/oidc/backchannel-logout/${providerId}`,
    {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    },
  );
}

async function signLogoutToken(
  claims: Record<string, unknown>,
  opts: {
    key?: CryptoKey;
    alg?: string;
    kidHeader?: string;
    iat?: number;
  } = {},
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const builder = new SignJWT({
    iss: issuerUrl,
    aud: "maister-web",
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    iat: opts.iat ?? nowSec,
    events: { [BACKCHANNEL_EVENT]: {} },
    ...claims,
  }).setProtectedHeader({
    alg: opts.alg ?? "RS256",
    kid: opts.kidHeader ?? kid,
    typ: "logout+jwt",
  });

  return builder.sign(opts.key ?? privateKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  const wrongPair = await generateKeyPair("RS256");

  privateKey = pair.privateKey;
  wrongPrivateKey = wrongPair.privateKey;
  kid = "test-kid-1";

  const publicJwk = await exportJWK(pair.publicKey);

  publicJwk.kid = kid;
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

  jwksServer = createServer((req, res) => {
    if (req.url === "/.well-known/openid-configuration") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: issuerUrl,
          authorization_endpoint: `${issuerUrl}/auth`,
          token_endpoint: `${issuerUrl}/token`,
          jwks_uri: `${issuerUrl}/jwks`,
          end_session_endpoint: `${issuerUrl}/logout`,
        }),
      );

      return;
    }
    if (req.url === "/jwks") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [publicJwk] }));

      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    jwksServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = jwksServer.address() as AddressInfo;

  issuerUrl = `http://127.0.0.1:${addr.port}`;

  process.env.MAISTER_AUTH_PROVIDERS = JSON.stringify([
    {
      id: "keycloak",
      kind: "oidc",
      name: "Keycloak",
      issuer: issuerUrl,
      clientId: "maister-web",
      clientSecret: "kc-secret",
      backchannelLogout: true,
      allowInsecureHttp: true,
    },
    {
      id: "bcl-disabled",
      kind: "oidc",
      name: "No BCL",
      issuer: issuerUrl,
      clientId: "maister-web",
      clientSecret: "kc-secret",
      backchannelLogout: false,
      allowInsecureHttp: true,
    },
  ]);
  resetAuthConfigCache();
  clearDiscoveryCache();

  testDatabase = await startMainPostgresTestDb({
    databaseName: "oidc_logout_test",
  });
  db = testDatabase.db as NodePgDatabase<typeof schemaModule>;
}, 180_000);

afterAll(async () => {
  delete process.env.MAISTER_AUTH_PROVIDERS;
  resetAuthConfigCache();
  clearDiscoveryCache();
  await new Promise<void>((resolve) => jwksServer?.close(() => resolve()));
  await testDatabase?.stop();
});

beforeEach(async () => {
  await db.delete(schemaModule.oidcLogoutRevocations);
  await db.delete(schemaModule.oidcLogoutJtiCache);
});

describe("OIDC Back-Channel Logout 1.0 (integration)", () => {
  it("IT-OIDC-09: accepts valid sid logout_token, revokes only matching sid, and prunes expired rows in bounded batches", async () => {
    const { POST } =
      await import("@/app/api/auth/oidc/backchannel-logout/[providerId]/route");
    const { isOidcSessionRevoked, pruneExpiredOidcLogoutRows } =
      await import("@/lib/auth/revocation");

    const token = await signLogoutToken({
      sub: "user-sub-1",
      sid: "sid-target",
    });

    const res = await POST(
      makeFormRequest("keycloak", `logout_token=${encodeURIComponent(token)}`),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");

    const nowMs = Date.now();

    await expect(
      isOidcSessionRevoked("keycloak", "user-sub-1", "sid-target", nowMs),
    ).resolves.toBe(true);
    // Different sid for the same user stays valid!
    await expect(
      isOidcSessionRevoked("keycloak", "user-sub-1", "sid-other", nowMs),
    ).resolves.toBe(false);

    // Seed expired rows alongside active row and verify bounded pruning
    const past = new Date(Date.now() - 60_000);

    await db.insert(schemaModule.oidcLogoutRevocations).values([
      {
        id: "exp-1",
        provider: "keycloak",
        oidcSid: "sid-exp-1",
        expiresAt: past,
      },
      {
        id: "exp-2",
        provider: "keycloak",
        oidcSid: "sid-exp-2",
        expiresAt: past,
      },
    ]);
    await db.insert(schemaModule.oidcLogoutJtiCache).values({
      provider: "keycloak",
      jti: "jti-expired-1",
      expiresAt: past,
    });

    const pruned = await pruneExpiredOidcLogoutRows(1);

    expect(pruned).toEqual({ revocationsRemoved: 1, jtisRemoved: 1 });

    const pruned2 = await pruneExpiredOidcLogoutRows(10);

    expect(pruned2).toEqual({ revocationsRemoved: 1, jtisRemoved: 0 });

    // Active revocation survives pruning
    const remaining = await db
      .select()
      .from(schemaModule.oidcLogoutRevocations)
      .where(eq(schemaModule.oidcLogoutRevocations.oidcSid, "sid-target"));

    expect(remaining).toHaveLength(1);
  });

  it("IT-EDGE-OIDC-12: sub-only logout revokes older sessionIssuedAtMs while allowing fresh re-login 50ms later", async () => {
    const { POST } =
      await import("@/app/api/auth/oidc/backchannel-logout/[providerId]/route");
    const { isOidcSessionRevoked } = await import("@/lib/auth/revocation");

    const beforeLogoutMs = Date.now() - 10;
    const token = await signLogoutToken({ sub: "user-sub-wide" });

    const res = await POST(
      makeFormRequest("keycloak", `logout_token=${encodeURIComponent(token)}`),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(res.status).toBe(200);

    await new Promise((r) => setTimeout(r, 50));
    const afterLogoutMs = Date.now();

    await expect(
      isOidcSessionRevoked("keycloak", "user-sub-wide", null, beforeLogoutMs),
    ).resolves.toBe(true);
    await expect(
      isOidcSessionRevoked("keycloak", "user-sub-wide", null, afterLogoutMs),
    ).resolves.toBe(false);
  });

  it("IT-EDGE-OIDC-11: rejects unknown/disabled provider (404) and invalid/replayed/oversized/forged logout_tokens (400)", async () => {
    const { POST } =
      await import("@/app/api/auth/oidc/backchannel-logout/[providerId]/route");

    // Unknown & disabled providers -> 404
    const unknownRes = await POST(
      makeFormRequest("nonexistent", "logout_token=abc"),
      { params: Promise.resolve({ providerId: "nonexistent" }) },
    );

    expect(unknownRes.status).toBe(404);
    expect(unknownRes.headers.get("cache-control")).toContain("no-store");

    const disabledRes = await POST(
      makeFormRequest("bcl-disabled", "logout_token=abc"),
      { params: Promise.resolve({ providerId: "bcl-disabled" }) },
    );

    expect(disabledRes.status).toBe(404);

    // Wrong Content-Type -> 400
    const badCt = await POST(
      makeFormRequest(
        "keycloak",
        JSON.stringify({ logout_token: "abc" }),
        "application/json",
      ),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(badCt.status).toBe(400);

    // Body > 16 KiB -> 400
    const oversized = await POST(
      makeFormRequest("keycloak", `logout_token=${"a".repeat(17_000)}`),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(oversized.status).toBe(400);

    // Replay jti -> first 200, second 400
    const replayToken = await signLogoutToken({
      jti: "jti-replay-1",
      sid: "sid-replay-1",
    });

    const first = await POST(
      makeFormRequest(
        "keycloak",
        `logout_token=${encodeURIComponent(replayToken)}`,
      ),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(first.status).toBe(200);

    const replay = await POST(
      makeFormRequest(
        "keycloak",
        `logout_token=${encodeURIComponent(replayToken)}`,
      ),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(replay.status).toBe(400);

    // Bad signature -> 400
    const badSigToken = await signLogoutToken(
      { sid: "sid-bad-sig" },
      { key: wrongPrivateKey },
    );

    expect(
      (
        await POST(
          makeFormRequest(
            "keycloak",
            `logout_token=${encodeURIComponent(badSigToken)}`,
          ),
          { params: Promise.resolve({ providerId: "keycloak" }) },
        )
      ).status,
    ).toBe(400);

    // alg: none forged token -> 400
    const algNone = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({
        iss: issuerUrl,
        aud: "maister-web",
        jti: "jti-none",
        iat: Math.floor(Date.now() / 1000),
        sid: "sid-none",
        events: { [BACKCHANNEL_EVENT]: {} },
      }),
    ).toString("base64url")}.`;

    expect(
      (
        await POST(
          makeFormRequest(
            "keycloak",
            `logout_token=${encodeURIComponent(algNone)}`,
          ),
          { params: Promise.resolve({ providerId: "keycloak" }) },
        )
      ).status,
    ).toBe(400);

    // HS256 symmetric token -> 400
    const hs256 = await new SignJWT({
      iss: issuerUrl,
      aud: "maister-web",
      jti: "jti-hs",
      iat: Math.floor(Date.now() / 1000),
      sid: "sid-hs",
      events: { [BACKCHANNEL_EVENT]: {} },
    })
      .setProtectedHeader({ alg: "HS256" })
      .sign(new TextEncoder().encode("symmetric-secret-key-32-bytes-long"));

    expect(
      (
        await POST(
          makeFormRequest(
            "keycloak",
            `logout_token=${encodeURIComponent(hs256)}`,
          ),
          { params: Promise.resolve({ providerId: "keycloak" }) },
        )
      ).status,
    ).toBe(400);

    // Wrong iss, wrong aud, stale iat, future iat, present nonce, missing events, missing sub+sid -> all 400
    const invalidCases = [
      await signLogoutToken({ iss: "https://wrong.example.com", sid: "s1" }),
      await signLogoutToken({ aud: "other-client", sid: "s2" }),
      await signLogoutToken(
        { sid: "s3" },
        { iat: Math.floor(Date.now() / 1000) - 600 },
      ),
      await signLogoutToken(
        { sid: "s4" },
        { iat: Math.floor(Date.now() / 1000) + 600 },
      ),
      await signLogoutToken({ sid: "s5", nonce: "forbidden-nonce" }),
      await signLogoutToken({ sid: "s6", events: {} }),
      await signLogoutToken({}), // missing both sub and sid
    ];

    for (const tok of invalidCases) {
      const r = await POST(
        makeFormRequest("keycloak", `logout_token=${encodeURIComponent(tok)}`),
        { params: Promise.resolve({ providerId: "keycloak" }) },
      );

      expect(r.status).toBe(400);
      expect(r.headers.get("cache-control")).toContain("no-store");
    }
  });
});
