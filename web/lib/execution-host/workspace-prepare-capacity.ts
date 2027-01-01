import "server-only";

import type { ExecutionCommand, ExecutionHost } from "@/lib/db/schema";
import type { Logger } from "pino";
import type { Db } from "./db";

import { and, eq, sql } from "drizzle-orm";

import {
  operationalLaunchLog,
  settlePendingOperationalFailureInTx,
} from "@/lib/agents/operational-remote-launch";
import { runs, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForRun,
} from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

import { admitsCommandEffect, readCommandAssignment } from "./command-authority";
import { markFailed } from "./commands";
import { runEventWakeBus } from "./events/run-wake";
import { reserveRunHostCapacity } from "./host-capacity";
import { assertProjectLaunchFirstEffect } from "./project-placement";
import { workspaceAssignmentFenced } from "./workspace-prepare-requests";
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

export async function admitsWorkspaceEffect(
  db: Db,
  command: ExecutionCommand,
  unsentBeforeClaim: boolean,
  at: Date,
  logger: Logger,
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

export async function reserveInitialWorkspacePrepareCapacity(
  db: Db,
  command: ExecutionCommand,
  host: ExecutionHost,
  at: Date,
  logger: Logger,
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
        runEventWakeBus.wake(command.runId);
        runEventWakeBus.wakeLaunchSource();
        try {
          await runEventWakeBus.promotePending(db, settledRunPool);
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
