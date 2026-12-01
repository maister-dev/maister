import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";

import { createRemoteJWKSet, jwtVerify } from "jose";
import pino from "pino";

import { findProviderById, loadAuthConfig } from "@/lib/auth/config";
import { getOidcDiscoveryMetadata } from "@/lib/auth/oidc-discovery";
import { getDb } from "@/lib/db/client";
import { isUniqueViolation } from "@/lib/db/pg-error";
import * as schema from "@/lib/db/schema";

const log = pino({
  name: "auth-backchannel-logout",
  level: process.env.LOG_LEVEL ?? "info",
});

const BACKCHANNEL_LOGOUT_EVENT =
  "http://schemas.openid.net/event/backchannel-logout";

const ALLOWED_ASYMMETRIC_ALGS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

const MAX_IAT_DRIFT_SECONDS = 300;
const REVOCATION_TTL_MS = 31 * 24 * 60 * 60 * 1000; // 31 days (> 30d JWT maxAge)
const JTI_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const { oidcLogoutJtiCache, oidcLogoutRevocations } = schema;

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getRemoteJwks(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
  let cached = jwksCache.get(jwksUri);

  if (!cached) {
    cached = createRemoteJWKSet(new URL(jwksUri), {
      timeoutDuration: 5_000,
    });
    jwksCache.set(jwksUri, cached);
  }

  return cached;
}

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

export type BackchannelLogoutResult =
  | { ok: true; status: 200 }
  | { ok: false; status: 400 | 404; reason: string };

export function isBackchannelLogoutEnabledForProvider(
  providerId: string,
): boolean {
  const provider = findProviderById(loadAuthConfig(), providerId);

  return Boolean(
    provider && provider.kind === "oidc" && provider.backchannelLogout,
  );
}

export async function handleBackchannelLogout(
  providerId: string,
  logoutToken: string,
): Promise<BackchannelLogoutResult> {
  const provider = findProviderById(loadAuthConfig(), providerId);

  if (!provider || provider.kind !== "oidc" || !provider.backchannelLogout) {
    log.warn(
      { providerId, reason: "provider_not_enabled" },
      "[auth-backchannel-logout] rejected request",
    );

    return { ok: false, status: 404, reason: "provider_not_enabled" };
  }

  if (!logoutToken || logoutToken.trim().length === 0) {
    log.warn(
      { providerId, reason: "missing_logout_token" },
      "[auth-backchannel-logout] rejected request",
    );

    return { ok: false, status: 400, reason: "missing_logout_token" };
  }

  log.debug(
    { providerId },
    "[auth-backchannel-logout] resolving discovery metadata",
  );

  let jwksUri: string;
  let expectedIssuer: string;

  try {
    const metadata = await getOidcDiscoveryMetadata(provider);

    if (!metadata.jwksUri) {
      log.warn(
        { providerId, reason: "missing_jwks_uri" },
        "[auth-backchannel-logout] rejected request",
      );

      return { ok: false, status: 400, reason: "missing_jwks_uri" };
    }
    jwksUri = metadata.jwksUri;
    expectedIssuer = metadata.issuer;
  } catch {
    log.warn(
      { providerId, reason: "discovery_failed" },
      "[auth-backchannel-logout] rejected request",
    );

    return { ok: false, status: 400, reason: "discovery_failed" };
  }

  let payload: Record<string, unknown>;

  try {
    const jwks = getRemoteJwks(jwksUri);
    const verified = await jwtVerify(logoutToken, jwks, {
      issuer: expectedIssuer,
      audience: provider.clientId,
      algorithms: [...ALLOWED_ASYMMETRIC_ALGS],
    });

    payload = verified.payload as Record<string, unknown>;
  } catch {
    log.warn(
      { providerId, reason: "jwt_verification_failed" },
      "[auth-backchannel-logout] rejected request",
    );

    return { ok: false, status: 400, reason: "jwt_verification_failed" };
  }

  // OIDC Back-Channel Logout 1.0 §2.4 mandatory claim checks
  if (Object.hasOwn(payload, "nonce") && payload.nonce !== undefined) {
    log.warn(
      { providerId, reason: "nonce_present" },
      "[auth-backchannel-logout] rejected request",
    );

    return { ok: false, status: 400, reason: "nonce_present" };
  }

  const events = payload.events;
  const hasLogoutEvent =
    typeof events === "object" &&
    events !== null &&
    !Array.isArray(events) &&
    Object.hasOwn(events, BACKCHANNEL_LOGOUT_EVENT) &&
    typeof (events as Record<string, unknown>)[BACKCHANNEL_LOGOUT_EVENT] ===
      "object" &&
    (events as Record<string, unknown>)[BACKCHANNEL_LOGOUT_EVENT] !== null &&
    !Array.isArray(
      (events as Record<string, unknown>)[BACKCHANNEL_LOGOUT_EVENT],
    );

  if (!hasLogoutEvent) {
    log.warn(
      { providerId, reason: "missing_logout_event" },
      "[auth-backchannel-logout] rejected request",
    );

    return { ok: false, status: 400, reason: "missing_logout_event" };
  }

  const iat = payload.iat;
  const nowSec = Math.floor(Date.now() / 1000);

  if (
    typeof iat !== "number" ||
    !Number.isFinite(iat) ||
    Math.abs(nowSec - iat) > MAX_IAT_DRIFT_SECONDS
  ) {
    log.warn(
      { providerId, reason: "invalid_iat" },
      "[auth-backchannel-logout] rejected request",
    );

    return { ok: false, status: 400, reason: "invalid_iat" };
  }

  const jti = asNonEmptyString(payload.jti);

  if (!jti || jti.length > 256) {
    log.warn(
      { providerId, reason: "invalid_jti" },
      "[auth-backchannel-logout] rejected request",
    );

    return { ok: false, status: 400, reason: "invalid_jti" };
  }

  const sub = asNonEmptyString(payload.sub);
  const sid = asNonEmptyString(payload.sid);

  if (!sub && !sid) {
    log.warn(
      { providerId, reason: "missing_sub_and_sid" },
      "[auth-backchannel-logout] rejected request",
    );

    return { ok: false, status: 400, reason: "missing_sub_and_sid" };
  }

  const now = new Date();
  const revocationExpiresAt = new Date(now.getTime() + REVOCATION_TTL_MS);
  const jtiExpiresAt = new Date(now.getTime() + JTI_CACHE_TTL_MS);

  try {
    await db().transaction(async (tx) => {
      await tx.insert(oidcLogoutJtiCache).values({
        provider: provider.id,
        jti,
        expiresAt: jtiExpiresAt,
      });

      await tx.insert(oidcLogoutRevocations).values({
        id: randomUUID(),
        provider: provider.id,
        providerAccountId: sub,
        oidcSid: sid,
        revokedBefore: now,
        expiresAt: revocationExpiresAt,
      });
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      log.warn(
        { providerId, reason: "jti_replay", jtiPrefix: jti.slice(0, 8) },
        "[auth-backchannel-logout] rejected replayed logout_token",
      );

      return { ok: false, status: 400, reason: "jti_replay" };
    }
    throw err;
  }

  log.info(
    {
      providerId,
      hasSub: Boolean(sub),
      hasSid: Boolean(sid),
      jtiPrefix: jti.slice(0, 8),
    },
    "[auth-backchannel-logout] recorded back-channel revocation",
  );

  return { ok: true, status: 200 };
}
