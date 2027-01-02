import "server-only";

import type {
  WorkspaceRestartState,
  WorkspaceStatus,
} from "../../../runtime/workspace-prepare";
import type { ParkedWritableWorktreeSnapshot } from "./writable-resume-snapshot";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  getAdapterSupportById,
  supportsAssignedSessionResume,
} from "@/lib/acp-runners/adapter-support";
import { retainedAgentMcpTargetsCurrent } from "@/lib/agents/project-instance-profile";
import { hitlRequests, runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";

import {
  hostWorktreeDigest,
  permanentSnapshotLimit,
} from "./writable-resume-snapshot";

const log = pino({
  name: "writable-resume-verify",
  level: process.env.LOG_LEVEL ?? "info",
});

export const RECOVERABLE_WRITABLE_RESUME_REASONS = new Set<string>([
  "writable_resume_snapshot_limit",
  "resumed_capability_evidence_unavailable",
  "resumed_worktree_missing",
  "resumed_worktree_commit_changed",
  "resumed_worktree_dirty_bytes_changed",
  "writable_adapter_resume_unsupported",
  "resumed_session_mismatch",
  "resumed_link_revoked",
  "resumed_task_owner_changed",
  "resumed_task_paused",
  "resumed_workspace_generation_changed",
]);

export type RecoverableWritableResumeReason =
  | "writable_resume_snapshot_limit"
  | "resumed_capability_evidence_unavailable"
  | "resumed_worktree_missing"
  | "resumed_worktree_commit_changed"
  | "resumed_worktree_dirty_bytes_changed"
  | "writable_adapter_resume_unsupported"
  | "resumed_session_mismatch"
  | "resumed_link_revoked"
  | "resumed_task_owner_changed"
  | "resumed_task_paused"
  | "resumed_workspace_generation_changed";

export type VerifyAssignedPrimaryResumeInput = Readonly<{
  run: Pick<
    Run,
    | "id"
    | "projectId"
    | "taskId"
    | "agentId"
    | "agentLinkId"
    | "projectAgentProfile"
    | "agentWorkspace"
    | "executionRole"
  > & {
    acpSessionId: string | null;
    runnerSnapshot: RunnerSnapshot | null;
  };
  assignmentId: string;
  addressedWorkspace: { id: string } | undefined;
}>;

export type ResumeWorkspaceRow = Readonly<{
  id: string;
  projectId: string | null;
  companyId: string | null;
  runId: string;
  ownershipKind: "legacy_path" | "host_owned";
  worktreePath: string | null;
  parentRepoPath: string | null;
  branch: string | null;
  executionHostId: string | null;
  executionWorkspaceId: string | null;
  workspaceGeneration: number | null;
  baseCommit: string | null;
  preparationAssignmentId: string | null;
  removedAt: Date | null;
}>;

/**
 * Writable primary session resume requires an adapter whose catalog
 * `resumeStrategy` is proven `"session_resume"` (rejecting `pending_smoke`
 * adapters). Kept strictly separate from Flow rework capability evaluation.
 */
export function assertWritableAgentAdapterResumeSupported(
  adapter: string,
): void {
  if (supportsAssignedSessionResume(adapter)) return;

  log.warn(
    {
      adapter,
      resumeStrategy:
        getAdapterSupportById(adapter)?.resumeStrategy ?? "unknown",
      reason: "writable_adapter_resume_unsupported",
    },
    "writable primary resume refused: adapter lacks verified session_resume support",
  );
  throw new MaisterError(
    "PRECONDITION",
    `Adapter "${adapter}" does not support verified session_resume for writable task sessions`,
    {
      details: {
        reason: "writable_adapter_resume_unsupported",
        adapter,
      },
    },
  );
}

export function isRecoverableWritableResumeRefusal(
  error: unknown,
): RecoverableWritableResumeReason | null {
  if (!isMaisterError(error)) return null;
  const reason = error.details?.reason;

  if (
    reason === "capability_enforcement_unproven" ||
    reason === "native_subagent_prohibition_unproven"
  )
    return "resumed_capability_evidence_unavailable";

  // Both skill providers and MCP bindings can still change after preflight,
  // before prompt assembly. Initial launches have no checkpoint to reclaim.
  if (
    typeof reason === "string" &&
    (reason.startsWith("selected_skill_") ||
      reason === "invalid_selected_skill_pins" ||
      reason === "agent_mcp_target_unavailable" ||
      reason === "required_mcp_binding_missing" ||
      reason === "platform-untrusted" ||
      reason === "exec-untrusted-stdio" ||
      reason === "agent-unsupported-transport" ||
      reason === "launch_agent_package_unavailable" ||
      reason === "launch_agent_package_changed" ||
      reason === "launch_agent_definition_changed")
  )
    return "resumed_link_revoked";

  if (
    typeof reason === "string" &&
    RECOVERABLE_WRITABLE_RESUME_REASONS.has(reason)
  ) {
    return reason as RecoverableWritableResumeReason;
  }

  return null;
}

/** The caller holds the Run lock. Refuse stale MCP targets before minting a resume epoch. */
export async function blockDriftedAssignedResume(
  tx: Db,
  runId: string,
  hitlRequestId: string,
): Promise<boolean> {
  const [run] = await tx
    .select({ profile: runs.projectAgentProfile })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.status, "NeedsInputIdle"),
        eq(runs.executionRole, "primary"),
      ),
    );

  if (!run?.profile || (await retainedAgentMcpTargetsCurrent(tx, run.profile)))
    return false;
  const [refused] = await tx
    .update(hitlRequests)
    .set({
      continuationOutcome: "refused",
      continuationReason: "resumed_link_revoked",
    })
    .where(
      and(
        eq(hitlRequests.id, hitlRequestId),
        eq(hitlRequests.runId, runId),
        isNull(hitlRequests.supersededAt),
        inArray(hitlRequests.continuationOutcome, ["pending", "queued"]),
        sql`${hitlRequests.response}->'_agentResume' IS NULL`,
      ),
    )
    .returning({ id: hitlRequests.id });

  if (!refused) return false;
  await tx
    .update(runs)
    .set({ resumeRequestedAt: null })
    .where(eq(runs.id, runId));
  log.warn(
    { runId, hitlRequestId, reason: "agent_mcp_target_unavailable" },
    "Refused assigned resume because a retained MCP target changed",
  );

  return true;
}

export function resumeRefusal(
  reason: RecoverableWritableResumeReason,
  message: string,
  extra?: Record<string, unknown>,
): MaisterError {
  return new MaisterError("PRECONDITION", message, {
    details: { reason, ...extra },
  });
}

type VerifiedWritableCheckpoint = ParkedWritableWorktreeSnapshot & {
  workspaceId: string;
  headSha: string;
  statusDigest: string;
};

/** Use the same identity requirements before a pressure wake and before dispatch. */
export function hasWritableCheckpointEvidence(
  snapshot: ParkedWritableWorktreeSnapshot | null,
): snapshot is VerifiedWritableCheckpoint {
  if (!snapshot?.workspaceId || !snapshot.headSha || !snapshot.statusDigest || snapshot.limitAxis !== undefined)
    return false;

  // A local checkout may also have an adopted supervisor handle.
  return snapshot.ownershipKind === "local"
    ? Boolean(snapshot.worktreePath && snapshot.parentRepoPath && snapshot.branch &&
      snapshot.workspaceGeneration === null && snapshot.headRef === undefined)
    : Boolean(snapshot.executionWorkspaceId && snapshot.workspaceGeneration && snapshot.headRef &&
      snapshot.worktreePath === null && snapshot.parentRepoPath === null);
}

export function assertWritableCheckpoint(
  snapshot: ParkedWritableWorktreeSnapshot | null,
): asserts snapshot is VerifiedWritableCheckpoint {
  if (snapshot?.limitAxis)
    throw resumeRefusal(
      "writable_resume_snapshot_limit",
      "Cannot resume an unverified bounded checkout",
    );
  if (!hasWritableCheckpointEvidence(snapshot)) {
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The parked writable worktree lacks verified preservation evidence; checkpoint preserved",
    );
  }
}

export function snapshotReadRefusal(
  cause: unknown,
  message: string,
): MaisterError {
  const limitAxis = permanentSnapshotLimit(cause);

  return limitAxis
    ? resumeRefusal(
        "writable_resume_snapshot_limit",
        "Cannot verify a bounded checkout",
        { limitAxis },
      )
    : resumeRefusal("resumed_worktree_missing", message);
}

export function verifyHostWorktreeState(
  snapshot: ParkedWritableWorktreeSnapshot,
  restart: WorkspaceRestartState | undefined,
  {
    observedCommit,
    headState,
  }: { observedCommit: string | null; headState: WorkspaceStatus["headState"] },
): string {
  if (
    !restart ||
    !restart.writableDigest ||
    (observedCommit && observedCommit !== restart.head)
  ) {
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The execution host did not return consistent writable preservation state; checkpoint preserved",
    );
  }

  if (
    !restart.headRef ||
    !snapshot.headRef ||
    restart.headRef !== snapshot.headRef ||
    headState !== (snapshot.headRef === "HEAD" ? "detached" : "branch")
  ) {
    throw resumeRefusal(
      "resumed_worktree_commit_changed",
      "The parked host-owned checkout branch or detached HEAD changed after checkpoint",
    );
  }

  if (restart.head !== snapshot.headSha) {
    throw resumeRefusal(
      "resumed_worktree_commit_changed",
      "The parked host-owned worktree HEAD commit changed after checkpoint; checkpoint preserved",
      {
        expectedHeadSha: snapshot.headSha,
        observedHeadSha: restart.head,
      },
    );
  }

  const liveStatusDigest = hostWorktreeDigest(restart);

  if (liveStatusDigest !== snapshot.statusDigest) {
    throw resumeRefusal(
      "resumed_worktree_dirty_bytes_changed",
      "Tracked or untracked bytes in the parked host-owned workspace changed after checkpoint; checkpoint preserved",
    );
  }

  return restart.head;
}

export function assertLocalResumeWorkspaceRecord(
  ws: ResumeWorkspaceRow | undefined,
  snapshot: ParkedWritableWorktreeSnapshot,
): asserts ws is ResumeWorkspaceRow & {
  worktreePath: string;
  parentRepoPath: string;
} {
  if (
    !ws ||
    ws.removedAt !== null ||
    ws.ownershipKind !== "legacy_path" ||
    snapshot.ownershipKind !== "local" ||
    !ws.worktreePath ||
    !ws.parentRepoPath ||
    ws.id !== snapshot.workspaceId ||
    ws.worktreePath !== snapshot.worktreePath ||
    ws.parentRepoPath !== snapshot.parentRepoPath ||
    ws.branch !== snapshot.branch
  ) {
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The parked writable worktree record is missing or removed; checkpoint preserved",
    );
  }
}

export function verifyLocalWorktreeDigestMatchesSnapshot(
  snapshot: ParkedWritableWorktreeSnapshot & {
    headSha: string;
    statusDigest: string;
  },
  currentState: Readonly<{ headSha: string; statusDigest: string }>,
): void {
  if (currentState.headSha !== snapshot.headSha) {
    throw resumeRefusal(
      "resumed_worktree_commit_changed",
      "The parked worktree HEAD commit changed after checkpoint; checkpoint preserved",
      {
        expectedHeadSha: snapshot.headSha,
        observedHeadSha: currentState.headSha,
      },
    );
  }

  if (currentState.statusDigest !== snapshot.statusDigest) {
    throw resumeRefusal(
      "resumed_worktree_dirty_bytes_changed",
      "Tracked or untracked bytes in the parked worktree changed after checkpoint; checkpoint preserved",
    );
  }
}
