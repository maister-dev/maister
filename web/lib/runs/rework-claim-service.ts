import "server-only";

import type { ExecutionHosts } from "@/lib/execution-host";
import type {
  ArtifactInstanceInsert,
  NodeAttemptType,
} from "@/lib/db/schema";
import type { ReworkClaimOriginStatus } from "@/lib/flows/graph/attempt-decisions";
import type { CompiledNode } from "@/lib/flows/graph/compile";
import type { TakeoverReturnEvidence } from "@/lib/runs/takeover-context";
import type { CaptureReworkProducesResult } from "@/lib/runs/rework-claim-produces";
import type {
  ReworkIngestSourceKind,
  ReworkIngestSourceRequest,
} from "@/lib/runs/rework-claim-ingest";
import type { TaskLaunchRecoveryAuthority } from "@/lib/tasks/launch-continuation";

import { retainedArtifactTextType } from "../../../runtime/workspace-change-preview";
import { and, asc, eq, isNull } from "drizzle-orm";
import pino from "pino";

import {
  claimAssignment,
  completeAssignment,
  createAssignment,
  ensureUserActor,
  findActiveAssignmentForRun,
} from "@/lib/assignments/service";
import * as schemaModule from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import { createExecutionHosts, localHost } from "@/lib/execution-host";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import {
  getCurrentRequiredForGitArtifacts,
  recordArtifact,
  recordCurrentArtifact,
  supersedePrior,
} from "@/lib/flows/graph/artifact-store";
import {
  isReworkClaimDecision,
  REVIEW_REWORK_CLAIM_DECISION,
  reworkClaimDecisionForStatus,
  reworkClaimOriginStatus,
} from "@/lib/flows/graph/attempt-decisions";
import { compileManifest, resolveTransition } from "@/lib/flows/graph/compile";
import { assertEvidenceReady } from "@/lib/flows/graph/evidence-readiness";
import {
  appendHumanReworkGatesAttempt,
  claimTakeover,
  endActiveTakeover,
  getActiveTakeover,
  getNodeAttemptsForRun,
  markDownstreamStale,
  recordTakeoverReturn,
} from "@/lib/flows/graph/ledger";
import { runDirPath } from "@/lib/flows/graph/mutation-check";
import { type loadRepositoryRun } from "@/lib/flows/graph/runner-core";
import { downstreamOf } from "@/lib/flows/graph/runner-graph";
import { runFlow } from "@/lib/flows/runner";
import {
  gcAgeDays,
  runtimeRoot as configuredRuntimeRoot,
} from "@/lib/instance-config";
import { projectRunEvents } from "@/lib/projector/artifact-projector";
import { deliverRunIfAutoReady } from "@/lib/runs/auto-delivery";
import { captureClaimHead } from "@/lib/runs/claim-head";
import { CRASH_RECOVER_BUDGET_RESET } from "@/lib/runs/crash-recover";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { workbenchClaimHoldsTree } from "@/lib/runs/lifecycle-claim";
import { resolveReentryNode } from "@/lib/runs/reentry";
import {
  assertReworkClaimEligible,
  evaluateCompleteNodePreflight,
  isFailedClaimAnchorNodeType,
  resolveFailedOrCrashedClaimAnchor,
  resolveFailedReturnMode,
  type FailedReworkReturnMode,
} from "@/lib/runs/rework-claim";
import { ingestForReworkReturn } from "@/lib/runs/rework-claim-ingest";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import {
  captureAddressedReworkOutputs,
  captureReworkProducedFiles,
} from "@/lib/runs/rework-claim-produces";
import {
  markReturnedToRunning,
  markReviewFromReworkClaim,
  markReviewFromReworkCompleteNode,
  markReworkClaim,
  markStatusFromReworkClaim,
} from "@/lib/runs/state-transitions";
import { readAddressedWorkspaceStatus } from "@/lib/execution-host/workspace-preparation";
import {
  lockHandoffWorkspace,
  readLocalTakeoverReturn,
  readAddressedTakeoverReturn,
} from "@/lib/runs/takeover-context";
import { countLiveRuns } from "@/lib/scheduler/capacity";
import { promoteNextPending } from "@/lib/scheduler";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { prepareTaskLaunchRecovery } from "@/lib/tasks/launch-continuation";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { nodeAttempts, projects, runs, specialistRunLinks, workspaces } =
  schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants — Db handle.
type Db = any;
type LoadedProjectFlowRun = Awaited<ReturnType<typeof loadRepositoryRun>>;
type PlacementHost = Awaited<ReturnType<typeof localHost>>;

const log = pino({
  name: "rework-claim-service",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ReworkClaimUser = Readonly<{
  id: string;
  name?: string | null;
  email?: string | null;
}>;

export type ClaimRunForReworkResult = Readonly<{
  worktreePath: string | null;
  executionHostId?: string;
  workspaceHandle?: string;
  workspaceGeneration?: number;
  branch: string;
  ownerUserId: string;
  originStatus: ReworkClaimOriginStatus;
  anchorNodeId: string;
  anchorNodeType: string;
  reentryNodeId: string | null;
  reentrySource: "manifest" | "takeover_transition" | null;
}>;

export type ReleaseRunReworkClaimResult = Readonly<{
  ok: true;
  runStatus: ReworkClaimOriginStatus;
}>;

export type ReworkReturnMode = "reentry" | FailedReworkReturnMode;

export type ReturnRunFromReworkClaimInput = Readonly<{
  remote?: string | null;
  mode?: FailedReworkReturnMode;
  source?: ReworkIngestSourceRequest | null;
  summary?: string | null;
  allowEmptyCommits?: boolean;
}>;

export type ReturnRunFromReworkClaimResult = Readonly<{
  ok: true;
  runStatus: "Running" | "Review";
  returnedCommitCount: number;
  fastForwarded: boolean;
  originStatus: ReworkClaimOriginStatus;
  returnMode: ReworkReturnMode;
  source: ReworkIngestSourceKind;
  reentryNodeId: string | null;
}>;

async function isSpecialistLinkedRun(db: Db, runId: string): Promise<boolean> {
  const rows = await db
    .select({ runId: specialistRunLinks.runId })
    .from(specialistRunLinks)
    .where(eq(specialistRunLinks.runId, runId))
    .limit(1);

  return rows.length > 0;
}

async function loadProjectArchivedAt(
  db: Db,
  projectId: string,
): Promise<Date | null> {
  const rows = await db
    .select({ archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  return rows[0]?.archivedAt ?? null;
}

export async function assertReworkRouteRunAndWorkspace(
  db: Db,
  runId: string,
  operation: "claim" | "return",
): Promise<{ status: string } | null> {
  const [runRow] = await db
    .select({
      id: runs.id,
      status: runs.status,
      runKind: runs.runKind,
      companyId: runs.companyId,
      agentKind: runs.agentKind,
      parentRunId: runs.parentRunId,
      workspaceMode: runs.workspaceMode,
      projectId: runs.projectId,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  if (!runRow) return null;

  const [wsRow] = await db
    .select({
      removedAt: workspaces.removedAt,
      archivedAt: workspaces.archivedAt,
      worktreePath: workspaces.worktreePath,
      ownershipKind: workspaces.ownershipKind,
      workspaceHandle: workspaces.executionWorkspaceId,
      workspaceGeneration: workspaces.workspaceGeneration,
      gitRecoveryClaim: workspaces.gitRecoveryClaim,
      lifecycleOperationState: workspaces.lifecycleOperationState,
      lifecycleOperationLeaseExpiresAt:
        workspaces.lifecycleOperationLeaseExpiresAt,
      promotionState: workspaces.promotionState,
      promotionClaimedAt: workspaces.promotionClaimedAt,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .limit(1);

  if (operation === "claim") {
    const [launched, specialist, projectArchivedAt] = await Promise.all([
      isLaunchedLineageRun(db, runId),
      isSpecialistLinkedRun(db, runId),
      loadProjectArchivedAt(db, runRow.projectId),
    ]);

    assertReworkClaimEligible(
      {
        status: runRow.status,
        runKind: runRow.runKind,
        companyId: runRow.companyId ?? null,
        agentKind: runRow.agentKind ?? null,
        parentRunId: runRow.parentRunId ?? null,
        workspaceMode: runRow.workspaceMode ?? null,
        isLaunchedLineage: launched,
        isSpecialistLinked: specialist,
        projectArchivedAt,
      },
      wsRow
        ? {
            removedAt: wsRow.removedAt,
            archivedAt: wsRow.archivedAt ?? null,
            worktreePath: wsRow.worktreePath,
            ownershipKind: wsRow.ownershipKind ?? null,
            workspaceHandle: wsRow.workspaceHandle,
            workspaceGeneration: wsRow.workspaceGeneration,
            claimBusy: workbenchClaimHoldsTree(wsRow),
          }
        : null,
    );
  } else {
    if (runRow.status !== "HumanWorking") {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} is not HumanWorking (got ${runRow.status}); nothing to return`,
      );
    }
    if (!wsRow || wsRow.removedAt !== null) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} workspace is missing or removed`,
        { details: { reason: "workspace_removed" } },
      );
    }
    if (
      wsRow.ownershipKind != null &&
      wsRow.ownershipKind !== "legacy_path" &&
      !(
        wsRow.ownershipKind === "host_owned" &&
        wsRow.workspaceHandle &&
        wsRow.workspaceGeneration
      )
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "a host-owned workspace cannot be returned through local rework claim",
        { details: { reason: "workspace_host_owned" } },
      );
    }
  }

  return { status: runRow.status };
}

export async function claimRunForRework(args: {
  db: Db;
  runId: string;
  loaded: LoadedProjectFlowRun;
  user: ReworkClaimUser;
  cap: number;
  recoveryAuthority?: TaskLaunchRecoveryAuthority;
  executionHosts?: ExecutionHosts;
}): Promise<ClaimRunForReworkResult> {
  const { db, runId, loaded, user, cap } = args;
  const run = loaded.run;

  const [isLaunchedLineage, isSpecialistLinked, projectArchivedAt] =
    await Promise.all([
      isLaunchedLineageRun(db, runId),
      isSpecialistLinkedRun(db, runId),
      loadProjectArchivedAt(db, run.projectId),
    ]);

  const preClaimBusy = workbenchClaimHoldsTree(loaded.workspace);

  log.debug(
    {
      runId,
      status: run.status,
      runKind: run.runKind,
      companyId: run.companyId ?? null,
      agentKind: run.agentKind ?? null,
      parentRunId: run.parentRunId ?? null,
      workspaceMode: run.workspaceMode ?? null,
      isLaunchedLineage,
      isSpecialistLinked,
      projectArchivedAt,
      workspaceRemovedAt: loaded.workspace.removedAt,
      workspaceArchivedAt: loaded.workspace.archivedAt ?? null,
      workspaceOwnershipKind: loaded.workspace.ownershipKind ?? null,
      preClaimBusy,
    },
    "[rework-claim.claim] eligibility inputs",
  );

  assertReworkClaimEligible(
    {
      status: run.status,
      runKind: run.runKind,
      companyId: run.companyId ?? null,
      agentKind: run.agentKind ?? null,
      parentRunId: run.parentRunId ?? null,
      workspaceMode: run.workspaceMode ?? null,
      isLaunchedLineage,
      isSpecialistLinked,
      projectArchivedAt,
    },
    {
      removedAt: loaded.workspace.removedAt,
      archivedAt: loaded.workspace.archivedAt ?? null,
      worktreePath: loaded.workspace.worktreePath,
      ownershipKind: loaded.workspace.ownershipKind ?? null,
      workspaceHandle: loaded.workspace.executionWorkspaceId,
      workspaceGeneration: loaded.workspace.workspaceGeneration,
      claimBusy: preClaimBusy,
    },
  );

  const originStatus = run.status as ReworkClaimOriginStatus;

  // REQ-FC3: Crashed claims must verify execution-host quiescence pre-tx.
  if (originStatus === "Crashed") {
    const hosts = args.executionHosts ?? createExecutionHosts({ db });
    let inventory;

    try {
      await resolveRunPlacementHost(db, runId, { transport: hosts.transport });
      inventory = await hosts.inventoryForRun(runId);
    } catch (err) {
      log.warn(
        { runId, err: err instanceof Error ? err.message : String(err) },
        "[FIX:ADR-228] execution host unavailable during crashed quiescence check",
      );
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        `execution host unavailable while checking quiescence for run ${runId} — retry once the execution host is reachable`,
        { cause: err instanceof Error ? err : undefined },
      );
    }

    const liveSessions = inventory.filter((record) => record.status === "live");

    log.debug(
      {
        runId,
        inventoryCount: inventory.length,
        liveSessionCount: liveSessions.length,
      },
      "[rework-claim.claim] crashed quiescence check",
    );

    if (liveSessions.length > 0) {
      throw new MaisterError(
        "CONFLICT",
        `run ${runId} still has a live supervisor session — wait for it to settle or stop it before claiming`,
        { details: { reason: "execution_host_not_quiescent" } },
      );
    }
  }

  const graph = compileManifest(loaded.manifest);
  const ledger = await getNodeAttemptsForRun(runId, db);

  let preAnchorNodeId: string;
  let preAnchorNodeType: string;
  let reentryNodeId: string | null = null;
  let reentrySource: "manifest" | "takeover_transition" | null = null;

  if (originStatus === "Review") {
    const reentry = resolveReentryNode(graph, ledger);

    if (!reentry.ok) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has no re-entry node: this flow declares no \`reentry\` and no executed human node offers a takeover transition — launch a new run from this branch instead`,
      );
    }

    const lastExecuted = ledger.length > 0 ? ledger[ledger.length - 1] : null;

    if (!lastExecuted) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has no executed node to anchor a rework claim on`,
      );
    }

    const anchorNode = graph.nodes.get(lastExecuted.nodeId);

    preAnchorNodeId = lastExecuted.nodeId;
    preAnchorNodeType = anchorNode?.nodeType ?? lastExecuted.nodeType;
    reentryNodeId = reentry.nodeId;
    reentrySource = reentry.source;
  } else {
    const resolved = resolveFailedOrCrashedClaimAnchor(graph, ledger);

    preAnchorNodeId = resolved.attempt.nodeId;
    preAnchorNodeType = resolved.nodeType;

    log.debug(
      {
        runId,
        originStatus,
        anchorAttemptId: resolved.attempt.id,
        anchorNodeId: preAnchorNodeId,
        anchorNodeType: preAnchorNodeType,
      },
      "[rework-claim.claim] failed/crashed anchor resolved",
    );
  }

  // Dirty worktrees are explicitly allowed at Claim time; capture current HEAD.
  const worktreePath = loaded.workspace.worktreePath;

  const addressed = loaded.workspace.ownershipKind === "host_owned";
  if (!addressed && !worktreePath) {
    throw new MaisterError(
      "PRECONDITION",
      `run ${runId} has no local worktree path to claim`,
    );
  }
  const claimHeadSha = addressed
    ? (await readAddressedWorkspaceStatus(db, loaded.workspace)).workspace
        .observedCommit
    : await captureClaimHead({
        worktreePath: worktreePath!,
        branch: loaded.workspace.branch,
        runId,
      });
  if (addressed && !claimHeadSha)
    throw new MaisterError(
      "PRECONDITION",
      "Rework requires a verified checkout HEAD",
    );

  log.debug(
    { runId, originStatus, claimHeadSha },
    "[rework-claim.claim] captured claim_head_sha",
  );

  const claimed = await db.transaction(async (tx: Db) => {
    // Canonical lock order: scheduler lock -> projects -> task launch reservation ->
    // workspaces (ORDER BY id) FOR UPDATE -> runs FOR UPDATE
    // (matches claimLifecycleOperation and sync-target to prevent AB-BA deadlocks).
    await takeSchedulerLock(tx);

    let reservation: Awaited<ReturnType<typeof prepareTaskLaunchRecovery>> =
      null;

    if (originStatus === "Failed" || originStatus === "Crashed") {
      reservation = await prepareTaskLaunchRecovery(
        tx,
        runId,
        args.recoveryAuthority,
        originStatus,
      );

      log.debug(
        {
          runId,
          originStatus,
          reservationKind: reservation?.kind ?? null,
        },
        "[rework-claim.claim] prepareTaskLaunchRecovery disposition",
      );

      if (reservation?.kind === "conflict") {
        throw new MaisterError(
          "CONFLICT",
          `a newer task launch reservation owns the task for run ${runId}`,
          { details: { reason: "launch_recovery_conflict" } },
        );
      }
      if (reservation?.kind === "unresumable") {
        throw new MaisterError(
          "PRECONDITION",
          `task launch intent for run ${runId} is not resumable`,
          { details: { reason: "launch_recovery_unresumable" } },
        );
      }
    }

    const liveCount = await countLiveRuns(tx, "flow");

    log.debug({ runId, liveCount, cap }, "[rework-claim.claim] cap recheck");

    if (liveCount >= cap) {
      throw new MaisterError(
        "CONFLICT",
        `concurrency cap full (${liveCount}/${cap}) — free a slot or stop another run`,
      );
    }

    const [freshWorkspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId))
      .orderBy(asc(workspaces.id))
      .for("update");

    const [freshRun] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    if (!freshRun) {
      throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
    }

    if (freshRun.status !== originStatus) {
      throw new MaisterError(
        "CONFLICT",
        `concurrent rework claim or status change won the CAS for run ${runId} (expected ${originStatus}, got ${freshRun.status})`,
      );
    }

    if (
      originStatus === "Crashed" &&
      freshRun.executionAssignmentId !== loaded.run.executionAssignmentId
    ) {
      log.warn(
        {
          runId,
          observedAssignmentId: loaded.run.executionAssignmentId,
          freshAssignmentId: freshRun.executionAssignmentId,
        },
        "[FIX:ADR-228] crashed run assignment changed after quiescence check",
      );
      throw new MaisterError(
        "CONFLICT",
        `run ${runId} changed execution assignment during quiescence check — retry the claim`,
      );
    }

    const [freshLaunched, freshSpecialist, freshProjectArchivedAt] =
      await Promise.all([
        isLaunchedLineageRun(tx, runId),
        isSpecialistLinkedRun(tx, runId),
        loadProjectArchivedAt(tx, freshRun.projectId),
      ]);

    assertReworkClaimEligible(
      {
        status: freshRun.status,
        runKind: freshRun.runKind,
        companyId: freshRun.companyId ?? null,
        agentKind: freshRun.agentKind ?? null,
        parentRunId: freshRun.parentRunId ?? null,
        workspaceMode: freshRun.workspaceMode ?? null,
        isLaunchedLineage: freshLaunched,
        isSpecialistLinked: freshSpecialist,
        projectArchivedAt: freshProjectArchivedAt,
      },
      freshWorkspace
        ? {
            removedAt: freshWorkspace.removedAt,
            archivedAt: freshWorkspace.archivedAt ?? null,
            worktreePath: freshWorkspace.worktreePath,
            ownershipKind: freshWorkspace.ownershipKind ?? null,
            workspaceHandle: freshWorkspace.executionWorkspaceId,
            workspaceGeneration: freshWorkspace.workspaceGeneration,
            claimBusy: workbenchClaimHoldsTree(freshWorkspace),
          }
        : null,
    );

    const freshLedger = await getNodeAttemptsForRun(runId, tx);
    let anchorNodeId = preAnchorNodeId;
    let anchorNodeType = preAnchorNodeType as NodeAttemptType;

    if (originStatus === "Failed" || originStatus === "Crashed") {
      const freshAnchor = resolveFailedOrCrashedClaimAnchor(graph, freshLedger);

      anchorNodeId = freshAnchor.attempt.nodeId;
      anchorNodeType = freshAnchor.nodeType;
    }

    const preparationId = addressed
      ? loaded.workspace.preparationAssignmentId
      : null;
    if (addressed)
      await lockHandoffWorkspace(tx, loaded.workspace, preparationId, user.id);
    let takeover: { id: string; attempt: number };

    try {
      if (originStatus === "Review") {
        const cas = await markReworkClaim(runId, "Review", user.id, { db: tx });

        if (!cas.ok) {
          throw new MaisterError(
            "CONFLICT",
            `concurrent rework claim won the CAS for run ${runId}`,
          );
        }

        takeover = await claimTakeover({
          runId,
          nodeId: anchorNodeId,
          userId: user.id,
          nodeType: anchorNodeType,
          decision: REVIEW_REWORK_CLAIM_DECISION,
          claimHeadSha,
          executionAssignmentId: preparationId,
          db: tx,
        });
      } else {
        // Insert the open `failed_rework_claim` / `crashed_rework_claim` row
        // BEFORE reservation.apply() so migration 0419's guard_task_launch_intent()
        // trigger sees the open claim on the Failed Flow row; runs FOR UPDATE
        // above already serialized concurrent claimants.
        takeover = await claimTakeover({
          runId,
          nodeId: anchorNodeId,
          userId: user.id,
          nodeType: anchorNodeType,
          decision: reworkClaimDecisionForStatus(originStatus),
          claimHeadSha,
          executionAssignmentId: preparationId,
          db: tx,
        });

        if (reservation?.kind === "prepared") {
          await reservation.apply();
        }

        const cas = await markReworkClaim(runId, originStatus, user.id, {
          db: tx,
        });

        if (!cas.ok) {
          throw new MaisterError(
            "CONFLICT",
            `concurrent rework claim won the CAS for run ${runId}`,
          );
        }
      }
    } catch (err) {
      const pg = pgErrorOf(err);

      if (
        pg?.code === "23514" &&
        pg.constraint === "task_launch_shared_reservation"
      ) {
        throw new MaisterError(
          "CONFLICT",
          `another active task launch owns the task for run ${runId}`,
          { details: { reason: "launch_recovery_conflict" } },
        );
      }
      throw err;
    }

    // Clear retention GC deadline so retention GC cannot touch the worktree while HumanWorking.
    await tx
      .update(workspaces)
      .set({ scheduledRemovalAt: null })
      .where(eq(workspaces.id, freshWorkspace.id));

    const actor = await ensureUserActor({
      db: tx,
      projectId: freshRun.projectId,
      userId: user.id,
      label: user.name ?? user.email ?? user.id,
    });
    const assignmentTitle =
      originStatus === "Review"
        ? `Rework claim from Review (re-entry at ${reentryNodeId})`
        : `Rework claim from ${originStatus} (anchor ${anchorNodeId})`;
    const assignment = await createAssignment({
      db: tx,
      projectId: freshRun.projectId,
      runId,
      taskId: freshRun.taskId ?? null,
      nodeId: anchorNodeId,
      nodeAttemptId: takeover.id,
      actionKind: "manual_takeover",
      title: assignmentTitle,
      createdByActorId: actor.id,
      branch: freshWorkspace.branch,
    });

    await claimAssignment({
      db: tx,
      assignmentId: assignment.id,
      actorId: actor.id,
    });

    await emitDomainEvent({
      db: tx,
      kind: "run.rework_claimed",
      projectId: freshRun.projectId,
      runId,
      taskId: freshRun.taskId,
      actor: { type: "user", id: user.id },
      payload: {
        runId,
        ownerUserId: user.id,
        originStatus,
        anchorNodeId,
        anchorNodeType,
        reentryNodeId,
        reentrySource,
      },
    });
    await emitWebhookEvent({
      db: tx,
      type: "run.rework_claimed",
      projectId: freshRun.projectId,
      runId,
      data: {
        ownerUserId: user.id,
        originStatus,
        anchorNodeId,
        anchorNodeType,
        reentryNodeId,
        reentrySource,
      },
    });

    return {
      assignmentId: assignment.id,
      nodeAttemptId: takeover.id,
      anchorNodeId,
      anchorNodeType,
      worktreePath: freshWorkspace.worktreePath as string | null,
      branch: freshWorkspace.branch as string,
    };
  });

  log.info(
    {
      runId,
      ownerUserId: user.id,
      originStatus,
      anchorNodeId: claimed.anchorNodeId,
      anchorNodeType: claimed.anchorNodeType,
      reentryNodeId,
      reentrySource,
      assignmentId: claimed.assignmentId,
    },
    "[rework-claim.claim] committed",
  );

  return {
    worktreePath: claimed.worktreePath,
    ...(addressed
      ? {
          executionHostId: loaded.workspace.executionHostId!,
          workspaceHandle: loaded.workspace.executionWorkspaceId!,
          workspaceGeneration: loaded.workspace.workspaceGeneration!,
        }
      : {}),
    branch: claimed.branch,
    ownerUserId: user.id,
    originStatus,
    anchorNodeId: claimed.anchorNodeId,
    anchorNodeType: claimed.anchorNodeType,
    reentryNodeId,
    reentrySource,
  };
}

export async function releaseRunReworkClaim(args: {
  db: Db;
  runId: string;
  user: ReworkClaimUser;
}): Promise<ReleaseRunReworkClaimResult> {
  const { db, runId, user } = args;

  const releasedResult = await db.transaction(async (tx: Db) => {
    // Canonical lock order: workspaces FOR UPDATE -> runs FOR UPDATE.
    const [freshWorkspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId))
      .for("update");

    const [fresh] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    if (!fresh) {
      throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
    }
    if (fresh.status !== "HumanWorking") {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} is not HumanWorking (got ${fresh.status}); nothing to release`,
      );
    }

    const active = await getActiveTakeover(runId, tx);

    if (!active) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has no open rework claim to release`,
      );
    }
    if (active.ownerUserId !== user.id) {
      throw new MaisterError(
        "UNAUTHORIZED",
        `run ${runId} rework claim is owned by another user; release is owner-only`,
      );
    }
    if (!isReworkClaimDecision(active.decision)) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} holds a manual takeover, not a rework claim — release it through /takeover/release`,
      );
    }

    const workspaceBusy =
      freshWorkspace != null && workbenchClaimHoldsTree(freshWorkspace);

    if (workspaceBusy) {
      throw new MaisterError(
        "CONFLICT",
        `run ${runId} has an active workspace git or promotion operation in progress`,
        { details: { reason: "workspace_busy" } },
      );
    }

    const originStatus = reworkClaimOriginStatus(active.decision);

    const cas =
      originStatus === "Review"
        ? await markReviewFromReworkClaim(runId, { db: tx })
        : await markStatusFromReworkClaim(runId, originStatus, { db: tx });

    if (!cas.ok) {
      throw new MaisterError(
        "CONFLICT",
        `run ${runId} was already returned or released by a concurrent request`,
      );
    }

    // Closes ONLY the open claim row; any open crashed Running attempt stays untouched.
    await endActiveTakeover(runId, tx);

    let restoredScheduledRemovalAt: Date | null = null;

    if (originStatus === "Failed" && freshWorkspace) {
      restoredScheduledRemovalAt = new Date(
        Date.now() + gcAgeDays() * 86_400_000,
      );
      await tx
        .update(workspaces)
        .set({ scheduledRemovalAt: restoredScheduledRemovalAt })
        .where(eq(workspaces.id, freshWorkspace.id));
    }

    log.debug(
      {
        runId,
        activeAttemptId: active.id,
        decision: active.decision,
        originStatus,
        workspaceBusy,
        restoredScheduledRemovalAt,
      },
      "[rework-claim.release] releasing rework claim",
    );

    const actor = await ensureUserActor({
      db: tx,
      projectId: fresh.projectId,
      userId: user.id,
      label: user.name ?? user.email ?? user.id,
    });
    const claimAssignment = await findActiveAssignmentForRun({
      db: tx,
      runId,
      actionKinds: ["manual_takeover"],
    });

    if (claimAssignment) {
      await completeAssignment({
        db: tx,
        assignmentId: claimAssignment.id,
        actorId: actor.id,
        eventKind: "completed",
        payload: {
          action: "rework_claim_release",
          nodeId: active.nodeId,
          originStatus,
        },
      });
    }

    return {
      originStatus,
      scheduledRemovalRestored: restoredScheduledRemovalAt !== null,
    };
  });

  await promoteNextPending({ db });

  log.info(
    {
      runId,
      ownerUserId: user.id,
      originStatus: releasedResult.originStatus,
      scheduledRemovalRestored: releasedResult.scheduledRemovalRestored,
    },
    "[rework-claim.release] committed and promoteNextPending triggered",
  );

  return { ok: true, runStatus: releasedResult.originStatus };
}

async function transitionReturnedRunToRunning(
  tx: Db,
  args: {
    runId: string;
    targetStepId: string;
    placementHost: PlacementHost;
  },
): Promise<{ runStatus: "Running"; reentryNodeId: string }> {
  const flipped = await markReturnedToRunning(args.runId, {
    db: tx,
    placement: { host: args.placementHost },
  });

  if (!flipped.ok) {
    throw new MaisterError(
      "CONFLICT",
      `run ${args.runId} was already returned by a concurrent request`,
    );
  }

  await tx
    .update(runs)
    .set({
      currentStepId: args.targetStepId,
      endedAt: null,
      resumeTargetStepId: null,
      ...CRASH_RECOVER_BUDGET_RESET,
    })
    .where(eq(runs.id, args.runId));

  return { runStatus: "Running", reentryNodeId: args.targetStepId };
}

async function applyCompleteNodeWithGatesReturn(
  tx: Db,
  args: {
    runId: string;
    anchorNode: CompiledNode;
    summary: string | null;
    capturedProduces: CaptureReworkProducesResult | null;
    placementHost: PlacementHost;
  },
): Promise<{ runStatus: "Running"; reentryNodeId: string }> {
  const flipped = await markReturnedToRunning(args.runId, {
    db: tx,
    placement: { host: args.placementHost },
  });

  if (!flipped.ok || !flipped.assignment) {
    throw new MaisterError(
      "CONFLICT",
      `run ${args.runId} was already returned by a concurrent request`,
    );
  }

  await appendHumanReworkGatesAttempt({
    runId: args.runId,
    nodeId: args.anchorNode.id,
    nodeType: args.anchorNode.nodeType,
    executionAssignmentId: flipped.assignment.id,
    summary: args.summary,
    sealedArtifacts: args.capturedProduces?.files.flatMap((file) =>
      file.objectId
        ? [
            {
              id: file.artifactDefId,
              objectId: file.objectId,
              sha256: file.sha256,
              sizeBytes: file.sizeBytes,
            },
          ]
        : [],
    ),
    db: tx,
  });

  await tx
    .update(runs)
    .set({
      currentStepId: args.anchorNode.id,
      endedAt: null,
      resumeTargetStepId: null,
      ...CRASH_RECOVER_BUDGET_RESET,
    })
    .where(eq(runs.id, args.runId));

  return { runStatus: "Running", reentryNodeId: args.anchorNode.id };
}

async function applyCompleteNodeWithoutGatesReturn(
  tx: Db,
  args: {
    runId: string;
    projectId: string | null;
    anchorNode: CompiledNode;
    claimAttemptId: string;
    claimAttemptNumber: number;
    nextNodeId: string | null;
    evidence: TakeoverReturnEvidence;
    capturedProduces: CaptureReworkProducesResult | null;
    placementHost: PlacementHost | null;
  },
): Promise<{ runStatus: "Running" | "Review"; reentryNodeId: string | null }> {
  if (args.capturedProduces) {
    for (const fileArt of args.capturedProduces.files) {
      await recordCurrentArtifact(
        {
          id: `run:${args.claimAttemptId}:${fileArt.artifactDefId}`,
          runId: args.runId,
          nodeAttemptId: args.claimAttemptId,
          nodeId: args.anchorNode.id,
          attempt: args.claimAttemptNumber,
          artifactDefId: fileArt.artifactDefId,
          kind: fileArt.kind as ArtifactInstanceInsert["kind"],
          producer: "takeover",
          locator: fileArt.objectId
            ? {
                kind: "execution-object",
                objectId: fileArt.objectId,
                ...(retainedArtifactTextType(fileArt.path)
                  ? { mediaName: fileArt.path }
                  : {}),
              }
            : { kind: "file", path: fileArt.path },
          hash: fileArt.sha256,
          sizeBytes: fileArt.sizeBytes,
          validity: "current",
          requiredFor: fileArt.requiredFor,
          visibility: fileArt.visibility,
          retention: fileArt.retention,
        },
        tx,
      );
    }

    for (const inlineArt of args.capturedProduces.inlineSummaryArtifacts) {
      await recordCurrentArtifact(
        {
          id: `run:${args.claimAttemptId}:${inlineArt.artifactDefId}`,
          runId: args.runId,
          nodeAttemptId: args.claimAttemptId,
          nodeId: args.anchorNode.id,
          attempt: args.claimAttemptNumber,
          artifactDefId: inlineArt.artifactDefId,
          kind: inlineArt.kind as ArtifactInstanceInsert["kind"],
          producer: "takeover",
          locator: { kind: "inline", text: inlineArt.text },
          validity: "current",
          requiredFor: inlineArt.requiredFor,
          visibility: inlineArt.visibility,
          retention: inlineArt.retention,
        },
        tx,
      );
    }
  }

  for (const spec of args.anchorNode.output?.produces ?? []) {
    if (
      spec.path === undefined &&
      (spec.kind === "diff" || spec.kind === "commit_set")
    ) {
      const gitOutput =
        spec.kind === "diff"
          ? args.evidence.diffArtifact
          : args.evidence.commitArtifact;

      await recordCurrentArtifact(
        {
          id: `run:${args.claimAttemptId}:${spec.id}`,
          runId: args.runId,
          nodeAttemptId: args.claimAttemptId,
          nodeId: args.anchorNode.id,
          attempt: args.claimAttemptNumber,
          artifactDefId: spec.id,
          kind: spec.kind as ArtifactInstanceInsert["kind"],
          producer: "takeover",
          ...gitOutput,
          validity: "current",
          requiredFor: spec.requiredFor,
          visibility: spec.visibility ?? "internal",
          retention: spec.retention ?? "run",
        },
        tx,
      );
    }
  }

  if (args.nextNodeId === null) {
    const readiness = await assertEvidenceReady(args.runId, "review", tx);

    if (!readiness.ready) {
      throw new MaisterError(
        "PRECONDITION",
        `Cannot settle run ${args.runId} directly to Review: ${readiness.reasons.join("; ")}`,
        {
          details: {
            reason: "evidence_not_ready",
            reasons: readiness.reasons,
          },
        },
      );
    }

    const cas = await markReviewFromReworkCompleteNode(args.runId, { db: tx });

    if (!cas.ok) {
      throw new MaisterError(
        "CONFLICT",
        `run ${args.runId} was already returned by a concurrent request`,
      );
    }

    await closeFlowNodeQuestions(tx, args.runId, "flow completed for review");

    if (args.projectId) {
      await emitWebhookEvent({
        db: tx,
        type: "run.review",
        projectId: args.projectId,
        runId: args.runId,
        data: { source: "rework_complete_node" },
      });
    }

    return { runStatus: "Review", reentryNodeId: null };
  }

  return transitionReturnedRunToRunning(tx, {
    runId: args.runId,
    targetStepId: args.nextNodeId,
    placementHost: args.placementHost!,
  });
}

export async function returnRunFromReworkClaim(args: {
  db: Db;
  runId: string;
  loaded: LoadedProjectFlowRun;
  user: ReworkClaimUser;
  input: ReturnRunFromReworkClaimInput;
  runtimeRoot?: string;
  executionHosts?: ExecutionHosts;
}): Promise<ReturnRunFromReworkClaimResult> {
  const { db, runId, loaded, user, input } = args;
  const run = loaded.run;
  const trimmedSummary =
    typeof input.summary === "string" && input.summary.trim().length > 0
      ? input.summary.trim()
      : null;

  // ---- Phase 1: intent read (no AFTER-side marker) -------------------------
  const intent = await db.transaction(async (tx: Db) => {
    // Canonical lock order: workspaces FOR UPDATE -> runs FOR UPDATE.
    const [freshWorkspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId))
      .for("update");

    const [fresh] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    if (!fresh) {
      throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
    }
    if (fresh.status !== "HumanWorking") {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} is not HumanWorking (got ${fresh.status}); nothing to return`,
      );
    }

    const active = await getActiveTakeover(runId, tx);

    if (!active) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has no open rework claim to return`,
      );
    }
    if (active.ownerUserId !== user.id) {
      throw new MaisterError(
        "UNAUTHORIZED",
        `run ${runId} rework claim is owned by another user; return is owner-only`,
      );
    }
    if (!isReworkClaimDecision(active.decision)) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} holds a manual takeover, not a rework claim — return it through /takeover/return`,
      );
    }

    if (!freshWorkspace || freshWorkspace.removedAt !== null) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} workspace has been removed`,
        { details: { reason: "workspace_removed" } },
      );
    }

    if (workbenchClaimHoldsTree(freshWorkspace)) {
      throw new MaisterError(
        "CONFLICT",
        `run ${runId} has an active workspace git or promotion operation in progress`,
        { details: { reason: "workspace_busy" } },
      );
    }

    const originStatus = reworkClaimOriginStatus(active.decision);

    return {
      nodeId: active.nodeId,
      nodeAttemptId: active.id,
      attempt: active.attempt,
      claimHeadSha: active.claimHeadSha ?? null,
      originStatus,
      published:
        freshWorkspace.publishedBranch && freshWorkspace.publishedRemote
          ? {
              remote: freshWorkspace.publishedRemote as string,
              branch: freshWorkspace.publishedBranch as string,
            }
          : null,
      handoff:
        freshWorkspace.handoffBranch && freshWorkspace.handoffRemote
          ? {
              remote: freshWorkspace.handoffRemote as string,
              branch: freshWorkspace.handoffBranch as string,
            }
          : null,
    };
  });

  const { nodeId, nodeAttemptId, attempt, originStatus } = intent;

  if (
    originStatus === "Review" &&
    (input.mode !== undefined || input.allowEmptyCommits !== undefined)
  ) {
    throw new MaisterError(
      "CONFIG",
      "mode and allowEmptyCommits are not allowed when returning a Review rework claim",
    );
  }

  const graph = compileManifest(loaded.manifest);
  const ledger = await getNodeAttemptsForRun(runId, db);

  let returnMode: ReworkReturnMode;
  let anchorNode: CompiledNode | null = null;
  let hasPreFinishGates = false;
  let plannedNextNodeId: string | null = null;
  let reviewReentryNodeId: string | null = null;
  let reviewReentrySource: "manifest" | "takeover_transition" | null = null;

  if (originStatus === "Review") {
    const reentry = resolveReentryNode(graph, ledger);

    if (!reentry.ok) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has no re-entry node to return to — launch a new run from this branch instead`,
      );
    }

    returnMode = "reentry";
    reviewReentryNodeId = reentry.nodeId;
    reviewReentrySource = reentry.source;
    plannedNextNodeId = reentry.nodeId;
  } else {
    anchorNode = graph.nodes.get(nodeId) ?? null;
    if (!anchorNode) {
      throw new MaisterError(
        "PRECONDITION",
        `anchor node "${nodeId}" is missing from the pinned flow graph`,
        { details: { reason: "no_failed_anchor_attempt" } },
      );
    }

    if (!isFailedClaimAnchorNodeType(anchorNode.nodeType)) {
      throw new MaisterError(
        "PRECONDITION",
        `anchor node "${nodeId}" type "${anchorNode.nodeType}" is not supported for Failed/Crashed rework return`,
        {
          details: {
            reason: "unsupported_anchor_node_type",
            nodeType: anchorNode.nodeType,
          },
        },
      );
    }

    returnMode = resolveFailedReturnMode(anchorNode.nodeType, input.mode);

    if (returnMode === "complete_node") {
      const preflight = evaluateCompleteNodePreflight(anchorNode, {
        graph,
        resultContract: run.resultContract ?? null,
      });

      if (!preflight.ok) {
        throw new MaisterError("PRECONDITION", preflight.message, {
          details: { reason: preflight.reason },
        });
      }

      hasPreFinishGates = anchorNode.gates.length > 0;
      plannedNextNodeId = hasPreFinishGates
        ? anchorNode.id
        : resolveTransition(anchorNode, "success");
    } else {
      plannedNextNodeId = anchorNode.id;
    }
  }

  log.debug(
    {
      runId,
      originStatus,
      returnMode,
      hasPreFinishGates,
      nextNodeId: plannedNextNodeId,
      ownerUserId: user.id,
    },
    "[rework-claim.return] phase 1 intent verified",
  );

  // ---- Phase 2a: git + produces preflight (ZERO DB mutations) --------------
  const { worktreePath, branch, parentRepoPath } = loaded.workspace;

  const addressed = loaded.workspace.ownershipKind === "host_owned";
  if (!addressed && (!worktreePath || !parentRepoPath))
    throw new MaisterError(
      "PRECONDITION",
      "Rework requires a retained checkout",
    );
  if (addressed && (input.remote || input.source))
    throw new MaisterError(
      "PRECONDITION",
      "Commit changes on the selected supervisor before returning rework",
      {
        details: { reason: "workspace_ingest_unsupported" },
      },
    );
  const ingest = addressed
    ? { source: "local" as const, remote: null, fastForwarded: false }
    : await ingestForReworkReturn({
        runId,
        worktreePath: worktreePath!,
        parentRepoPath: parentRepoPath!,
        branch,
        remote: input.remote ?? null,
        source: input.source ?? null,
        published: intent.published,
        handoff: intent.handoff,
      });
  const evidence = addressed
    ? await readAddressedTakeoverReturn({
        db,
        workspace: loaded.workspace,
        claimHeadSha: intent.claimHeadSha,
        signal: AbortSignal.timeout(60_000),
      })
    : await readLocalTakeoverReturn({
        db,
        runId,
        nodeId,
        projectId: run.projectId,
        branch,
        worktreePath: worktreePath!,
        claimHeadSha: intent.claimHeadSha,
      });
  const {
    baseRef,
    headRef,
    returnedCommits,
    returnedDiff,
    operatorCommitCount: commitCount,
  } = evidence;

  if (originStatus === "Review") {
    if (commitCount === 0) {
      throw new MaisterError(
        "CONFLICT",
        `run ${runId} has no commits to return — release the claim instead`,
      );
    }
  } else if (commitCount === 0 && input.allowEmptyCommits !== true) {
    throw new MaisterError(
      "CONFLICT",
      `run ${runId} has no new commits past the claim baseline — confirm empty return or commit changes first`,
      {
        details: {
          reason: "empty_commits_confirmation_required",
          claimHeadSha: intent.claimHeadSha,
          operatorCommitCount: 0,
        },
      },
    );
  }

  let capturedProduces: CaptureReworkProducesResult | null = null;

  if (
    returnMode === "complete_node" &&
    anchorNode &&
    (anchorNode.output?.produces?.length ?? 0) > 0
  ) {
    const capture = {
      runId,
      nodeId: anchorNode.id,
      summary: trimmedSummary,
      produces: anchorNode.output!.produces!,
    };
    capturedProduces = addressed
      ? await captureAddressedReworkOutputs(
          db,
          loaded.workspace,
          headRef,
          capture,
        )
      : await captureReworkProducedFiles({
          ...capture,
          worktreePath: worktreePath!,
          runDir: runDirPath(
            args.runtimeRoot ?? configuredRuntimeRoot(),
            loaded.projectSlug,
            runId,
          ),
        });
  }

  log.debug(
    {
      runId,
      operatorCommitCount: commitCount,
      allowEmptyCommits: input.allowEmptyCommits === true,
      ingestSource: ingest.source,
      fastForwarded: ingest.fastForwarded,
      capturedProducesCount:
        (capturedProduces?.files.length ?? 0) +
        (capturedProduces?.inlineSummaryArtifacts.length ?? 0),
    },
    "[rework-claim.return] phase 2a git & produces verified",
  );

  // ---- Phase 2b: ledger + AFTER-side flip (ONE atomic transaction) ---------
  const needsRunningPlacement = !(
    returnMode === "complete_node" &&
    !hasPreFinishGates &&
    plannedNextNodeId === null
  );

  let phase2bResult: {
    runStatus: "Running" | "Review";
    reentryNodeId: string | null;
    closedCrashedAttempts: number;
  };

  try {
    let placementHost: PlacementHost | null = null;

    if (needsRunningPlacement) {
      placementHost =
        addressed ||
        (originStatus === "Review" && !args.executionHosts?.transport)
          ? await resolveRunPlacementHost(db, runId, {
              transport: args.executionHosts?.transport,
            })
          : await localHost({ db, transport: args.executionHosts?.transport });
    }

    const staleTargets =
      originStatus === "Review"
        ? [reviewReentryNodeId!, ...downstreamOf(graph, reviewReentryNodeId!)]
        : returnMode === "restart_node"
          ? [anchorNode!.id, ...downstreamOf(graph, anchorNode!.id)]
          : hasPreFinishGates
            ? downstreamOf(graph, anchorNode!.id, anchorNode!.id)
            : plannedNextNodeId !== null
              ? [
                  plannedNextNodeId,
                  ...downstreamOf(graph, plannedNextNodeId, anchorNode!.id),
                ]
              : [];

    phase2bResult = await db.transaction(async (tx: Db) => {
      // Canonical lock order: workspaces FOR UPDATE -> runs FOR UPDATE.
      // Re-verify claim ownership, attempt identity, and workspace liveness
      // inside the commit transaction to prevent cross-user claim hijack or
      // concurrent workbench lifecycle mutation after Phase 2a git/network I/O.
      const [freshWorkspace] = await tx
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, runId))
        .for("update");

      const [freshRun] = await tx
        .select({ id: runs.id, status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId))
        .for("update");

      const active = await getActiveTakeover(runId, tx);

      if (
        !freshRun ||
        freshRun.status !== "HumanWorking" ||
        !active ||
        active.id !== nodeAttemptId ||
        active.ownerUserId !== user.id ||
        !isReworkClaimDecision(active.decision)
      ) {
        log.warn(
          {
            runId,
            expectedAttemptId: nodeAttemptId,
            activeAttemptId: active?.id ?? null,
            freshStatus: freshRun?.status ?? null,
            ownerMatches: active?.ownerUserId === user.id,
          },
          "[FIX:ADR-228] phase 2b fenced out: claim changed during phase 2a",
        );
        throw new MaisterError(
          "CONFLICT",
          `run ${runId} rework claim changed or was closed by a concurrent request`,
        );
      }

      if (!freshWorkspace || freshWorkspace.removedAt !== null) {
        throw new MaisterError(
          "PRECONDITION",
          `run ${runId} workspace was removed before return committed`,
          { details: { reason: "workspace_removed" } },
        );
      }

      if (workbenchClaimHoldsTree(freshWorkspace)) {
        throw new MaisterError(
          "CONFLICT",
          `run ${runId} has an active workspace git or promotion operation in progress`,
          { details: { reason: "workspace_busy" } },
        );
      }

      if (addressed) {
        await lockHandoffWorkspace(
          tx,
          loaded.workspace,
          active.executionAssignmentId,
          user.id,
        );
        await assertRuntimeObjectsReferenceable(tx, [
          ...[evidence.commitArtifact, evidence.diffArtifact].flatMap(
            ({ locator }) =>
              locator.kind === "execution-object" ? [locator.objectId] : [],
          ),
          ...(capturedProduces?.files.flatMap((file) =>
            file.objectId ? [file.objectId] : [],
          ) ?? []),
        ]);
      }

      // Close any open crashed non-human attempt before committing return.
      const closedCrashed = await tx
        .update(nodeAttempts)
        .set({ status: "Failed", endedAt: new Date() })
        .where(
          and(
            eq(nodeAttempts.runId, runId),
            isNull(nodeAttempts.ownerUserId),
            eq(nodeAttempts.status, "Running"),
            isNull(nodeAttempts.endedAt),
          ),
        )
        .returning({ id: nodeAttempts.id });

      await recordTakeoverReturn({
        runId,
        nodeId,
        baseRef,
        returnedCommits,
        returnedDiff,
        stdout: trimmedSummary,
        status:
          returnMode === "complete_node" && !hasPreFinishGates
            ? "Succeeded"
            : undefined,
        db: tx,
      });

      // Stale downstream nodes BEFORE recording/refreshing current artifacts so
      // (a) downstream artifacts scheduled for rerun are excluded from the
      // requiredFor refresh loop, and (b) anchorNode's own fresh artifacts
      // (recorded next) are never staled even on rework-cycle graphs.
      if (staleTargets.length > 0) {
        await markDownstreamStale(runId, staleTargets, tx);
      }

      await recordArtifact(
        {
          id: `run:${nodeAttemptId}:rework:commit_set`,
          runId,
          nodeAttemptId,
          nodeId,
          attempt,
          artifactDefId: `rework:${nodeId}:commit_set`,
          kind: "commit_set",
          producer: "takeover",
          ...evidence.commitArtifact,
        },
        tx,
      );

      await recordArtifact(
        {
          id: `run:${nodeAttemptId}:rework:diff`,
          runId,
          nodeAttemptId,
          nodeId,
          attempt,
          artifactDefId: `rework:${nodeId}:diff`,
          kind: "diff",
          producer: "takeover",
          ...evidence.diffArtifact,
        },
        tx,
      );

      const toRefresh = await getCurrentRequiredForGitArtifacts(runId, tx);

      for (const art of toRefresh) {
        const refreshed =
          art.kind === "commit_set"
            ? evidence.commitArtifact
            : evidence.diffArtifact;

        const { id: refreshedId } = await recordArtifact(
          {
            id: `${art.id}:rwc:${nodeAttemptId}`,
            runId,
            nodeAttemptId: art.nodeAttemptId,
            nodeId: art.nodeId,
            attempt: art.attempt,
            artifactDefId: art.artifactDefId,
            kind: art.kind,
            producer: "takeover",
            ...refreshed,
            validity: "current",
            requiredFor: art.requiredFor,
            visibility: art.visibility,
            retention: art.retention,
          },
          tx,
        );

        await supersedePrior(
          runId,
          art.nodeId as string,
          art.artifactDefId as string,
          refreshedId,
          tx,
        );
      }

      let outcome: {
        runStatus: "Running" | "Review";
        reentryNodeId: string | null;
      };

      if (originStatus === "Review") {
        outcome = await transitionReturnedRunToRunning(tx, {
          runId,
          targetStepId: reviewReentryNodeId!,
          placementHost: placementHost!,
        });
      } else if (returnMode === "restart_node") {
        outcome = await transitionReturnedRunToRunning(tx, {
          runId,
          targetStepId: anchorNode!.id,
          placementHost: placementHost!,
        });
      } else if (hasPreFinishGates) {
        outcome = await applyCompleteNodeWithGatesReturn(tx, {
          runId,
          anchorNode: anchorNode!,
          summary: trimmedSummary,
          capturedProduces,
          placementHost: placementHost!,
        });
      } else {
        outcome = await applyCompleteNodeWithoutGatesReturn(tx, {
          runId,
          projectId: run.projectId ?? null,
          anchorNode: anchorNode!,
          claimAttemptId: nodeAttemptId,
          claimAttemptNumber: attempt,
          nextNodeId: plannedNextNodeId,
          evidence,
          capturedProduces,
          placementHost,
        });
      }

      const actor = await ensureUserActor({
        db: tx,
        projectId: run.projectId,
        userId: user.id,
        label: user.name ?? user.email ?? user.id,
      });
      const claimAssignment = await findActiveAssignmentForRun({
        db: tx,
        runId,
        actionKinds: ["manual_takeover"],
      });

      if (claimAssignment) {
        await completeAssignment({
          db: tx,
          assignmentId: claimAssignment.id,
          actorId: actor.id,
          eventKind: "returned",
          payload: {
            nodeId,
            nodeAttemptId,
            originStatus,
            returnMode,
            source: ingest.source,
            reentryNode: outcome.reentryNodeId,
            reentrySource: reviewReentrySource,
            baseRef,
            headRef,
            returnedCommitCount: commitCount,
            fastForwarded: ingest.fastForwarded,
          },
        });
      }

      await emitDomainEvent({
        db: tx,
        kind: "run.rework_returned",
        projectId: run.projectId,
        runId,
        taskId: run.taskId,
        actor: { type: "user", id: user.id },
        payload: {
          runId,
          ownerUserId: user.id,
          originStatus,
          returnMode,
          source: ingest.source,
          reentryNodeId: outcome.reentryNodeId,
          returnedCommitCount: commitCount,
          fastForwarded: ingest.fastForwarded,
          remote: ingest.remote,
        },
      });
      await emitWebhookEvent({
        db: tx,
        type: "run.rework_returned",
        projectId: run.projectId,
        runId,
        data: {
          ownerUserId: user.id,
          originStatus,
          returnMode,
          source: ingest.source,
          reentryNodeId: outcome.reentryNodeId,
          returnedCommitCount: commitCount,
          fastForwarded: ingest.fastForwarded,
          remote: ingest.remote,
        },
      });

      return {
        ...outcome,
        closedCrashedAttempts: closedCrashed.length,
      };
    });
  } catch (err) {
    if (isMaisterError(err)) throw err;
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "[FIX:ADR-228] phase 2b transaction rolled back — run remains HumanWorking",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `rework return ledger write failed for run ${runId} — retry when the database is available`,
      { cause: err as Error },
    );
  }

  log.debug(
    {
      runId,
      closedCrashedAttempts: phase2bResult.closedCrashedAttempts,
      targetStepId: phase2bResult.reentryNodeId,
      runStatus: phase2bResult.runStatus,
    },
    "[rework-claim.return] phase 2b committed",
  );

  // ---- Phase 3: resume or settle/promote -----------------------------------
  if (phase2bResult.runStatus === "Running") {
    queueMicrotask(
      () =>
        void runFlow(runId, {
          db,
          ...(args.runtimeRoot ? { runtimeRoot: args.runtimeRoot } : {}),
          ...(args.executionHosts
            ? { executionHosts: args.executionHosts }
            : {}),
        }).catch((err: unknown) =>
          log.error(
            { runId, err: err instanceof Error ? err.message : String(err) },
            "[rework-claim.return] background runFlow failed",
          ),
        ),
    );
  } else {
    await deliverRunIfAutoReady(
      runId,
      db,
      undefined,
      args.executionHosts,
    ).catch((err: unknown) =>
      log.warn(
        { runId, err: err instanceof Error ? err.message : String(err) },
        "[FIX:ADR-228] auto-delivery after direct Review settlement failed",
      ),
    );
    await projectRunEvents(runId, { db }).catch((err: unknown) =>
      log.warn(
        { runId, err: err instanceof Error ? err.message : String(err) },
        "[FIX:ADR-228] artifact projection after direct Review settlement failed",
      ),
    );
    await promoteNextPending({ db });
  }

  log.info(
    {
      runId,
      originStatus,
      returnMode,
      source: ingest.source,
      runStatus: phase2bResult.runStatus,
      reentryNodeId: phase2bResult.reentryNodeId,
      returnedCommitCount: commitCount,
      fastForwarded: ingest.fastForwarded,
    },
    "[rework-claim.return] committed",
  );

  return {
    ok: true,
    runStatus: phase2bResult.runStatus,
    returnedCommitCount: commitCount,
    fastForwarded: ingest.fastForwarded,
    originStatus,
    returnMode,
    source: ingest.source,
    reentryNodeId: phase2bResult.reentryNodeId,
  };
}
