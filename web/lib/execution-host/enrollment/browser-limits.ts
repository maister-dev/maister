import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { databaseNow } from "./invitations";
import { EnrollmentProblem } from "./problem";

import { executionHostBrowserRateLimits } from "@/lib/db/schema";

const log = pino({
  name: "host-browser-authorization-limits",
  level: process.env.LOG_LEVEL ?? "info",
});
const batchSize = 100;
const minuteMs = 60_000;
const tenMinutesMs = 10 * minuteMs;
const dayMs = 24 * 60 * minuteMs;
const maximumBucketsPerKind = 4096;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

const budgets = {
  legacyChallenge: { count: 4096, durationMs: minuteMs },
  browserChallenge: { count: 384, durationMs: minuteMs },
  browserRecoveryChallenge: { count: 768, durationMs: minuteMs },
  browserOptions: { count: 60, durationMs: minuteMs },
  browserBegin: { count: 10, durationMs: minuteMs },
  browserCancelBeforeBegin: { count: 10, durationMs: minuteMs },
  browserCandidate: { count: 60, durationMs: minuteMs },
  browserManual: { count: 200, durationMs: tenMinutesMs },
  browserManualAccount: { count: 5, durationMs: tenMinutesMs },
} as const;

type Budget = keyof typeof budgets;

/** Commits the rate charge independently of a subsequent refused or rolled-back mutation. */
export async function chargeHostAuthorizationBudget(
  db: Db,
  bucketKind: Budget,
  scopedBucket: string,
): Promise<void> {
  await db.transaction((tx) => chargeHostAuthorizationTransactionBudget(tx, bucketKind, scopedBucket));
}

/** Use the operation transaction when the budget applies only to persisted writes. */
export async function chargeHostAuthorizationTransactionBudget(
  tx: Transaction,
  bucketKind: Budget,
  scopedBucket: string,
): Promise<void> {
  const budget = budgets[bucketKind];
  const bucketKeyHash = createHash("sha256")
    .update(JSON.stringify([bucketKind, scopedBucket]))
    .digest("hex");
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('host-browser-rate-limit-v1'), hashtext(${bucketKind}))`,
  );
  const now = await databaseNow(tx);
  const startMs = Math.floor(now.getTime() / budget.durationMs) * budget.durationMs;
  const windowStart = new Date(startMs);
  const expiresAt = new Date(startMs + budget.durationMs);
  const table = executionHostBrowserRateLimits;
  const existing = and(
    eq(table.bucketKind, bucketKind),
    eq(table.bucketKeyHash, bucketKeyHash),
    eq(table.windowStart, windowStart),
  );
  const [bucket] = await tx.select({ hits: table.hits }).from(table).where(existing);

  if (bucket) {
    if (bucket.hits < budget.count) {
      await tx.update(table).set({ hits: bucket.hits + 1 }).where(existing);
      return;
    }
  } else {
    const { rows } = await tx.execute<{ cardinality: number }>(sql`
      SELECT count(*)::int AS cardinality FROM (
        SELECT 1 FROM ${table} WHERE ${table.bucketKind} = ${bucketKind} AND ${table.expiresAt} > ${now}
        LIMIT ${maximumBucketsPerKind}
      ) AS buckets`);

    if (rows[0] && rows[0].cardinality < maximumBucketsPerKind) {
      await tx.insert(table).values({ bucketKind, bucketKeyHash, windowStart, hits: 1, expiresAt });
      return;
    }
  }

  const delay = Math.ceil((expiresAt.getTime() - now.getTime()) / 1000);
  const retryAfterSeconds = Math.min(60, Math.max(1, delay));
  log.warn({ bucketKind, retryAfterSeconds }, "host authorization rate limited");
  throw new EnrollmentProblem(
    429,
    "browser_auth_rate_limited",
    "Retry the request after the indicated delay",
    retryAfterSeconds,
  );
}

type AuthorizationSweep = {
  expired: number;
  invalidated: number;
  deletedAttempts: number;
  deletedCandidates: number;
  deletedBuckets: number;
};

export async function sweepHostBrowserAuthorization(
  db: Db,
): Promise<AuthorizationSweep> {
  return db.transaction(async (tx) => {
    const now = await databaseNow(tx);
    const retired = await tx.execute<{ state: "expired" | "policy_invalid" }>(sql`
      WITH due AS (
        SELECT auth.id, CASE WHEN auth.expires_at <= ${now} THEN 'expired' ELSE 'policy_invalid' END AS state
        FROM execution_host_browser_authorizations AS auth
        JOIN execution_host_instances AS instance USING (instance_id)
        WHERE auth.state IN ('pending','browser_bound','reviewing','approved')
          AND (auth.expires_at <= ${now}
               OR auth.policy_revision <> instance.personal_registration_policy_revision
               OR NOT instance.personal_registration_enabled)
        ORDER BY auth.expires_at,auth.id LIMIT ${batchSize} FOR UPDATE OF auth SKIP LOCKED
      )
      UPDATE execution_host_browser_authorizations AS auth
      SET state=due.state, settled_at=${now}, revision=revision+1, user_code_lookup_digest=NULL,
          browser_cookie_digest=NULL, session_binding_digest=NULL, decision_nonce_digest=NULL, decision_witness_digest=NULL
      FROM due WHERE auth.id=due.id
      RETURNING auth.state
    `);
    const deletedCandidates = await tx.execute(sql`
      WITH due AS (
        SELECT id FROM execution_host_browser_candidates WHERE expires_at <= ${now}
        ORDER BY expires_at,id LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
      )
      DELETE FROM execution_host_browser_candidates AS candidate USING due WHERE candidate.id=due.id
    `);
    const deletedAttempts = await tx.execute(sql`
      WITH due AS (
        SELECT id FROM execution_host_browser_authorizations
        WHERE state IN ('rejected','cancelled','expired','policy_invalid')
          AND settled_at <= ${new Date(now.getTime() - dayMs)}
        ORDER BY settled_at,id LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
      )
      DELETE FROM execution_host_browser_authorizations AS auth USING due WHERE auth.id=due.id
    `);
    const deletedBuckets = await tx.execute(sql`
      WITH due AS (
        SELECT bucket_kind,bucket_key_hash,window_start FROM execution_host_browser_rate_limits
        WHERE expires_at <= ${now} ORDER BY expires_at,bucket_kind,bucket_key_hash,window_start
        LIMIT ${batchSize} FOR UPDATE SKIP LOCKED
      )
      DELETE FROM execution_host_browser_rate_limits AS bucket USING due
      WHERE (bucket.bucket_kind,bucket.bucket_key_hash,bucket.window_start) =
            (due.bucket_kind,due.bucket_key_hash,due.window_start)
    `);

    return {
      expired: retired.rows.filter(({ state }) => state === "expired").length,
      invalidated: retired.rows.filter(({ state }) => state === "policy_invalid").length,
      deletedAttempts: deletedAttempts.rowCount ?? 0,
      deletedCandidates: deletedCandidates.rowCount ?? 0,
      deletedBuckets: deletedBuckets.rowCount ?? 0,
    };
  });
}
