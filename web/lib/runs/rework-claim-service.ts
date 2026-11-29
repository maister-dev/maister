import "server-only";

import type { ExecutionHosts } from "@/lib/execution-host";
import type { ReworkClaimOriginStatus } from "@/lib/flows/graph/attempt-decisions";
import type { TaskLaunchRecoveryAuthority } from "@/lib/tasks/launch-continuation";

import { eq } from "drizzle-orm";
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
import { MaisterError } from "@/lib/errors";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import { createExecutionHosts, localHost } from "@/lib/execution-host";
import {
  isReworkClaimDecision,
  REVIEW_REWORK_CLAIM_DECISION,
  reworkClaimDecisionForStatus,
  reworkClaimOriginStatus,
} from "@/lib/flows/graph/attempt-decisions";
import { compileManifest } from "@/lib/flows/graph/compile";
import {
  claimTakeover,
  endActiveTakeover,
  getActiveTakeover,
  getNodeAttemptsForRun,
} from "@/lib/flows/graph/ledger";
import { type LoadedRun } from "@/lib/flows/graph/runner-core";
import { gcAgeDays } from "@/lib/instance-config";
import { captureClaimHead } from "@/lib/runs/claim-head";
import { workbenchClaimHoldsTree } from "@/lib/runs/lifecycle-claim";
import { resolveReentryNode } from "@/lib/runs/reentry";
import {
  assertReworkClaimEligible,
  resolveFailedOrCrashedClaimAnchor,
} from "@/lib/runs/rework-claim";
import {
  markReviewFromReworkClaim,
  markReworkClaim,
  markStatusFromReworkClaim,
} from "@/lib/runs/state-transitions";
import {
  countLiveRuns,
  promoteNextPending,
  takeSchedulerLock,
} from "@/lib/scheduler";
import { prepareTaskLaunchRecovery } from "@/lib/tasks/launch-continuation";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { projects, runs, specialistRunLinks, workspaces } =
  schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants — Db handle.
type Db = any;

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
  worktreePath: string;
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

export async function claimRunForRework(args: {
  db: Db;
  runId: string;
  loaded: LoadedRun;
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
      claimBusy: preClaimBusy,
    },
  );

  const originStatus = run.status as ReworkClaimOriginStatus;

  // REQ-FC3: Crashed claims must verify execution-host quiescence pre-tx.
  if (originStatus === "Crashed") {
    const hosts = args.executionHosts ?? createExecutionHosts({ db });
    let inventory;

    try {
      await localHost({ db, transport: hosts.transport });
      inventory = await hosts.inventoryForRun(runId);
    } catch (err) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        `execution host unavailable while checking quiescence for run ${runId}: ${err instanceof Error ? err.message : String(err)}`,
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
  const claimHeadSha = await captureClaimHead({
    worktreePath: loaded.workspace.worktreePath,
    branch: loaded.workspace.branch,
    runId,
  });

  log.debug(
    { runId, originStatus, claimHeadSha },
    "[rework-claim.claim] captured claim_head_sha",
  );

  const claimed = await db.transaction(async (tx: Db) => {
    // Fixed lock order: scheduler lock -> task launch reservation -> runs FOR UPDATE -> workspaces FOR UPDATE.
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

    const [freshWorkspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId))
      .for("update");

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
            claimBusy: workbenchClaimHoldsTree(freshWorkspace),
          }
        : null,
    );

    const freshLedger = await getNodeAttemptsForRun(runId, tx);
    let anchorNodeId = preAnchorNodeId;
    let anchorNodeType = preAnchorNodeType;

    if (originStatus === "Failed" || originStatus === "Crashed") {
      const freshAnchor = resolveFailedOrCrashedClaimAnchor(graph, freshLedger);

      anchorNodeId = freshAnchor.attempt.nodeId;
      anchorNodeType = freshAnchor.nodeType;
    }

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
          nodeType: anchorNodeType as any,
          decision: REVIEW_REWORK_CLAIM_DECISION,
          claimHeadSha,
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
          nodeType: anchorNodeType as any,
          decision: reworkClaimDecisionForStatus(originStatus),
          claimHeadSha,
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
      worktreePath: freshWorkspace.worktreePath as string,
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

    const [freshWorkspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId))
      .for("update");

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

  await promoteNextPending();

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
