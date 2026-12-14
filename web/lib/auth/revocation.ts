import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { cache } from "react";
import { and, eq, gte, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";

const log = pino({
  name: "auth-revocation",
  level: process.env.LOG_LEVEL ?? "info",
});

const { oidcLogoutRevocations } = schema;

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export async function isOidcSessionRevoked(
  provider: string | null | undefined,
  oidcSub: string | null | undefined,
  oidcSid: string | null | undefined,
  sessionIssuedAtMs: number | null | undefined,
  reader?: Pick<NodePgDatabase<typeof schema>, "select">,
): Promise<boolean> {
  if (!provider || provider === "credentials") {
    return false;
  }

  if (!oidcSub && !oidcSid) {
    return false;
  }

  const now = new Date();
  const issuedAt = new Date(
    typeof sessionIssuedAtMs === "number" && Number.isFinite(sessionIssuedAtMs)
      ? sessionIssuedAtMs
      : 0,
  );

  const targetPredicates = [];

  if (oidcSid) {
    targetPredicates.push(
      oidcSub
        ? and(
            eq(oidcLogoutRevocations.oidcSid, oidcSid),
            or(
              isNull(oidcLogoutRevocations.providerAccountId),
              eq(oidcLogoutRevocations.providerAccountId, oidcSub),
            ),
          )
        : eq(oidcLogoutRevocations.oidcSid, oidcSid),
    );
  }

  if (oidcSub) {
    targetPredicates.push(
      and(
        isNull(oidcLogoutRevocations.oidcSid),
        eq(oidcLogoutRevocations.providerAccountId, oidcSub),
        gte(oidcLogoutRevocations.revokedBefore, issuedAt),
      ),
    );
  }

  const rows = await (reader ?? db())
    .select({ id: oidcLogoutRevocations.id })
    .from(oidcLogoutRevocations)
    .where(
      and(
        eq(oidcLogoutRevocations.provider, provider),
        gt(oidcLogoutRevocations.expiresAt, now),
        or(...targetPredicates),
      ),
    )
    .limit(1);

  const revoked = rows.length > 0;

  log.debug(
    {
      provider,
      hasSid: Boolean(oidcSid),
      hasSub: Boolean(oidcSub),
      revoked,
    },
    "[auth-revocation.isOidcSessionRevoked] checked revocation",
  );

  return revoked;
}

/**
 * Per-render memoized OIDC revocation check shared between the Auth.js `jwt`
 * callback and `getSessionUser()`.
 */
export const isOidcSessionRevokedCached = cache(isOidcSessionRevoked);

export interface PruneExpiredOidcLogoutResult {
  revocationsRemoved: number;
  jtisRemoved: number;
  hintsRemoved: number;
}

export async function pruneExpiredOidcLogoutRows(
  batchLimit = 500,
): Promise<PruneExpiredOidcLogoutResult> {
  const limit = Math.max(1, Math.min(batchLimit, 5_000));
  const now = new Date();

  const expiredRevocations = await db()
    .select({ id: oidcLogoutRevocations.id })
    .from(oidcLogoutRevocations)
    .where(lte(oidcLogoutRevocations.expiresAt, now))
    .limit(limit);

  let revocationsRemoved = 0;

  if (expiredRevocations.length > 0) {
    const deleted = await db()
      .delete(oidcLogoutRevocations)
      .where(
        inArray(
          oidcLogoutRevocations.id,
          expiredRevocations.map((r) => r.id),
        ),
      )
      .returning({ id: oidcLogoutRevocations.id });

    revocationsRemoved = deleted.length;
  }

  const expiredJtis = await db().execute<{ provider: string; jti: string }>(sql`
    DELETE FROM "oidc_logout_jti_cache"
    WHERE ("provider", "jti") IN (
      SELECT "provider", "jti"
      FROM "oidc_logout_jti_cache"
      WHERE "expires_at" <= ${now}
      LIMIT ${limit}
    )
    RETURNING "provider", "jti"
  `);

  const jtisRemoved = expiredJtis.rows.length;
  const expiredHints = await db().execute<{ id: string }>(sql`
    DELETE FROM "oidc_logout_hints"
    WHERE "id" IN (
      SELECT "id"
      FROM "oidc_logout_hints"
      WHERE "expires_at" <= ${now}
      LIMIT ${limit}
    )
    RETURNING "id"
  `);
  const hintsRemoved = expiredHints.rows.length;

  log.debug(
    { revocationsRemoved, jtisRemoved, hintsRemoved },
    "[auth-revocation.pruneExpiredOidcLogoutRows] pruned expired rows",
  );

  return { revocationsRemoved, jtisRemoved, hintsRemoved };
}
