import "server-only";

import type { ExecutionCommand, ExecutionHost } from "@/lib/db/schema";
import type { IsolationRetirement } from "../../../runtime/execution-isolation";
import type { CommandReceipt } from "./contracts";
import type { Db } from "./db";

import { and, eq, gt, ne, sql } from "drizzle-orm";

import { publishRunIsolationChanged } from "@/lib/execution-isolation/run-projection-events";
import {
  CommandEvidenceError,
  parseCommandReceiptV2,
} from "../../../runtime/command-evidence";
import { canonicalCommandJson } from "../../../runtime/command-json";
import { parseIsolationApplied, parseIsolationRetirement } from "../../../runtime/execution-isolation";
import { parseCapabilityEvidenceEnvelope } from "../../../runtime/structured-ask-capability";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { executionCommands, executionIsolationBindings } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { createReceiptRequestDigest } from "./command-receipt";
import { readCreateIntent } from "./create-intent";
import { wasProvenUnsent } from "./outbound-command-continuity";
import { notifyRunIsolationChanged } from "@/lib/runs/peek-wake";
import { readActiveDeliveryLease } from "./enrollment/session-lease";

type Binding = typeof executionIsolationBindings.$inferSelect;
type CreateCommand = Parameters<typeof readCreateIntent>[0] &
  Pick<ExecutionCommand, "executionHostId">;
type AuthenticatedStore = Readonly<{
  id: string;
  hostKey: string;
  storeId: string;
}>;
type RetirementFold = "retired" | "held" | "unowned" | "superseded";

const RETIREMENT_RETRY_MS = 5_000;

export function retirementRetryAt(now: Date) {
  const at = sql`${now.toISOString()}::timestamptz`;

  return sql`CASE WHEN ${executionIsolationBindings.retryDeadlineAt} > ${at}
    THEN LEAST(${at} + ${RETIREMENT_RETRY_MS} * interval '1 millisecond',
      ${executionIsolationBindings.retryDeadlineAt})
    ELSE NULL END`;
}

/** Keep a claimed retirement from waiting indefinitely on a contended owner. */
export async function boundClaimedIsolationRetirementLocks(
  tx: Pick<Db, "execute">,
): Promise<void> {
  await tx.execute(sql`SET LOCAL lock_timeout = '1s'`);
}

/** Settle a failed lookup under its claim without asserting physical retirement. */
export async function holdClaimedIsolationRetirement(
  db: Db,
  input: Readonly<{
    bindingId: string;
    claimToken: string;
    holdReason: "receipt_unavailable" | "owner_conflict";
    now: Date;
  }>,
): Promise<void> {
  await db.transaction(async (tx) => {
    await boundClaimedIsolationRetirementLocks(tx);
    const [held] = await tx
      .update(executionIsolationBindings)
      .set({
        state: "held",
        holdReason: input.holdReason,
        nextRetryAt: retirementRetryAt(input.now),
        claimToken: null,
        claimExpiresAt: null,
      })
      .where(
        and(
          eq(executionIsolationBindings.id, input.bindingId),
          eq(executionIsolationBindings.claimToken, input.claimToken),
          gt(executionIsolationBindings.claimExpiresAt, sql`clock_timestamp()`),
          ne(executionIsolationBindings.state, "retired"),
        ),
      ).returning({ runId: executionIsolationBindings.runId });

    // This recovery path is also called when the Run row is locked. Use the
    // existing transactional inspector wake without trying to acquire that row.
    if (held?.runId) await notifyRunIsolationChanged(tx, held.runId);
  });
}

export async function readIsolationReceiptStore(
  db: Db,
  host: ExecutionHost,
): Promise<string | null> {
  if (host.kind === "outbound")
    return (await readActiveDeliveryLease(db, host.id))?.storeId ?? null;

  const evidence = parseCapabilityEvidenceEnvelope(
    host.capabilities.capabilityEvidence,
  );
  return evidence?.sourceMode === "direct" && evidence.bootId === host.lastBootId
    ? evidence.storeId ?? null
    : null;
}

/** Verify the native observation against the retained create, independently of its current boot. */
export function matchSessionIsolationRetirement(
  command: CreateCommand,
  binding: Binding,
  receipt: CommandReceipt,
): IsolationRetirement | null {
  if (!receipt.evidenceV2?.isolationRetirement || !binding.isolationIntent)
    return null;
  try {
    const evidence = parseCommandReceiptV2(receipt.evidenceV2);
    const proof = evidence.isolationRetirement;
    const { intent, envelope } = readCreateIntent(command, binding.hostKey);
    const admitted = intent.isolationIntent;

    if (
      !proof ||
      !admitted ||
      binding.ownerKind !== "acp_session" ||
      binding.commandId !== command.id ||
      binding.executionHostId !== command.executionHostId ||
      binding.runId !== command.runId ||
      binding.assignmentId !== command.executionAssignmentId ||
      binding.assignmentEpoch !== command.assignmentEpoch ||
      binding.createGeneration !== intent.generation ||
      binding.requestDigest !== intent.requestSha256 ||
      canonicalCommandJson(admitted) !== canonicalCommandJson(binding.isolationIntent) ||
      evidence.commandId !== command.id ||
      evidence.runId !== command.runId ||
      evidence.assignmentId !== command.executionAssignmentId ||
      evidence.assignmentEpoch !== command.assignmentEpoch ||
      evidence.hostKey !== binding.hostKey ||
      evidence.requestSha256 !== createReceiptRequestDigest(envelope) ||
      proof.policyDigest !== binding.policyDigest ||
      canonicalCommandJson(proof.owner) !== canonicalCommandJson(admitted.owner) ||
      canonicalCommandJson(proof.target) !== canonicalCommandJson(admitted.target)
    )
      return null;

    if (proof.reason === "no_start" && (binding.executionId || binding.appliedAt))
      return null;
    if (binding.executionId && proof.executionId !== binding.executionId)
      return null;
    const observedAt = Date.parse(proof.observedAt);
    if (
      observedAt < Date.parse(evidence.receivedAt) ||
      (binding.appliedAt && observedAt < binding.appliedAt.getTime())
    )
      return null;
    const result = evidence.terminal?.result;
    const application = result?.isolationApplied;
    if (
      result?.retired === true && !binding.appliedAt && binding.state !== "retired"
    )
      return null;
    if (application) {
      const applied = parseIsolationApplied(application);
      if (
        applied.authorityDigest !== binding.authorityDigest ||
        observedAt < Date.parse(applied.appliedAt) ||
        (binding.appliedDigest &&
          workspaceEvidenceDigest(applied) !== binding.appliedDigest)
      )
        return null;
    }

    return proof;
  } catch (error) {
    if (error instanceof CommandEvidenceError || isMaisterError(error)) return null;
    throw error;
  }
}

export function matchesStoredIsolationRetirement(
  binding: Binding,
  proof: IsolationRetirement,
): boolean {
  return (
    binding.state === "retired" &&
    binding.executionId === (proof.executionId ?? null) &&
    binding.retirementKind === proof.reason &&
    binding.retirementDigest === proof.evidenceDigest &&
    binding.physicalRetiredAt?.getTime() === Date.parse(proof.observedAt)
  );
}

export class SessionIsolationSettlementError extends Error {
  constructor(commandId: string) {
    super(
      `Session command ${commandId} cannot settle without its original isolation binding and retirement proof`,
    );
    this.name = "SessionIsolationSettlementError";
  }
}

/** The writer and Stop must agree on the exact original attempt, even when
 * the inventory probe consumed an attempt without sending the create. */
function sessionNoStartProof(
  command: ExecutionCommand,
  binding: Binding,
  hostKey: string,
  observedAt: string,
): IsolationRetirement {
  const { intent, envelope } = readCreateIntent(command, hostKey);
  const admitted = intent.isolationIntent;

  if (
    !admitted ||
    command.retiredAt ||
    binding.compactedAt ||
    binding.ownerKind !== "acp_session" ||
    binding.commandId !== command.id ||
    binding.executionHostId !== command.executionHostId ||
    binding.hostKey !== hostKey ||
    binding.hostKey !== admitted.target.hostKey ||
    binding.hostStoreId !== admitted.target.storeId ||
    binding.hostBootId !== admitted.target.bootId ||
    binding.capabilityDigest !== admitted.target.capabilityDigest ||
    binding.runId !== command.runId ||
    binding.assignmentId !== command.executionAssignmentId ||
    binding.assignmentEpoch !== command.assignmentEpoch ||
    binding.createGeneration !== intent.generation ||
    binding.requestDigest !== intent.requestSha256 ||
    binding.policyDigest !== admitted.policyDigest ||
    binding.authorityDigest !== admitted.authorityDigest ||
    binding.workspaceHandle !== admitted.target.workspace?.id ||
    binding.workspaceGeneration !== admitted.target.workspace?.generation ||
    binding.slotKey !== admitted.owner.slot ||
    binding.sessionName !== (envelope.payload.sessionName ?? "default") ||
    canonicalCommandJson(admitted) !== canonicalCommandJson(binding.isolationIntent) ||
    binding.executionId ||
    binding.incarnationId ||
    binding.appliedAt ||
    binding.stopRequestedAt
  )
    throw new SessionIsolationSettlementError(command.id);

  return parseIsolationRetirement({
    version: 1,
    owner: admitted.owner,
    target: admitted.target,
    policyDigest: admitted.policyDigest,
    reason: "no_start",
    observedAt,
    evidenceDigest: workspaceEvidenceDigest({
      protocol: "web-session-no-start.v1",
      bindingId: binding.id,
      requestDigest: intent.requestSha256,
      attempts: command.attempts,
      observedAt,
    }),
  });
}

function isUnsentTerminalSession(command: ExecutionCommand): boolean {
  return (
    command.kind === "session.create" &&
    (command.state === "failed" || command.state === "fenced") &&
    command.transportState === "not_sent" &&
    !command.acceptedAt &&
    !command.terminalEventId &&
    !command.receiptEvidence &&
    wasProvenUnsent(command)
  );
}

export function matchesUnsentSessionRetirement(
  command: ExecutionCommand,
  binding: Binding,
): boolean {
  const stored = command.lastError?.isolationRetirement;

  if (!stored || !binding.physicalRetiredAt || !isUnsentTerminalSession(command))
    return false;

  try {
    const proof = sessionNoStartProof(
      command,
      binding,
      binding.hostKey,
      binding.physicalRetiredAt.toISOString(),
    );

    return matchesStoredIsolationRetirement(binding, proof) &&
      canonicalCommandJson(stored) === canonicalCommandJson(proof);
  } catch (error) {
    if (error instanceof SessionIsolationSettlementError || isMaisterError(error))
      return false;
    throw error;
  }
}

async function retirePendingNoStartSessionBinding(
  tx: Db,
  command: ExecutionCommand,
  hostKey: string,
  options?: Readonly<{ claimToken?: string | null; allowHeld?: boolean }>,
): Promise<IsolationRetirement> {
  const [binding] = await tx
    .select()
    .from(executionIsolationBindings)
    .where(eq(executionIsolationBindings.commandId, command.id))
    .for("update");

  const expectedClaim = options?.claimToken ?? null;
  if (
    expectedClaim !== null &&
    binding?.claimExpiresAt
  ) {
    const { rows: [clock] } = await tx.execute<{ now: Date | string }>(
      sql`SELECT clock_timestamp() AS now`,
    );
    if (binding.claimExpiresAt <= new Date(clock.now))
      throw new SessionIsolationSettlementError(command.id);
  }

  if (
    !binding ||
    binding.claimToken !== expectedClaim ||
    !(binding.state === "pending" ||
      (options?.allowHeld === true && binding.state === "held"))
  )
    throw new SessionIsolationSettlementError(command.id);

  const proof = sessionNoStartProof(command, binding, hostKey, new Date().toISOString());

  await tx
    .update(executionIsolationBindings)
    .set({
      state: "retired",
      holdReason: null,
      executionId: null,
      retirementKind: proof.reason,
      retirementDigest: proof.evidenceDigest,
      physicalRetiredAt: new Date(proof.observedAt),
      nextRetryAt: null,
      claimToken: null,
      claimExpiresAt: null,
    })
    .where(eq(executionIsolationBindings.id, binding.id));
  await publishRunIsolationChanged(tx, command.runId, binding.id, "retired");

  return proof;
}

/** Retire a pending session binding when the locked command proves delivery never began. */
export async function foldUnsentSessionIsolationRetirement(
  tx: Db,
  command: ExecutionCommand,
  hostKey: string,
): Promise<IsolationRetirement> {
  if (
    command.kind !== "session.create" ||
    (command.state !== "queued" && command.state !== "delivering") ||
    command.transportState !== "not_sent" ||
    command.acceptedAt ||
    command.terminalEventId ||
    !wasProvenUnsent(command)
  )
    throw new SessionIsolationSettlementError(command.id);

  return retirePendingNoStartSessionBinding(tx, command, hostKey);
}

/** Retire a pending session binding after deliverCommand already fenced an unsent command. */
export async function retireUnsentTerminalSessionIsolation(
  tx: Db,
  command: ExecutionCommand,
  hostKey: string,
): Promise<IsolationRetirement> {
  if (!isUnsentTerminalSession(command))
    throw new SessionIsolationSettlementError(command.id);

  return retirePendingNoStartSessionBinding(tx, command, hostKey);
}

/** Fold under the caller's owner transaction, before releasing the command and binding locks. */
export async function foldSessionIsolationRetirement(
  tx: Db,
  input: Readonly<{
    commandId: string;
    host: AuthenticatedStore;
    receipt: CommandReceipt | null;
    claimToken?: string;
    now?: Date;
  }>,
): Promise<RetirementFold> {
  const [command] = await tx
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.id, input.commandId))
    .for("update");
  if (!command || command.kind !== "session.create") return "unowned";
  const [binding] = await tx
    .select()
    .from(executionIsolationBindings)
    .where(eq(executionIsolationBindings.commandId, command.id))
    .for("update");
  if (!binding) return "unowned";
  const { host, receipt } = input;
  if (
    binding.executionHostId !== host.id ||
    binding.hostKey !== host.hostKey ||
    binding.hostStoreId !== host.storeId ||
    binding.compactedAt
  )
    return "superseded";

  // A local delivery failure says nothing about the host's terminal phase.
  // A persisted host result or an applied incarnation does.
  const retainedPhase = command.receiptEvidence?.phase;
  const knownPhase = binding.appliedAt || command.state === "succeeded"
    ? "completed"
    : retainedPhase === "completed" || retainedPhase === "rejected"
      ? retainedPhase
      : null;
  const nativeProof = receipt && command.attempts > 0 &&
    (!knownPhase || knownPhase === receipt.evidenceV2?.phase)
    ? matchSessionIsolationRetirement(command, binding, receipt)
    : null;
  if (binding.state === "retired")
    return nativeProof && matchesStoredIsolationRetirement(binding, nativeProof)
      ? "retired"
      : "superseded";

  if (binding.claimToken !== (input.claimToken ?? null)) return "superseded";
  const { rows: [clock] } = await tx.execute<{ now: Date | string }>(
    sql`SELECT clock_timestamp() AS now`,
  );
  const databaseNow = new Date(clock.now);
  if (binding.claimExpiresAt && binding.claimExpiresAt <= databaseNow)
    return "superseded";
  const now = input.now ?? databaseNow;

  // R3-07 / R4-06: if a terminal failed/fenced command was already proven unsent
  // before any wire dispatch (e.g. crash between deliverCommand and post-catch
  // retire, or a previously held unsent binding), settle it to no_start under the
  // caller's validated claim rather than rejecting our own claim or stranding it.
  if (
    receipt === null &&
    isUnsentTerminalSession(command) &&
    (binding.state === "pending" || binding.state === "held") &&
    !binding.executionId &&
    !binding.appliedAt &&
    !binding.stopRequestedAt
  ) {
    const proof = await retirePendingNoStartSessionBinding(
      tx,
      command,
      host.hostKey,
      { claimToken: input.claimToken ?? null, allowHeld: true },
    );

    await tx
      .update(executionCommands)
      .set({
        lastError: {
          ...(command.lastError ?? { code: "FENCED" }),
          isolationRetirement: proof,
        },
      })
      .where(eq(executionCommands.id, command.id));

    return "retired";
  }

  if (nativeProof) {
    await tx
      .update(executionIsolationBindings)
      .set({
        state: "retired",
        holdReason: null,
        executionId: nativeProof.executionId ?? null,
        retirementKind: nativeProof.reason,
        retirementDigest: nativeProof.evidenceDigest,
        physicalRetiredAt: new Date(nativeProof.observedAt),
        nextRetryAt: null,
        claimToken: null,
        claimExpiresAt: null,
      })
      .where(eq(executionIsolationBindings.id, binding.id));
    await publishRunIsolationChanged(tx, command.runId, binding.id, "retired");
    return "retired";
  }

  const holdReason =
    receipt === null ? "receipt_unavailable"
      : receipt.evidenceV2?.isolationRetirement ? "proof_mismatch"
        : "scope_unverified";
  await tx
    .update(executionIsolationBindings)
    .set({
      state: "held",
      holdReason,
      nextRetryAt: retirementRetryAt(now),
      claimToken: null,
      claimExpiresAt: null,
    })
    .where(eq(executionIsolationBindings.id, binding.id));
  await publishRunIsolationChanged(tx, command.runId, binding.id, "held");
  return "held";
}
