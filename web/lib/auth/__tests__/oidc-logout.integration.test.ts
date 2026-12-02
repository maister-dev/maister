import type { AddressInfo } from "node:net";

import { randomUUID } from "node:crypto";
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
import { clearBackchannelJwksCache } from "@/lib/auth/oidc-backchannel-logout";
import {
  consumeOidcLogoutHint,
  saveOidcLogoutHint,
} from "@/lib/auth/oidc-logout-hints";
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
let unavailablePath: string | null = null;
let bclPost: (typeof import("@/app/api/auth/oidc/backchannel-logout/[providerId]/route"))["POST"];
let revocationApi: typeof import("@/lib/auth/revocation");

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
    typ?: string;
  } = {},
): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const builder = new SignJWT({
    iss: issuerUrl,
    aud: "maister-web",
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    iat: opts.iat ?? nowSec,
    exp: nowSec + 120,
    events: { [BACKCHANNEL_EVENT]: {} },
    ...claims,
  }).setProtectedHeader({
    alg: opts.alg ?? "RS256",
    kid: opts.kidHeader ?? kid,
    typ: opts.typ ?? "logout+jwt",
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
    if (req.url === unavailablePath) {
      res.writeHead(503);
      res.end();

      return;
    }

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
  bclPost = (
    await import("@/app/api/auth/oidc/backchannel-logout/[providerId]/route")
  ).POST;
  revocationApi = await import("@/lib/auth/revocation");
}, 180_000);

afterAll(async () => {
  delete process.env.MAISTER_AUTH_PROVIDERS;
  resetAuthConfigCache();
  clearDiscoveryCache();
  await new Promise<void>((resolve) => jwksServer?.close(() => resolve()));
  await testDatabase?.stop();
});

beforeEach(async () => {
  unavailablePath = null;
  clearDiscoveryCache();
  clearBackchannelJwksCache();
  await db.delete(schemaModule.oidcLogoutRevocations);
  await db.delete(schemaModule.oidcLogoutJtiCache);
});

describe("OIDC Back-Channel Logout 1.0 (integration)", () => {
  it("IT-OIDC-09: accepts valid sid logout_token, revokes only matching sid, and prunes expired rows in bounded batches", async () => {
    const POST = bclPost;
    const { isOidcSessionRevoked, pruneExpiredOidcLogoutRows } = revocationApi;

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

    expect(pruned).toEqual({
      revocationsRemoved: 1,
      jtisRemoved: 1,
      hintsRemoved: 0,
    });

    const pruned2 = await pruneExpiredOidcLogoutRows(10);

    expect(pruned2).toEqual({
      revocationsRemoved: 1,
      jtisRemoved: 0,
      hintsRemoved: 0,
    });

    // Active revocation survives pruning
    const remaining = await db
      .select()
      .from(schemaModule.oidcLogoutRevocations)
      .where(eq(schemaModule.oidcLogoutRevocations.oidcSid, "sid-target"));

    expect(remaining).toHaveLength(1);
  });

  it("requires a live expiration and leaves the revocation and replay tables untouched on invalid tokens", async () => {
    for (const exp of [undefined, Math.floor(Date.now() / 1000) - 1]) {
      const token = await signLogoutToken({ sub: "member", exp });
      const response = await bclPost(
        makeFormRequest(
          "keycloak",
          new URLSearchParams({ logout_token: token }).toString(),
        ),
        { params: Promise.resolve({ providerId: "keycloak" }) },
      );

      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({
        error: "invalid_request",
      });
    }

    await expect(
      db.select().from(schemaModule.oidcLogoutRevocations),
    ).resolves.toHaveLength(0);
    await expect(
      db.select().from(schemaModule.oidcLogoutJtiCache),
    ).resolves.toHaveLength(0);
  });

  it.each(["/.well-known/openid-configuration", "/jwks"])(
    "treats a %s outage as a server error and accepts the same token after recovery",
    async (path) => {
      unavailablePath = path;
      const token = await signLogoutToken({ sub: "member" });
      const body = new URLSearchParams({ logout_token: token }).toString();
      const context = { params: Promise.resolve({ providerId: "keycloak" }) };
      const failed = await bclPost(makeFormRequest("keycloak", body), context);

      expect(failed.status).toBe(500);
      expect(failed.headers.get("cache-control")).toBe("no-store");
      await expect(failed.json()).resolves.toEqual({ error: "server_error" });

      unavailablePath = null;
      const retried = await bclPost(makeFormRequest("keycloak", body), context);

      expect(retried.status).toBe(200);
    },
  );

  it("IT-EDGE-OIDC-12: sub-only logout enforces exact millisecond revoked_before boundary (<= revoked, +1ms valid) and scopes sid revocations per sub", async () => {
    const POST = bclPost;
    const { isOidcSessionRevoked } = revocationApi;

    const token = await signLogoutToken({ sub: "user-sub-wide" });

    const res = await POST(
      makeFormRequest("keycloak", `logout_token=${encodeURIComponent(token)}`),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(res.status).toBe(200);

    const [row] = await db
      .select({
        revokedBefore: schemaModule.oidcLogoutRevocations.revokedBefore,
      })
      .from(schemaModule.oidcLogoutRevocations)
      .where(
        eq(
          schemaModule.oidcLogoutRevocations.providerAccountId,
          "user-sub-wide",
        ),
      );

    expect(row).toBeDefined();
    const boundaryMs = row.revokedBefore.getTime();

    await expect(
      isOidcSessionRevoked("keycloak", "user-sub-wide", null, boundaryMs - 1),
    ).resolves.toBe(true);
    await expect(
      isOidcSessionRevoked("keycloak", "user-sub-wide", null, boundaryMs),
    ).resolves.toBe(true);
    await expect(
      isOidcSessionRevoked("keycloak", "user-sub-wide", null, boundaryMs + 1),
    ).resolves.toBe(false);

    // Revoking (subA, sid-shared) must NOT revoke a different user (subB, sid-shared)
    const scopedTok = await signLogoutToken({
      sub: "user-sub-a",
      sid: "sid-shared-1",
    });
    const scopedRes = await POST(
      makeFormRequest(
        "keycloak",
        `logout_token=${encodeURIComponent(scopedTok)}`,
      ),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(scopedRes.status).toBe(200);
    await expect(
      isOidcSessionRevoked(
        "keycloak",
        "user-sub-a",
        "sid-shared-1",
        boundaryMs,
      ),
    ).resolves.toBe(true);
    await expect(
      isOidcSessionRevoked(
        "keycloak",
        "user-sub-b",
        "sid-shared-1",
        boundaryMs,
      ),
    ).resolves.toBe(false);
  });

  it("IT-EDGE-OIDC-11: rejects unknown/disabled provider (404) and invalid/replayed/oversized/forged logout_tokens (400)", async () => {
    const POST = bclPost;

    // Unknown & disabled providers -> 404 with JSON error + no-store
    const unknownRes = await POST(
      makeFormRequest("nonexistent", "logout_token=abc"),
      { params: Promise.resolve({ providerId: "nonexistent" }) },
    );

    expect(unknownRes.status).toBe(404);
    expect(unknownRes.headers.get("cache-control")).toContain("no-store");
    await expect(unknownRes.json()).resolves.toEqual({ error: "not_found" });

    const disabledRes = await POST(
      makeFormRequest("bcl-disabled", "logout_token=abc"),
      { params: Promise.resolve({ providerId: "bcl-disabled" }) },
    );

    expect(disabledRes.status).toBe(404);
    expect(disabledRes.headers.get("cache-control")).toContain("no-store");
    await expect(disabledRes.json()).resolves.toEqual({ error: "not_found" });

    // Wrong or suffix-spoofed Content-Type -> 400
    for (const ct of [
      "application/json",
      "application/x-www-form-urlencoded-evil",
    ]) {
      const badCt = await POST(
        makeFormRequest("keycloak", "logout_token=abc", ct),
        { params: Promise.resolve({ providerId: "keycloak" }) },
      );

      expect(badCt.status).toBe(400);
      expect(badCt.headers.get("cache-control")).toContain("no-store");
      await expect(badCt.json()).resolves.toEqual({ error: "invalid_request" });
    }

    // Body > 16 KiB (including chunked streaming without Content-Length) -> 400
    const oversized = await POST(
      makeFormRequest("keycloak", `logout_token=${"a".repeat(17_000)}`),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(oversized.status).toBe(400);
    expect(oversized.headers.get("cache-control")).toContain("no-store");
    await expect(oversized.json()).resolves.toEqual({
      error: "invalid_request",
    });

    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();

        controller.enqueue(encoder.encode("logout_token="));
        for (let i = 0; i < 10; i++) {
          controller.enqueue(encoder.encode("b".repeat(2_048)));
        }
        controller.close();
      },
    });
    const chunkedReq = new NextRequest(
      "http://localhost:3000/api/auth/oidc/backchannel-logout/keycloak",
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        },
        body: chunkedStream,
      },
    );
    const chunkedOversized = await POST(chunkedReq, {
      params: Promise.resolve({ providerId: "keycloak" }),
    });

    expect(chunkedOversized.status).toBe(400);
    expect(chunkedOversized.headers.get("cache-control")).toContain("no-store");
    await expect(chunkedOversized.json()).resolves.toEqual({
      error: "invalid_request",
    });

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

    // Wrong iss, wrong aud, stale iat, future iat, present nonce, missing events, missing sub+sid, invalid typ -> all 400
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
      await signLogoutToken({ sid: "s7" }, { typ: "at+jwt" }),
    ];

    for (const tok of invalidCases) {
      const r = await POST(
        makeFormRequest("keycloak", `logout_token=${encodeURIComponent(tok)}`),
        { params: Promise.resolve({ providerId: "keycloak" }) },
      );

      expect(r.status).toBe(400);
      expect(r.headers.get("cache-control")).toContain("no-store");
      await expect(r.json()).resolves.toEqual({ error: "invalid_request" });
    }

    // Accepts array aud + lowercase RFC 7515 application/logout+jwt typ
    const arrayAudTok = await signLogoutToken(
      { aud: ["other-client", "maister-web"], sid: "sid-array-aud" },
      { typ: "application/logout+jwt" },
    );
    const arrayAudRes = await POST(
      makeFormRequest(
        "keycloak",
        `logout_token=${encodeURIComponent(arrayAudTok)}`,
      ),
      { params: Promise.resolve({ providerId: "keycloak" }) },
    );

    expect(arrayAudRes.status).toBe(200);

    // Concurrent duplicate jti replay: exactly one 200 and one 400 (zero 500)
    const raceTok = await signLogoutToken({
      jti: `race-jti-${randomUUID()}`,
      sid: "sid-jti-race",
    });
    const [raceA, raceB] = await Promise.all([
      POST(
        makeFormRequest(
          "keycloak",
          `logout_token=${encodeURIComponent(raceTok)}`,
        ),
        { params: Promise.resolve({ providerId: "keycloak" }) },
      ),
      POST(
        makeFormRequest(
          "keycloak",
          `logout_token=${encodeURIComponent(raceTok)}`,
        ),
        { params: Promise.resolve({ providerId: "keycloak" }) },
      ),
    ]);

    expect([raceA.status, raceB.status].sort()).toEqual([200, 400]);
  });
});

describe("OIDC RP-initiated logout hints (integration)", () => {
  it("claims only the exact issuer and session hint, then prunes expired hints", async () => {
    const account = {
      userId: randomUUID(),
      providerId: "keycloak",
      providerAccountId: randomUUID(),
      issuer: issuerUrl,
    };

    await db.insert(schemaModule.users).values({
      id: account.userId,
      email: `${account.userId}@example.com`,
    });
    await db.insert(schemaModule.accounts).values({
      userId: account.userId,
      provider: account.providerId,
      providerAccountId: account.providerAccountId,
      issuer: account.issuer,
      type: "oidc",
    });

    vi.stubEnv("MAISTER_OIDC_TOKEN_ENCRYPTION_KEY", "a".repeat(64));

    try {
      const first = await saveOidcLogoutHint({
        ...account,
        idToken: "first-session-token",
      });
      const second = await saveOidcLogoutHint({
        ...account,
        idToken: "second-session-token",
      });
      const expired = await saveOidcLogoutHint({
        ...account,
        idToken: "expired-session-token",
      });
      const hints = await db.select().from(schemaModule.oidcLogoutHints);

      expect(hints).toHaveLength(3);
      expect(
        hints.every((hint) => hint.encryptedIdToken.startsWith("enc:v1:")),
      ).toBe(true);
      await db
        .update(schemaModule.oidcLogoutHints)
        .set({ expiresAt: new Date(0) })
        .where(eq(schemaModule.oidcLogoutHints.id, expired));

      await expect(
        consumeOidcLogoutHint({
          ...account,
          issuer: "https://wrong.example",
          hintId: first,
        }),
      ).resolves.toBeNull();
      await expect(
        consumeOidcLogoutHint({
          ...account,
          userId: randomUUID(),
          hintId: first,
        }),
      ).resolves.toBeNull();
      await expect(
        consumeOidcLogoutHint({ ...account, hintId: expired }),
      ).resolves.toBeNull();
      await expect(
        consumeOidcLogoutHint({ ...account, hintId: first }),
      ).resolves.toBe("first-session-token");
      await expect(
        consumeOidcLogoutHint({ ...account, hintId: first }),
      ).resolves.toBeNull();

      await expect(
        revocationApi.pruneExpiredOidcLogoutRows(1),
      ).resolves.toMatchObject({ hintsRemoved: 1 });
      await expect(
        consumeOidcLogoutHint({ ...account, hintId: second }),
      ).resolves.toBe("second-session-token");
    } finally {
      vi.unstubAllEnvs();
      await db
        .delete(schemaModule.users)
        .where(eq(schemaModule.users.id, account.userId));
    }
  });
});
