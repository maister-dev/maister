import "server-only";

import type { DeliveryRequest } from "../../../../runtime/execution-host-http-proof";
import type { Db } from "@/lib/execution-host/db";

import { verify } from "node:crypto";

import { and, eq, gt, sql } from "drizzle-orm";

import { decodeMachinePublicKey } from "../../../../runtime/execution-host-enrollment";
import { deliveryProofBytes } from "../../../../runtime/execution-host-http-proof";
import {
  executionHostCredentials,
  executionHostDelivery,
  executionHostDeliveryNonces,
  executionHostEnrollments,
  users,
} from "@/lib/db/schema";

import { databaseNow } from "./invitations";
import { EnrollmentProblem } from "./problem";
import { HOST_CHANNEL_LEASE_MS } from "./session-lease";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Delivery = typeof executionHostDelivery.$inferSelect;
export type PollScope = Readonly<{ sessionId: string; generation: string }>;
export const POLL_PROOF_TTL_MS = 30_000;
// A busy poller concurrently acknowledges events, heartbeats and workload
// commands. Reserve replay history for their combined authenticated traffic.
const maxLiveProofs = 4_096;

function unauthorized(): EnrollmentProblem {
  return new EnrollmentProblem(
    401,
    "invalid_delivery_proof",
    "Sign the request with the active session key",
  );
}

/** Serializes control updates with activation, rotation and revocation. */
export async function lockPollLease(
  tx: Transaction,
  scope: PollScope,
): Promise<{ lease: Delivery; now: Date }> {
  const active = await lockDeliveryLease(tx, scope);
  if (active.lease.mode !== "httpsPoll")
    throw new EnrollmentProblem(409, "stale_delivery_generation", "Open an HTTPS delivery session");
  return active;
}

async function lockDeliveryLease(
  tx: Transaction,
  scope: PollScope,
): Promise<{ lease: Delivery; now: Date }> {
  const [target] = await tx
    .select({ hostId: executionHostDelivery.hostId })
    .from(executionHostDelivery)
    .where(eq(executionHostDelivery.sessionId, scope.sessionId));
  if (!target)
    throw new EnrollmentProblem(
      409,
      "stale_delivery_generation",
      "Open a new delivery session",
    );
  const [host] = await tx
    .select()
    .from(executionHostEnrollments)
    .where(eq(executionHostEnrollments.hostId, target.hostId))
    .for("update");
  const [lease] = await tx
    .select()
    .from(executionHostDelivery)
    .where(
      and(
        eq(executionHostDelivery.hostId, target.hostId),
        eq(executionHostDelivery.sessionId, scope.sessionId),
        eq(executionHostDelivery.generation, BigInt(scope.generation)),
      ),
    );
  if (!host || !lease)
    throw new EnrollmentProblem(
      409,
      "stale_delivery_generation",
      "Open a new delivery session",
    );
  const now = await databaseNow(tx);
  const [credential] = await tx
    .select({ state: executionHostCredentials.state })
    .from(executionHostCredentials)
    .where(
      and(
        eq(executionHostCredentials.hostId, host.hostId),
        eq(executionHostCredentials.generation, lease.credentialGeneration),
      ),
    );
  if (host.credentialRevokedAt || credential?.state !== "active")
    throw new EnrollmentProblem(
      403,
      "credential_revoked",
      "This host credential has been revoked",
    );
  if (lease.closedAt || lease.expiresAt <= now)
    throw new EnrollmentProblem(
      409,
      "stale_delivery_generation",
      "Open a new delivery session",
    );
  if (host.ownerUserId) {
    const [owner] = await tx
      .select({ status: users.accountStatus })
      .from(users)
      .where(eq(users.id, host.ownerUserId))
      .for("share");
    if (owner?.status !== "active")
      throw new EnrollmentProblem(
        403,
        "host_owner_inactive",
        "The personal host owner must have an active account",
      );
  }
  return { lease, now };
}

export async function authorizeDeliveryRequest(
  tx: Transaction,
  header: string | null,
  request: DeliveryRequest,
  body: PollScope,
): Promise<{ lease: Delivery; now: Date }> {
  const proof =
    /^Bearer ehs1\.([a-f0-9-]{36})\.([1-9][0-9]{0,18})\.([a-f0-9-]{36})\.([0-9]{13})\.([A-Za-z0-9_-]{86})$/u.exec(
      header ?? "",
    );
  if (!proof) throw unauthorized();
  const [, sessionId, generation, nonce, timestamp, signature] = proof;
  if (
    sessionId !== body.sessionId ||
    generation !== body.generation ||
    BigInt(generation) > 9_223_372_036_854_775_807n
  )
    throw unauthorized();
  const { lease, now } = await (request === "receive" || request === "send"
    ? lockPollLease(tx, body) : lockDeliveryLease(tx, body));
  if (Math.abs(Number(timestamp) - now.getTime()) > POLL_PROOF_TTL_MS)
    throw unauthorized();
  const key = decodeMachinePublicKey(lease.successorPublicKey);
  const signed = Buffer.from(signature, "base64url");
  if (
    !key ||
    signed.length !== 64 ||
    signed.toString("base64url") !== signature ||
    !verify(
      null,
      deliveryProofBytes(body, request, nonce, timestamp, body),
      key.key,
      signed,
    )
  )
    throw unauthorized();

  await tx.execute(sql`
    DELETE FROM execution_host_delivery_nonces WHERE (session_id, nonce) IN (
      SELECT session_id, nonce FROM execution_host_delivery_nonces WHERE expires_at <= ${now}
      ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED
    )
  `);
  const [proofAtLimit] = await tx
    .select({ nonce: executionHostDeliveryNonces.nonce })
    .from(executionHostDeliveryNonces)
    .where(
      and(
        eq(executionHostDeliveryNonces.sessionId, sessionId),
        gt(executionHostDeliveryNonces.expiresAt, now),
      ),
    )
    .offset(maxLiveProofs - 1)
    .limit(1);
  if (proofAtLimit)
    throw new EnrollmentProblem(
      429,
      "delivery_proof_limit",
      "The execution host sent too many authenticated requests",
    );
  const committed = await tx
    .insert(executionHostDeliveryNonces)
    .values({
      sessionId,
      nonce,
      expiresAt: new Date(
        Math.max(now.getTime(), Number(timestamp)) + POLL_PROOF_TTL_MS,
      ),
    })
    .onConflictDoNothing()
    .returning({ nonce: executionHostDeliveryNonces.nonce });
  if (committed.length === 0)
    throw new EnrollmentProblem(
      409,
      "duplicate_delivery_proof",
      "Sign the retry with a fresh nonce",
    );
  await tx
    .update(executionHostDelivery)
    .set({
      lastContactAt: now,
      expiresAt: new Date(now.getTime() + HOST_CHANNEL_LEASE_MS),
    })
    .where(eq(executionHostDelivery.hostId, lease.hostId));
  return { lease, now };
}
