import "server-only";

import type {
  ExecutionAssignment,
  ExecutionCommand,
  ExecutionHost,
} from "@/lib/db/schema";
import type {
  WorkspaceCommandReceipt,
  WorkspaceWorkloadRequest,
} from "../../../runtime/workspace-prepare";
import type { ExecutionHostTransport } from "./contracts";
import type { Db } from "./db";

import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import pino from "pino";

import { canReconcileWorkspaceCommand } from "../../../runtime/workspace-prepare";
import {
  operationalLaunchLog,
  settlePendingOperationalFailureInTx,
} from "@/lib/agents/operational-remote-launch";
import { executionCommands, runs, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertNoUnqualifiedCompanionEffect } from "@/lib/execution-isolation/preflight";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForRun,
} from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

import { assertRetainedBranchUpdateSupported } from "./branch-update-authority";
import {
  admitsCommandEffect,
  admitsPreparationStop,
  isAddressedRetainedWorkspaceCommand,
  readCommandAssignment,
} from "./command-authority";
import {
  casTransition,
  claimDelivering,
  markAccepted,
  markFailed,
  markFenced,
} from "./commands";
import { UNKNOWN_OUTCOME_DETAIL } from "./contracts";
import { conversationOfRun } from "./conversation-command-authority";
import { assertConversationWorkspaceEffect } from "./conversation-isolation";
import { runEventWakeBus } from "./events/run-wake";
import { reserveRunHostCapacity } from "./host-capacity";
import {
  holdOutboundCommandForReceipt,
  wasProvenUnsent,
} from "./outbound-command-continuity";
import { redactPrivateLogger } from "./private-logger";
import { assertProjectLaunchFirstEffect } from "./project-placement";
import { assertWorkspaceRunAuthority } from "./workspace-input-authority";
import { assertWorkspaceDispatch } from "./workspace-isolation";
import {
  holdWorkspaceIsolationBinding,
  refuseUnsentWorkspaceDispatch,
  settleWorkspaceWorkloadReceipt,
} from "./workspace-isolation-retirement";
import {
  assertWorkspaceReceipt,
  resolveWorkspaceReceiptPeer,
} from "./workspace-prepare-receipts";
import {
  dispatchableWorkspaceWorkloadRequest,
  isWorkspaceIntegrityCommandKind,
  retainedWorkspaceCancellation,
  retainedWorkspaceGitRequest,
  retainedWorkspaceIntegrityRequest,
  retainedWorkspaceMaterializeRequest,
  retainedWorkspaceOperationRequest,
  retainedWorkspacePrepareRequest,
  retainedWorkspaceWorkloadRequest,
  workspaceAssignmentFenced,
} from "./workspace-prepare-requests";
import { RetainedWorkspacePublishSchema } from "./workspace-prepare-schema";

const PRE_PREPARE_OPERATIONAL_SETTLEMENT_REASONS = new Set([
  "launch_execution_host_draining",
  "project_binding_required",
  "company_binding_required",
  "company_host_grant_required",
  "host_ineligible",
  "operational_integrity_unsupported",
  "workspace_protocol_unsupported",
]);

const deliveryLog = pino({
  name: "execution-host.delivery",
  level: process.env.LOG_LEVEL ?? "info",
});

async function admitsWorkspaceEffect(
  db: Db,
  command: ExecutionCommand,
  unsentBeforeClaim: boolean,
  at: Date,
  logger: typeof deliveryLog,
): Promise<boolean> {
  const assignment = await readCommandAssignment(db, command);

  try {
    return await admitsCommandEffect(db, command, assignment);
  } catch (error) {
    // Only a preflight refusal can release an unsent promotion. Any transport
    // error, even one with the same reason, still needs receipt reconciliation.
    if (
      command.kind !== "workspace.publish" ||
      !unsentBeforeClaim ||
      !isMaisterError(error) ||
      (error.details?.reason !== "delivery_policy_restricted" &&
        error.details?.reason !== "closing_reference_changed")
    ) {
      throw error;
    }
    const { reason, field } = error.details;
    const { claimId } = RetainedWorkspacePublishSchema.parse(command.payload);

    await db.transaction(async (tx) => {
      const refused = await markFailed(
        tx,
        command.id,
        command.attempts,
        { code: error.code, details: { reason } },
        { logger, now: at, transportState: "not_sent" },
      );

      if (!refused.changed) return;
      await tx
        .update(workspaces)
        .set({ promotionState: "failed" })
        .where(
          and(
            eq(workspaces.runId, command.runId),
            eq(workspaces.promotionAttemptId, claimId),
            eq(workspaces.promotionState, "claiming"),
          ),
        );
    });
    logger.warn(
      { runId: command.runId, commandId: command.id, claimId, reason, field },
      "[FIX] unsent publication refused by current authority",
    );
    throw error;
  }
}

async function reserveInitialWorkspacePrepareCapacity(
  db: Db,
  command: ExecutionCommand,
  host: ExecutionHost,
  at: Date,
  logger: typeof deliveryLog,
): Promise<"ready" | "deferred"> {
  if (host.kind === "outbound") {
    // Project setup owns a connector slot until receipt settlement. Starting
    // the workspace first would strand a single-slot supervisor.
    const {
      rows: [setup],
    } = await db.execute(sql`SELECT workspace_dependency_setup_pending(${command.targetSessionId}) AS pending,
        bool_or(proof.status='running') AS running,
        bool_or(proof.status IS NULL OR proof.status NOT IN ('succeeded','running')) AS failed
        FROM workspace_input_captures c CROSS JOIN LATERAL unnest(c.dependency_setup_keys) k
        LEFT JOIN project_dependency_setup_receipts proof ON proof.material_key=k
        WHERE c.workspace_id=${command.targetSessionId}`);

    if (setup?.pending) {
      if (setup.failed || !setup.running) {
        // A terminal receipt can be stale after detach. Fence only the
        // never-dispatched command and let normal admission observe failure.
        await markFailed(
          db,
          command.id,
          0,
          {
            reason: "host_setup_unverified",
            runId: command.runId,
            hostId: host.id,
          },
          { logger, transportState: "not_sent" },
        );
      }

      return "deferred";
    }
  }

  let reason: string | null;

  try {
    reason = await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      const [pendingAgent] = await tx
        .select({
          id: runs.id,
          runKind: runs.runKind,
          companyId: runs.companyId,
          projectId: runs.projectId,
          agentLinkId: runs.agentLinkId,
          sourceAgentId: runs.sourceAgentId,
          agentId: runs.agentId,
          taskLaunchIntentId: runs.taskLaunchIntentId,
          executionAssignmentId: runs.executionAssignmentId,
        })
        .from(runs)
        .where(eq(runs.id, command.runId))
        .for("no key update");

      if (
        !(await admitsCommandEffect(
          tx,
          command,
          await readCommandAssignment(tx, command),
        ))
      ) {
        throw workspaceAssignmentFenced(command.id);
      }
      await assertProjectLaunchFirstEffect(tx, command.runId, host.id);

      if (
        pendingAgent &&
        pendingAgent.runKind === "agent" &&
        pendingAgent.companyId === null &&
        pendingAgent.projectId !== null &&
        pendingAgent.taskLaunchIntentId === null
      ) {
        const alreadyReserved = pendingAgent.executionAssignmentId
          ? (
              await tx.execute<{ present: boolean }>(sql`
                SELECT EXISTS(
                  SELECT 1 FROM execution_host_slot_reservations
                  WHERE assignment_id = ${pendingAgent.executionAssignmentId}
                ) AS present
              `)
            ).rows[0]?.present === true
          : false;

        if (!alreadyReserved) {
          const poolCap = await effectivePoolCap(tx, "agent");

          if (
            poolCap.fence ||
            (await countLiveRuns(tx, "agent")) >= poolCap.cap
          ) {
            return poolCap.fence ?? "launch_capacity_wait";
          }
        }
        // A lower attachment cap can apply after host reservation. The
        // capacity reader excludes this run's debit and later waiters.
        const attachmentCap = await checkAttachmentCapacityForRun(
          tx,
          pendingAgent,
        );

        if (attachmentCap && !attachmentCap.available) {
          return ATTACHMENT_CAPACITY_WAIT_REASON;
        }
      }

      return reserveRunHostCapacity(tx, command.runId);
    });
  } catch (error) {
    const maisterErr = isMaisterError(error) ? error : null;
    const refusalReason =
      maisterErr && typeof maisterErr.details?.reason === "string"
        ? maisterErr.details.reason
        : null;

    if (
      maisterErr &&
      refusalReason &&
      PRE_PREPARE_OPERATIONAL_SETTLEMENT_REASONS.has(refusalReason)
    ) {
      let settledPending = false;
      let settledRunPool: "agent" | "flow" = "agent";

      await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        const [runRow] = await tx
          .select({
            status: runs.status,
            runKind: runs.runKind,
            companyId: runs.companyId,
            agentKind: runs.agentKind,
            taskLaunchIntentId: runs.taskLaunchIntentId,
          })
          .from(runs)
          .where(eq(runs.id, command.runId))
          .for("update");

        if (
          (runRow?.agentKind === "operational" ||
            (runRow?.runKind === "flow" && runRow.companyId !== null)) &&
          runRow.status === "Pending" &&
          runRow.taskLaunchIntentId === null
        ) {
          await markFailed(
            tx,
            command.id,
            0,
            {
              code: maisterErr.code,
              message: maisterErr.message,
              details: {
                reason: refusalReason,
                runId: command.runId,
                hostId: host.id,
                transport: "not_sent",
              },
            },
            { logger, now: at, transportState: "not_sent" },
          );
          const settled = await settlePendingOperationalFailureInTx(tx, {
            runId: command.runId,
            status: "Failed",
            reason: refusalReason,
            occurredAt: at,
          });

          settledPending = settled.settled;
          settledRunPool = runRow.runKind === "flow" ? "flow" : "agent";
          operationalLaunchLog.warn(
            {
              runId: command.runId,
              commandId: command.id,
              hostId: host.id,
              reason: refusalReason,
            },
            "first-effect operational workspace.prepare refused before delivery",
          );
        }
      });
      if (settledPending) {
        const { promoteNextPending } = await import("@/lib/scheduler");

        runEventWakeBus.wake(command.runId);
        runEventWakeBus.wakeLaunchSource();
        try {
          await promoteNextPending({ db, pool: settledRunPool });
        } catch (promoteErr) {
          operationalLaunchLog.warn(
            {
              runId: command.runId,
              errorType:
                promoteErr instanceof Error
                  ? promoteErr.name
                  : typeof promoteErr,
            },
            "scheduler promotion after first-effect operational workspace.prepare refusal deferred",
          );
        }
      }
    }
    throw error;
  }

  if (reason) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Workspace preparation awaits its selected host",
      {
        details: { reason, runId: command.runId, hostId: host.id },
      },
    );
  }

  return "ready";
}

async function deliverWorkspaceCommand(args: {
  db: Db;
  command: ExecutionCommand;
  current: ExecutionCommand;
  unsentBeforeClaim: boolean;
  host: ExecutionHost;
  assignment: ExecutionAssignment;
  transport: ExecutionHostTransport;
  at: Date;
  logger: typeof deliveryLog;
  protectedWorkload: boolean;
  protectedRequest: WorkspaceWorkloadRequest | undefined;
}): Promise<void> {
  const {
    db,
    command,
    current,
    unsentBeforeClaim,
    host,
    assignment,
    transport,
    at,
    logger,
    protectedWorkload,
    protectedRequest,
  } = args;

  if (!(await admitsWorkspaceEffect(db, current, unsentBeforeClaim, at, logger))) {
    const fenced = workspaceAssignmentFenced(current.id);

    if (protectedRequest) {
      await refuseUnsentWorkspaceDispatch(db, current, host.hostKey);
      throw fenced;
    }
    if (unsentBeforeClaim) {
      await db.transaction(async (tx) => {
        const transitioned = await markFenced(
          tx,
          current.id,
          current.attempts,
          {
            code: fenced.code,
            message: fenced.message,
            details: { ...fenced.details, transport: "not_sent" },
          },
          { logger, now: at, transportState: "not_sent" },
        );

        if (
          transitioned.changed &&
          (current.kind === "workspace.checkpoint" ||
            current.kind === "workspace.restore")
        ) {
          await tx
            .update(workspaces)
            .set({ gitRecoveryClaim: null })
            .where(
              and(
                eq(workspaces.runId, current.runId),
                sql`${workspaces.gitRecoveryClaim}->>'commandId' = ${current.id}`,
              ),
            );
        }
      });
    }
    throw fenced;
  }
  if (command.kind === "workspace.prepare") {
    return transport.sendWorkspacePreparation!(
      retainedWorkspacePrepareRequest(command, host.hostKey),
    );
  }
  const handle = command.targetSessionId;

  if (!handle || handle !== assignment.executionWorkspaceId) {
    throw new MaisterError(
      "CONFLICT",
      "Workspace command no longer owns its prepared target",
    );
  }
  if (command.kind === "workspace.run" && !protectedWorkload) {
    await assertNoUnqualifiedCompanionEffect(db, command.runId, "flow_command");
  }
  if (
    isAddressedRetainedWorkspaceCommand(command) &&
    transport.sendRetainedWorkspaceCommand
  ) {
    const retainedRequest = retainedWorkspaceOperationRequest(
      command,
      host.hostKey,
    );

    if (
      retainedRequest.command.kind === "workspace.publish" &&
      "updateExisting" in retainedRequest.payload &&
      retainedRequest.payload.updateExisting !== undefined
    ) {
      await assertRetainedBranchUpdateSupported(db, host.id);
    }

    return transport.sendRetainedWorkspaceCommand(retainedRequest);
  }
  if (
    command.kind === "workspace.materialize" &&
    transport.sendWorkspaceMaterialization
  ) {
    return transport.sendWorkspaceMaterialization(
      handle,
      retainedWorkspaceMaterializeRequest(command, host.hostKey),
    );
  }
  if (command.kind === "workspace.run" && transport.sendWorkspaceWorkload) {
    return transport.sendWorkspaceWorkload(
      handle,
      protectedRequest ??
        dispatchableWorkspaceWorkloadRequest(command, host.hostKey),
    );
  }
  if (
    (command.kind === "workspace.checkpoint" ||
      command.kind === "workspace.restore") &&
    transport.sendWorkspaceGitCommand
  ) {
    return transport.sendWorkspaceGitCommand(
      handle,
      retainedWorkspaceGitRequest(command, host.hostKey),
    );
  }
  if (
    isWorkspaceIntegrityCommandKind(command.kind) &&
    transport.sendWorkspaceIntegrityCommand
  ) {
    logger.debug(
      {
        commandId: command.id,
        kind: command.kind,
        hostId: host.id,
        hostKind: host.kind,
      },
      "delivering workspace integrity command",
    );

    return transport.sendWorkspaceIntegrityCommand(
      handle,
      retainedWorkspaceIntegrityRequest(command, host.hostKey),
    );
  }
  if (command.kind === "workspace.cancel" && transport.cancelWorkspaceWorkload) {
    const { request, targetCommandId } = retainedWorkspaceCancellation(
      command,
      host.hostKey,
    );

    return transport.cancelWorkspaceWorkload(handle, targetCommandId, request);
  }
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Transport lacks the addressed operation",
    {
      details: { reason: "workspace_protocol_unsupported" },
    },
  );
}

async function handleProtectedWorkloadReconciliation(args: {
  db: Db;
  command: ExecutionCommand;
  host: ExecutionHost;
  assignment: ExecutionAssignment;
  at: Date;
  readReceipt: () => Promise<WorkspaceCommandReceipt | null>;
}): Promise<false> {
  const { db, command, host, assignment, at, readReceipt } = args;
  const receipt = await readReceipt();

  if (
    receipt &&
    receipt.operationId === "stageCRunWorkload" &&
    (receipt.phase === "completed" || receipt.phase === "rejected") &&
    (receipt.phase === "rejected" || receipt.result.quiescence === "proved") &&
    receipt.isolationRetirement
  ) {
    const outcome = await settleWorkspaceWorkloadReceipt(db, {
      command,
      host,
      receipt,
      now: at,
    });

    if (outcome === "retired") return false;
  }
  const holdReason =
    receipt === null
      ? "receipt_unavailable"
      : receipt.operationId === "stageCRunWorkload" &&
          (receipt.phase === "completed" || receipt.phase === "rejected") &&
          receipt.isolationRetirement
        ? "proof_mismatch"
        : "scope_unverified";

  await holdOutboundCommandForReceipt(db, command, at);
  await holdWorkspaceIsolationBinding(db, {
    commandId: command.id,
    holdReason,
    now: at,
    onlyIfDeadlineElapsed:
      receipt?.phase === "accepted" &&
      assignment.addressedStopRequestedAt === null,
  });

  return false;
}

/** The existing recovery sweep can retry the original command after an
 * unknown post-commit outcome. Terminal application belongs to its outbox event. */
export async function recoverWorkspacePreparation(
  db: Db,
  command: ExecutionCommand,
  defaultHostTransport: ExecutionHostTransport,
  at: Date,
): Promise<boolean> {
  const { host, assignment, transport } = await resolveWorkspaceReceiptPeer(
    db,
    command,
    defaultHostTransport,
  );
  const privateRun = (await conversationOfRun(db, command.runId)) !== null;
  const logger = privateRun ? redactPrivateLogger(deliveryLog) : deliveryLog;
  const privatePreparation =
    privateRun &&
    (command.kind === "workspace.prepare" ||
      command.kind === "workspace.materialize");

  if (
    !privatePreparation &&
    command.kind === "workspace.prepare" &&
    command.state === "queued" &&
    command.attempts === 0
  ) {
    const capacityState = await reserveInitialWorkspacePrepareCapacity(
      db,
      command,
      host,
      at,
      logger,
    );

    if (capacityState === "deferred") return false;
  }
  const getWorkspaceCommandReceipt = transport.getWorkspaceCommandReceipt;

  if (!transport.sendWorkspacePreparation || !getWorkspaceCommandReceipt) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Transport lacks addressed workspace commands",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );
  }
  const protectedWorkload =
    command.kind === "workspace.run" &&
    command.payload.isolationIntent !== undefined;
  const firstDelivery =
    command.state === "queued" &&
    command.attempts === 0 &&
    host.kind === "local_direct";
  const protectedRequest =
    protectedWorkload && firstDelivery
      ? retainedWorkspaceWorkloadRequest(command, host.hostKey)
      : undefined;

  if (protectedRequest) {
    try {
      await assertWorkspaceDispatch(
        db,
        command,
        protectedRequest,
        assignment,
        host,
      );
    } catch (error) {
      if (
        !isMaisterError(error) ||
        error.details?.reason !== "isolation_unavailable"
      ) {
        throw error;
      }
      await refuseUnsentWorkspaceDispatch(db, command, host.hostKey);

      return false;
    }
  } else if (protectedWorkload && wasProvenUnsent(command)) {
    return false;
  }
  const readReceipt = async () => {
    const receipt =
      command.state === "queued" &&
      (host.kind !== "outbound" || wasProvenUnsent(command))
        ? null
        : await getWorkspaceCommandReceipt.call(transport, command.id);

    if (receipt) assertWorkspaceReceipt(command, host.hostKey, receipt);

    return receipt;
  };

  if (protectedWorkload && !protectedRequest) {
    return handleProtectedWorkloadReconciliation({
      db,
      command,
      host,
      assignment,
      at,
      readReceipt,
    });
  }
  const deliver = (current: ExecutionCommand, unsentBeforeClaim: boolean) =>
    deliverWorkspaceCommand({
      db,
      command,
      current,
      unsentBeforeClaim,
      host,
      assignment,
      transport,
      at,
      logger,
      protectedWorkload,
      protectedRequest,
    });

  const retained = await readReceipt();

  if (
    assignment.addressedStopRequestedAt &&
    (command.kind === "workspace.prepare" ||
      command.kind === "workspace.materialize")
  ) {
    if (retained?.phase === "completed" || retained?.phase === "rejected") {
      return false;
    }
    if (
      !transport.stopWorkspacePreparation ||
      !(await admitsPreparationStop(db, command, assignment))
    ) {
      throw workspaceAssignmentFenced(command.id);
    }
    // This method cannot execute a fresh prepare, even if delivery of the original is uncertain.
    if (command.kind === "workspace.prepare") {
      await transport.stopWorkspacePreparation(
        null,
        retainedWorkspacePrepareRequest(command, host.hostKey),
      );
    } else {
      await transport.stopWorkspacePreparation(
        command.targetSessionId,
        retainedWorkspaceMaterializeRequest(command, host.hostKey),
      );
    }

    return true;
  }
  if (!retained && host.kind === "outbound" && !wasProvenUnsent(command)) {
    await holdOutboundCommandForReceipt(db, command, at);

    return false;
  }
  const unconfirmedWorkload =
    retained?.phase === "completed" &&
    (retained.operationId === "stageCRunWorkload" ||
      retained.operationId === "stageCCancelWorkload") &&
    retained.result.quiescence === "uncertain";

  if (
    (retained?.phase === "completed" && !unconfirmedWorkload) ||
    retained?.phase === "rejected"
  ) {
    return false;
  }

  if (privatePreparation) {
    try {
      await assertConversationWorkspaceEffect(db, command);
    } catch (error) {
      if (
        !isMaisterError(error) ||
        ![
          "PRECONDITION",
          "UNAUTHORIZED",
          "CONFLICT",
          "EXECUTOR_UNAVAILABLE",
        ].includes(error.code)
      ) {
        throw error;
      }
      // An attempted delivery still needs its original receipt. Never declare a
      // private workspace safe to release on the strength of revocation alone.
      if (wasProvenUnsent(command)) {
        await markFailed(
          db,
          command.id,
          command.attempts,
          { reason: "workspace_preparation_refused" },
          { logger, now: at, transportState: "not_sent" },
        );
      }

      return false;
    }
  }

  if (
    canReconcileWorkspaceCommand(command.kind) &&
    (retained?.phase === "accepted" ||
      retained?.phase === "indeterminate" ||
      unconfirmedWorkload)
  ) {
    // Delivery is already witnessed. Reconcile the same receipt at a bounded
    // cadence without charging new admission attempts. The owner observes the
    // original workload group or fenced Git operation.
    const [retry] = await db
      .update(executionCommands)
      .set({ nextAttemptAt: new Date(at.getTime() + 30_000), updatedAt: at })
      .where(
        and(
          eq(executionCommands.id, command.id),
          eq(executionCommands.state, command.state),
          eq(executionCommands.attempts, command.attempts),
          or(
            isNull(executionCommands.nextAttemptAt),
            lte(executionCommands.nextAttemptAt, at),
          ),
        ),
      )
      .returning({ id: executionCommands.id });

    if (!retry) return false;
    if (
      (command.kind === "workspace.checkpoint" ||
        command.kind === "workspace.restore") &&
      command.payload.recovery === undefined
    ) {
      await assertWorkspaceRunAuthority(db, command.runId);
    }
    await deliver(command, false);
    if (command.state === "delivering") {
      await markAccepted(db, command.id, command.attempts, { logger, now: at });
    }

    return true;
  }
  if (retained?.phase === "indeterminate") return false;
  if (
    command.kind === "workspace.materialize" ||
    command.kind === "workspace.run" ||
    ((command.kind === "workspace.checkpoint" ||
      command.kind === "workspace.restore") &&
      command.payload.recovery === undefined)
  ) {
    await assertWorkspaceRunAuthority(db, command.runId);
  }
  if (command.attempts >= command.maxAttempts) {
    if (command.transportState !== "reconciliation_required") {
      await casTransition(
        db,
        command.id,
        [command.state],
        command.attempts,
        {
          transportState: "reconciliation_required",
          lastError: { reason: "workspace_preparation_delivery_unconfirmed" },
        },
        { logger, now: at },
      );
    }

    return false;
  }
  const unsentBeforeClaim = wasProvenUnsent(command);
  let delivery = command;

  if (command.state === "queued") {
    const claim = await claimDelivering(db, command.id, command.attempts, {
      logger,
      now: at,
      ...(host.kind === "outbound"
        ? { transportState: "dispatching" as const }
        : {}),
    });

    if (!claim.changed || !claim.row) return false;
    delivery = claim.row;
  } else {
    const retryAt = new Date(at.getTime() + 30_000);
    const retry = await casTransition(
      db,
      command.id,
      [command.state],
      command.attempts,
      {
        attempts: command.attempts + 1,
        nextAttemptAt: retryAt,
        // The matching receipt restores acknowledgement after a missing-receipt hold.
        ...(command.state === "accepted" &&
        (command.kind === "workspace.prepare" ||
          command.kind === "workspace.materialize") &&
        retained?.phase === "accepted" &&
        command.transportState === "reconciliation_required"
          ? { transportState: "acknowledged" as const, lastError: null }
          : {}),
        // The previous refusal proves nothing about this new attempt after a worker crash.
        ...(host.kind === "outbound" && unsentBeforeClaim
          ? {
              transportState: "dispatching" as const,
              lastError: null,
              deliveringSince: at,
            }
          : {}),
      },
      { logger, now: at },
    );

    if (!retry.changed || !retry.row) return false;
    delivery = retry.row;
  }
  try {
    await deliver(delivery, unsentBeforeClaim);
  } catch (error) {
    if (
      error instanceof MaisterError &&
      error.details?.reason === "effect_unconfirmed"
    ) {
      await holdOutboundCommandForReceipt(db, delivery, at);

      return false;
    }
    if (
      isWorkspaceIntegrityCommandKind(delivery.kind) &&
      error instanceof MaisterError &&
      error.details?.transport === UNKNOWN_OUTCOME_DETAIL
    ) {
      logger.warn(
        {
          commandId: delivery.id,
          kind: delivery.kind,
          hostId: host.id,
          hostKind: host.kind,
          reason: error.details?.reason ?? "unknown_outcome",
        },
        "workspace integrity wait budget exceeded; holding for receipt reconciliation",
      );
      if (host.kind === "outbound") {
        await holdOutboundCommandForReceipt(db, delivery, at);
      } else {
        await casTransition(
          db,
          delivery.id,
          [delivery.state],
          delivery.attempts,
          {
            transportState: "reconciliation_required",
            nextAttemptAt: new Date(at.getTime() + 5_000),
            lastError: {
              code: error.code,
              reason:
                typeof error.details?.reason === "string"
                  ? error.details.reason
                  : "unknown_outcome",
            },
          },
          { logger, now: at },
        );
      }

      return false;
    }
    throw error;
  }
  if (delivery.state === "delivering") {
    await markAccepted(db, command.id, delivery.attempts, { logger, now: at });
  }

  return true;
}
