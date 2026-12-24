import "server-only";

import type {
  IsolationIntent,
  IsolationRetirement,
} from "../../../runtime/execution-isolation";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "./db";

import { eq, sql } from "drizzle-orm";

import {
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
  type WorkspaceWorkloadReceipt,
} from "../../../runtime/workspace-prepare";
import { parseIsolationRetirement } from "../../../runtime/execution-isolation";

import { casTransition, markFailed } from "./commands";
import { matchesStoredIsolationRetirement } from "./isolation-retirement";
import { OUTBOUND_RECEIPT_UNPROVEN, wasProvenUnsent } from "./outbound-command-continuity";
import {
  assertWorkspaceIsolationReceiptPeer,
  assertWorkspaceReceipt,
  retainedWorkspaceWorkloadRequest,
} from "./workspace-prepare-delivery";

import { executionCommands, executionHosts, executionIsolationBindings as bindings, runs } from "@/lib/db/schema";
import { publishRunIsolationChanged } from "@/lib/execution-isolation/run-projection-events";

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
): boolean {
  return (
    !command.retiredAt &&
    !binding.compactedAt &&
    !binding.claimToken &&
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
): Promise<void> {
  assertWorkspaceReceipt(command, hostKey, receipt);
  const { isolationIntent: intent } = retainedWorkspaceWorkloadRequest(
    command,
    hostKey,
  ).payload;
  const binding = await lockWorkspaceIsolationBinding(tx, command.id);

  if (!binding && !intent) return;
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
