import "server-only";
import { approvedGitLocator } from "../../runtime/execution-host-project-binding";
import type { Db } from "./execution-host/db";
import type { Discovery } from "../../runtime/execution-host-registration";
import { randomUUID } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";
import {
  discoveryDigest,
  readDiscovery,
  buildDiscoveryPreview,
} from "../../runtime/execution-host-registration";
import { readProjectObject } from "../../runtime/execution-host-project-operation";
import {
  projectRegistrationIntents as intents,
  projectRegistrationTombstones as tombstones,
  projectHostOperations as ops,
  executionHostEnrollments as machines,
  executionHosts,
  users,
} from "./db/schema";
import { registrationBinding } from "./registration-binding";
import { sourceLocatorDigest } from "./project-source";
import { MaisterError } from "./errors";
import {
  lockInvitationPrincipals,
  databaseNow,
} from "./execution-host/enrollment/invitations";
import {
  readActiveDeliveryLease,
  hasActiveDeliveryLease,
} from "./execution-host/enrollment/session-lease";

export type RegistrationIntent = typeof intents.$inferSelect;
type Operation = typeof ops.$inferSelect;
const log = pino({ name: "project-registration" });
export const inspectionInput = z.strictObject({
  hostId: z.string().min(1).max(128),
  locator: z.string(),
  idempotencyKey: z.uuid(),
});
export const consentInput = z.strictObject({
  intentId: z.string().min(1).max(128),
  previewRevision: z.number().int().positive(),
  consentEpoch: z.number().int().nonnegative(),
  decision: z.enum(["grant", "revoke"]),
  locatorDigest: z.string().regex(/^[0-9a-f]{64}$/u),
});
export const retryInput = z.strictObject({
  previewRevision: z.number().int().positive(),
});
type Inspection = z.infer<typeof inspectionInput>;
type Consent = z.infer<typeof consentInput>;
const registrationLifetimeMs = 15 * 60_000;
const inspectionCapabilities = [
  "inspectRegistrationSource",
  "project.remote-source.v1",
  "capacity.local-claims.v1",
  "getProjectOperationReceipt",
  "settleProjectOperation",
  "transferProjectWindow",
  "retireProjectOperation",
];
export async function registrationHosts(db: Db, actor: string) {
  return db.transaction(async (tx) => {
    await lockInvitationPrincipals(tx, actor, null);
    return tx
      .select({
        id: executionHosts.id,
        label: executionHosts.displayName,
        personal: sql<boolean>`${machines.ownerUserId} IS NOT NULL`,
        available: sql<boolean>`${hasActiveDeliveryLease(tx, executionHosts.id, inspectionCapabilities)}`,
      })
      .from(executionHosts)
      .innerJoin(machines, eq(machines.hostId, executionHosts.id))
      .where(
        and(
          isNull(executionHosts.retiredAt),
          isNull(machines.credentialRevokedAt),
        ),
      )
      .orderBy(executionHosts.displayName, executionHosts.id);
  });
}
const terminal = (i: RegistrationIntent) =>
  i.state === "committed" || i.state === "cancelled" || i.state === "expired";
function invisible(): never {
  throw new MaisterError("PRECONDITION", "Registration unavailable", {
    details: { reason: "source_not_visible" },
  });
}
export function staleRegistration(
  reason:
    | "registration_preview_stale"
    | "registration_intent_expired"
    | "idempotency_payload_mismatch" = "registration_preview_stale",
): never {
  throw new MaisterError(
    "CONFLICT",
    "Registration decision is no longer current",
    { details: { reason } },
  );
}
async function enrolled(db: Db, id: string) {
  const [host] = await db
    .select({ owner: machines.ownerUserId, store: machines.storeId })
    .from(machines)
    .innerJoin(executionHosts, eq(executionHosts.id, machines.hostId))
    .where(
      and(
        eq(machines.hostId, id),
        isNull(machines.credentialRevokedAt),
        isNull(executionHosts.retiredAt),
      ),
    )
    .for("share");
  if (!host) invisible();
  return host;
}
async function currentOwner(db: Db, i: RegistrationIntent) {
  const host = await enrolled(db, i.executionHostId);
  if (i.expectedStoreId !== host.store || i.consentOwnerUserId !== host.owner)
    invisible();
  return host;
}

export async function lockRegistrationIntent(db: Db, id: string) {
  const [row] = await db
    .select()
    .from(intents)
    .where(eq(intents.id, id))
    .for("update");
  if (!row) invisible();
  if (!terminal(row) && row.expiresAt <= (await databaseNow(db)))
    return update(db, row, {
      state: "expired",
      manifestSnapshot: null,
      errorReason: null,
      errorCode: null,
    });
  return row;
}
async function update(
  db: Db,
  row: RegistrationIntent,
  patch: Partial<typeof intents.$inferInsert>,
) {
  const [next] = await db
    .update(intents)
    .set({ ...patch, updatedAt: await databaseNow(db) })
    .where(eq(intents.id, row.id))
    .returning();
  if (!next) invisible();
  log.info(
    {
      intentId: next.id,
      revision: next.previewRevision,
      state: next.state,
      consentEpoch: Number(next.consentEpoch),
    },
    "registration state changed",
  );
  return next;
}
export function registrationPreview(i: RegistrationIntent) {
  if (i.state !== "reviewed" || !i.observedDefaultRef || !i.observedCommit)
    staleRegistration();
  const object =
    i.manifestState === "present"
      ? readProjectObject(i.manifestSnapshot?.object)
      : undefined;
  if (object && object.sha256 !== i.manifestDigest) staleRegistration();
  return buildDiscoveryPreview(
    i.id,
    i.previewRevision,
    i.observedDefaultRef,
    i.observedCommit,
    object,
  );
}
async function status(db: Db, i: RegistrationIntent) {
  return {
    intentId: i.id,
    state: i.state,
    hostId: i.executionHostId,
    expiresAt: i.expiresAt.toISOString(),
    previewRevision: i.previewRevision,
    consentEpoch: Number(i.consentEpoch),
    locatorDigest: i.locatorDigest,
    consentRequired: i.consentRequired,
    ...(i.state === "reviewed"
      ? {
          preview: registrationPreview(i),
          ...(typeof i.manifestSnapshot?.name === "string"
            ? { manifestName: i.manifestSnapshot.name }
            : {}),
        }
      : {}),
    ...(i.state === "committed"
      ? {
          committedProjectId: i.committedProjectId,
          ...(await registrationBinding(db, i)),
        }
      : {}),
    ...(i.state === "failed"
      ? { errorReason: i.errorReason, errorCode: i.errorCode }
      : {}),
  };
}
async function review(db: Db, i: RegistrationIntent) {
  const [identity] = await db
    .select({ actorName: users.name, actorEmail: users.email, hostLabel: executionHosts.displayName })
    .from(users)
    .innerJoin(executionHosts, eq(executionHosts.id, i.executionHostId))
    .where(eq(users.id, i.actorUserId));
  if (!identity) invisible();
  return {
    ...identity,
    intentId: i.id,
    actorId: i.actorUserId,
    hostId: i.executionHostId,
    storeId: i.expectedStoreId,
    locator: i.locator,
    locatorDigest: i.locatorDigest,
    scope: "registration_inspect" as const,
    expiresAt: i.expiresAt.toISOString(),
    previewRevision: i.previewRevision,
    consentEpoch: Number(i.consentEpoch),
    decision: i.consentRevokedAt
      ? "revoked"
      : i.consentGrantedAt
        ? "granted"
        : "pending",
  };
}
export async function authorizeRegistration(
  db: Db,
  i: RegistrationIntent,
  actorId: string,
): Promise<void> {
  if (i.actorUserId !== actorId) invisible();
  await lockInvitationPrincipals(db, actorId, null);
  if (terminal(i)) return;
  await currentOwner(db, i);
  await lockInvitationPrincipals(db, actorId, i.consentOwnerUserId);
}
function authority(i: RegistrationIntent, step: Discovery["step"]) {
  return workspaceEvidenceDigest([
    "registration-inspect.v1",
    i.id,
    i.actorUserId,
    i.executionHostId,
    i.expectedStoreId,
    i.locatorDigest,
    i.previewRevision,
    i.consentOwnerUserId,
    i.consentEpoch.toString(),
    step,
    i.expiresAt.toISOString(),
  ]);
}
export function confirmationKey(i: RegistrationIntent, digest: string): string {
  return "confirm:" + i.previewRevision + ":" + digest;
}
export async function queueInspection(
  db: Db,
  i: RegistrationIntent,
  step: "preview" | { confirmationDigest: string },
) {
  const now = await databaseNow(db);
  if (
    i.expiresAt <= now ||
    i.state !== (step === "preview" ? "inspecting" : "reviewed")
  )
    staleRegistration();
  if (i.consentRequired && (!i.consentGrantedAt || i.consentRevokedAt))
    throw new MaisterError("UNAUTHORIZED", "Machine owner consent required", {
      details: { reason: "registration_consent_required" },
    });
  const lease = await readActiveDeliveryLease(db, i.executionHostId);
  if (
    !lease ||
    lease.storeId !== i.expectedStoreId ||
    !inspectionCapabilities.every((token) =>
      lease.effectiveOperations.includes(token),
    )
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Registration inspection is unavailable",
      { details: { reason: "source_unavailable" } },
    );
  const scopedKey =
    step === "preview"
      ? "preview:" + i.previewRevision
      : confirmationKey(i, step.confirmationDigest);
  const [previous] = await db
    .select({ id: ops.id })
    .from(ops)
    .where(
      and(
        eq(ops.registrationIntentId, i.id),
        eq(ops.purpose, "registration_inspect"),
        eq(ops.scopedKey, scopedKey),
      ),
    );
  if (previous) return previous.id;
  const deadlineAt = new Date(
    Math.min(now.getTime() + 120_000, i.expiresAt.getTime()),
  );
  const data = {
    intentId: i.id,
    actorId: i.actorUserId,
    previewRevision: i.previewRevision,
    consentEpoch: Number(i.consentEpoch),
    operationId: randomUUID(),
    hostId: i.executionHostId,
    storeId: i.expectedStoreId,
    authorityDigest: authority(i, step === "preview" ? step : "confirm"),
    deadline: deadlineAt.toISOString(),
    locator: i.locator,
    step: step === "preview" ? step : ("confirm" as const),
  };
  const request = readDiscovery({
    ...data,
    requestDigest: discoveryDigest(data),
  });
  await db.insert(ops).values({
    id: data.operationId,
    registrationIntentId: i.id,
    scopedKey,
    purpose: "registration_inspect",
    actorUserId: i.actorUserId,
    executionHostId: i.executionHostId,
    hostStoreId: i.expectedStoreId,
    consentEpoch: i.consentEpoch,
    requestDigest: request.requestDigest,
    requestPayload: request,
    state: "queued",
    maxAttempts: 3,
    nextAttemptAt: now,
    deadlineAt,
  });
  return data.operationId;
}

export async function activeInspection(
  db: Db,
  row: Operation,
): Promise<Discovery> {
  if (
    row.purpose !== "registration_inspect" ||
    !row.registrationIntentId ||
    !row.actorUserId
  )
    invisible();
  const i = await lockRegistrationIntent(db, row.registrationIntentId);
  await authorizeRegistration(db, i, row.actorUserId);
  const request = readDiscovery(row.requestPayload);
  if (
    i.state !== (request.step === "preview" ? "inspecting" : "reviewed") ||
    i.expiresAt <= (await databaseNow(db)) ||
    request.actorId !== i.actorUserId ||
    request.intentId !== i.id ||
    request.operationId !== row.id ||
    request.requestDigest !== row.requestDigest ||
    (request.step === "preview"
      ? row.scopedKey !== "preview:" + i.previewRevision
      : row.scopedKey !== confirmationKey(i, row.scopedKey.slice(-64))) ||
    request.deadline !== row.deadlineAt.toISOString() ||
    row.executionHostId !== i.executionHostId ||
    row.hostStoreId !== i.expectedStoreId ||
    request.hostId !== i.executionHostId ||
    request.storeId !== i.expectedStoreId ||
    request.locator !== i.locator ||
    request.previewRevision !== i.previewRevision ||
    request.authorityDigest !== authority(i, request.step) ||
    i.consentEpoch !== row.consentEpoch ||
    request.consentEpoch !== Number(i.consentEpoch) ||
    (i.consentRequired && (!i.consentGrantedAt || i.consentRevokedAt))
  )
    staleRegistration();
  return request;
}

export async function beginRegistration(
  db: Db,
  actor: string,
  input: Inspection,
) {
  const locator = approvedGitLocator(input.locator);
  if (!locator)
    throw new MaisterError(
      "CONFIG",
      "An approved remote Git locator is required",
      { details: { reason: "source_locator_unapproved" } },
    );
  return db.transaction(async (tx) => {
    const canonicalDigest = workspaceEvidenceDigest([
      "inspection.v1",
      actor,
      input.hostId,
      locator,
    ]);
    const actorKeyDigest = workspaceEvidenceDigest([
      "registration-key.v1",
      actor,
      input.idempotencyKey,
    ]);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${actorKeyDigest},0))`,
    );
    await lockInvitationPrincipals(tx, actor, null);
    const [prior] = await tx
      .select({ id: intents.id })
      .from(intents)
      .where(
        and(
          eq(intents.actorUserId, actor),
          eq(intents.idempotencyKey, input.idempotencyKey),
        ),
      );
    if (prior) {
      const row = await lockRegistrationIntent(tx, prior.id);
      if (row.canonicalDigest !== canonicalDigest)
        staleRegistration("idempotency_payload_mismatch");
      await authorizeRegistration(tx, row, actor);
      return status(tx, row);
    }
    const now = await databaseNow(tx);
    const [expired] = await tx
      .select()
      .from(tombstones)
      .where(
        and(
          eq(tombstones.actorKeyDigest, actorKeyDigest),
          gt(tombstones.replayUntil, now),
        ),
      );
    if (expired)
      staleRegistration(
        expired.canonicalDigest === canonicalDigest
          ? "registration_intent_expired"
          : "idempotency_payload_mismatch",
      );
    const machine = await enrolled(tx, input.hostId);
    await lockInvitationPrincipals(tx, actor, machine.owner);
    const [i] = await tx
      .insert(intents)
      .values({
        id: randomUUID(),
        reservedProjectId: randomUUID(),
        idempotencyKey: input.idempotencyKey,
        actorUserId: actor,
        executionHostId: input.hostId,
        expectedStoreId: machine.store,
        locator,
        locatorDigest: sourceLocatorDigest(locator),
        canonicalDigest,
        state: machine.owner ? "pending_consent" : "inspecting",
        consentRequired: machine.owner !== null,
        consentOwnerUserId: machine.owner,
        expiresAt: new Date(now.getTime() + registrationLifetimeMs),
      })
      .returning();
    if (!i) throw new Error("Could not reserve registration intent");
    if (!i.consentRequired) await queueInspection(tx, i, "preview");
    log.info(
      { intentId: i.id, hostId: i.executionHostId, state: i.state },
      "registration reserved",
    );
    return status(tx, i);
  });
}
// Stream hints contain no preview. The next page read authorizes and resolves expiry under lock.
export async function registrationStillWaiting(
  db: Db,
  actor: string,
  id: string,
  state: "pending_consent" | "inspecting",
  revision: number,
): Promise<boolean> {
  const [waiting] = await db.select({ id: intents.id }).from(intents).where(and(
    eq(intents.id, id),
    eq(intents.actorUserId, actor),
    eq(intents.state, state),
    eq(intents.previewRevision, revision),
    sql`${intents.expiresAt} > statement_timestamp()`,
  ));
  return Boolean(waiting);
}

export async function readRegistration(db: Db, actor: string, id: string) {
  return db.transaction(async (tx) => {
    const i = await lockRegistrationIntent(tx, id);
    await authorizeRegistration(tx, i, actor);
    return status(tx, i);
  });
}
async function ownerIntent(db: Db, ownerId: string, id: string) {
  const i = await lockRegistrationIntent(db, id);
  if (i.consentOwnerUserId !== ownerId) invisible();
  await currentOwner(db, i);
  const [active] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, ownerId), eq(users.accountStatus, "active")))
    .for("share");
  if (!active) invisible();
  return i;
}
export async function reviewConsent(db: Db, ownerId: string, id: string) {
  return db.transaction(async (tx) => {
    const i = await ownerIntent(tx, ownerId, id);
    // Closed links explain the outcome only to the still-enrolled owner.
    if (i.state === "expired" || i.state === "committed" || i.state === "cancelled")
      return { decision: i.consentRevokedAt && !i.consentGrantedAt ? "declined" :
        i.consentRevokedAt ? "revoked" : i.state } as const;
    return review(tx, i);
  });
}
export async function decideConsent(
  db: Db,
  ownerId: string,
  id: string,
  body: Consent,
) {
  return db.transaction(async (tx) => {
    const i = await ownerIntent(tx, ownerId, id);
    if (
      terminal(i) ||
      i.id !== body.intentId ||
      i.previewRevision !== body.previewRevision ||
      i.consentEpoch !== BigInt(body.consentEpoch) ||
      i.locatorDigest !== body.locatorDigest
    )
      staleRegistration();
    const now = await databaseNow(tx);
    const consentEpoch = i.consentEpoch + 1n;
    if (body.decision === "revoke") {
      const cancelled = await update(tx, i, {
        state: "cancelled",
        consentEpoch,
        consentRevokedAt: now,
        errorCode: null,
        errorReason: null,
        manifestSnapshot: null,
      });
      if (!cancelled.consentGrantedAt)
        return { decision: "declined" as const };
      return review(tx, cancelled);
    }
    if (i.state !== "pending_consent") staleRegistration();
    await authorizeRegistration(tx, i, i.actorUserId);
    const inspecting = await update(tx, i, {
      state: "inspecting",
      consentEpoch,
      consentGrantedAt: now,
    });
    await queueInspection(tx, inspecting, "preview");
    return review(tx, inspecting);
  });
}
export async function cancelRegistration(db: Db, actor: string, id: string) {
  return db.transaction(async (tx) => {
    const i = await lockRegistrationIntent(tx, id);
    if (i.actorUserId !== actor) invisible();
    await lockInvitationPrincipals(tx, actor, null);
    if (terminal(i)) return status(tx, i);
    return status(
      tx,
      await update(tx, i, {
        state: "cancelled",
        manifestSnapshot: null,
        errorCode: null,
        errorReason: null,
      }),
    );
  });
}
export async function retryRegistration(
  db: Db,
  actor: string,
  id: string,
  revision: number,
) {
  return db.transaction(async (tx) => {
    const i = await lockRegistrationIntent(tx, id);
    await authorizeRegistration(tx, i, actor);
    if (
      (i.state !== "failed" && i.state !== "reviewed") ||
      i.previewRevision !== revision
    )
      staleRegistration();
    const next = await update(tx, i, {
      state: i.consentRequired ? "pending_consent" : "inspecting",
      previewRevision: i.previewRevision + 1,
      ...(i.consentRequired
        ? {
            consentEpoch: i.consentEpoch + 1n,
            consentGrantedAt: null,
            consentRevokedAt: null,
          }
        : {}),
      manifestSnapshot: null,
      manifestState: null,
      observedCommit: null,
      observedDefaultRef: null,
      manifestDigest: null,
      errorCode: null,
      errorReason: null,
    });
    if (!next.consentRequired) await queueInspection(tx, next, "preview");
    return status(tx, next);
  });
}
