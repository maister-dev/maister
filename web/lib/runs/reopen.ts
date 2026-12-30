import "server-only";

import { asc, eq, sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { pgErrorOf } from "@/lib/db/pg-error";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { workbenchClaimHoldsTree } from "@/lib/runs/lifecycle-claim";
import { reviveWorktreeForWorkspace } from "@/lib/runs/revive-worktree";
import { markReopenFromDone } from "@/lib/runs/state-transitions";
import { ownsTaskTargetRevision } from "@/lib/tasks/completion-evidence";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import {
  findCompetingOrdinaryReservation,
  getLatestPrimaryRun,
} from "@/lib/tasks/primary-execution";
import { publishedTarget } from "@/lib/workbench-git/publication";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { removeWorktree } from "@/lib/worktree";

// FIXME(any): dual drizzle-orm peer-dep variants — mirror sync-target.ts.
const { runs, workspaces, tasks, executionAssignments } = schemaModule as unknown as Record<
  string,
  any
>;

type Db = any;

const log = pino({
  name: "run-reopen",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ReopenEligibilityRun = {
  status: string;
  runKind: string;
  parentRunId: string | null;
  workspaceMode: string | null;
  executionRole?: string | null;
};

export type ReopenEligibilityWorkspace = {
  prState: string | null;
  prHasConflicts: boolean | null;
};

function assertAddressedReopenEligible(
  workspace: typeof schemaModule.workspaces.$inferSelect,
): void {
  if (workspace.ownershipKind !== "host_owned") return;
  if (workspace.removedAt || workspace.archivedAt || workbenchClaimHoldsTree(workspace))
    throw new MaisterError(
      "PRECONDITION",
      "Reopening requires the original selected supervisor checkout to be retained and available",
      { details: { reason: "retained_disposition_required" } },
    );
}

export type ReopenActor = {
  type: "user" | "agent" | "system";
  id: string | null;
};

// Pure eligibility gate (ADR-141 decision 14): a top-level (`parent_run_id IS
// NULL`) `flow|agent` run in `Done` on an own (non-shared) tree whose workspace
// has an OPEN or CONFLICTED PR. Throws `PRECONDITION` naming the blocker.
export function assertReopenEligible(
  run: ReopenEligibilityRun,
  workspace: ReopenEligibilityWorkspace,
): void {
  if (run.status !== "Done") {
    throw new MaisterError(
      "PRECONDITION",
      `run is not Done (status=${run.status}); only a Done run can be reopened`,
    );
  }
  if (run.runKind !== "flow" && run.runKind !== "agent") {
    throw new MaisterError(
      "PRECONDITION",
      `run_kind=${run.runKind} cannot be reopened (flow|agent only)`,
    );
  }
  if (run.parentRunId !== null) {
    throw new MaisterError(
      "PRECONDITION",
      "an orchestrator child run cannot be reopened",
    );
  }
  if (run.workspaceMode === "shared") {
    throw new MaisterError(
      "PRECONDITION",
      "a shared-tree run cannot be reopened",
    );
  }
  if (run.executionRole === "auxiliary") {
    throw new MaisterError(
      "PRECONDITION",
      "an auxiliary helper run cannot reopen a task",
    );
  }

  const prOpen = workspace.prState === "open";
  const prConflicted = workspace.prHasConflicts === true;

  // A TERMINAL PR can never be reused: re-promotion goes through
  // `createOrUpdatePr`, which finds OPEN PRs only, so reopening onto a
  // merged/closed PR would silently open a SECOND one and break the
  // "re-promotion MUST reuse the SAME provider PR" expectation
  // (docs/system-analytics/branch-sync.md). `pr_state_scan` now clears the
  // conflict flag on a terminal PR (that stale flag was how this became
  // reachable); this refusal is the defense in depth, so a lagging or
  // hand-edited row can never reach the duplicate-PR path.
  if (workspace.prState === "merged" || workspace.prState === "closed") {
    throw new MaisterError(
      "PRECONDITION",
      `reopen requires a reusable PR — this one is ${workspace.prState} and re-promotion would open a second PR`,
    );
  }

  if (!prOpen && !prConflicted) {
    throw new MaisterError(
      "PRECONDITION",
      "reopen requires an open or conflicted PR on the workspace",
    );
  }
}

// Flip a top-level Done run back to Review so its stale/conflicted PR can be
// re-synced and re-promoted (ADR-141). One transaction: `Done->Review` CAS +
// `promotion_state='reopened'` + clear removal + stamp `review_entered_at` +
// `run.review` webhook + task `Done->InFlight` (re-gates released relations).
// A GC'd worktree is revived from the existing branch BEFORE the state flip.
export async function reopenRun(args: {
  runId: string;
  actor: ReopenActor;
  db?: Db;
}): Promise<{ status: "Review"; worktreeRevived: boolean }> {
  const db = (args.db ?? getDb()) as Db;
  const { runId } = args;

  const [run] = await db
    .select({
      status: runs.status,
      runKind: runs.runKind,
      parentRunId: runs.parentRunId,
      workspaceMode: runs.workspaceMode,
      executionRole: runs.executionRole,
      executionWitness: runs.executionWitness,
      taskLaunchIntentId: runs.taskLaunchIntentId,
      projectId: runs.projectId,
      taskId: runs.taskId,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  if (!run) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }

  const [ws] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, runId));

  if (!ws) {
    throw new MaisterError("PRECONDITION", `run has no workspace: ${runId}`);
  }

  assertReopenEligible(run, ws);
  assertAddressedReopenEligible(ws);

  if (run.taskId) {
    const latestPrimary = await getLatestPrimaryRun(run.taskId, db);

    if (!latestPrimary || latestPrimary.id !== runId) {
      log.warn(
        {
          runId,
          taskId: run.taskId,
          latestPrimaryRunId: latestPrimary?.id ?? null,
        },
        "reopen refused: run is not the latest primary attempt",
      );
      throw new MaisterError(
        "CONFLICT",
        "only the latest primary attempt for this task can be reopened",
        { details: { reason: "reopen_superseded_by_newer_attempt" } },
      );
    }

    const [taskRow] = await db
      .select({ targetRevision: tasks.targetRevision })
      .from(tasks)
      .where(eq(tasks.id, run.taskId));

    if (taskRow && !ownsTaskTargetRevision(run, taskRow.targetRevision)) {
      log.warn(
        {
          runId,
          taskId: run.taskId,
          runTargetRevision: run.executionWitness?.targetRevision ?? null,
          taskTargetRevision: taskRow.targetRevision,
        },
        "reopen refused: task execution target changed after run launch",
      );
      throw new MaisterError(
        "CONFLICT",
        "task execution target changed after this run was launched",
        { details: { reason: "target_revision_changed" } },
      );
    }

    const competing = await findCompetingOrdinaryReservation(
      db,
      run.taskId,
      run.taskLaunchIntentId,
    );

    if (competing) {
      log.warn(
        {
          runId,
          taskId: run.taskId,
          competingKind: competing.kind,
          competingId: competing.id,
        },
        "reopen refused before revival: competing task launch reservation active",
      );
      throw launchRefusal("launch_already_reserved");
    }
  }

  if (ws.ownershipKind === "host_owned") {
    const { readAddressedWorkspaceStatus } = await import("@/lib/execution-host/workspace-preparation");
    await readAddressedWorkspaceStatus(db, ws);
  }

  // GC'd-worktree revival (git side effect) runs BEFORE the DB state flip so a
  // git failure leaves the run untouched at Done. ADR-181 D10: the revival is
  // reattach's — local branch, then the publication, then the archive ref —
  // while the row write below stays reopen's own (C7).
  let worktreeRevived = false;

  if (ws.removedAt) {
    await reviveWorktreeForWorkspace({
      parentRepoPath: ws.parentRepoPath,
      worktreePath: ws.worktreePath,
      branch: ws.branch,
      published: publishedTarget(ws),
      archivedBranch: ws.archivedBranch ?? null,
    });
    worktreeRevived = true;
  }

  try {
    await db.transaction(async (tx: Db) => {
      // Canonical lock order (ADR-255, T09):
      // lockTaskLaunchReservation -> runs -> sorted execution_assignments ->
      // competing intents/requests -> tasks -> workspaces.
      if (run.taskId) {
        await lockTaskLaunchReservation(tx, run.taskId);
      }

      const [liveRun] = await tx
        .select({
          id: runs.id,
          status: runs.status,
          runKind: runs.runKind,
          parentRunId: runs.parentRunId,
          workspaceMode: runs.workspaceMode,
          executionRole: runs.executionRole,
          executionWitness: runs.executionWitness,
          taskLaunchIntentId: runs.taskLaunchIntentId,
          projectId: runs.projectId,
          taskId: runs.taskId,
        })
        .from(runs)
        .where(eq(runs.id, runId))
        .for("update");

      if (!liveRun) {
        throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
      }

      await tx
        .select({ id: executionAssignments.id })
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, runId))
        .orderBy(asc(executionAssignments.id))
        .for("update");

      if (liveRun.taskId) {
        const competing = await findCompetingOrdinaryReservation(
          tx,
          liveRun.taskId,
          liveRun.taskLaunchIntentId,
        );

        if (competing) {
          log.warn(
            {
              runId,
              taskId: liveRun.taskId,
              competingKind: competing.kind,
              competingId: competing.id,
            },
            "reopen lost race to competing task launch reservation",
          );
          throw launchRefusal("launch_already_reserved");
        }

        const [lockedTask] = await tx
          .select({
            id: tasks.id,
            status: tasks.status,
            targetRevision: tasks.targetRevision,
          })
          .from(tasks)
          .where(eq(tasks.id, liveRun.taskId))
          .for("update");

        if (lockedTask?.status === "Abandoned") {
          throw new MaisterError(
            "CONFLICT",
            "abandoned task cannot be reopened from a completed run",
            { details: { reason: "task_abandoned" } },
          );
        }

        const latestPrimary = await getLatestPrimaryRun(liveRun.taskId, tx);

        if (!latestPrimary || latestPrimary.id !== runId) {
          log.warn(
            {
              runId,
              taskId: liveRun.taskId,
              latestPrimaryRunId: latestPrimary?.id ?? null,
            },
            "reopen lost race to newer primary attempt",
          );
          throw new MaisterError(
            "CONFLICT",
            "only the latest primary attempt for this task can be reopened",
            { details: { reason: "reopen_superseded_by_newer_attempt" } },
          );
        }

        if (lockedTask && !ownsTaskTargetRevision(liveRun, lockedTask.targetRevision)) {
          log.warn(
            {
              runId,
              taskId: liveRun.taskId,
              runTargetRevision: liveRun.executionWitness?.targetRevision ?? null,
              taskTargetRevision: lockedTask.targetRevision,
            },
            "reopen lost race to execution target reassignment",
          );
          throw new MaisterError(
            "CONFLICT",
            "task execution target changed after this run was launched",
            { details: { reason: "target_revision_changed" } },
          );
        }
      }

      // Re-assert the PR facts UNDER the workspace lock, on fresh data. The
      // eligibility decision above was made on a lock-free read, and network I/O
      // (fetchRemote + addWorktreeForBranch) has run since — a wide window in which
      // `pr_state_scan`'s merged edge writes these very columns.
      const [live] = await tx
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, ws.id))
        .for("update");

      if (!live) {
        throw new MaisterError(
          "PRECONDITION",
          `run has no workspace: ${runId}`,
        );
      }

      assertReopenEligible(liveRun, live);
      assertAddressedReopenEligible(live);
      if (
        ws.ownershipKind === "host_owned" &&
        (live.ownershipKind !== "host_owned" ||
          live.executionHostId !== ws.executionHostId ||
          live.executionWorkspaceId !== ws.executionWorkspaceId ||
          live.workspaceGeneration !== ws.workspaceGeneration)
      )
        throw new MaisterError(
          "CONFLICT",
          "The retained workspace changed while reopening",
        );

      const cas = await markReopenFromDone(runId, { db: tx });

      if (!cas.ok) {
        throw new MaisterError(
          "CONFLICT",
          `run is no longer Done (concurrent transition): ${runId}`,
        );
      }

      await tx
        .update(runs)
        .set({ reviewEnteredAt: new Date() })
        .where(eq(runs.id, runId));

      await tx
        .update(workspaces)
        .set({
          promotionState: "reopened",
          scheduledRemovalAt: null,
          removedAt: null,
          archivedAt: null,
          archivedBranch: null,
        })
        .where(eq(workspaces.id, ws.id));

      if (liveRun.taskId) {
        await tx
          .update(tasks)
          .set({
            status: "InFlight",
            revision: sql`${tasks.revision} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(tasks.id, liveRun.taskId));
      }

      await emitWebhookEvent({
        db: tx,
        type: "run.review",
        projectId: liveRun.projectId,
        runId,
        data: { source: "workbench" },
      });
    });
  } catch (err) {
    // Compensate the revival: it is a git side effect that already happened, and
    // every throw above is post-attach — the merged-PR re-check (the widest window,
    // and one this very attach opened), the Done CAS, or any DB error.
    //
    // Without this the workspace keeps `removed_at` set — it is cleared INSIDE the
    // tx, so it rolls back too — while its worktree stays attached. Nothing
    // converges that shape: the GC only considers `removed_at IS NULL` workspaces
    // (its mirror-image "pruned but not marked" recovery does not apply) and
    // reconcile skips settled `Done` runs. The retry then re-enters this same
    // revival branch and `addWorktreeForBranch` refuses PRECONDITION — leaving the
    // run unreopenable short of a hand-run `git worktree remove`.
    if (worktreeRevived) {
      await removeWorktree({
        projectRepoPath: ws.parentRepoPath,
        worktreePath: ws.worktreePath,
        force: true,
      }).catch((cleanupErr: unknown) => {
        // Best-effort, and it must NEVER mask the real refusal: the caller needs to
        // know why the reopen was rejected, not that the tidy-up also failed. If it
        // does fail the orphan survives, so say so loudly enough to act on.
        log.warn(
          {
            runId,
            worktreePath: ws.worktreePath,
            branch: ws.branch,
            err:
              cleanupErr instanceof Error
                ? cleanupErr.message
                : String(cleanupErr),
          },
          "[FIX:ADR-141] reopen refused AND the revived worktree could not be removed — it is now orphaned (removed_at set, worktree attached); `git worktree remove` it to make the run reopenable again",
        );
      });
    }

    const pgErr = pgErrorOf(err);

    if (
      pgErr?.code === "23514" &&
      pgErr.constraint === "task_launch_shared_reservation"
    ) {
      throw launchRefusal("launch_already_reserved");
    }

    throw err;
  }

  log.info(
    { runId, worktreeRevived, actor: args.actor.type },
    "run reopened Done -> Review",
  );

  return { status: "Review", worktreeRevived };
}
