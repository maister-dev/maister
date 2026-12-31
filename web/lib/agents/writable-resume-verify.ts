import "server-only";

import type { WorkspaceRestartState } from "../../../runtime/workspace-prepare";
import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";

import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import path from "node:path";

import { and, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import pino from "pino";

import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import {
  assertAgentResumeAuthority,
  assertRetainedAgentSkillPins,
  retainedAgentMcpTargetsCurrent,
} from "@/lib/agents/project-instance-profile";
import {
  agentContinuationEpisodes,
  agentProjectLinks,
  agents,
  agentTurns,
  executionAssignments,
  executionCommands,
  executionHostSlotReservations,
  hitlRequests,
  runs,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import {
  readAddressedWorkspaceChangeSummary,
  readAddressedWorkspaceStatus,
} from "@/lib/execution-host/workspace-preparation";
import { executeRepositoryGit } from "@/lib/project-config-persistence/git-process";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { listWorktrees } from "@/lib/worktree";

const log = pino({
  name: "writable-resume-verify",
  level: process.env.LOG_LEVEL ?? "info",
});

export const PARKED_WRITABLE_SNAPSHOT_VERSION = 1 as const;

export type ParkedWritableWorktreeSnapshot = Readonly<{
  version: 1;
  capturedAt: string;
  ownershipKind: "local" | "host_owned";
  workspaceId: string | null;
  worktreePath: string | null;
  parentRepoPath: string | null;
  executionWorkspaceId: string | null;
  workspaceGeneration: number | null;
  branch: string | null;
  headRef?: string;
  headSha: string | null;
  statusDigest: string | null;
  acpSessionId: string;
  executionHostId: string;
}>;

export const RECOVERABLE_WRITABLE_RESUME_REASONS = new Set<string>([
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
  | "resumed_worktree_missing"
  | "resumed_worktree_commit_changed"
  | "resumed_worktree_dirty_bytes_changed"
  | "writable_adapter_resume_unsupported"
  | "resumed_session_mismatch"
  | "resumed_link_revoked"
  | "resumed_task_owner_changed"
  | "resumed_task_paused"
  | "resumed_workspace_generation_changed";

const GIT_PROBE_OPTIONS = {
  timeout: 30_000,
  maxBuffer: 16 * 1024 * 1024,
  env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
} as const;

function parsePorcelainZPaths(stdout: string): string[] {
  const tokens = stdout.split("\0");
  const paths = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];

    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);

    if (filePath.length > 0) paths.add(filePath);
    // Rename or copy entries in `-z` porcelain emit an extra NUL-terminated original path.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = tokens[i + 1];

      if (origPath && origPath.length > 0) paths.add(origPath);
      i += 1;
    }
  }

  return [...paths].sort();
}

/**
 * Compute exact HEAD commit and a deterministic SHA-256 digest over git index
 * state (`ls-files -s -z`), git porcelain status (`status --porcelain=v1 -z
 * --untracked-files=all`), and the exact working-tree bytes of every dirty
 * tracked or untracked path.
 */
export async function computeLocalWorktreeStateDigest(cwd: string): Promise<{
  headSha: string;
  statusDigest: string;
}> {
  const headRes = await executeRepositoryGit(
    cwd,
    ["rev-parse", "--verify", "HEAD"],
    GIT_PROBE_OPTIONS,
  );
  const headSha = headRes.stdout.trim();
  const statusRes = await executeRepositoryGit(
    cwd,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    GIT_PROBE_OPTIONS,
  );
  const indexRes = await executeRepositoryGit(
    cwd,
    ["ls-files", "-s", "-z"],
    GIT_PROBE_OPTIONS,
  );

  const hash = createHash("sha256");

  hash.update("head\0");
  hash.update(headSha);
  hash.update("\0status\0");
  hash.update(statusRes.stdout);
  hash.update("\0index\0");
  hash.update(indexRes.stdout);

  const dirtyPaths = parsePorcelainZPaths(statusRes.stdout);

  for (const relPath of dirtyPaths) {
    hash.update("\0path\0");
    hash.update(relPath);
    hash.update("\0");
    const absPath = path.join(cwd, relPath);

    try {
      const st = await lstat(absPath);

      if (st.isSymbolicLink()) {
        hash.update("symlink\0");
        hash.update(await readlink(absPath));
      } else if (st.isFile()) {
        hash.update("file\0");
        const bytes = await readFile(absPath);
        const fileSha = createHash("sha256").update(bytes).digest("hex");

        hash.update(String(bytes.byteLength));
        hash.update("\0");
        hash.update(fileSha);
      } else if (st.isDirectory()) {
        hash.update("dir\0");
      } else {
        hash.update("other\0");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        hash.update("missing\0");
      } else {
        throw error;
      }
    }
  }

  return {
    headSha,
    statusDigest: hash.digest("hex"),
  };
}

export function parseParkedWritableWorktreeSnapshot(
  schema: unknown,
): ParkedWritableWorktreeSnapshot | null {
  if (!schema || typeof schema !== "object") return null;
  const raw = (schema as Record<string, unknown>).parkedWorkspaceSnapshot;

  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  if (
    obj.version !== PARKED_WRITABLE_SNAPSHOT_VERSION ||
    typeof obj.capturedAt !== "string" ||
    (obj.ownershipKind !== "local" && obj.ownershipKind !== "host_owned") ||
    typeof obj.acpSessionId !== "string" ||
    typeof obj.executionHostId !== "string"
  ) {
    return null;
  }

  return {
    version: 1,
    capturedAt: obj.capturedAt,
    ownershipKind: obj.ownershipKind,
    workspaceId: typeof obj.workspaceId === "string" ? obj.workspaceId : null,
    worktreePath:
      typeof obj.worktreePath === "string" ? obj.worktreePath : null,
    parentRepoPath:
      typeof obj.parentRepoPath === "string" ? obj.parentRepoPath : null,
    executionWorkspaceId:
      typeof obj.executionWorkspaceId === "string"
        ? obj.executionWorkspaceId
        : null,
    workspaceGeneration:
      typeof obj.workspaceGeneration === "number"
        ? obj.workspaceGeneration
        : null,
    branch: typeof obj.branch === "string" ? obj.branch : null,
    ...(typeof obj.headRef === "string" && { headRef: obj.headRef }),
    headSha: typeof obj.headSha === "string" ? obj.headSha : null,
    statusDigest:
      typeof obj.statusDigest === "string" ? obj.statusDigest : null,
    acpSessionId: obj.acpSessionId,
    executionHostId: obj.executionHostId,
  };
}

function hostWorktreeDigest({ head, tree, indexDigest }: WorkspaceRestartState): string {
  return createHash("sha256")
    .update(JSON.stringify({ head, tree, indexDigest }))
    .digest("hex");
}

function unavailableCheckpoint(runId: string, reason: string, cause?: unknown): never {
  log.warn({ runId, reason }, "[FIX:B10] writable checkpoint deferred until custody can be verified");
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "The parked writable checkout could not be verified. Checkpoint activation will retry.",
    { cause, details: { reason: "resumed_worktree_missing" } },
  );
}

/**
 * Capture the exact parked writable workspace identity, HEAD commit, and
 * dirty tracked/untracked byte digest AFTER checkpoint quiescence is proved
 * and BEFORE exposing the assigned primary Run's question or guardrail pause.
 */
export async function captureParkedWritableWorktreeSnapshot(
  db: Db,
  runId: string,
): Promise<ParkedWritableWorktreeSnapshot | null> {
  const [run] = await db
    .select({
      id: runs.id,
      runKind: runs.runKind,
      executionRole: runs.executionRole,
      agentWorkspace: runs.agentWorkspace,
      executionAssignmentId: runs.executionAssignmentId,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  if (!run || run.runKind !== "agent" || run.executionRole !== "primary") return null;

  const activeSession = await loadActiveRunSession(db, runId);

  if (!activeSession?.acpSessionId) {
    if (run.agentWorkspace === "worktree") unavailableCheckpoint(runId, "session_missing");
    return null;
  }

  const [assignment] = run.executionAssignmentId
    ? await db
        .select({
          executionHostId: executionAssignments.executionHostId,
          executionWorkspaceId: executionAssignments.executionWorkspaceId,
        })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, run.executionAssignmentId))
        .limit(1)
    : await db
        .select({
          executionHostId: executionAssignments.executionHostId,
          executionWorkspaceId: executionAssignments.executionWorkspaceId,
        })
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, runId))
        .orderBy(desc(executionAssignments.epoch))
        .limit(1);

  if (!assignment?.executionHostId) {
    if (run.agentWorkspace === "worktree") unavailableCheckpoint(runId, "assignment_missing");
    return null;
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
    .where(and(eq(workspaces.runId, runId), isNull(workspaces.removedAt)))
    .limit(1);

  const ownershipKind =
    ws?.ownershipKind === "host_owned" ? "host_owned" : "local";

  let headSha: string | null = null;
  let headRef: string | undefined;
  let statusDigest: string | null = null;

  if ((run.agentWorkspace ?? "none") === "worktree") {
    if (ownershipKind === "local") {
      if (!ws?.worktreePath) unavailableCheckpoint(runId, "worktree_missing");
      try {
        const digest = await computeLocalWorktreeStateDigest(ws.worktreePath);

        headSha = digest.headSha;
        statusDigest = digest.statusDigest;
      } catch (cause) {
        unavailableCheckpoint(runId, "worktree_probe_failed", cause);
      }
    } else if (ws) {
      const summary = await readAddressedWorkspaceChangeSummary(
        db,
        ws,
        { fingerprint: "current" },
        AbortSignal.timeout(10_000),
      ).catch((cause: unknown) => unavailableCheckpoint(runId, "host_probe_failed", cause));
      if (!summary.restart?.headRef) unavailableCheckpoint(runId, "host_checkpoint_incomplete");
      headSha = summary.restart.head;
      headRef = summary.restart.headRef;
      statusDigest = hostWorktreeDigest(summary.restart);
    }
  }

  const snapshot: ParkedWritableWorktreeSnapshot = {
    version: PARKED_WRITABLE_SNAPSHOT_VERSION,
    capturedAt: new Date().toISOString(),
    ownershipKind,
    workspaceId: ws?.id ?? null,
    worktreePath: ownershipKind === "local" ? (ws?.worktreePath ?? null) : null,
    parentRepoPath:
      ownershipKind === "local" ? (ws?.parentRepoPath ?? null) : null,
    executionWorkspaceId:
      ws?.executionWorkspaceId ?? assignment.executionWorkspaceId ?? null,
    workspaceGeneration: ws?.workspaceGeneration ?? null,
    branch: ws?.branch ?? null,
    ...(headRef && { headRef }),
    headSha,
    statusDigest,
    acpSessionId: activeSession.acpSessionId,
    executionHostId: assignment.executionHostId,
  };

  log.debug(
    {
      runId,
      ownershipKind,
      workspaceId: snapshot.workspaceId,
      headSha: snapshot.headSha,
      hasStatusDigest: snapshot.statusDigest !== null,
    },
    "parked-writable-worktree-snapshot-captured",
  );

  return snapshot;
}

/** Capture after quiescence, before taking the idle transition lock. Several
 * permission requests can belong to the same interrupted ACP prompt. */
export async function prepareAgentPermissionCheckpoint(
  db: Db,
  runId: string,
): Promise<Readonly<{
  assignmentId: string;
  commandId: string;
  snapshot: ParkedWritableWorktreeSnapshot;
}> | null> {
  const [owner] = await db
    .select({
      assignmentId: runs.executionAssignmentId,
      commandId: sql<string>`${hitlRequests.schema}->'agentPrompt'->>'commandId'`,
    })
    .from(runs)
    .innerJoin(hitlRequests, eq(hitlRequests.runId, runs.id))
    .where(and(
      eq(runs.id, runId),
      eq(runs.status, "NeedsInput"),
      eq(runs.runKind, "agent"),
      eq(runs.executionRole, "primary"),
      eq(runs.agentWorkspace, "worktree"),
      eq(hitlRequests.kind, "permission"),
      isNull(hitlRequests.respondedAt),
      isNull(hitlRequests.supersededAt),
      sql`${hitlRequests.schema}->'agentPrompt'->>'assignmentId' = ${runs.executionAssignmentId}`,
    ))
    .limit(1);

  if (!owner?.assignmentId) return null;
  const snapshot = await captureParkedWritableWorktreeSnapshot(db, runId);

  if (!snapshot || !owner.commandId)
    throw resumeRefusal(
      "resumed_worktree_missing",
      "Cannot park a writable agent permission without its checkout evidence",
    );

  return { assignmentId: owner.assignmentId, commandId: owner.commandId, snapshot };
}

/**
 * Writable primary session resume requires an adapter whose catalog
 * `resumeStrategy` is proven `"session_resume"` (rejecting `pending_smoke`
 * adapters). Kept strictly separate from Flow rework capability evaluation.
 */
export function assertWritableAgentAdapterResumeSupported(
  adapter: string,
): void {
  const support = getAdapterSupportById(adapter);

  if (support?.resumeStrategy === "session_resume") return;

  log.warn(
    {
      adapter,
      resumeStrategy: support?.resumeStrategy ?? "unknown",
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

    if (!snapshot || !snapshot.headSha || !snapshot.statusDigest) {
      throw resumeRefusal(
        "resumed_worktree_missing",
        "The parked host-owned writable workspace lacks verified preservation evidence; checkpoint preserved",
      );
    }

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
    } catch {
      throw resumeRefusal(
        "resumed_worktree_missing",
        "The parked host-owned writable workspace could not be verified on its execution host; checkpoint preserved",
      );
    }

    if (
      !hostSummary.restart ||
      (hostStatus.workspace.observedCommit &&
        hostStatus.workspace.observedCommit !== hostSummary.restart.head)
    ) {
      throw resumeRefusal(
        "resumed_worktree_missing",
        "The execution host did not return consistent writable preservation state; checkpoint preserved",
      );
    }

    if (!hostSummary.restart.headRef || !snapshot.headRef ||
        hostSummary.restart.headRef !== snapshot.headRef ||
        hostStatus.headState !== (snapshot.headRef === "HEAD" ? "detached" : "branch")) {
      throw resumeRefusal(
        "resumed_worktree_commit_changed",
        "The parked host-owned checkout branch or detached HEAD changed after checkpoint",
      );
    }

    if (hostSummary.restart.head !== snapshot.headSha) {
      throw resumeRefusal(
        "resumed_worktree_commit_changed",
        "The parked host-owned worktree HEAD commit changed after checkpoint; checkpoint preserved",
        {
          expectedHeadSha: snapshot.headSha,
          observedHeadSha: hostSummary.restart.head,
        },
      );
    }

    const liveStatusDigest = hostWorktreeDigest(hostSummary.restart);

    if (liveStatusDigest !== snapshot.statusDigest) {
      throw resumeRefusal(
        "resumed_worktree_dirty_bytes_changed",
        "Tracked or untracked bytes in the parked host-owned workspace changed after checkpoint; checkpoint preserved",
      );
    }

    return { verifiedHeadSha: hostSummary.restart.head, snapshot };
  }

  if ((run.agentWorkspace ?? "none") !== "worktree") {
    return { verifiedHeadSha: null, snapshot };
  }

  if (!snapshot || !snapshot.headSha || !snapshot.statusDigest) {
    throw resumeRefusal(
      "resumed_worktree_missing",
      "The parked writable worktree lacks verified preservation evidence; checkpoint preserved",
    );
  }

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
  } catch {
    throw resumeRefusal(
      "resumed_worktree_missing",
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

/**
 * Roll back an un-dispatched writable primary resume attempt cleanly back into
 * a recoverable `NeedsInputIdle` checkpoint when pre-create verification fails
 * (missing worktree, commit drift, dirty byte drift, unsupported adapter, or
 * revoked authority). Preserves the immutable human answer and leaves the
 * checkpoint available for operator inspection, repair + explicit Retry Resume,
 * New Attempt, or End.
 */
export async function parkRecoverableWritableResumeFailure(
  db: Db,
  input: Readonly<{
    runId: string;
    assignmentId: string;
    turnId?: string | null;
    reason: RecoverableWritableResumeReason;
  }>,
): Promise<boolean> {
  const parked = await db.transaction(async (tx) => {
    const assignment = await lockCurrentSessionAssignment(tx, {
      runId: input.runId,
      assignmentId: input.assignmentId,
    });

    if (!assignment) return false;

    const [run] = await tx
      .select({
        id: runs.id,
        status: runs.status,
        executionRole: runs.executionRole,
        executionAssignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("update");

    if (
      !run ||
      run.executionRole !== "primary" ||
      run.status !== "Running" ||
      run.executionAssignmentId !== input.assignmentId
    ) {
      return false;
    }

    // Never roll back past an irreversible host command on this resume epoch.
    const priorEffects = await tx
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, input.runId),
          eq(executionCommands.executionAssignmentId, input.assignmentId),
          inArray(executionCommands.kind, ["session.create", "session.prompt"]),
        ),
      )
      .limit(1);

    if (priorEffects.length > 0) return false;

    // Only a versioned assigned question has a recoverable human checkpoint.
    // Other pause kinds retain their own failure and settlement protocol.
    const [hitl] = await tx
      .select({
        id: hitlRequests.id,
        response: hitlRequests.response,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, input.runId),
          eq(hitlRequests.kind, "agent_question"),
          isNotNull(hitlRequests.assignedQuestionVersion),
          isNotNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
          sql`${hitlRequests.response}->'_agentResume'->>'assignmentId' = ${input.assignmentId}`,
        ),
      )
      .for("update")
      .limit(1);

    if (!hitl) return false;

    const now = new Date();

    // Release host slot reservation and mark this failed resume assignment released.
    await tx
      .delete(executionHostSlotReservations)
      .where(eq(executionHostSlotReservations.assignmentId, input.assignmentId));

    await tx
      .update(executionAssignments)
      .set({
        state: "released",
        releasedReason: "resume_blocked",
        endedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(executionAssignments.id, input.assignmentId),
          eq(executionAssignments.state, "active"),
        ),
      );

    await tx
      .update(runs)
      .set({
        status: "NeedsInputIdle",
        resumeRequestedAt: null,
        resumeStartedAt: null,
        keepaliveUntil: null,
        checkpointAt: now,
      })
      .where(and(eq(runs.id, input.runId), eq(runs.status, "Running")));

    // Supersede the un-dispatched resume turn on this assignment.
    await tx
      .update(agentTurns)
      .set({
        state: "superseded",
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentTurns.runId, input.runId),
          eq(agentTurns.executionAssignmentId, input.assignmentId),
          eq(agentTurns.variant, "resume"),
          eq(agentTurns.state, "claimed"),
          isNull(agentTurns.commandId),
        ),
      );

    // Remove only the failed grant. The accepted answer and any bound
    // successor remain immutable across refusal and retry.
    const responseObj =
      hitl.response && typeof hitl.response === "object"
        ? { ...(hitl.response as Record<string, unknown>) }
        : {};

    delete responseObj._agentResume;

    await tx
      .update(hitlRequests)
      .set({
        response: responseObj,
        continuationOutcome: "refused",
        continuationReason: input.reason,
      })
      .where(eq(hitlRequests.id, hitl.id));

    // Close any open continuation episode for this run so future explicit
    // Resume attempts start with a clean fenced episode.
    await tx
      .update(agentContinuationEpisodes)
      .set({
        state: "closed",
        claimToken: null,
        claimExpiresAt: null,
        dueAt: null,
        failure: {
          code: "PRECONDITION",
          reason: input.reason,
          reasons: [],
        },
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(agentContinuationEpisodes.runId, input.runId),
          ne(agentContinuationEpisodes.state, "closed"),
        ),
      );

    return true;
  });

  if (parked) {
    log.warn(
      {
        runId: input.runId,
        assignmentId: input.assignmentId,
        turnId: input.turnId ?? null,
        reason: input.reason,
      },
      "writable-primary-resume-refused-recoverable",
    );
  }

  return parked;
}
