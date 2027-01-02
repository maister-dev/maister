import "server-only";

import type { ExecutionCommand } from "@/lib/db/schema";
import type { ExecutionHostTransport } from "./contracts";
import type { Db } from "./db";

import { and, eq, isNull, lte, or } from "drizzle-orm";
import pino from "pino";

import { canReconcileWorkspaceCommand } from "../../../runtime/workspace-prepare";
import { executionCommands } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";

import { admitsPreparationStop } from "./command-authority";
import {
  casTransition,
  claimDelivering,
  markAccepted,
  markFailed,
} from "./commands";
import { UNKNOWN_OUTCOME_DETAIL } from "./contracts";
import { conversationOfRun } from "./conversation-command-authority";
import { assertConversationWorkspaceEffect } from "./conversation-isolation";
import {
  holdOutboundCommandForReceipt,
  wasProvenUnsent,
} from "./outbound-command-continuity";
import { redactPrivateLogger } from "./private-logger";
import { assertWorkspaceRunAuthority } from "./workspace-input-authority";
import { assertWorkspaceDispatch } from "./workspace-isolation";
import { refuseUnsentWorkspaceDispatch } from "./workspace-isolation-retirement";
import { reserveInitialWorkspacePrepareCapacity } from "./workspace-prepare-capacity";
import {
  deliverWorkspaceCommand,
  handleProtectedWorkloadReconciliation,
} from "./workspace-prepare-dispatch";
import {
  assertWorkspaceReceipt,
  resolveWorkspaceReceiptPeer,
} from "./workspace-prepare-receipts";
import {
  isWorkspaceIntegrityCommandKind,
  retainedWorkspaceMaterializeRequest,
  retainedWorkspacePrepareRequest,
  retainedWorkspaceWorkloadRequest,
  workspaceAssignmentFenced,
} from "./workspace-prepare-requests";

const deliveryLog = pino({
  name: "execution-host.delivery",
  level: process.env.LOG_LEVEL ?? "info",
});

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
