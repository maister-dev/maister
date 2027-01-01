import "server-only";

import type {
  IsolationIntent,
  IsolationRetirement,
} from "../../../runtime/execution-isolation";
import type { ExecutionCommand, ExecutionHost } from "@/lib/db/schema";
import type { Db } from "./db";

import { eq, sql } from "drizzle-orm";

import { CommandJsonError } from "../../../runtime/command-json";
import {
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
  type WorkspaceWorkloadReceipt,
} from "../../../runtime/workspace-prepare";
import { parseIsolationRetirement } from "../../../runtime/execution-isolation";

import { casTransition, markFailed, markSucceeded } from "./commands";
import {
  boundClaimedIsolationRetirementLocks,
  matchesStoredIsolationRetirement,
  retirementRetryAt,
} from "./isolation-retirement";
import { OUTBOUND_RECEIPT_UNPROVEN, wasProvenUnsent } from "./outbound-command-continuity";
import {
  assertWorkspaceIsolationReceiptPeer,
  assertWorkspaceReceipt,
} from "./workspace-prepare-receipts";
import { retainedWorkspaceWorkloadRequest } from "./workspace-prepare-requests";

import { executionCommands, executionHosts, executionIsolationBindings as bindings, runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { publishRunIsolationChanged } from "@/lib/execution-isolation/run-projection-events";
import { notifyRunIsolationChanged } from "@/lib/runs/peek-wake";

type TerminalWorkloadReceipt = Extract<
  WorkspaceWorkloadReceipt,
  { phase: "completed" | "rejected" }
>;

export class WorkspaceIsolationSettlementError extends Error {
  constructor(commandId: string) {
    super(
      `Workspace command ${commandId} cannot settle without its original isolation binding and retirement proof`,
    );
    this.name = "WorkspaceIsolationSettlementError";
  }
}

type Binding = typeof bindings.$inferSelect;

async function lockWorkspaceIsolationBinding(
  tx: Db,
  commandId: string,
): Promise<Binding | undefined> {
  const [binding] = await tx
    .select()
    .from(bindings)
    .where(eq(bindings.commandId, commandId))
    .for("update");

  return binding;
}

function matchesWorkspaceIsolationBinding(
  binding: Binding,
  command: ExecutionCommand,
  intent: IsolationIntent,
  requestDigest: string,
  expectedClaimToken: string | null = null,
): boolean {
  return (
    !command.retiredAt &&
    !binding.compactedAt &&
    binding.claimToken === expectedClaimToken &&
    binding.ownerKind === "workspace_command" &&
    binding.executionHostId === command.executionHostId &&
    binding.hostKey === intent.target.hostKey &&
    binding.hostStoreId === intent.target.storeId &&
    binding.hostBootId === intent.target.bootId &&
    binding.capabilityDigest === intent.target.capabilityDigest &&
    binding.runId === command.runId &&
    binding.assignmentId === command.executionAssignmentId &&
    binding.assignmentEpoch === command.assignmentEpoch &&
    binding.workspaceHandle === intent.target.workspace?.id &&
    binding.workspaceGeneration === intent.target.workspace?.generation &&
    binding.requestDigest === requestDigest &&
    binding.policyDigest === intent.policyDigest &&
    binding.authorityDigest === intent.authorityDigest &&
    workspaceEvidenceDigest(binding.isolationIntent) ===
      workspaceEvidenceDigest(intent)
  );
}

async function storeWorkspaceIsolationRetirement(
  tx: Db,
  command: ExecutionCommand,
  binding: Binding,
  proof: IsolationRetirement,
): Promise<void> {
  await tx
    .update(bindings)
    .set({
      state: "retired",
      holdReason: null,
      executionId: proof.executionId ?? null,
      retirementKind: proof.reason,
      retirementDigest: proof.evidenceDigest,
      physicalRetiredAt: new Date(proof.observedAt),
      nextRetryAt: null,
      claimToken: null,
      claimExpiresAt: null,
    })
    .where(eq(bindings.id, binding.id));
  await publishRunIsolationChanged(tx, command.runId, binding.id, "retired");
}

async function canRecordCurrentWorkspaceApplication(
  tx: Db,
  command: ExecutionCommand,
  binding: Binding,
): Promise<boolean> {
  const [host] = await tx
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, binding.executionHostId))
    .for("share");
  if (!host?.lastBootId || host.retiredAt || host.hostKey !== binding.hostKey)
    throw new WorkspaceIsolationSettlementError(command.id);
  if (host.lastBootId === binding.hostBootId) return true;

  await assertWorkspaceIsolationReceiptPeer(tx, command, host);

  // Evaluate the current address with just the boot replaced. The persisted
  // binding and the receipt still refer to the original boot.
  const [address] = await tx
    .select({
      current: sql<boolean>`public.isolation_target_is_current(
        jsonb_populate_record(${bindings}, jsonb_build_object('host_boot_id', ${host.lastBootId}::text))
      )`,
    })
    .from(bindings)
    .where(eq(bindings.id, binding.id));
  if (!address?.current)
    throw new WorkspaceIsolationSettlementError(command.id);

  return false;
}

/** Fold physical retirement inside the caller's locked terminal command transaction. */
export async function foldWorkspaceIsolationRetirement(
  tx: Db,
  command: ExecutionCommand,
  hostKey: string,
  receipt: TerminalWorkloadReceipt,
  options?: Readonly<{ claimToken?: string | null }>,
): Promise<void> {
  assertWorkspaceReceipt(command, hostKey, receipt);
  const { isolationIntent: intent } = retainedWorkspaceWorkloadRequest(
    command,
    hostKey,
  ).payload;
  const binding = await lockWorkspaceIsolationBinding(tx, command.id);

  if (!binding && !intent) return;
  const expectedClaim = options?.claimToken ?? null;
  if (expectedClaim !== null && binding?.claimExpiresAt) {
    const { rows: [clock] } = await tx.execute<{ now: Date | string }>(
      sql`SELECT clock_timestamp() AS now`,
    );
    if (binding.claimExpiresAt <= new Date(clock.now))
      throw new WorkspaceIsolationSettlementError(command.id);
  }
  const proof = receipt.isolationRetirement;
  const applied =
    receipt.phase === "completed" ? receipt.result.isolationApplied : undefined;
  const appliedDigest = applied && workspaceEvidenceDigest(applied);

  if (
    !binding ||
    !intent ||
    !proof ||
    command.attempts < 1 ||
    !matchesWorkspaceIsolationBinding(
      binding,
      command,
      intent,
      receipt.requestSha256,
      expectedClaim,
    ) ||
    (binding.executionId !== null &&
      binding.executionId !== proof.executionId) ||
    (binding.appliedAt !== null &&
      (!applied ||
        binding.appliedDigest !== appliedDigest ||
        binding.driver !== applied.driver ||
        binding.appliedAt.getTime() !== Date.parse(applied.appliedAt)))
  )
    throw new WorkspaceIsolationSettlementError(command.id);

  if (binding.state === "retired") {
    if (
      !matchesStoredIsolationRetirement(binding, proof) ||
      (applied && !binding.appliedAt &&
        (command.state !== "succeeded" ||
          command.result?.eventId !== receipt.eventId ||
          command.result?.outcomeSha256 !== receipt.outcomeSha256))
    )
      throw new WorkspaceIsolationSettlementError(command.id);

    return;
  }

  if (command.state !== "accepted" && command.state !== "delivering")
    throw new WorkspaceIsolationSettlementError(command.id);

  if (applied && !binding.appliedAt) {
    if (binding.stopRequestedAt)
      throw new WorkspaceIsolationSettlementError(command.id);

    if (!(await canRecordCurrentWorkspaceApplication(tx, command, binding))) {
      await storeWorkspaceIsolationRetirement(tx, command, binding, proof);
      return;
    }

    // The DB guard authorizes first application against the current target.
    // This intermediate state is visible only inside the terminal transaction.
    await tx
      .update(bindings)
      .set({
        state: "applied",
        holdReason: null,
        executionId: applied.executionId,
        driver: applied.driver,
        appliedDigest,
        appliedAt: new Date(applied.appliedAt),
      })
      .where(eq(bindings.id, binding.id));
  }

  await storeWorkspaceIsolationRetirement(tx, command, binding, proof);
}

/** Called only by the first dispatcher before it enters the transport.
 * A queued observer cannot certify another worker's in-flight attempt. */
export async function refuseUnsentWorkspaceDispatch(
  db: Db,
  command: ExecutionCommand,
  hostKey: string,
): Promise<void> {
  if (!((command.state === "queued" && command.attempts === 0) ||
        (command.state === "delivering" && command.attempts === 1)))
    throw new WorkspaceIsolationSettlementError(command.id);
  await db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, command.runId))
      .for("no key update");
    const error = {
      code: "PRECONDITION",
      reason: "isolation_unavailable",
      details: { reason: "isolation_unavailable", transport: "not_sent" },
    };
    // A Stop observer may request reconciliation while this first dispatcher
    // still owns the unsent command. No observer may clear a delivery receipt.
    const observerHold = command.state === "delivering"
      ? sql`${executionCommands.transportState} = 'reconciliation_required' AND
          ${executionCommands.lastError} #>> '{details,reason}' = ${OUTBOUND_RECEIPT_UNPROVEN}`
      : sql`false`;
    const allowedTransport =
      command.state === "delivering"
        ? sql`${executionCommands.transportState} IN ('not_sent', 'dispatching')`
        : sql`${executionCommands.transportState} = 'not_sent'`;
    const locked = await casTransition(tx, command.id, [command.state], command.attempts, {
      transportState: "not_sent", lastError: error,
    }, {
      where: sql`${executionCommands.acceptedAt} IS NULL AND
        (${allowedTransport} OR (${observerHold}))`,
    });
    if (!locked.changed || !locked.row) return;
    const isolationRetirement = await foldUnsentWorkspaceIsolationRetirement(tx, locked.row, hostKey);
    const failed = await markFailed(tx, command.id, command.attempts, {
      ...error, isolationRetirement,
    }, { transportState: "not_sent" });
    if (!failed.changed) throw new WorkspaceIsolationSettlementError(command.id);
  });
}

/** Retire a pending binding when the locked command proves delivery never began. */
export async function foldUnsentWorkspaceIsolationRetirement(
  tx: Db,
  command: ExecutionCommand,
  hostKey: string,
): Promise<IsolationRetirement> {
  if (
    (command.state !== "queued" && command.state !== "delivering") ||
    command.transportState !== "not_sent" ||
    command.acceptedAt ||
    command.terminalEventId ||
    !wasProvenUnsent(command)
  )
    throw new WorkspaceIsolationSettlementError(command.id);

  const request = retainedWorkspaceWorkloadRequest(command, hostKey);
  const { generation, isolationIntent: intent } = request.payload;
  const handle = command.targetSessionId;
  const binding = await lockWorkspaceIsolationBinding(tx, command.id);

  if (
    !handle ||
    !intent ||
    !binding ||
    binding.state !== "pending" ||
    binding.executionId ||
    binding.appliedAt ||
    binding.stopRequestedAt
  )
    throw new WorkspaceIsolationSettlementError(command.id);

  const requestDigest = workspaceCommandRequestDigest(request, {
    operationId: WORKSPACE_RUN_OPERATION,
    target: { kind: "workspace", handle, generation },
  });

  if (
    !matchesWorkspaceIsolationBinding(binding, command, intent, requestDigest)
  )
    throw new WorkspaceIsolationSettlementError(command.id);

  const observedAt = new Date().toISOString();
  const proof = parseIsolationRetirement({
    version: 1,
    owner: intent.owner,
    target: intent.target,
    policyDigest: intent.policyDigest,
    reason: "no_start",
    observedAt,
    evidenceDigest: workspaceEvidenceDigest({
      protocol: "web-workspace-no-start.v1",
      bindingId: binding.id,
      requestDigest,
      attempts: command.attempts,
      observedAt,
    }),
  });

  await storeWorkspaceIsolationRetirement(tx, command, binding, proof);

  return proof;
}

export type WorkspaceHoldReason =
  | "scope_unverified"
  | "receipt_unavailable"
  | "proof_mismatch"
  | "owner_conflict";

/** Transition an uncertain workspace isolation binding to `held` and publish the inspector update. */
export async function holdWorkspaceIsolationBindingInTx(
  tx: Db,
  input: Readonly<{
    commandId: string;
    holdReason: WorkspaceHoldReason;
    now?: Date;
    claimToken?: string | null;
    onlyIfDeadlineElapsed?: boolean;
    runLocked?: boolean;
  }>,
): Promise<"held" | "pending" | "unowned" | "superseded"> {
  const binding = await lockWorkspaceIsolationBinding(tx, input.commandId);

  if (
    !binding ||
    binding.ownerKind !== "workspace_command" ||
    !binding.runId ||
    binding.compactedAt
  )
    return "unowned";
  const runId = binding.runId;
  if (binding.state === "retired") return "superseded";

  const { rows: [clock] } = await tx.execute<{ now: Date | string }>(
    sql`SELECT clock_timestamp() AS now`,
  );
  const dbNow = new Date(clock.now);
  const expectedClaim = input.claimToken ?? null;

  if (binding.claimToken !== expectedClaim) return "superseded";
  if (
    expectedClaim !== null &&
    binding.claimExpiresAt &&
    binding.claimExpiresAt <= dbNow
  )
    return "superseded";

  const at = input.now ?? dbNow;

  if (
    input.onlyIfDeadlineElapsed &&
    binding.retryDeadlineAt &&
    binding.retryDeadlineAt > at
  )
    return "pending";

  await tx
    .update(bindings)
    .set({
      state: "held",
      holdReason: input.holdReason,
      nextRetryAt: retirementRetryAt(at),
      claimToken: null,
      claimExpiresAt: null,
    })
    .where(eq(bindings.id, binding.id));

  if (input.runLocked) {
    await publishRunIsolationChanged(tx, runId, binding.id, "held");
  } else {
    const [lockedRun] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      // Match manager event writers so concurrent projectors' FK KEY SHARE
      // checks on runs cannot deadlock with seedCanonicalProjectionConsumers.
      .for("no key update", { skipLocked: true });

    if (lockedRun) {
      await publishRunIsolationChanged(tx, runId, binding.id, "held");
    } else {
      await notifyRunIsolationChanged(tx, runId);
    }
  }

  return "held";
}

export async function holdWorkspaceIsolationBinding(
  db: Db,
  input: Readonly<{
    commandId: string;
    holdReason: WorkspaceHoldReason;
    now?: Date;
    claimToken?: string | null;
    onlyIfDeadlineElapsed?: boolean;
  }>,
): Promise<"held" | "pending" | "unowned" | "superseded"> {
  return db.transaction(async (tx) => {
    await boundClaimedIsolationRetirementLocks(tx);

    return holdWorkspaceIsolationBindingInTx(tx, input);
  });
}

/** Shared transactional settlement for a protected `workspace.run` receipt under the caller's Run lock. */
export async function settleWorkspaceWorkloadReceiptInTx(
  tx: Db,
  input: Readonly<{
    command: ExecutionCommand;
    binding: Binding;
    host: ExecutionHost;
    receipt: TerminalWorkloadReceipt | null;
    now: Date;
    claimToken?: string | null;
    clearExpiredClaim?: boolean;
  }>,
): Promise<"retired" | "pending" | "superseded"> {
  const { command, host, receipt, now } = input;
  let binding = input.binding;

  if (binding.state === "retired") {
    if (!receipt?.isolationRetirement) return "retired";
    const proof = parseIsolationRetirement(receipt.isolationRetirement);

    return matchesStoredIsolationRetirement(binding, proof)
      ? "retired"
      : "superseded";
  }

  const { rows: [clock] } = await tx.execute<{ now: Date | string }>(
    sql`SELECT clock_timestamp() AS now`,
  );
  const dbNow = new Date(clock.now);
  let effectiveClaimToken: string | null = input.claimToken ?? null;

  if (input.clearExpiredClaim) {
    if (
      binding.claimToken &&
      binding.claimExpiresAt &&
      binding.claimExpiresAt > dbNow
    )
      return "pending";
    if (binding.claimToken) {
      await tx
        .update(bindings)
        .set({ claimToken: null, claimExpiresAt: null })
        .where(eq(bindings.id, binding.id));
      binding = { ...binding, claimToken: null, claimExpiresAt: null };
    }
    effectiveClaimToken = null;
  } else {
    if (binding.claimToken !== effectiveClaimToken) return "superseded";
    if (
      effectiveClaimToken !== null &&
      binding.claimExpiresAt &&
      binding.claimExpiresAt <= dbNow
    )
      return "superseded";
  }

  // Manager-proven unsent terminal command (crash between markFailed/fenced and binding retire).
  if (
    receipt === null &&
    (command.state === "failed" || command.state === "fenced") &&
    command.transportState === "not_sent" &&
    !command.acceptedAt &&
    !command.terminalEventId &&
    wasProvenUnsent(command) &&
    (binding.state === "pending" || binding.state === "held") &&
    !binding.executionId &&
    !binding.appliedAt &&
    !binding.stopRequestedAt
  ) {
    const request = retainedWorkspaceWorkloadRequest(command, host.hostKey);
    const { generation, isolationIntent: intent } = request.payload;
    const handle = command.targetSessionId;

    if (!handle || !intent) return "pending";
    const requestDigest = workspaceCommandRequestDigest(request, {
      operationId: WORKSPACE_RUN_OPERATION,
      target: { kind: "workspace", handle, generation },
    });

    if (
      !matchesWorkspaceIsolationBinding(
        binding,
        command,
        intent,
        requestDigest,
        effectiveClaimToken,
      )
    )
      return "pending";
    const observedAt = now.toISOString();
    const proof = parseIsolationRetirement({
      version: 1,
      owner: intent.owner,
      target: intent.target,
      policyDigest: intent.policyDigest,
      reason: "no_start",
      observedAt,
      evidenceDigest: workspaceEvidenceDigest({
        protocol: "web-workspace-no-start.v1",
        bindingId: binding.id,
        requestDigest,
        attempts: command.attempts,
        observedAt,
      }),
    });

    await storeWorkspaceIsolationRetirement(tx, command, binding, proof);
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

  if (!receipt?.isolationRetirement) return "pending";

  if (command.state === "accepted" || command.state === "delivering") {
    if (receipt.phase === "completed" && receipt.result.quiescence !== "proved")
      return "pending";

    try {
      await foldWorkspaceIsolationRetirement(
        tx,
        command,
        host.hostKey,
        receipt,
        { claimToken: effectiveClaimToken },
      );
    } catch (error) {
      if (
        error instanceof WorkspaceIsolationSettlementError ||
        error instanceof CommandJsonError ||
        (isMaisterError(error) && error.code === "ACP_PROTOCOL")
      )
        return "pending";
      throw error;
    }

    const settled =
      receipt.phase === "completed"
        ? await markSucceeded(
            tx,
            command.id,
            null,
            {
              ...receipt.result,
              eventId: receipt.eventId,
              outcomeSha256: receipt.outcomeSha256,
              isolationRetirement: receipt.isolationRetirement,
            },
            { transportState: "acknowledged", now },
          )
        : await markFailed(
            tx,
            command.id,
            null,
            {
              ...receipt.refusal,
              eventId: receipt.eventId,
              outcomeSha256: receipt.outcomeSha256,
              isolationRetirement: receipt.isolationRetirement,
            },
            { transportState: "acknowledged", now },
          );

    if (!settled.changed) throw new WorkspaceIsolationSettlementError(command.id);

    return "retired";
  }

  let intent: ReturnType<
    typeof retainedWorkspaceWorkloadRequest
  >["payload"]["isolationIntent"];

  try {
    assertWorkspaceReceipt(command, host.hostKey, receipt);
    intent = retainedWorkspaceWorkloadRequest(command, host.hostKey).payload
      .isolationIntent;
  } catch (error) {
    if (
      error instanceof CommandJsonError ||
      (isMaisterError(error) && error.code === "ACP_PROTOCOL")
    )
      return "pending";
    throw error;
  }
  const proof = parseIsolationRetirement(receipt.isolationRetirement);

  if (
    !intent ||
    command.attempts < 1 ||
    !matchesWorkspaceIsolationBinding(
      binding,
      command,
      intent,
      receipt.requestSha256,
      effectiveClaimToken,
    ) ||
    (binding.executionId !== null && binding.executionId !== proof.executionId)
  )
    return "pending";

  await storeWorkspaceIsolationRetirement(tx, command, binding, proof);

  return "retired";
}

export async function settleWorkspaceWorkloadReceipt(
  db: Db,
  input: Readonly<{
    command: ExecutionCommand;
    host: ExecutionHost;
    receipt: TerminalWorkloadReceipt | null;
    now: Date;
    claimToken?: string | null;
  }>,
): Promise<"retired" | "pending" | "superseded"> {
  return db.transaction(async (tx) => {
    await boundClaimedIsolationRetirementLocks(tx);
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, input.command.runId))
      // Match host ingest and manager event writers: serialize run writers
      // without blocking concurrent projectors' FK KEY SHARE checks while
      // publishRunIsolationChanged seeds their cursors.
      .for("no key update");
    const [currentCommand] = await tx
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, input.command.id))
      .for("update");
    const currentBinding = await lockWorkspaceIsolationBinding(
      tx,
      input.command.id,
    );

    if (!currentCommand || !currentBinding) return "superseded";

    return settleWorkspaceWorkloadReceiptInTx(tx, {
      command: currentCommand,
      binding: currentBinding,
      host: input.host,
      receipt: input.receipt,
      now: input.now,
      claimToken: input.claimToken,
    });
  });
}
