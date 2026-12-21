import "server-only";

import type { Db } from "./db";
import type { ExecutionCommand } from "@/lib/db/schema";

import { and, eq, isNull, sql } from "drizzle-orm";
import {
  WORKSPACE_GIT_RECOVERY,
  workloadVariants,
} from "../../../runtime/execution-host-profile";
import { recoveryClaimSchema } from "../../../runtime/workspace-recovery";
import {
  workspaceEvidenceDigest,
  WORKSPACE_GIT_CHECKPOINT_PREFIX,
} from "../../../runtime/workspace-prepare";
import {
  executionHosts,
  executionAssignments,
  workspaces,
  runs,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { parseCapabilityEvidenceEnvelope } from "../../../runtime/structured-ask-capability";
import { isDirectEvidenceFresh } from "./capability-decision";
import { evidenceMatchesActiveLease } from "./capability-evidence";
import { readActiveDeliveryLease } from "./enrollment/session-lease";

export function staleRecovery(): never {
  throw new MaisterError(
    "CONFLICT",
    "The retained workspace no longer matches the approved recovery",
    {
      details: { reason: "restart_checkpoint_workspace_changed" },
    },
  );
}

export async function recoveryOwner(db: Db, runId: string) {
  const [owner] = await db
    .select({
      host: executionHosts,
      assignment: executionAssignments,
      workspace: workspaces,
      status: runs.status,
      step: runs.currentStepId,
    })
    .from(runs)
    .innerJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
      ),
    )
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.runId, runs.id),
        eq(workspaces.projectId, runs.projectId),
        eq(workspaces.executionHostId, executionAssignments.executionHostId),
        eq(
          workspaces.executionWorkspaceId,
          executionAssignments.executionWorkspaceId,
        ),
      ),
    )
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionAssignments.executionHostId),
    )
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.runKind, "flow"),
        isNull(runs.companyCancellationIntent),
        isNull(executionHosts.retiredAt),
        isNull(executionAssignments.addressedStopRequestedAt),
        eq(workspaces.ownershipKind, "host_owned"),
        isNull(workspaces.removedAt),
        isNull(workspaces.archivedAt),
        sql`${workspaces.lifecycleOperationState}<>'claiming' AND ${workspaces.promotionState}<>'claiming'`,
      ),
    );
  if (!owner) staleRecovery();
  const { host } = owner;
  const evidence = parseCapabilityEvidenceEnvelope(
    host.capabilities.capabilityEvidence,
  );
  if (!evidence || host.capabilities.workspaceGitRecovery !== 1)
    staleRecovery();
  if (host.kind === "outbound") {
    const lease = await readActiveDeliveryLease(db, host.id);
    if (!lease)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The execution host channel is unavailable",
        { details: { reason: "host_channel_unavailable", hostId: host.id } },
      );
    if (
      !evidenceMatchesActiveLease(evidence, lease) ||
      ![
        "sendWorkspaceGitCommand",
        workloadVariants.sendWorkspaceGitCommand.token,
        WORKSPACE_GIT_RECOVERY,
      ].every((key) => lease.effectiveOperations.includes(key))
    )
      staleRecovery();
    return { ...owner, storeId: lease.storeId };
  }
  if (
    host.readiness !== "ready" ||
    !isDirectEvidenceFresh(evidence, host)
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The execution host is not ready",
      { details: { reason: "host_not_ready", hostId: host.id } },
    );
  if (!evidence.storeId) staleRecovery();
  return { ...owner, storeId: evidence.storeId };
}

export async function admitsRecovery(
  db: Db,
  command: ExecutionCommand,
): Promise<boolean> {
  const parsed = recoveryClaimSchema.safeParse(command.payload.recovery);
  if (!parsed.success) return false;
  const claim = parsed.data;
  let owner: Awaited<ReturnType<typeof recoveryOwner>>;
  try {
    owner = await recoveryOwner(db, command.runId);
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.code === "CONFLICT" &&
      error.details?.reason === "restart_checkpoint_workspace_changed"
    )
      return false;
    throw error;
  }
  const { workspace: w, assignment: a, storeId, status, step } = owner;
  const recorded = w.gitRecoveryClaim;
  if (
    !recorded ||
    recorded.commandId !== command.id ||
    workspaceEvidenceDigest(recorded.recovery) !==
      workspaceEvidenceDigest(claim) ||
    w.retainedFence !== claim.fence ||
    a.id !== claim.assignmentId ||
    a.epoch !== claim.assignmentEpoch ||
    claim.runId !== command.runId ||
    claim.hostId !== command.executionHostId ||
    claim.storeId !== storeId ||
    w.workspaceGeneration !== command.payload.generation ||
    w.executionWorkspaceId !== command.targetSessionId
  )
    return false;
  if (
    claim.action === "gate_chat_baseline" ||
    claim.action === "gate_chat_rollback"
  ) {
    if (
      !recorded.turnId ||
      (status !== "NeedsInput" && status !== "NeedsInputIdle") ||
      (a.state !== "active" && a.state !== "released")
    )
      return false;
    const current = await db.execute(sql`SELECT 1 FROM hitl_requests pause
      JOIN gate_chat_turns chat ON chat.hitl_request_id=pause.id AND chat.run_id=pause.run_id
      JOIN gate_chat_messages msg ON msg.id=chat.user_message_id AND msg.hitl_request_id=pause.id
      JOIN node_attempts n ON n.run_id=pause.run_id AND n.node_id=pause.step_id
      WHERE pause.id=${claim.claimId} AND pause.run_id=${claim.runId} AND pause.step_id=${step}
        AND pause.kind IN ('human','form') AND pause.responded_at IS NULL AND pause.response IS NULL
        AND pause.superseded_at IS NULL AND n.id=${recorded.attemptId} AND n.status='NeedsInput'
        AND chat.id=${recorded.turnId} AND chat.state='pending' AND msg.author_user_id=${claim.actorId}`);
    if (!current.rowCount) return false;
    if (claim.action === "gate_chat_baseline") {
      if (
        command.kind !== "workspace.checkpoint" ||
        claim.checkpointId !== command.id ||
        !w.projectId
      )
        return false;
      await assertTaskLaunchUserAuthority(db, w.projectId, claim.actorId, [
        "answerHitl",
      ]);
    } else {
      if (
        command.kind !== "workspace.restore" ||
        command.payload.checkpointId !== claim.checkpointId
      )
        return false;
      const baseline =
        await db.execute(sql`SELECT 1 FROM execution_commands base
        WHERE base.id=${claim.checkpointId} AND base.run_id=${command.runId}
          AND base.kind='workspace.checkpoint' AND base.state='succeeded'
          AND base.target_session_id=${command.targetSessionId} AND base.execution_host_id=${claim.hostId}
          AND base.payload->'generation'=to_jsonb(${w.workspaceGeneration}::integer)
          AND base.payload->'recovery'->>'action'='gate_chat_baseline'
          AND base.payload->'recovery'->>'claimId'=${claim.claimId}
          AND base.payload->'recovery'->>'storeId'=${storeId} AND base.result->>'tree'=${claim.expectedTree}
          AND NOT EXISTS (
            SELECT 1 FROM execution_commands dirty
            WHERE dirty.run_id=base.run_id AND dirty.kind='workspace.checkpoint' AND dirty.state='succeeded'
              AND dirty.payload->'recovery'->>'action'='dirty_resolution'
              AND dirty.payload->'recovery'->>'claimId'=${claim.claimId}
              AND CASE WHEN dirty.payload->'recovery'->>'fence' ~ '^[0-9]+$'
                       AND base.payload->'recovery'->>'fence' ~ '^[0-9]+$'
                  THEN (dirty.payload->'recovery'->>'fence')::bigint > (base.payload->'recovery'->>'fence')::bigint
                  ELSE false END
          )`);
      if (!baseline.rowCount) return false;
    }
  } else if (claim.action === "dirty_resolution") {
    if (
      claim.checkpointId !== command.id ||
      command.kind !== "workspace.checkpoint" ||
      (status !== "NeedsInput" && status !== "NeedsInputIdle") ||
      (a.state !== "active" && a.state !== "released")
    )
      return false;
    const current = await db.execute(sql`SELECT 1 FROM hitl_requests pause
      JOIN node_attempts n ON n.run_id=pause.run_id AND n.node_id=pause.step_id
      WHERE pause.run_id=${command.runId} AND pause.id=${claim.claimId} AND pause.step_id=${step}
        AND pause.kind='human' AND pause.responded_at IS NULL AND pause.response IS NULL
        AND pause.superseded_at IS NULL AND pause.dirty_resolution IS NULL
        AND n.id=${recorded.attemptId} AND n.status='NeedsInput'
        AND NOT EXISTS (SELECT 1 FROM gate_chat_turns chat WHERE chat.hitl_request_id=pause.id AND chat.state='pending')`);
    if (!current.rowCount || !w.projectId) return false;
    await assertTaskLaunchUserAuthority(db, w.projectId, claim.actorId, [
      "answerHitl",
    ]);
  } else {
    if (
      claim.checkpointId !== command.payload.checkpointId ||
      command.kind !== "workspace.restore" ||
      claim.action !== "restart" ||
      a.state !== "released" ||
      (status !== "Failed" && status !== "Crashed")
    )
      return false;
    const current =
      await db.execute(sql`SELECT 1 FROM node_attempts n WHERE n.run_id=${command.runId} AND n.id=${recorded.attemptId}
    AND n.node_id=${step} AND n.checkpoint_ref=${WORKSPACE_GIT_CHECKPOINT_PREFIX + claim.checkpointId}
    AND (n.status='Failed' OR (n.status='Running' AND n.ended_at IS NULL))`);
    if (!current.rowCount || !w.projectId) return false;
    await assertTaskLaunchUserAuthority(db, w.projectId, claim.actorId, [
      "recoverRun",
      "readRepoFiles",
    ]);
  }
  if (claim.action !== "gate_chat_rollback") {
    // Resolving the launch principal loads the host client, which itself imports command authority.
    const { assertRecoveryPrincipal } =
      await import("./workspace-input-authority");
    await assertRecoveryPrincipal(db, claim.runId, a.id);
  }
  return true;
}
