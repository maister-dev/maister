import "server-only";

import type { MachineCredentialScope } from "../../../../runtime/execution-host-enrollment";
import type { ExecutionHostOutboxContinuity } from "../../../../runtime/execution-host-hello";
import type { Db } from "@/lib/execution-host/db";
import type { SQLWrapper } from "drizzle-orm";

import { createHash, randomUUID, verify } from "node:crypto";

import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { effectiveExecutionHostOperations } from "../../../../runtime/execution-host-control";
import { SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS } from "../../../../runtime/execution-host-hello";
import { intersectOperations } from "../../../../runtime/execution-host-profile";
import { canonicalCommandJson } from "../../../../runtime/command-json";
import { decodeMachinePublicKey } from "../../../../runtime/execution-host-enrollment";
import {
  deliveryHandoverProofBytes,
  readCurrentSessionAuthorization,
  verifyCurrentSessionAuthorization,
} from "../../../../runtime/execution-host-http-proof";
import {
  executionEventStreams,
  executionHostCredentials,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostObservations,
  executionHostSessionOffers,
  executionHosts,
  users,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { stripStaleCapabilityEvidenceSql } from "../capability-evidence";

import { databaseNow } from "./invitations";
import { machineChallengeProofFields, proveMachineCredential } from "./proof";
import { EnrollmentProblem } from "./problem";

export const HOST_CHANNEL_LEASE_MS = 15_000;
export const EXECUTION_HOST_READ_WAKE_CHANNEL =
  "maister_execution_host_read_relay";
const heartbeatInterval = 5000;
export const httpsPollGatewayId = (hostId: string): string =>
  `https-poll:${hostId}`;
const activationFields = {
  offerId: z.uuid(),
  attachmentId: z.uuid().optional(),
  successorPublicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/u),
  ...machineChallengeProofFields,
};
export const sessionActivateInput = z.strictObject({
  kind: z.literal("activate"),
  ...activationFields,
});
export const sessionHandoverInput = z.strictObject({
  kind: z.literal("handover"),
  ...activationFields,
  expectedGeneration: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  previousProof: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
});
type Handover = z.infer<typeof sessionHandoverInput>;
type Activation = z.infer<typeof sessionActivateInput> | Handover;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Delivery = typeof executionHostDelivery.$inferSelect;

const rewoundStoreReadOperations = new Set<string>([
  "health", "capabilities", "diagnostics", "getCommandReceipt", "getWorkspaceCommandReceipt",
]);

async function workloadStoreRewound(
  tx: Transaction,
  hostId: string,
  frontier: ExecutionHostOutboxContinuity,
): Promise<boolean> {
  const [stream] = await tx.select({
    id: executionEventStreams.streamId,
    received: executionEventStreams.lastReceivedSequence,
    confirmed: executionEventStreams.lastAckConfirmedSequence,
  }).from(executionEventStreams).where(and(
    eq(executionEventStreams.executionHostId, hostId),
    eq(executionEventStreams.state, "active"),
  )).limit(1);
  if (!stream || (stream.received === null && stream.confirmed === null)) return false;

  return stream.id !== frontier.streamId ||
    (stream.received !== null && BigInt(frontier.nextSequence) <= stream.received) ||
    (stream.confirmed !== null && (frontier.acknowledgedThrough === null ||
      BigInt(frontier.acknowledgedThrough) < stream.confirmed));
}

export type WssAttachment = Readonly<{
  attachmentId: string;
  offerId: string;
  hostId: string;
  gatewayId: string;
}>;

function leaseConflict(reason: string, message: string): EnrollmentProblem {
  return new EnrollmentProblem(409, reason, message);
}

async function lockHost(tx: Transaction, hostId: string) {
  const [host] = await tx
    .select({
      hostId: executionHostEnrollments.hostId,
      instanceId: executionHostEnrollments.instanceId,
      revokedAt: executionHostEnrollments.credentialRevokedAt,
    })
    .from(executionHostEnrollments)
    .where(eq(executionHostEnrollments.hostId, hostId))
    .for("update");
  return host;
}

export async function attachWssOffer(
  db: Db,
  offerId: string,
  gatewayId: string,
): Promise<WssAttachment> {
  return db.transaction(async (tx) => {
    const [scope] = await tx
      .select({ hostId: executionHostSessionOffers.hostId })
      .from(executionHostSessionOffers)
      .where(eq(executionHostSessionOffers.id, offerId));
    if (!scope)
      throw new EnrollmentProblem(
        401,
        "missing_session_offer",
        "Obtain a fresh session offer",
      );
    const host = await lockHost(tx, scope.hostId);
    if (!host || host.revokedAt)
      throw new EnrollmentProblem(
        403,
        "credential_revoked",
        "This host has been revoked",
      );
    const now = await databaseNow(tx);
    const [offer] = await tx
      .select()
      .from(executionHostSessionOffers)
      .where(
        and(
          eq(executionHostSessionOffers.id, offerId),
          eq(executionHostSessionOffers.mode, "wss"),
          gt(executionHostSessionOffers.expiresAt, now),
        ),
      );
    if (!offer)
      throw new EnrollmentProblem(
        401,
        "missing_session_offer",
        "Obtain a fresh WSS session offer",
      );
    const [activeKey] = await tx
      .select({ id: executionHostCredentials.id })
      .from(executionHostCredentials)
      .where(
        and(
          eq(executionHostCredentials.hostId, offer.hostId),
          eq(executionHostCredentials.generation, offer.credentialGeneration),
          eq(executionHostCredentials.state, "active"),
        ),
      );
    if (!activeKey)
      throw new EnrollmentProblem(
        403,
        "credential_revoked",
        "The offer's credential is no longer active",
      );
    if (offer.attachmentId)
      throw leaseConflict(
        "duplicate_socket_attachment",
        "A socket is already attached to this offer",
      );
    const attachmentId = randomUUID();
    await tx
      .update(executionHostSessionOffers)
      .set({ attachmentId, gatewayId })
      .where(eq(executionHostSessionOffers.id, offerId));
    return { offerId, attachmentId, gatewayId, hostId: offer.hostId };
  });
}

function activeReply(lease: Delivery, now: Date) {
  return {
    kind: "active",
    sessionId: lease.sessionId,
    generation: lease.generation.toString(),
    activeMode: lease.mode,
    negotiatedWireVersion: lease.wireVersion,
    effectiveOperations: lease.effectiveOperations,
    heartbeatInterval,
    serverTime: now,
  };
}

export async function recoverCurrentDeliverySession(
  db: Db,
  authorization: string | null,
) {
  const proof = readCurrentSessionAuthorization(authorization);
  const unauthorized = () =>
    new EnrollmentProblem(
      401,
      "invalid_current_session_proof",
      "Sign with the delivery key issued for this activation attempt",
    );
  if (!proof) throw unauthorized();
  return db.transaction(async (tx) => {
    const host = await lockHost(tx, proof.hostId);
    if (!host || host.instanceId !== proof.instanceId) throw unauthorized();
    const [lease] = await tx
      .select()
      .from(executionHostDelivery)
      .where(eq(executionHostDelivery.hostId, proof.hostId));
    if (!lease || lease.attemptId !== proof.attemptId)
      throw new EnrollmentProblem(
        404,
        "delivery_session_not_current",
        "This activation has no current delivery session",
      );
    const now = await databaseNow(tx);
    const key = decodeMachinePublicKey(lease.successorPublicKey);
    if (
      !key ||
      Math.abs(now.getTime() - Number(proof.timestamp)) > 30_000 ||
      !verifyCurrentSessionAuthorization(proof, key.key)
    )
      throw unauthorized();
    if (host.revokedAt)
      throw new EnrollmentProblem(
        403,
        "credential_revoked",
        "This host has been revoked",
      );
    if (!(await readActiveDeliveryLease(tx, proof.hostId)))
      throw new EnrollmentProblem(
        404,
        "delivery_session_not_current",
        "This activation has no current delivery session",
      );
    return activeReply(lease, now);
  });
}

function requireHandover(
  scope: MachineCredentialScope,
  current: Delivery | undefined,
  input: Handover,
): void {
  if (
    !current ||
    current.generation.toString() !== input.expectedGeneration ||
    current.credentialGeneration.toString() !== scope.credentialGeneration
  )
    throw leaseConflict(
      "stale_delivery_generation",
      "A different delivery generation owns the host",
    );
  const key = decodeMachinePublicKey(current.successorPublicKey);
  const signature = Buffer.from(input.previousProof, "base64url");
  const bytes = deliveryHandoverProofBytes({
    instanceId: scope.instanceId,
    hostId: scope.hostId,
    current: {
      sessionId: current.sessionId,
      generation: input.expectedGeneration,
    },
    offerId: input.offerId,
    attachmentId: input.attachmentId,
    successorPublicKey: input.successorPublicKey,
  });
  if (
    !key ||
    signature.toString("base64url") !== input.previousProof ||
    !verify(null, bytes, key.key, signature)
  )
    throw new EnrollmentProblem(
      403,
      "invalid_handover_proof",
      "Sign the replacement offer using the current delivery key",
    );
}

export async function activateDeliverySession(
  db: Db,
  scope: MachineCredentialScope,
  input: Activation,
) {
  const { kind, offerId, successorPublicKey, attachmentId } = input;
  if (!decodeMachinePublicKey(successorPublicKey))
    throw new EnrollmentProblem(
      400,
      "invalid_session_key",
      "Provide a valid Ed25519 session public key",
    );
  const witness = createHash("sha256")
    .update(
      canonicalCommandJson({
        kind,
        offerId,
        successorPublicKey,
        ...(attachmentId ? { attachmentId } : {}),
        ...(input.kind === "handover"
          ? {
              expectedGeneration: input.expectedGeneration,
              previousProof: input.previousProof,
            }
          : {}),
      }),
    )
    .digest("hex");
  return db.transaction(async (tx) => {
    const { credential, now } = await proveMachineCredential(tx, scope, {
      ...input,
      action: "authenticate",
      payloadWitness: witness,
    });
    if (credential.state !== "active")
      throw new EnrollmentProblem(
        403,
        "credential_not_active",
        "Complete rotation before activating the session",
      );
    const [current] = await tx
      .select()
      .from(executionHostDelivery)
      .where(eq(executionHostDelivery.hostId, scope.hostId));
    if (current && !current.closedAt && current.expiresAt > now) {
      if (
        current.attemptId === input.attemptId &&
        current.attemptDigest === witness &&
        current.attachmentId === (attachmentId ?? null) &&
        current.credentialGeneration === credential.generation
      )
        return activeReply(current, now);
      if (input.kind === "activate")
        throw leaseConflict(
          "duplicate_host_connection",
          "This host already has an active delivery channel",
        );
    }
    if (input.kind === "handover") requireHandover(scope, current, input);
    const [offer] = await tx
      .select()
      .from(executionHostSessionOffers)
      .where(
        and(
          eq(executionHostSessionOffers.id, offerId),
          eq(executionHostSessionOffers.hostId, scope.hostId),
          eq(
            executionHostSessionOffers.credentialGeneration,
            credential.generation,
          ),
        ),
      );
    if (
      !offer ||
      (offer.mode === "wss" &&
        (!offer.gatewayId || offer.attachmentId !== attachmentId)) ||
      (offer.mode === "httpsPoll" && attachmentId !== undefined)
    )
      throw leaseConflict(
        "stale_socket_attachment",
        "Attach a fresh socket before activating the session",
      );
    if (offer.expiresAt <= now)
      throw leaseConflict(
        "session_offer_expired",
        "Obtain a fresh session offer and socket",
      );

    const gatewayId =
      offer.mode === "httpsPoll"
        ? httpsPollGatewayId(scope.hostId)
        : offer.gatewayId;
    if (!gatewayId)
      throw new Error("Active execution host session has no gateway");

    const hello = offer.hello;
    const sameLiveWorkload = current?.bootId === hello.bootId && !current.closedAt &&
      current.expiresAt > now && current.effectiveOperations.includes("streamRuntimeEvents");
    const rewound = hello.outboxContinuity && !sameLiveWorkload &&
      await workloadStoreRewound(tx, scope.hostId, hello.outboxContinuity);
    // A different Web build may have prepared this offer before a rolling upgrade.
    if (!SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS.includes(offer.wireVersion) ||
        !hello.supportedWireVersions.includes(offer.wireVersion))
      throw new EnrollmentProblem(426, "incompatible_wire_version", "Obtain a compatible session offer");

    const currentOperations = intersectOperations(
      effectiveExecutionHostOperations(offer.mode, hello.capabilities),
      offer.effectiveOperations,
    );
    const effectiveOperations = rewound
      ? currentOperations.filter((operation) => rewoundStoreReadOperations.has(operation))
      : currentOperations;
    const delivery = {
      generation: (current?.generation ?? 0n) + 1n,
      credentialGeneration: credential.generation,
      sessionId: randomUUID(),
      bootId: offer.hello.bootId,
      gatewayId,
      mode: offer.mode,
      wireVersion: offer.wireVersion,
      effectiveOperations,
      attemptId: input.attemptId,
      attemptDigest: witness,
      successorPublicKey,
      attachmentId: attachmentId ?? null,
      pollNonce: null,
      closedAt: null,
      lastContactAt: now,
      expiresAt: new Date(now.getTime() + HOST_CHANNEL_LEASE_MS),
    };
    const [lease] = await tx
      .insert(executionHostDelivery)
      .values({ hostId: scope.hostId, ...delivery })
      .onConflictDoUpdate({
        target: executionHostDelivery.hostId,
        set: delivery,
      })
      .returning();
    if (!lease)
      throw new Error(
        "Postgres did not return the active execution-host delivery",
      );
    const observation = {
      observationId: hello.observationId,
      observedAt: now,
      bootId: hello.bootId,
      descriptor: {
        source: "enrolled" as const,
        supervisor: hello.supervisor,
        backend: hello.backend,
        daemonEnvironment: hello.daemonEnvironment,
        executionEnvironment: hello.executionEnvironment,
        transportFallback: hello.transportFallback,
        supportedWireVersions: hello.supportedWireVersions,
        negotiatedWireVersion: offer.wireVersion,
        capabilities: hello.capabilities,
        ...(rewound ? { storeContinuity: "workload_store_rewound" as const } : {}),
      },
      ownerSlots: hello.ownerSlots,
    };
    await tx
      .insert(executionHostObservations)
      .values({ hostId: scope.hostId, ...observation })
      .onConflictDoUpdate({
        target: executionHostObservations.hostId,
        set: observation,
      });
    await declareStageDHostRegistryWriter(tx);
    await tx
      .update(executionHosts)
      .set({
        lastBootId: hello.bootId,
        lastSeenAt: now,
        updatedAt: now,
        readiness: "unknown",
        readinessReason: rewound ? "workload_store_rewound" : "reconciling",
        capabilities: stripStaleCapabilityEvidenceSql(),
      })
      .where(eq(executionHosts.id, scope.hostId));
    if (current?.mode === "httpsPoll")
      await tx.execute(
        sql`SELECT pg_notify(${EXECUTION_HOST_READ_WAKE_CHANNEL}, ${current.gatewayId})`,
      );
    return activeReply(lease, now);
  });
}

export async function closeWssAttachment(
  db: Db,
  attachment: WssAttachment,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockHost(tx, attachment.hostId);
    const now = await databaseNow(tx);
    await tx
      .update(executionHostSessionOffers)
      .set({ attachmentId: null, gatewayId: null })
      .where(
        and(
          eq(executionHostSessionOffers.id, attachment.offerId),
          eq(executionHostSessionOffers.attachmentId, attachment.attachmentId),
        ),
      );
    await tx
      .update(executionHostDelivery)
      .set({ closedAt: now })
      .where(
        and(
          eq(executionHostDelivery.hostId, attachment.hostId),
          eq(executionHostDelivery.gatewayId, attachment.gatewayId),
          eq(executionHostDelivery.attachmentId, attachment.attachmentId),
          isNull(executionHostDelivery.closedAt),
        ),
      );
  });
}

export async function wssAttachmentStatus(
  db: Db,
  attachment: WssAttachment,
): Promise<"active" | "pending" | "closed"> {
  const {
    rows: [result],
  } = await db.execute<{ status: "active" | "pending" | "closed" }>(sql`
    SELECT CASE
      WHEN h.credential_revoked_at IS NOT NULL THEN 'closed'
      WHEN h.owner_user_id IS NOT NULL AND owner.account_status IS DISTINCT FROM 'active' THEN 'closed'
      WHEN lease.session_id IS NOT NULL THEN
        CASE WHEN lease.closed_at IS NULL AND lease.expires_at > statement_timestamp()
             AND active_key.state = 'active' THEN 'active' ELSE 'closed' END
      WHEN offer.id IS NOT NULL AND offer.expires_at > statement_timestamp()
           AND offered_key.state = 'active' THEN 'pending'
      ELSE 'closed' END AS status
    FROM execution_host_enrollments h
    LEFT JOIN users owner ON owner.id = h.owner_user_id
    LEFT JOIN execution_host_delivery lease ON lease.host_id = h.host_id
      AND lease.gateway_id = ${attachment.gatewayId} AND lease.attachment_id = ${attachment.attachmentId}
    LEFT JOIN execution_host_credentials active_key ON active_key.host_id = lease.host_id
      AND active_key.generation = lease.credential_generation
    LEFT JOIN execution_host_session_offers offer ON offer.host_id = h.host_id
      AND offer.id = ${attachment.offerId} AND offer.attachment_id = ${attachment.attachmentId}
    LEFT JOIN execution_host_credentials offered_key ON offered_key.host_id = offer.host_id
      AND offered_key.generation = offer.credential_generation
    WHERE h.host_id = ${attachment.hostId}
  `);
  return result?.status ?? "closed";
}

export type ActiveDeliveryLease = Pick<
  Delivery,
  | "hostId"
  | "sessionId"
  | "generation"
  | "credentialGeneration"
  | "bootId"
  | "attachmentId"
  | "effectiveOperations"
  | "gatewayId"
  | "mode"
  | "successorPublicKey"
> &
  Readonly<{
    storeId: string;
    observationId: string | null;
  }>;

function activeDeliveryLeases(db: Pick<Db, "select">, hostId: string | SQLWrapper, requiredOperations: readonly string[] = []) {
  return db
    .select({
      hostId: executionHostDelivery.hostId,
      sessionId: executionHostDelivery.sessionId,
      generation: executionHostDelivery.generation,
      credentialGeneration: executionHostDelivery.credentialGeneration,
      bootId: executionHostDelivery.bootId,
      attachmentId: executionHostDelivery.attachmentId,
      gatewayId: executionHostDelivery.gatewayId,
      mode: executionHostDelivery.mode,
      successorPublicKey: executionHostDelivery.successorPublicKey,
      effectiveOperations: executionHostDelivery.effectiveOperations,
      storeId: executionHostEnrollments.storeId,
      observationId: executionHostObservations.observationId,
    })
    .from(executionHostDelivery)
    .innerJoin(
      executionHostEnrollments,
      eq(executionHostEnrollments.hostId, executionHostDelivery.hostId),
    )
    .innerJoin(
      executionHostCredentials,
      and(
        eq(executionHostCredentials.hostId, executionHostDelivery.hostId),
        eq(
          executionHostCredentials.generation,
          executionHostDelivery.credentialGeneration,
        ),
      ),
    )
    .leftJoin(
      executionHostObservations,
      eq(executionHostObservations.hostId, executionHostDelivery.hostId),
    )
    .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
    .where(
      and(
        eq(executionHostDelivery.hostId, hostId),
        isNull(executionHostDelivery.closedAt),
        isNull(executionHostEnrollments.credentialRevokedAt),
        eq(executionHostCredentials.state, "active"),
        or(
          isNull(executionHostEnrollments.ownerUserId),
          eq(users.accountStatus, "active"),
        ),
        sql`${executionHostDelivery.expiresAt} > statement_timestamp()`,
        requiredOperations.length ? sql`${executionHostDelivery.effectiveOperations} ?& ${sql.param(requiredOperations)}::text[]` : undefined,
      ),
    );
}

/** Activation, disconnect and revocation serialize on enrollment before touching the host row. */
export async function lockPlacementHost(db: Pick<Db, "select">, hostId: string) {
  await db.select({ hostId: executionHostEnrollments.hostId }).from(executionHostEnrollments)
    .where(eq(executionHostEnrollments.hostId, hostId)).for("share");
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId)).for("share");
  return host;
}

export async function readActiveDeliveryLease(
  db: Pick<Db, "select">,
  hostId: string,
): Promise<ActiveDeliveryLease | undefined> {
  const [lease] = await activeDeliveryLeases(db, hostId);
  return lease;
}

export function hasActiveDeliveryLease(db: Pick<Db, "select">, hostId: SQLWrapper, requiredOperations?: readonly string[]) {
  return sql`EXISTS (${activeDeliveryLeases(db, hostId, requiredOperations)})`;
}

export async function renewWssAttachment(
  db: Db,
  attachment: WssAttachment,
): Promise<boolean> {
  const result = await db.execute<{ host_id: string }>(sql`
    UPDATE execution_host_delivery lease
    SET last_contact_at = clock_timestamp(),
        expires_at = clock_timestamp() + interval '15 seconds'
    FROM execution_host_enrollments host, execution_host_credentials credential
    WHERE lease.host_id = ${attachment.hostId}
      AND lease.gateway_id = ${attachment.gatewayId}
      AND lease.attachment_id = ${attachment.attachmentId}
      AND lease.closed_at IS NULL AND lease.expires_at > statement_timestamp()
      AND host.host_id = lease.host_id AND host.credential_revoked_at IS NULL
      AND (host.owner_user_id IS NULL OR EXISTS (
        SELECT 1 FROM users owner WHERE owner.id = host.owner_user_id AND owner.account_status = 'active'
      ))
      AND credential.host_id = lease.host_id AND credential.generation = lease.credential_generation
      AND credential.state = 'active'
    RETURNING lease.host_id
  `);
  return (result.rows?.length ?? 0) > 0;
}
