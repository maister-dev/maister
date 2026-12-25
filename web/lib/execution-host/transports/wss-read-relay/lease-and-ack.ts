import "server-only";

import type { ProjectOperationRelay } from "../../../../../runtime/execution-host-project-operation";
import type { ProjectRunnerCheckRelay } from "../../../../../runtime/execution-host-runner-check";
import type {
  CompanyBindingRelay,
  CompanyFacadeProbeRelay,
  CompanyRunnerCheckRelay,
} from "../../../../../runtime/execution-host-company-binding";
import type { Client } from "pg";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import type {
  ExecutionHostBindingRelay,
  ExecutionHostLedgerRelay,
  WorkspaceCaptureRelay,
  WorkspaceOutputVerificationRelay,
} from "../../../../../runtime/execution-host-control";
import type { ImmutableObjectReference } from "../../../../../runtime/command-evidence";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../../../runtime/execution-host-reads";
import type {
  HttpsMultiWindowUploadRelay,
  ObjectDataCommand,
  ObjectWindowOfferPayload,
} from "../../../../../runtime/execution-host-object-transfer";
import type { RuntimeObjectContentStream } from "../../contracts";

import { and, eq, sql } from "drizzle-orm";

import {
  MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  MULTI_WINDOW_WINDOW_DEADLINE_MS,
} from "../../../../../runtime/execution-host-object-transfer";

import {
  executionAssignments,
  executionCommands,
  executionHostCredentials,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostReadRelays,
  users,
} from "@/lib/db/schema";
import { databaseNow } from "@/lib/execution-host/enrollment/invitations";
import {
  EXECUTION_HOST_READ_WAKE_CHANNEL,
  readActiveDeliveryLease,
} from "@/lib/execution-host/enrollment/session-lease";
import { MaisterError } from "@/lib/errors";

export const wakeChannel = EXECUTION_HOST_READ_WAKE_CHANNEL;
export const relayPumpIntervalMs = 1000;
export const maxInFlight = 16;

export type ReadRelay = typeof executionHostReadRelays.$inferSelect;
export type RangeWitness = Readonly<{
  length: number;
  start: number;
  sha256: string;
}>;
export type UploadCommand = Readonly<{
  operation: "uploadRuntimeObject";
  arguments: [commandId: string];
}>;
export type MultiWindowUploadSource = Readonly<{
  totalLength: number;
  objectSha256: string;
  generation: number;
  assignmentId?: string;
  commandAttempts?: number;
  readWindow: (offset: number, length: number) => Promise<Uint8Array>;
}>;
export type ClaimedRelayWindow = Readonly<{
  windowIndex: number;
  offset: number;
  bytes: Buffer;
  windowSha256: string;
  windowOffer: ObjectWindowOfferPayload;
  isFinal: boolean;
  windowExpiresAt: Date | null;
  expiresAt: Date;
  windowRemainingMs: number | null;
  attemptRemainingMs: number;
  dbNowMs: number;
}>;
export type RelayWindowAckLease =
  | Readonly<{
      mode: "wss";
      sessionId: string;
      generation: bigint;
      gatewayId: string;
      attachmentId: string | null;
    }>
  | Readonly<{
      mode: "httpsPoll";
      sessionId: string;
      generation: bigint;
      gatewayId: string;
    }>;
export type MultiWindowRelayConsumerHelpers = Readonly<{
  claimWindow: (windowIndex: number) => Promise<ClaimedRelayWindow>;
  waitAndClaimWindow: (
    windowIndex: number,
    signal?: AbortSignal,
  ) => Promise<ClaimedRelayWindow>;
  acknowledgeWindow: (input: {
    windowIndex: number;
    nextOffset: number;
    isFinal: boolean;
    lease?: RelayWindowAckLease;
  }) => Promise<boolean>;
}>;
export type MultiWindowUploadRelayRow = Omit<ReadRelay, "request"> & {
  request: HttpsMultiWindowUploadRelay;
};
export type TransferWindow = RangeWitness &
  Readonly<{
    bytes?: Uint8Array;
    expectedReference?: ImmutableObjectReference;
  }>;
export type RelayResult = {
  reply: ExecutionHostReadResult;
  transferBytes: Buffer | null;
};

export type WssReadRelayInput = Readonly<{
  db: Db;
  gatewayId: string;
  readLocal: (
    lease: ActiveDeliveryLease,
    request: ExecutionHostRead,
  ) => Promise<ExecutionHostReadResult>;
  dispatchLedgerCommandLocal: (
    lease: ActiveDeliveryLease,
    request: ExecutionHostLedgerRelay,
  ) => Promise<ExecutionHostReadResult>;
  dispatchBindingLocal: (
    lease: ActiveDeliveryLease,
    request: ExecutionHostBindingRelay,
  ) => Promise<ExecutionHostReadResult>;
  dispatchCaptureLocal?: (
    lease: ActiveDeliveryLease,
    request: WorkspaceCaptureRelay,
  ) => Promise<ExecutionHostReadResult>;
  dispatchOutputVerificationLocal?: (
    lease: ActiveDeliveryLease,
    request: WorkspaceOutputVerificationRelay,
  ) => Promise<ExecutionHostReadResult>;
  dispatchProjectLocal?: (
    lease: ActiveDeliveryLease,
    request: ProjectOperationRelay,
  ) => Promise<ExecutionHostReadResult>;
  dispatchRunnerCheckLocal?: (
    lease: ActiveDeliveryLease,
    request: ProjectRunnerCheckRelay,
  ) => Promise<ExecutionHostReadResult>;
  dispatchCompanyBindingLocal?: (
    lease: ActiveDeliveryLease,
    request: CompanyBindingRelay,
  ) => Promise<ExecutionHostReadResult>;
  dispatchCompanyFacadeLocal?: (
    lease: ActiveDeliveryLease,
    request: CompanyFacadeProbeRelay,
  ) => Promise<ExecutionHostReadResult>;
  dispatchCompanyRunnerCheckLocal?: (
    lease: ActiveDeliveryLease,
    request: CompanyRunnerCheckRelay,
  ) => Promise<ExecutionHostReadResult>;
  dispatchObjectReadLocal: (
    lease: ActiveDeliveryLease,
    request: ObjectDataCommand,
    expectedReference?: ImmutableObjectReference,
  ) => Promise<RuntimeObjectContentStream>;
  dispatchObjectUploadLocal: (
    lease: ActiveDeliveryLease,
    request: UploadCommand,
    bytes: Buffer,
  ) => Promise<ExecutionHostReadResult>;
  dispatchMultiWindowUploadLocal?: (
    lease: ActiveDeliveryLease,
    row: MultiWindowUploadRelayRow,
    helpers: MultiWindowRelayConsumerHelpers,
  ) => Promise<ExecutionHostReadResult>;
  createListener?: () => Client;
}>;

export function refusal(reason: string, message: string): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
    details: { reason },
  });
}

export function matches(
  current: ActiveDeliveryLease | undefined,
  expected: { sessionId: string; generation: bigint },
): current is ActiveDeliveryLease {
  return (
    !!current &&
    current.sessionId === expected.sessionId &&
    current.generation === expected.generation
  );
}

export async function databaseNowMs(db: Pick<Db, "execute">): Promise<number> {
  const {
    rows: [clock],
  } = await db.execute<{ milliseconds: string }>(
    sql`SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS milliseconds`,
  );

  if (!clock) throw new Error("Postgres did not return a database timestamp");
  const ms = Number(clock.milliseconds);

  if (!Number.isFinite(ms))
    throw new Error("Postgres returned an invalid database timestamp");

  return ms;
}

export async function databaseRemainingMs(
  db: Pick<Db, "execute">,
  deadline: Date,
): Promise<number> {
  const {
    rows: [row],
  } = await db.execute<{ remaining: number | string }>(
    sql`SELECT (EXTRACT(EPOCH FROM (${deadline.toISOString()}::timestamptz - statement_timestamp())) * 1000)::double precision AS remaining`,
  );

  if (!row) throw new Error("Postgres did not return a database timestamp");
  const ms = Number(row.remaining);

  return Number.isFinite(ms) ? ms : 0;
}

export async function expireStaleWindowRelaysInTx(
  tx: ExecutionDbTransaction,
): Promise<number> {
  const { rows } = await tx.execute<{
    owner_gateway_id: string;
    requester_gateway_id: string;
  }>(sql`
    UPDATE execution_host_read_relays
       SET state = 'failed',
           result = NULL,
           transfer_bytes = NULL,
           transfer_claimed = false,
           window_length = NULL,
           window_sha256 = NULL
     WHERE id IN (
       SELECT id
         FROM execution_host_read_relays
        WHERE state IN ('queued', 'running')
          AND window_state <> 'single'
          AND window_expires_at IS NOT NULL
          AND window_expires_at <= statement_timestamp()
        ORDER BY id
        LIMIT 64
        FOR UPDATE SKIP LOCKED
     )
     RETURNING owner_gateway_id, requester_gateway_id
  `);
  const notifyTargets = new Set<string>();

  for (const row of rows) {
    notifyTargets.add(row.owner_gateway_id);
    notifyTargets.add(row.requester_gateway_id);
  }
  for (const target of notifyTargets) {
    await tx.execute(sql`SELECT pg_notify(${wakeChannel}, ${target})`);
  }

  return rows.length;
}

export async function hasActiveWssAckLease(
  tx: ExecutionDbTransaction,
  hostId: string,
  lease: Extract<RelayWindowAckLease, { mode: "wss" }>,
): Promise<boolean> {
  if (!lease.attachmentId) return false;
  // Preserve canonical lock order: users -> enrollments -> delivery -> credentials -> relays.
  const [ownerRef] = await tx
    .select({ ownerUserId: executionHostEnrollments.ownerUserId })
    .from(executionHostEnrollments)
    .where(eq(executionHostEnrollments.hostId, hostId));

  if (!ownerRef) return false;
  if (ownerRef.ownerUserId !== null) {
    const [owner] = await tx
      .select({ accountStatus: users.accountStatus })
      .from(users)
      .where(eq(users.id, ownerRef.ownerUserId))
      .for("share");

    if (owner?.accountStatus !== "active") return false;
  }
  const [enrollment] = await tx
    .select({
      ownerUserId: executionHostEnrollments.ownerUserId,
      revokedAt: executionHostEnrollments.credentialRevokedAt,
    })
    .from(executionHostEnrollments)
    .where(eq(executionHostEnrollments.hostId, hostId))
    .for("share");

  if (
    !enrollment ||
    enrollment.revokedAt !== null ||
    enrollment.ownerUserId !== ownerRef.ownerUserId
  )
    return false;
  const [delivery] = await tx
    .select({
      sessionId: executionHostDelivery.sessionId,
      generation: executionHostDelivery.generation,
      gatewayId: executionHostDelivery.gatewayId,
      attachmentId: executionHostDelivery.attachmentId,
      mode: executionHostDelivery.mode,
      credentialGeneration: executionHostDelivery.credentialGeneration,
      effectiveOperations: executionHostDelivery.effectiveOperations,
      closedAt: executionHostDelivery.closedAt,
      expired: sql<boolean>`${executionHostDelivery.expiresAt} <= statement_timestamp()`,
    })
    .from(executionHostDelivery)
    .where(eq(executionHostDelivery.hostId, hostId))
    .for("share");

  if (
    !delivery ||
    delivery.mode !== "wss" ||
    delivery.closedAt !== null ||
    delivery.expired ||
    delivery.sessionId !== lease.sessionId ||
    delivery.generation !== lease.generation ||
    delivery.gatewayId !== lease.gatewayId ||
    delivery.attachmentId !== lease.attachmentId ||
    !delivery.effectiveOperations.includes(
      MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
    )
  )
    return false;
  const [credential] = await tx
    .select({ state: executionHostCredentials.state })
    .from(executionHostCredentials)
    .where(
      and(
        eq(executionHostCredentials.hostId, hostId),
        eq(executionHostCredentials.generation, delivery.credentialGeneration),
      ),
    )
    .for("share");

  return credential?.state === "active";
}

// ACK progression and the command's recovery witness are one fenced write
// for both transports. Only an advancing, unexpired window can refresh it.
export async function acknowledgeRelayWindow(
  tx: ExecutionDbTransaction,
  row: Pick<
    MultiWindowUploadRelayRow,
    | "id"
    | "request"
    | "hostId"
    | "ownerGatewayId"
    | "requesterGatewayId"
    | "expiresAt"
  >,
  inputAck: Parameters<MultiWindowRelayConsumerHelpers["acknowledgeWindow"]>[0],
  lease: RelayWindowAckLease,
): Promise<boolean> {
  if (lease.gatewayId !== row.ownerGatewayId) return false;
  if (lease.mode === "wss") {
    if (!(await hasActiveWssAckLease(tx, row.hostId, lease))) return false;
  } else {
    // HTTPS-poll callers already hold lockPollLease(tx) in this transaction; re-check without re-locking.
    const active = await readActiveDeliveryLease(tx, row.hostId);

    if (
      !active ||
      active.mode !== "httpsPoll" ||
      active.sessionId !== lease.sessionId ||
      active.generation !== lease.generation ||
      active.gatewayId !== lease.gatewayId ||
      !active.effectiveOperations.includes(
        MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
      )
    )
      return false;
  }
  const now = await databaseNow(tx);
  const deadlineMs = inputAck.isFinal
    ? MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS
    : MULTI_WINDOW_WINDOW_DEADLINE_MS;
  const nextWindowExpiry = new Date(
    Math.min(now.getTime() + deadlineMs, row.expiresAt.getTime()),
  );
  const updated = await tx
    .update(executionHostReadRelays)
    .set(
      inputAck.isFinal
        ? {
            windowState: "awaiting_final_reply",
            windowLength: null,
            windowSha256: null,
            transferBytes: null,
            transferClaimed: false,
            windowExpiresAt: nextWindowExpiry,
          }
        : {
            windowState: "awaiting_producer",
            windowIndex: inputAck.windowIndex + 1,
            windowOffset: BigInt(inputAck.nextOffset),
            windowLength: null,
            windowSha256: null,
            transferBytes: null,
            transferClaimed: false,
            windowExpiresAt: nextWindowExpiry,
          },
    )
    .where(
      and(
        eq(executionHostReadRelays.id, row.id),
        eq(executionHostReadRelays.hostId, row.hostId),
        eq(executionHostReadRelays.sessionId, lease.sessionId),
        eq(executionHostReadRelays.generation, lease.generation),
        eq(executionHostReadRelays.ownerGatewayId, row.ownerGatewayId),
        eq(
          executionHostReadRelays.attemptId,
          row.request.multiWindow.attemptId,
        ),
        eq(executionHostReadRelays.state, "running"),
        eq(executionHostReadRelays.windowState, "window_claimed"),
        eq(executionHostReadRelays.windowIndex, inputAck.windowIndex),
        sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
        sql`${executionHostReadRelays.windowExpiresAt} > statement_timestamp()`,
      ),
    )
    .returning({ id: executionHostReadRelays.id });

  if (updated.length > 0) {
    const { assignmentId, commandAttempts } = row.request.multiWindow;

    if (assignmentId !== undefined && commandAttempts !== undefined)
      await tx
        .update(executionCommands)
        .set({ updatedAt: now })
        .where(
          and(
            eq(executionCommands.id, row.request.arguments[0]),
            eq(executionCommands.executionHostId, row.hostId),
            eq(executionCommands.executionAssignmentId, assignmentId),
            eq(executionCommands.attempts, commandAttempts),
            eq(executionCommands.kind, "runtime_object.upload"),
            eq(executionCommands.state, "delivering"),
            sql`EXISTS (
              SELECT 1
                FROM ${executionAssignments}
               WHERE ${executionAssignments.id} = ${assignmentId}
                 AND ${executionAssignments.state} = 'active'
            )`,
          ),
        );
    await tx.execute(
      sql`SELECT pg_notify(${wakeChannel}, ${row.requesterGatewayId})`,
    );

    return true;
  }

  return false;
}
