import "server-only";

import type { WorkspaceRestartState, WorkspaceStatus } from "../../../runtime/workspace-prepare";
import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";

import { lstat } from "node:fs/promises";

import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import pino from "pino";

import { getAdapterSupportById, supportsAssignedSessionResume } from "@/lib/acp-runners/adapter-support";
import {
  assertAgentResumeAuthority,
  assertRetainedAgentSkillPins,
  retainedAgentMcpTargetsCurrent,
} from "@/lib/agents/project-instance-profile";
import {
  agentProjectLinks,
  agents,
  executionAssignments,
  hitlRequests,
  runs,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  readAddressedWorkspaceChangeSummary,
  readAddressedWorkspaceStatus,
} from "@/lib/execution-host/workspace-preparation";
import {
  computeLocalWorktreeStateDigest,
  hostWorktreeDigest,
  parseParkedWritableWorktreeSnapshot,
  permanentSnapshotLimit,
  type ParkedWritableWorktreeSnapshot,
} from "./writable-resume-snapshot";
import { listWorktrees } from "@/lib/worktree";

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
      resumeStrategy: getAdapterSupportById(adapter)?.resumeStrategy ?? "unknown",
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

  if (reason === "capability_enforcement_unproven" || reason === "native_subagent_prohibition_unproven")
    return "resumed_capability_evidence_unavailable";

  // Both skill providers and MCP bindings can still change after preflight,
  // before prompt assembly. Initial launches have no checkpoint to reclaim.
  if (
    typeof reason === "string" && (
      reason.startsWith("selected_skill_") ||
      reason === "invalid_selected_skill_pins" ||
      reason === "agent_mcp_target_unavailable" ||
      reason === "required_mcp_binding_missing" ||
      reason === "platform-untrusted" ||
      reason === "exec-untrusted-stdio" ||
      reason === "agent-unsupported-transport" ||
      reason === "launch_agent_package_unavailable" ||
      reason === "launch_agent_package_changed" ||
      reason === "launch_agent_definition_changed"
    )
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
  const [run] = await tx.select({ profile: runs.projectAgentProfile })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle"), eq(runs.executionRole, "primary")));

  if (!run?.profile || await retainedAgentMcpTargetsCurrent(tx, run.profile)) return false;
  const [refused] = await tx.update(hitlRequests)
    .set({ continuationOutcome: "refused", continuationReason: "resumed_link_revoked" })
    .where(and(
      eq(hitlRequests.id, hitlRequestId),
      eq(hitlRequests.runId, runId),
      isNull(hitlRequests.supersededAt),
      inArray(hitlRequests.continuationOutcome, ["pending", "queued"]),
      sql`${hitlRequests.response}->'_agentResume' IS NULL`,
    )).returning({ id: hitlRequests.id });

  if (!refused) return false;
  await tx.update(runs).set({ resumeRequestedAt: null }).where(eq(runs.id, runId));
  log.warn({ runId, hitlRequestId, reason: "agent_mcp_target_unavailable" },
    "Refused assigned resume because a retained MCP target changed");

  return true;
}

function resumeRefusal(
  reason: RecoverableWritableResumeReason,
  message: string,
  extra?: Record<string, unknown>,
): MaisterError {
  return new MaisterError("PRECONDITION", message, {
    details: { reason, ...extra },
  });
}

export function assertWritableCheckpoint(
  snapshot: ParkedWritableWorktreeSnapshot | null,
): asserts snapshot is ParkedWritableWorktreeSnapshot & { headSha: string; statusDigest: string } {
  if (snapshot?.limitAxis)
    throw resumeRefusal("writable_resume_snapshot_limit", "Cannot resume an unverified bounded checkout");
  if (!snapshot || !snapshot.headSha || !snapshot.statusDigest) {
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The parked writable worktree lacks verified preservation evidence; checkpoint preserved",
    );
  }
}

function snapshotReadRefusal(cause: unknown, message: string): MaisterError {
  const limitAxis = permanentSnapshotLimit(cause);

  return limitAxis
    ? resumeRefusal("writable_resume_snapshot_limit", "Cannot verify a bounded checkout", { limitAxis })
    : resumeRefusal("resumed_worktree_missing", message);
}

export function verifyHostWorktreeState(
  snapshot: ParkedWritableWorktreeSnapshot,
  restart: WorkspaceRestartState | undefined,
  { observedCommit, headState }: { observedCommit: string | null; headState: WorkspaceStatus["headState"] },
): string {
  if (
    !restart || restart.nestedDigest === undefined ||
    (observedCommit &&
      observedCommit !== restart.head)
  ) {
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The execution host did not return consistent writable preservation state; checkpoint preserved",
    );
  }

  if (!restart.headRef || !snapshot.headRef ||
      restart.headRef !== snapshot.headRef ||
      headState !== (snapshot.headRef === "HEAD" ? "detached" : "branch")) {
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

/**
 * Validate current link/grants, task pause/owner, original ACP session/host,
 * runner resume capability, and exact parked workspace state (existence without
 * recreation, HEAD commit, and tracked/untracked bytes) before resuming a
 * writable primary task session.
 */
export async function verifyAssignedPrimaryResumePreconditions(
  db: Db,
  input: Readonly<{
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
  }>,
): Promise<
  Readonly<{
    verifiedHeadSha: string | null;
    snapshot: ParkedWritableWorktreeSnapshot | null;
  }>
> {
  const { run, assignmentId, addressedWorkspace } = input;

  assertWritableAgentAdapterResumeSupported(run.runnerSnapshot?.adapter ?? "");

  const [assignment] = await db
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.id, assignmentId),
        eq(executionAssignments.runId, run.id),
        eq(executionAssignments.state, "active"),
      ),
    )
    .limit(1);

  if (!assignment) {
    throw new MaisterError(
      "CONFLICT",
      "Resume assignment is no longer active",
      { details: { reason: "assignment_fenced", runId: run.id, assignmentId } },
    );
  }

  if (run.agentLinkId) {
    const [link] = await db
      .select({
        id: agentProjectLinks.id,
        enabled: agentProjectLinks.enabled,
        agentId: agentProjectLinks.agentId,
        projectId: agentProjectLinks.projectId,
        toolAuthorityOverride: agentProjectLinks.toolAuthorityOverride,
        selectedSkillPins: agentProjectLinks.selectedSkillPins,
        nativeSubagentPolicy: agentProjectLinks.nativeSubagentPolicy,
      })
      .from(agentProjectLinks)
      .where(eq(agentProjectLinks.id, run.agentLinkId))
      .limit(1);

    if (
      !link ||
      !link.enabled ||
      link.projectId !== run.projectId ||
      (run.agentId && link.agentId !== run.agentId)
    ) {
      throw resumeRefusal(
        "resumed_link_revoked",
        "The project agent attachment is disabled or revoked; checkpoint preserved",
      );
    }
    if (run.projectAgentProfile) {
      try {
        const profile = run.projectAgentProfile;
        await assertAgentResumeAuthority(db, link, profile);
        await assertRetainedAgentSkillPins(db, profile);
      } catch (error) {
        if (!isMaisterError(error) || !["CONFIG", "PRECONDITION"].includes(error.code))
          throw error;
        throw resumeRefusal(
          "resumed_link_revoked",
          "The admitted project agent grants are no longer available; checkpoint preserved",
          { grantReason: error.details?.reason },
        );
      }
    }
  }

  if (run.agentId) {
    const [agent] = await db
      .select({
        id: agents.id,
        enabled: agents.enabled,
        quarantinedAt: agents.quarantinedAt,
      })
      .from(agents)
      .where(eq(agents.id, run.agentId))
      .limit(1);

    if (!agent || !agent.enabled || agent.quarantinedAt !== null) {
      throw resumeRefusal(
        "resumed_link_revoked",
        "The assigned agent is disabled or quarantined; checkpoint preserved",
      );
    }
  }

  if (run.taskId) {
    const [task] = await db
      .select({
        id: tasks.id,
        status: tasks.status,
        queuePaused: tasks.queuePaused,
        flowId: tasks.flowId,
        assignedAgentLinkId: tasks.assignedAgentLinkId,
      })
      .from(tasks)
      .where(eq(tasks.id, run.taskId))
      .limit(1);

    if (!task || task.status === "Done") {
      throw resumeRefusal(
        "resumed_task_owner_changed",
        "The task is no longer open for resuming this checkpoint",
      );
    }
    if (task.queuePaused) {
      throw resumeRefusal(
        "resumed_task_paused",
        "The task is paused; checkpoint preserved",
      );
    }
    if (
      run.agentLinkId &&
      (task.flowId !== null || task.assignedAgentLinkId !== run.agentLinkId)
    ) {
      throw resumeRefusal(
        "resumed_task_owner_changed",
        "The task execution target changed while this session was parked",
      );
    }
  }

  const [answeredHitl] = await db
    .select({ id: hitlRequests.id, schema: hitlRequests.schema })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, run.id),
        or(
          // Permission acknowledgement may be outstanding until the resumed
          // adapter consumes the answer. The issued grant owns this checkpoint.
          eq(hitlRequests.kind, "permission"),
          and(
            isNotNull(hitlRequests.respondedAt),
            or(
              and(eq(hitlRequests.kind, "agent_question"), isNotNull(hitlRequests.assignedQuestionVersion)),
              inArray(hitlRequests.kind, ["hook_trip", "budget_breach"]),
            ),
          ),
        ),
        isNull(hitlRequests.supersededAt),
        sql`${hitlRequests.response}->'_agentResume'->>'assignmentId' = ${assignmentId}`,
      ),
    )
    .orderBy(desc(hitlRequests.respondedAt))
    .limit(1);

  const snapshot = parseParkedWritableWorktreeSnapshot(answeredHitl?.schema);

  if (!run.acpSessionId) {
    throw resumeRefusal(
      "resumed_session_mismatch",
      "The original ACP session handle is missing; checkpoint preserved",
    );
  }
  if (
    snapshot &&
    (snapshot.acpSessionId !== run.acpSessionId ||
      snapshot.executionHostId !== assignment.executionHostId)
  ) {
    throw resumeRefusal(
      "resumed_session_mismatch",
      "The resumed host or ACP session handle no longer matches the parked checkpoint",
    );
  }

  const [ws] = await db
    .select({
      id: workspaces.id,
      projectId: workspaces.projectId,
      companyId: workspaces.companyId,
      runId: workspaces.runId,
      ownershipKind: workspaces.ownershipKind,
      worktreePath: workspaces.worktreePath,
      parentRepoPath: workspaces.parentRepoPath,
      branch: workspaces.branch,
      executionHostId: workspaces.executionHostId,
      executionWorkspaceId: workspaces.executionWorkspaceId,
      workspaceGeneration: workspaces.workspaceGeneration,
      baseCommit: workspaces.baseCommit,
      preparationAssignmentId: workspaces.preparationAssignmentId,
      removedAt: workspaces.removedAt,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, run.id))
    .limit(1);

  if (addressedWorkspace || snapshot?.ownershipKind === "host_owned") {
    if (!ws || ws.removedAt !== null || ws.ownershipKind !== "host_owned") {
      throw resumeRefusal(
        "resumed_worktree_missing",
        "The parked host-owned workspace is missing; checkpoint preserved",
      );
    }
    if (
      snapshot &&
      ((snapshot.workspaceId && ws.id !== snapshot.workspaceId) ||
        (snapshot.executionWorkspaceId &&
          ws.executionWorkspaceId !== snapshot.executionWorkspaceId) ||
        (snapshot.workspaceGeneration !== null &&
          ws.workspaceGeneration !== snapshot.workspaceGeneration))
    ) {
      throw resumeRefusal(
        "resumed_workspace_generation_changed",
        "The host-owned workspace handle or generation changed after checkpoint",
      );
    }

    if ((run.agentWorkspace ?? "none") !== "worktree") {
      return { verifiedHeadSha: null, snapshot };
    }

    assertWritableCheckpoint(snapshot);

    let hostStatus: Awaited<ReturnType<typeof readAddressedWorkspaceStatus>>;
    let hostSummary: Awaited<
      ReturnType<typeof readAddressedWorkspaceChangeSummary>
    >;

    try {
      hostStatus = await readAddressedWorkspaceStatus(db, ws);
      hostSummary = await readAddressedWorkspaceChangeSummary(
        db,
        ws,
        { fingerprint: "current" },
        AbortSignal.timeout(10_000),
      );
    } catch (cause) {
      throw snapshotReadRefusal(
        cause,
        "The parked host-owned writable workspace could not be verified on its execution host; checkpoint preserved",
      );
    }

    return {
      verifiedHeadSha: verifyHostWorktreeState(snapshot, hostSummary.restart, {
        observedCommit: hostStatus.workspace.observedCommit,
        headState: hostStatus.headState,
      }),
      snapshot,
    };
  }

  if ((run.agentWorkspace ?? "none") !== "worktree") {
    return { verifiedHeadSha: null, snapshot };
  }

  assertWritableCheckpoint(snapshot);

  if (
    !ws ||
    ws.removedAt !== null ||
    !ws.worktreePath ||
    !ws.parentRepoPath ||
    (snapshot.workspaceId && ws.id !== snapshot.workspaceId) ||
    (snapshot.worktreePath && ws.worktreePath !== snapshot.worktreePath) ||
    (snapshot.branch && ws.branch !== snapshot.branch)
  ) {
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The parked writable worktree record is missing or removed; checkpoint preserved",
    );
  }

  // Physical existence check with ZERO worktree recreation.
  try {
    const st = await lstat(ws.worktreePath);

    if (!st.isDirectory()) {
      throw resumeRefusal(
        "resumed_worktree_missing",
        "The parked writable worktree path is no longer a directory",
      );
    }
  } catch (error) {
    if (isMaisterError(error)) throw error;
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The parked writable worktree is missing on disk; checkpoint preserved",
    );
  }

  const registered = (await listWorktrees(ws.parentRepoPath)).find(
    (entry) => entry.path === ws.worktreePath,
  );

  if (!registered) {
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The parked writable worktree is no longer registered with its repository",
    );
  }

  if (!ws.branch || registered.branch !== `refs/heads/${ws.branch}`) {
    throw resumeRefusal(
      "resumed_worktree_commit_changed",
      "The parked worktree switched branches or detached HEAD; checkpoint preserved",
    );
  }

  let currentState: { headSha: string; statusDigest: string };

  try {
    currentState = await computeLocalWorktreeStateDigest(ws.worktreePath);
  } catch (cause) {
    throw snapshotReadRefusal(
      cause,
      "The parked writable worktree Git state could not be verified",
    );
  }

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

  return {
    verifiedHeadSha: currentState.headSha,
    snapshot,
  };
}
