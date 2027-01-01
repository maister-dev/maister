import "server-only";

import type {
  ResumeWorkspaceRow,
  VerifyAssignedPrimaryResumeInput,
} from "./writable-resume-policy";
import type { ParkedWritableWorktreeSnapshot } from "./writable-resume-snapshot";
import type { Db } from "@/lib/execution-host/db";

import { lstat } from "node:fs/promises";

import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";

import {
  assertAgentResumeAuthority,
  assertRetainedAgentSkillPins,
} from "@/lib/agents/project-instance-profile";
import {
  agentProjectLinks,
  agents,
  agentTurns,
  executionAssignments,
  hitlRequests,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readAddressedWorkspaceStatus } from "@/lib/execution-host/workspace-preparation";
import { listWorktrees } from "@/lib/worktree";

import { readParkedAgentTurn } from "./resume";
import {
  assertLocalResumeWorkspaceRecord,
  assertWritableAgentAdapterResumeSupported,
  assertWritableCheckpoint,
  hasWritableCheckpointEvidence,
  resumeRefusal,
  snapshotReadRefusal,
  verifyHostWorktreeState,
  verifyLocalWorktreeDigestMatchesSnapshot,
} from "./writable-resume-policy";
import {
  computeLocalWorktreeStateDigest,
  parseParkedWritableWorktreeSnapshot,
  readHostWritableState,
} from "./writable-resume-snapshot";

export {
  RECOVERABLE_WRITABLE_RESUME_REASONS,
  assertWritableAgentAdapterResumeSupported,
  assertWritableCheckpoint,
  blockDriftedAssignedResume,
  isRecoverableWritableResumeRefusal,
  verifyHostWorktreeState,
  type RecoverableWritableResumeReason,
} from "./writable-resume-policy";

/** A stale wake must not turn an oversize or pre-migration pressure park
 * into a new claim after someone has changed the checkout. */
export async function blockedWritablePressurePark(
  db: Db,
  runId: string,
  assignmentId: string,
): Promise<boolean> {
  const [park] = await db
    .select({ parkedWorkspaceSnapshot: agentTurns.parkedWorkspaceSnapshot })
    .from(executionAssignments)
    .leftJoin(agentTurns, and(
      eq(agentTurns.runId, runId),
      eq(agentTurns.executionAssignmentId, executionAssignments.id),
      inArray(agentTurns.variant, ["initial", "resume"]),
      eq(agentTurns.state, "applied"),
    ))
    .where(and(
      eq(executionAssignments.id, assignmentId),
      eq(executionAssignments.runId, runId),
      eq(executionAssignments.state, "released"),
      eq(executionAssignments.releasedReason, "parked"),
    ));

  if (!park) return false;
  const snapshot = parseParkedWritableWorktreeSnapshot(park);

  return !hasWritableCheckpointEvidence(snapshot);
}

async function verifyAssignedPrimaryDbPreconditions(
  db: Db,
  input: VerifyAssignedPrimaryResumeInput,
): Promise<
  Readonly<{
    snapshot: ParkedWritableWorktreeSnapshot | null;
    ws: ResumeWorkspaceRow | undefined;
  }>
> {
  const { run, assignmentId } = input;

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
        if (
          !isMaisterError(error) ||
          !["CONFIG", "PRECONDITION"].includes(error.code)
        )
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
              and(
                eq(hitlRequests.kind, "agent_question"),
                isNotNull(hitlRequests.assignedQuestionVersion),
              ),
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

  // A pressure park has no HITL grant. It may repeat only the immediately
  // preceding owned prompt, with that turn's pre-release checkout proof.
  let checkpoint = answeredHitl?.schema;

  if (!answeredHitl && run.agentWorkspace === "worktree") {
    const [resume] = await db
      .select({ ordinal: agentTurns.ordinal, prompt: agentTurns.prompt })
      .from(agentTurns)
      .where(and(
        eq(agentTurns.runId, run.id),
        eq(agentTurns.executionAssignmentId, assignment.id),
        eq(agentTurns.assignmentEpoch, assignment.epoch),
        eq(agentTurns.variant, "resume"),
        inArray(agentTurns.state, ["claimed", "dispatched"]),
      ));

    if (resume) checkpoint = await readParkedAgentTurn(db, assignment, resume);
  }
  const snapshot = parseParkedWritableWorktreeSnapshot(checkpoint);

  if (run.agentWorkspace === "worktree" && snapshot?.ownershipKind === "host_owned" &&
      !snapshot.limitAxis && (snapshot.executionWorkspaceId !== assignment.executionWorkspaceId ||
        (input.addressedWorkspace && input.addressedWorkspace.id !== snapshot.workspaceId))) {
    throw resumeRefusal(
      "resumed_workspace_generation_changed",
      "The resume assignment no longer owns the parked workspace handle",
    );
  }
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

  return { snapshot, ws };
}

async function verifyHostOwnedResumeWorkspace(
  db: Db,
  run: Pick<VerifyAssignedPrimaryResumeInput["run"], "agentWorkspace">,
  ws: ResumeWorkspaceRow | undefined,
  snapshot: ParkedWritableWorktreeSnapshot | null,
): Promise<
  Readonly<{
    verifiedHeadSha: string | null;
    snapshot: ParkedWritableWorktreeSnapshot | null;
  }>
> {
  if (!ws || ws.removedAt !== null || ws.ownershipKind !== "host_owned") {
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The parked host-owned workspace is missing; checkpoint preserved",
    );
  }
  if (
    snapshot &&
    (snapshot.ownershipKind !== "host_owned" ||
      ws.id !== snapshot.workspaceId ||
      ws.executionHostId !== snapshot.executionHostId ||
      ws.executionWorkspaceId !== snapshot.executionWorkspaceId ||
      ws.workspaceGeneration !== snapshot.workspaceGeneration)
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
  let restart: Awaited<ReturnType<typeof readHostWritableState>>;

  try {
    hostStatus = await readAddressedWorkspaceStatus(db, ws);
    restart = await readHostWritableState(db, ws);
  } catch (cause) {
    throw snapshotReadRefusal(
      cause,
      "The parked host-owned writable workspace could not be verified on its execution host; checkpoint preserved",
    );
  }

  return {
    verifiedHeadSha: verifyHostWorktreeState(snapshot, restart, {
      observedCommit: hostStatus.workspace.observedCommit,
      headState: hostStatus.headState,
    }),
    snapshot,
  };
}

/**
 * Validate current link/grants, task pause/owner, original ACP session/host,
 * runner resume capability, and exact parked workspace state (existence without
 * recreation, HEAD commit, and tracked/untracked bytes) before resuming a
 * writable primary task session.
 */
export async function verifyAssignedPrimaryResumePreconditions(
  db: Db,
  input: VerifyAssignedPrimaryResumeInput,
): Promise<
  Readonly<{
    verifiedHeadSha: string | null;
    snapshot: ParkedWritableWorktreeSnapshot | null;
  }>
> {
  const { run, addressedWorkspace } = input;
  const { snapshot, ws } = await verifyAssignedPrimaryDbPreconditions(
    db,
    input,
  );

  if (addressedWorkspace || snapshot?.ownershipKind === "host_owned") {
    return verifyHostOwnedResumeWorkspace(db, run, ws, snapshot);
  }

  if ((run.agentWorkspace ?? "none") !== "worktree") {
    return { verifiedHeadSha: null, snapshot };
  }

  assertWritableCheckpoint(snapshot);
  assertLocalResumeWorkspaceRecord(ws, snapshot);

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

  const registrations = await listWorktrees(ws.parentRepoPath).catch((cause: unknown) => {
    throw snapshotReadRefusal(
      cause,
      "The parked writable worktree registration could not be inspected; checkpoint preserved",
    );
  });
  const registered = registrations.find((entry) => entry.path === ws.worktreePath);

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

  verifyLocalWorktreeDigestMatchesSnapshot(snapshot, currentState);

  return {
    verifiedHeadSha: currentState.headSha,
    snapshot,
  };
}
