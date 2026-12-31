import "server-only";

import type { WorkspaceDisposition } from "../../../runtime/workspace-prepare";
import type {
  ExecutionCommand,
  Workspace,
  WorkspacePreservationOutcome,
} from "@/lib/db/schema";
import type { BudgetExport } from "@/lib/execution-host/budget-park-authority";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { PreserveResult } from "@/lib/gc/preserve";
import type {
  AddressedDisposalOwner as PublicDisposalOwner,
  AddressedDisposalReceipt,
  ArchiveWorkbenchResult,
  DropWorkbenchResult,
  LifecycleContext,
  LifecycleWorkspace,
  PersistedPreservation,
  RecordDropInput,
  WorkbenchLifecycleDeps,
} from "./types";

import { isDeepStrictEqual } from "node:util";

import { and, eq, getTableColumns, isNull, isNotNull, inArray, notInArray } from "drizzle-orm";

import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import {
  assertAddressedStopBindingsQuiescent,
  hasAssignmentDispatchEvidence,
  hasRejectedConversationCreateEvidence,
} from "@/lib/agents/execution-quiescence";
import { projectPublicationPolicy } from "@/lib/brain/knowledge-project-publication";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  evaluationParticipants,
  evaluationStudies,
  executionCommands,
  projectAgentConversationTurns,
  retainedWorkspaceCaptures,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { getAssignmentById } from "@/lib/execution-host/assignments";
import {
  activeBudgetExport,
  budgetExportConflict,
} from "@/lib/execution-host/budget-park-authority";
import { insertCommand } from "@/lib/execution-host/commands";
import { conversationWorkspacePayload } from "@/lib/execution-host/conversation-host-isolation";
import {
  WorkspacePreservationSchema,
  WorkspaceRemovalSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import {
  nextRetainedWorkspaceFence,
  settleRetainedWorkspaceCommand,
} from "@/lib/execution-host/workspace-retained-operation";
import { gcAgeDays, gcArchivePush } from "@/lib/instance-config";
import { lockProjectRecoveryGrant } from "@/lib/project-action-authority";
import {
  isTerminalRunStatus,
  WORKTREE_TTL_RUN_STATUSES,
} from "@/lib/runs/run-status-sets";
import { scratchGitIsShared } from "@/lib/scratch-runs/project-git-visibility";
import {
  gitActionRefusal,
  WORKTREE_ACTION_STATUSES,
} from "@/lib/workbench-git/policy";

import { log } from "./types";
import { cascadeOrchestratorIfNeeded } from "./orchestrator-cascade";
import { db } from "./db";
import { requireWorkspace } from "./context";
import {
  claimLifecycleOperation,
  finalizeLifecycleOperation,
  recordDrop,
  renewLifecycleOperationLease,
} from "./claims";

type AddressedDisposalOwner = PublicDisposalOwner & { conversationId?: string };

function baseRefFor(
  ctx: LifecycleContext,
  workspace: LifecycleWorkspace,
): string {
  return workspace.baseCommit ?? workspace.baseBranch ?? ctx.project.mainBranch;
}

async function preservePresentWorkspace(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<PreserveResult> {
  const workspace = requireWorkspace(ctx);
  const sourcePolicy = projectPublicationPolicy(ctx.run, ctx.run.projectId);
  const archivePush =
    gcArchivePush() && ["legacy", "project_context"].includes(sourcePolicy);

  if (gcArchivePush() && !archivePush)
    log.info(
      { runId, sourcePolicy, archivePush: false },
      "native source policy keeps preservation local",
    );
  const result = await deps.preserveWorktree({
    worktreePath: workspace.worktreePath,
    parentRepoPath: workspace.parentRepoPath,
    branch: workspace.branch,
    baseRef: baseRefFor(ctx, workspace),
    runId,
    // ADR-181 D17: operator archive/drop honour MAISTER_GC_ARCHIVE_PUSH exactly
    // like GC — the archive ref stays local unless the operator opted in.
    archivePush,
    ...(ctx.run.runKind === "scratch" && archivePush
      ? { authorizeArchivePush: () => scratchGitIsShared(db(), runId) }
      : {}),
  });

  if (!result.ok) {
    throw new MaisterError(
      "CONFLICT",
      `could not preserve worktree for run ${runId}`,
      {
        details: {
          reason: result.failureReason ?? "workspace_preservation_failed",
        },
      },
    );
  }

  return result;
}

function requirePreservationOutcome(
  result: PreserveResult,
): Exclude<WorkspacePreservationOutcome, "legacy_unknown"> {
  if (result.preservationOutcome !== undefined) {
    return result.preservationOutcome;
  }

  if (result.snapshotted === true) return "snapshot_created";

  if (result.archivedBranch !== undefined) return "ref_created";

  return "not_needed";
}

function requirePersistedPreservation(
  workspace: LifecycleWorkspace,
): PersistedPreservation {
  if (
    workspace.archivedAt === null ||
    workspace.preservationOutcome === null ||
    workspace.preservationOutcome === undefined ||
    workspace.preservationOutcome === "legacy_unknown"
  ) {
    throw new MaisterError(
      "CONFLICT",
      `missing worktree cannot be finalized without durable preservation evidence: ${workspace.id}`,
    );
  }

  return {
    archivedAt: workspace.archivedAt,
    archivedBranch: workspace.archivedBranch,
    archivedCommit: workspace.archivedCommit ?? null,
    preservationOutcome: workspace.preservationOutcome,
  };
}

export async function recordPreservation(
  workspace: LifecycleWorkspace,
  result: PreserveResult,
  attemptId: string,
  deps: WorkbenchLifecycleDeps,
): Promise<PersistedPreservation> {
  const archivedAt = result.archivedAt ?? new Date();
  const archivedBranch = result.archivedBranch ?? workspace.archivedBranch;
  const archivedCommit =
    result.archivedCommit ?? workspace.archivedCommit ?? null;
  const preservationOutcome = requirePreservationOutcome(result);

  await deps.recordArchive({
    workspaceId: workspace.id,
    attemptId,
    archivedBranch,
    archivedAt,
    archivedCommit,
    preservationOutcome,
  });

  return {
    archivedAt,
    archivedBranch,
    archivedCommit,
    preservationOutcome,
  };
}

export async function prepareWorkspaceRemoval(args: {
  runId: string;
  ctx: LifecycleContext;
  workspace: LifecycleWorkspace;
  attemptId: string;
  deps: WorkbenchLifecycleDeps;
}): Promise<{
  worktreePresent: boolean;
  preservation: PersistedPreservation;
}> {
  const worktreePresent = await args.deps.worktreeExists(
    args.workspace.worktreePath,
  );

  if (!worktreePresent) {
    return {
      worktreePresent: false,
      preservation: requirePersistedPreservation(args.workspace),
    };
  }

  const preserveResult = await preservePresentWorkspace(
    args.runId,
    args.ctx,
    args.deps,
  );
  const preservation = await recordPreservation(
    args.workspace,
    preserveResult,
    args.attemptId,
    args.deps,
  );

  return { worktreePresent: true, preservation };
}

export async function findAddressedWorkbench(
  client: ExecutionDb,
  runId: string,
): Promise<Workspace | undefined> {
  const [workspace] = await client
    .select(getTableColumns(workspaces))
    .from(workspaces)
    .innerJoin(runs, eq(runs.id, workspaces.runId))
    .where(
      and(
        isNull(runs.agentConversationId),
        eq(workspaces.runId, runId),
        eq(workspaces.ownershipKind, "host_owned"),
      ),
    );

  return workspace;
}

function dispositionResult(command: ExecutionCommand) {
  const { eventId, outcomeSha256, ...result } = command.result ?? {};

  if (typeof eventId !== "string" || typeof outcomeSha256 !== "string")
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Missing terminal workspace disposition event",
    );

  return result;
}

export function addressedArchiveResult(
  runId: string,
  receipt: AddressedDisposalReceipt,
): ArchiveWorkbenchResult {
  return {
    ok: true,
    runId,
    operation: "archive",
    ...receipt,
    workspaceRemoved: true,
    archived: receipt.preservationOutcome === "snapshot_created",
    archivedBranch: null,
    snapshotted: receipt.preservationOutcome === "snapshot_created",
  };
}

export async function disposeBudgetWorkbench(
  client: ExecutionDb,
  workspace: Workspace,
  budget: BudgetExport,
): Promise<void> {
  await disposeAddressedWorkbench(client, workspace, {
    kind: "archive",
    actorUserId: budget.actorId,
    budget,
  });
}

export async function archiveExpiredAddressedWorkbench(
  client: ExecutionDb,
  workspaceId: string,
  now: Date,
): Promise<ArchiveWorkbenchResult> {
  const [candidate] = await client
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));

  if (!candidate || candidate.ownershipKind !== "host_owned")
    throw new MaisterError(
      "CONFLICT",
      "The addressed retention candidate changed",
    );

  const receipt = await disposeAddressedWorkbench(client, candidate, {
    kind: "retention_gc",
    now,
  });

  return addressedArchiveResult(candidate.runId, receipt);
}

async function lockAddressedDisposalRun(
  tx: ExecutionDb,
  workspace: Workspace,
  owner: AddressedDisposalOwner,
) {
  const runId = workspace.runId;
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for("update", { noWait: true })
    .catch((cause: unknown) => {
      if (pgErrorOf(cause)?.code === "55P03")
        throw new MaisterError(
          "CONFLICT",
          "The Run is being changed by another operation",
          { cause },
        );
      throw cause;
    });

  if (
    !run ||
    (run.runKind !== "flow" &&
      run.runKind !== "agent" &&
      run.runKind !== "scratch") ||
    (run.agentConversationId ?? undefined) !== owner.conversationId ||
    (run.agentConversationId &&
      (owner.kind !== "retention_gc" ||
        run.agentWorkspace !== "none" ||
        run.runKind !== "agent" ||
        !isTerminalRunStatus(run.status))) ||
    (!run.agentConversationId &&
      !WORKTREE_ACTION_STATUSES.has(run.status) &&
      !(owner.kind === "archive" && owner.budget)) ||
    run.workspaceMode === "shared"
  )
    throw gitActionRefusal(
      runId,
      owner.kind === "drop" || owner.kind === "discard" ? "drop" : "archive",
      "unsupported-status",
    );
  if (owner.kind !== "retention_gc") {
    assertCodeDeliveryAllowed(run, owner.kind);
  }
  if (owner.kind === "archive" && owner.budget) {
    const budget = await activeBudgetExport(tx, runId, owner.budget.actorId);

    if (
      !budget ||
      budget.claimId !== owner.budget.claimId ||
      workspace.executionWorkspaceId !== budget.handle ||
      workspace.executionHostId !== budget.hostId ||
      workspace.workspaceGeneration !== budget.target.generation ||
      workspace.handoffRemote !== "origin" ||
      "refs/heads/" + workspace.handoffBranch !== budget.target.targetRef
    )
      budgetExportConflict();
  }
  if (
    owner.kind === "retention_gc" &&
    !owner.conversationId &&
    !workspace.removedAt
  ) {
    const fallbackDeadline =
      run.endedAt && new Date(run.endedAt.getTime() + gcAgeDays() * 86_400_000);
    const deadline = workspace.scheduledRemovalAt ?? fallbackDeadline;

    if (
      !WORKTREE_TTL_RUN_STATUSES.some((status) => status === run.status) ||
      !deadline ||
      deadline > owner.now
    )
      throw new MaisterError(
        "CONFLICT",
        "The addressed workspace is outside its retention window",
      );
    const [evaluationHold] = await tx
      .select({ id: evaluationParticipants.id })
      .from(evaluationParticipants)
      .innerJoin(
        evaluationStudies,
        eq(evaluationStudies.id, evaluationParticipants.studyId),
      )
      .where(
        and(
          eq(evaluationParticipants.runId, runId),
          eq(evaluationParticipants.sourceType, "launched"),
          notInArray(evaluationStudies.status, ["decided", "archived"]),
        ),
      )
      .limit(1);

    if (evaluationHold)
      throw new MaisterError(
        "CONFLICT",
        "An active evaluation retains this workspace",
      );
  }

  return { ...run, runKind: run.runKind };
}

type DisposalClaim = Readonly<{
  target: {
    runId: string;
    hostId: string;
    targetSessionId: string;
    assignmentId: string;
    assignmentEpoch: number;
  };
  run: Awaited<ReturnType<typeof lockAddressedDisposalRun>>;
  generation: number;
  attemptId: string;
}>;

type ReservedAddressedDisposal = DisposalClaim & { preserve: ExecutionCommand };
type PendingCascade = DisposalClaim & { disposition: WorkspaceDisposition };

function unverifiedConversationDisposal(): never {
  throw new MaisterError(
    "PRECONDITION",
    "Private workspace retirement evidence is incomplete",
  );
}

/** Physical quiescence precedes settlement. Recheck the durable witnesses under workspace → Run locks. */
async function assertConversationRetirement(
  tx: ExecutionDb,
  workspace: Workspace,
  run: DisposalClaim["run"],
): Promise<void> {
  const conversationId = run.agentConversationId;
  const assignmentId = run.executionAssignmentId;

  if (
    !conversationId ||
    !assignmentId ||
    assignmentId !== workspace.preparationAssignmentId ||
    workspace.rootWorkspaceId ||
    workspace.workspaceGeneration !== 1
  )
    return unverifiedConversationDisposal();
  const [turn] = await tx
    .select({ id: projectAgentConversationTurns.runId })
    .from(projectAgentConversationTurns)
    .where(
      and(
        eq(projectAgentConversationTurns.runId, run.id),
        eq(projectAgentConversationTurns.conversationId, conversationId),
        isNotNull(projectAgentConversationTurns.settledAt),
      ),
    );
  const assignment = await getAssignmentById(tx, assignmentId);

  if (
    !turn ||
    assignment?.state !== "released" ||
    assignment.runId !== run.id ||
    assignment.executionHostId !== workspace.executionHostId ||
    assignment.executionWorkspaceId !== workspace.executionWorkspaceId
  )
    return unverifiedConversationDisposal();
  if (
    (await hasAssignmentDispatchEvidence(tx, assignment)) &&
    !(await hasRejectedConversationCreateEvidence(tx, {
      runId: run.id,
      assignmentId,
      conversationId,
    }))
  )
    await assertAddressedStopBindingsQuiescent(tx, run);
  const [preparation] = await tx
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.kind, "workspace.prepare"),
        eq(executionCommands.runId, run.id),
        eq(executionCommands.executionAssignmentId, assignment.id),
        eq(executionCommands.executionHostId, assignment.executionHostId),
        eq(executionCommands.targetSessionId, workspace.id),
        eq(executionCommands.state, "succeeded"),
      ),
    );
  const prepared = preparation?.result?.workspace;

  if (
    !preparation ||
    !isDeepStrictEqual(
      preparation.payload,
      conversationWorkspacePayload(run.id),
    ) ||
    preparation.payload.inputDigest !== workspace.workspaceInputDigest ||
    !prepared ||
    typeof prepared !== "object" ||
    !("mode" in prepared) ||
    prepared.mode !== "emptyDirectory" ||
    !("generation" in prepared) ||
    prepared.generation !== workspace.workspaceGeneration ||
    !("handle" in prepared) ||
    prepared.handle !== workspace.executionWorkspaceId
  )
    return unverifiedConversationDisposal();
}

/** A removed row alone is insufficient after a crash between recordDrop and turn release. */
async function verifyConversationReceipts(
  tx: ExecutionDb,
  workspace: Workspace,
  attemptId?: string,
): Promise<void> {
  const rows = await tx
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, workspace.runId),
        inArray(executionCommands.kind, [
          "workspace.preserve",
          "workspace.release",
        ]),
      ),
    );
  const preserve = rows.find((row) => row.kind === "workspace.preserve");
  const release = rows.find((row) => row.kind === "workspace.release");

  if (
    rows.length !== 2 ||
    !preserve ||
    !release ||
    rows.some(
      (row) =>
        row.state !== "succeeded" ||
        row.executionAssignmentId !== workspace.preparationAssignmentId ||
        row.executionHostId !== workspace.executionHostId ||
        row.targetSessionId !== workspace.executionWorkspaceId,
    ) ||
    release.assignmentEpoch !== preserve.assignmentEpoch
  )
    return unverifiedConversationDisposal();
  const archive = WorkspacePreservationSchema.safeParse(
    dispositionResult(preserve),
  );
  const removed = WorkspaceRemovalSchema.safeParse(dispositionResult(release));

  if (
    !archive.success ||
    !removed.success ||
    archive.data.disposition !== "empty_verified" ||
    (attemptId && archive.data.claimId !== attemptId) ||
    archive.data.dispositionId !== preserve.id ||
    archive.data.generation !== workspace.workspaceGeneration ||
    archive.data.handle !== workspace.executionWorkspaceId ||
    archive.data.fence !== workspace.retainedFence ||
    archive.data.quiescenceId !== archive.data.claimId
  )
    return unverifiedConversationDisposal();
  const {
    claimId,
    generation,
    disposition,
    quiescenceId,
    fence,
    proof,
    dispositionId,
    handle,
  } = archive.data;
  const custody = { claimId, generation, disposition, quiescenceId, fence };
  const removal = { ...custody, proof, dispositionId };

  if (
    !isDeepStrictEqual(preserve.payload, custody) ||
    !isDeepStrictEqual(release.payload, removal) ||
    !isDeepStrictEqual(removed.data, {
      ...removal,
      handle,
      removed: true,
      gitRegistration: "never_registered",
    })
  )
    return unverifiedConversationDisposal();
}

function requiresDisposalCascade(
  run: DisposalClaim["run"],
  owner: AddressedDisposalOwner,
): boolean {
  return (
    run.runKind === "flow" &&
    (owner.kind === "drop" || owner.kind === "discard")
  );
}

async function findPreservation(
  tx: ExecutionDb,
  target: DisposalClaim["target"],
  attemptId: string | null,
): Promise<ExecutionCommand | undefined> {
  if (!attemptId) return undefined;
  const rows = await tx
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, target.runId),
        eq(executionCommands.executionHostId, target.hostId),
        eq(executionCommands.targetSessionId, target.targetSessionId),
        eq(executionCommands.kind, "workspace.preserve"),
      ),
    );

  return rows.find((row) => row.payload.claimId === attemptId);
}

async function insertPreservation(
  tx: ExecutionDb,
  claim: DisposalClaim,
  disposition: WorkspaceDisposition,
): Promise<ExecutionCommand> {
  const { target, attemptId, generation } = claim;

  return insertCommand(tx, {
    ...target,
    kind: "workspace.preserve",
    maxAttempts: 3,
    driverless: true,
    payload: {
      generation,
      claimId: attemptId,
      fence: await nextRetainedWorkspaceFence(
        tx,
        target.hostId,
        target.targetSessionId,
      ),
      disposition,
      quiescenceId: attemptId,
    },
  });
}

async function reserveAddressedDisposalInTx(
  client: ExecutionDb,
  candidate: Workspace,
  owner: AddressedDisposalOwner,
): Promise<
  | { completed: AddressedDisposalReceipt }
  | ReservedAddressedDisposal
  | PendingCascade
> {
  const runId = candidate.runId;

  return client.transaction(async (tx) => {
    const [workspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, candidate.id))
      .for("update");

    if (!workspace)
      throw new MaisterError("CONFLICT", "The addressed workspace disappeared");
    const run = await lockAddressedDisposalRun(tx, workspace, owner);

    if (
      workspace.ownershipKind !== "host_owned" ||
      run.projectId !== candidate.projectId ||
      !workspace.executionHostId ||
      !workspace.executionWorkspaceId ||
      !workspace.workspaceGeneration
    )
      throw new MaisterError(
        "CONFLICT",
        "The addressed workspace changed before archival",
      );
    if (workspace.removedAt) {
      if (owner.conversationId) {
        await assertConversationRetirement(tx, workspace, run);
        await verifyConversationReceipts(tx, workspace);
        if (
          workspace.preservationOutcome !== "not_needed" ||
          workspace.archivedCommit ||
          workspace.archivedBranch
        )
          unverifiedConversationDisposal();
      }
      if (
        workspace.removalKind === owner.kind &&
        ((workspace.preservationOutcome === "snapshot_created" &&
          workspace.archivedCommit) ||
          (workspace.preservationOutcome === "not_needed" &&
            workspace.archivedCommit === null) ||
          workspace.preservationOutcome === "diagnostic_archived")
      )
        return {
          completed: {
            runStatus: run.status,
            idempotent: true,
            preservationOutcome: workspace.preservationOutcome,
          },
        } as const;
      throw new MaisterError(
        "CONFLICT",
        "The workspace was removed by a different operation",
      );
    }
    const {
      executionHostId: hostId,
      executionWorkspaceId: handle,
      workspaceGeneration: generation,
    } = workspace;
    const assignment = run.executionAssignmentId
      ? await getAssignmentById(tx, run.executionAssignmentId)
      : null;

    if (
      !assignment ||
      assignment.state !== "released" ||
      assignment.executionHostId !== hostId ||
      assignment.executionWorkspaceId !== handle
    )
      throw new MaisterError(
        "CONFLICT",
        "The workspace's original execution has not retired",
      );
    const [capture] = await tx
      .select({ id: retainedWorkspaceCaptures.commandId })
      .from(retainedWorkspaceCaptures)
      .where(
        and(
          eq(retainedWorkspaceCaptures.executionHostId, hostId),
          eq(retainedWorkspaceCaptures.workspaceHandle, handle),
          isNull(retainedWorkspaceCaptures.settledAt),
        ),
      )
      .limit(1);

    if (capture)
      throw new MaisterError(
        "CONFLICT",
        "Workspace capture is awaiting settlement",
        {
          details: { reason: "retained_workspace_capture_pending" },
        },
      );
    const target = {
      runId,
      hostId,
      targetSessionId: handle,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
    };
    const resumed = await findPreservation(
      tx,
      target,
      workspace.lifecycleOperationAttemptId,
    );

    if (
      owner.conversationId &&
      resumed &&
      (resumed.state === "failed" ||
        resumed.state === "fenced" ||
        resumed.payload.disposition !== "empty_verified" ||
        resumed.payload.quiescenceId !==
          workspace.lifecycleOperationAttemptId ||
        resumed.payload.fence !== workspace.retainedFence)
    )
      unverifiedConversationDisposal();
    const claim = await claimLifecycleOperation({
      database: tx,
      runId,
      workspaceId: workspace.id,
      operation: owner.kind,
      ...(owner.conversationId
        ? {
            conversationId: owner.conversationId,
            onAdmission: (client: ExecutionDb) =>
              assertConversationRetirement(client, workspace, run),
          }
        : {}),
      expectedRunStatus: run.status,
      ...(owner.kind === "retention_gc"
        ? {}
        : { actorUserId: owner.actorUserId }),
      ...(resumed &&
      resumed.state !== "failed" &&
      workspace.lifecycleOperationAttemptId
        ? {
            replay: {
              attemptId: workspace.lifecycleOperationAttemptId,
              assertOwner: async () => {
                if (workspace.lifecycleOperationName !== owner.kind)
                  throw new MaisterError(
                    "CONFLICT",
                    "The pending workspace preservation belongs to another operation",
                    { details: { reason: "busy" } },
                  );
                if (
                  resumed.executionAssignmentId !== assignment.id ||
                  resumed.payload.generation !== generation
                )
                  throw new MaisterError(
                    "CONFLICT",
                    "The retained archive belongs to another workspace generation",
                  );
              },
            },
          }
        : {}),
    });
    const reserved = { target, run, generation, attemptId: claim.attemptId };

    if (resumed && resumed.payload.claimId === claim.attemptId) {
      return { ...reserved, preserve: resumed };
    }
    const [preparation] = await tx
      .select({ payload: executionCommands.payload })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.kind, "workspace.prepare"),
          eq(executionCommands.runId, runId),
          eq(executionCommands.targetSessionId, workspace.id),
          eq(
            executionCommands.executionAssignmentId,
            workspace.preparationAssignmentId ?? "",
          ),
          eq(executionCommands.executionHostId, hostId),
          eq(executionCommands.state, "succeeded"),
        ),
      );
    const mode = preparation?.payload.mode;

    if (
      mode !== "ownWorktree" &&
      mode !== "readOnlyCheckout" &&
      mode !== "emptyDirectory"
    )
      throw new MaisterError(
        "CONFLICT",
        "The original workspace allocation cannot be verified",
      );
    const disposition: WorkspaceDisposition =
      mode === "ownWorktree"
        ? "archive"
        : mode === "readOnlyCheckout"
          ? "clean_verified"
          : "empty_verified";

    // Even a never-attempted command is dispatchable by recovery after commit.
    if (requiresDisposalCascade(run, owner))
      return { ...reserved, disposition };

    return {
      ...reserved,
      preserve: await insertPreservation(tx, reserved, disposition),
    };
  });
}

async function renewDisposalClaim(
  tx: ExecutionDb,
  candidate: Workspace,
  owner: AddressedDisposalOwner,
  claim: DisposalClaim,
): Promise<Workspace> {
  const [workspace] = await tx
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, candidate.id))
    .for("update");

  if (!workspace)
    throw new MaisterError("CONFLICT", "The addressed workspace disappeared");
  const run = await lockAddressedDisposalRun(tx, workspace, owner);

  if (
    run.id !== claim.run.id ||
    run.status !== claim.run.status ||
    run.projectId !== claim.run.projectId ||
    run.executionAssignmentId !== claim.target.assignmentId ||
    workspace.removedAt ||
    workspace.executionHostId !== claim.target.hostId ||
    workspace.executionWorkspaceId !== claim.target.targetSessionId ||
    workspace.workspaceGeneration !== claim.generation ||
    workspace.lifecycleOperationName !== owner.kind ||
    workspace.lifecycleOperationAttemptId !== claim.attemptId
  )
    throw new MaisterError("CONFLICT", "The addressed disposal claim changed");
  if (owner.conversationId)
    await assertConversationRetirement(tx, workspace, run);
  await renewLifecycleOperationLease({
    database: tx,
    workspaceId: candidate.id,
    attemptId: claim.attemptId,
  });

  return workspace;
}

async function failUnissuedDisposal(
  client: ExecutionDb,
  workspaceId: string,
  pending: PendingCascade,
): Promise<void> {
  await client.transaction(async (tx) => {
    const [owned] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, workspaceId),
          eq(workspaces.lifecycleOperationAttemptId, pending.attemptId),
          eq(workspaces.lifecycleOperationState, "claiming"),
        ),
      )
      .for("update");

    // A lost commit acknowledgement leaves a durable command for recovery.
    if (
      !owned ||
      (await findPreservation(tx, pending.target, pending.attemptId))
    )
      return;
    await finalizeLifecycleOperation({
      database: tx,
      workspaceId,
      attemptId: pending.attemptId,
      state: "failed",
    });
  });
}

async function preserveAfterCascade(
  client: ExecutionDb,
  candidate: Workspace,
  owner: AddressedDisposalOwner,
  pending: PendingCascade | ReservedAddressedDisposal,
): Promise<ReservedAddressedDisposal> {
  if ("preserve" in pending && !requiresDisposalCascade(pending.run, owner))
    return pending;

  const lockCascadeOwner = async (tx: ExecutionDb): Promise<void> => {
    await renewDisposalClaim(tx, candidate, owner, pending);
    if (
      owner.kind !== "retention_gc" &&
      owner.actorUserId &&
      pending.run.projectId &&
      !(await lockProjectRecoveryGrant(
        tx,
        pending.run.projectId,
        owner.actorUserId,
      ))
    )
      throw new MaisterError(
        "UNAUTHORIZED",
        "The project recovery grant changed during child retirement",
      );
  };

  try {
    // Earlier versions could enqueue a preserve before child retirement.
    // Replays must still fence the cascade and recheck before delivery.
    await cascadeOrchestratorIfNeeded(pending.run, {
      db: client,
      lockCascadeOwner,
    });

    return await client.transaction(async (tx) => {
      await lockCascadeOwner(tx);
      if ("preserve" in pending) return pending;

      return {
        ...pending,
        preserve: await insertPreservation(tx, pending, pending.disposition),
      };
    });
  } catch (error) {
    log.warn(
      {
        workspaceId: candidate.id,
        attemptId: pending.attemptId,
        replay: "preserve" in pending,
        errorCode: error instanceof MaisterError ? error.code : "unknown",
      },
      "[FIX] addressed disposal stopped during child retirement",
    );
    if ("preserve" in pending) throw error;
    await failUnissuedDisposal(client, candidate.id, pending).catch(
      (cause: unknown) => {
        log.warn(
          {
            workspaceId: candidate.id,
            attemptId: pending.attemptId,
            errorCode: cause instanceof MaisterError ? cause.code : "unknown",
          },
          "[FIX] could not reconcile unissued addressed disposal",
        );
      },
    );
    throw error;
  }
}

async function settlePreservationAndInsertRelease(
  client: ExecutionDb,
  candidate: Workspace,
  owner: AddressedDisposalOwner,
  reserved: ReservedAddressedDisposal,
) {
  const runId = candidate.runId;
  const preservation = await settleRetainedWorkspaceCommand(
    client,
    reserved.preserve,
  );

  if (preservation.state === "failed") {
    await finalizeLifecycleOperation({
      database: client,
      workspaceId: candidate.id,
      attemptId: reserved.attemptId,
      state: "failed",
    });
    throw new MaisterError(
      "CONFLICT",
      "The supervisor could not preserve the addressed workspace",
    );
  }
  const archive = WorkspacePreservationSchema.safeParse(
    dispositionResult(preservation),
  );

  if (
    !archive.success ||
    archive.data.dispositionId !== preservation.id ||
    archive.data.handle !== reserved.target.targetSessionId ||
    archive.data.claimId !== reserved.attemptId ||
    archive.data.disposition !== preservation.payload.disposition ||
    archive.data.fence !== preservation.payload.fence ||
    archive.data.quiescenceId !== preservation.payload.quiescenceId ||
    (archive.data.disposition === "clean_verified" &&
      archive.data.baseline !== candidate.baseCommit) ||
    archive.data.generation !== reserved.generation
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The addressed preservation receipt is inconsistent",
    );
  const release = await client.transaction(async (tx) => {
    const workspace = await renewDisposalClaim(tx, candidate, owner, reserved);

    if (
      owner.conversationId &&
      (archive.data.disposition !== "empty_verified" ||
        archive.data.quiescenceId !== reserved.attemptId ||
        archive.data.fence !== workspace.retainedFence)
    )
      unverifiedConversationDisposal();
    const actions = await tx
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.release"),
        ),
      );
    const retained = actions.find(
      (action) =>
        action.payload.dispositionId === preservation.id &&
        action.state !== "failed",
    );

    if (
      owner.conversationId &&
      actions.length &&
      (actions.length !== 1 ||
        !retained ||
        retained.state === "fenced" ||
        retained.executionAssignmentId !== reserved.target.assignmentId ||
        retained.executionHostId !== reserved.target.hostId ||
        retained.assignmentEpoch !== reserved.target.assignmentEpoch ||
        retained.targetSessionId !== reserved.target.targetSessionId ||
        retained.payload.claimId !== reserved.attemptId ||
        retained.payload.disposition !== "empty_verified" ||
        retained.payload.quiescenceId !== reserved.attemptId ||
        retained.payload.generation !== reserved.generation ||
        retained.payload.proof !== archive.data.proof ||
        retained.payload.fence !== archive.data.fence)
    )
      unverifiedConversationDisposal();
    if (retained) return retained;

    return insertCommand(tx, {
      ...reserved.target,
      kind: "workspace.release",
      maxAttempts: 3,
      driverless: true,
      payload: {
        generation: reserved.generation,
        claimId: reserved.attemptId,
        fence: preservation.payload.fence,
        dispositionId: preservation.id,
        disposition: archive.data.disposition,
        proof: archive.data.proof,
        quiescenceId: preservation.payload.quiescenceId,
      },
    });
  });

  return { preservation, archive: archive.data, release };
}

async function settleReleaseAndRecordDrop(
  client: ExecutionDb,
  candidate: Workspace,
  owner: AddressedDisposalOwner,
  reserved: ReservedAddressedDisposal,
  settled: Awaited<ReturnType<typeof settlePreservationAndInsertRelease>>,
): Promise<AddressedDisposalReceipt> {
  const runId = candidate.runId;
  const { preservation, archive, release } = settled;
  const released = await settleRetainedWorkspaceCommand(client, release);

  if (released.state !== "succeeded")
    throw new MaisterError(
      "CONFLICT",
      "The supervisor kept the worktree because its archive no longer proves safe removal",
      {
        details: { reason: "retained_disposition_required" },
      },
    );
  const parsedRemoval = WorkspaceRemovalSchema.safeParse(
    dispositionResult(released),
  );

  if (!parsedRemoval.success)
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Workspace removal receipt is malformed",
    );
  const removal = parsedRemoval.data;

  if (
    removal.handle !== archive.handle ||
    removal.generation !== archive.generation ||
    removal.dispositionId !== preservation.id ||
    removal.proof !== archive.proof ||
    removal.disposition !== archive.disposition ||
    removal.fence !== archive.fence ||
    removal.claimId !== archive.claimId ||
    removal.quiescenceId !== archive.quiescenceId
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Workspace removal does not match the preservation receipt",
    );
  const preservationOutcome =
    archive.disposition === "archive"
      ? "snapshot_created"
      : archive.disposition === "diagnostic_archive"
        ? "diagnostic_archived"
        : "not_needed";
  const now = owner.kind === "retention_gc" ? owner.now : new Date();
  const nextRunStatus =
    (owner.kind === "drop" || owner.kind === "discard") &&
    reserved.run.status !== "Done"
      ? "Abandoned"
      : null;

  const drop: RecordDropInput = {
    database: client,
    runId,
    runKind: reserved.run.runKind,
    workspaceId: candidate.id,
    removedAt: now,
    expectedRunStatus: reserved.run.status,
    nextRunStatus,
    archivedAt: now,
    archivedBranch: archive.disposition === "archive" ? archive.retainedRef : null,
    archivedCommit:
      archive.disposition === "archive"
        ? archive.retainedCommit
        : archive.disposition === "diagnostic_archive"
          ? (archive.retainedCommit ?? null)
          : null,
    preservationOutcome,
    removalKind: owner.kind,
    attemptId: reserved.attemptId,
  };

  if (owner.conversationId) {
    await client.transaction(async (tx) => {
      const workspace = await renewDisposalClaim(
        tx,
        candidate,
        owner,
        reserved,
      );

      await recordDrop({
        ...drop,
        database: tx,
        conversationId: owner.conversationId,
        onRemoved: (connection) =>
          verifyConversationReceipts(connection, workspace, reserved.attemptId),
      });
    });
  } else {
    await renewLifecycleOperationLease({
      database: client,
      workspaceId: candidate.id,
      attemptId: reserved.attemptId,
    });
    await recordDrop(drop);
  }

  log.info(
    {
      ...(owner.conversationId
        ? { purpose: "project_agent_conversation" }
        : { runId }),
      disposition: removal.disposition,
      gitRegistration: removal.gitRegistration,
      preservationOutcome,
    },
    "verified workspace disposal",
  );

  return {
    runStatus: nextRunStatus ?? reserved.run.status,
    idempotent: false,
    preservationOutcome,
  };
}

export async function disposeAddressedWorkbench(
  client: ExecutionDb,
  candidate: Workspace,
  owner: AddressedDisposalOwner,
): Promise<AddressedDisposalReceipt> {
  const claim = await reserveAddressedDisposalInTx(client, candidate, owner);

  if ("completed" in claim) return claim.completed;
  const reserved = await preserveAfterCascade(client, candidate, owner, claim);
  const settled = await settlePreservationAndInsertRelease(
    client,
    candidate,
    owner,
    reserved,
  );

  return settleReleaseAndRecordDrop(
    client,
    candidate,
    owner,
    reserved,
    settled,
  );
}

export async function removeAddressedWorkbench(
  client: ExecutionDb,
  workspace: Workspace,
  operation: DropWorkbenchResult["operation"],
  actorUserId: string | null,
): Promise<DropWorkbenchResult> {
  const owner = {
    kind: operation,
    actorUserId,
  } satisfies AddressedDisposalOwner;

  const receipt = await disposeAddressedWorkbench(client, workspace, owner);

  return {
    ok: true,
    runId: workspace.runId,
    operation,
    ...receipt,
    workspaceRemoved: true,
    archivedBranch: null,
  };
}
