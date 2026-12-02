import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";

import {
  createRemoteJWKSet,
  customFetch as joseCustomFetch,
  errors as joseErrors,
  jwtVerify,
} from "jose";
import pino from "pino";

import { findProviderById, loadAuthConfig } from "@/lib/auth/config";
import { getOidcDiscoveryMetadata } from "@/lib/auth/oidc-discovery";
import { getDb } from "@/lib/db/client";
import { isUniqueViolation } from "@/lib/db/pg-error";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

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
const ALLOWED_LOGOUT_TYP = new Set([
  "jwt",
  "logout+jwt",
  "application/logout+jwt",
]);

export function clearBackchannelJwksCache(): void {
  jwksCache.clear();
}

function getRemoteJwks(jwksUri: string): ReturnType<typeof createRemoteJWKSet> {
  let cached = jwksCache.get(jwksUri);

  if (!cached) {
    cached = createRemoteJWKSet(new URL(jwksUri), {
      timeoutDuration: 5_000,
      [joseCustomFetch]: (url, options) =>
        fetch(url, { ...options, redirect: "error" }),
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
  { ok: true; status: 200 } | { ok: false; status: 400 | 404; reason: string };

function isInvalidLogoutToken(err: unknown): boolean {
  return (
    err instanceof joseErrors.JOSEAlgNotAllowed ||
    err instanceof joseErrors.JWSInvalid ||
    err instanceof joseErrors.JWTInvalid ||
    err instanceof joseErrors.JWTExpired ||
    err instanceof joseErrors.JWTClaimValidationFailed ||
    err instanceof joseErrors.JWKSNoMatchingKey ||
    err instanceof joseErrors.JWKSMultipleMatchingKeys ||
    err instanceof joseErrors.JWSSignatureVerificationFailed
  );
}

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

  const metadata = await getOidcDiscoveryMetadata(provider);

  if (!metadata.jwksUri) {
    throw new MaisterError(
      "CONFIG",
      `OIDC provider ${providerId} has no JWKS URI for back-channel logout`,
    );
  }

  let payload: Record<string, unknown>;

  try {
    const jwks = getRemoteJwks(metadata.jwksUri);
    const verified = await jwtVerify(logoutToken, jwks, {
      issuer: metadata.issuer,
      audience: provider.clientId,
      algorithms: [...ALLOWED_ASYMMETRIC_ALGS],
      requiredClaims: ["exp"],
    });

    if (
      verified.protectedHeader.typ !== undefined &&
      (typeof verified.protectedHeader.typ !== "string" ||
        !ALLOWED_LOGOUT_TYP.has(verified.protectedHeader.typ.toLowerCase()))
    ) {
      log.warn(
        { providerId, reason: "invalid_typ" },
        "[auth-backchannel-logout] rejected request",
      );

      return { ok: false, status: 400, reason: "invalid_typ" };
    }

    payload = verified.payload;
  } catch (err) {
    if (!isInvalidLogoutToken(err)) throw err;

    log.warn(
      {
        providerId,
        reason: "jwt_verification_failed",
        errorType: err instanceof Error ? err.name : typeof err,
      },
      "[FIX:bcl-token-validation] rejected invalid logout token",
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
    if (isUniqueViolation(err, "oidc_logout_jti_cache_provider_jti_pk")) {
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
