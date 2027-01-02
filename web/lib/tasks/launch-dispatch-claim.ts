import "server-only";

import { requireLocalProjectPath } from "@/lib/project-source";

import type { Db } from "@/lib/execution-host/db";
import type {
  TaskLaunchPreparationIdentity,
  TaskLaunchFlowPreparationIdentity,
  TaskLaunchAddressedFlowPreparationIdentity,
  TaskLaunchAddressedAgentPreparationIdentity,
  TaskLaunchAgentPreparationIdentity,
  TaskLaunchPreparationPhase,
} from "./launch-types";

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { assertTaskAgentSharedRootCurrent } from "./launch-agent-resolution";
import { lockTaskLaunchExecutionParent } from "./launch-parent-admission";
import { isAutomaticTaskLaunchDrain } from "./launch-capacity";
import { automaticAgentTargetEligibilityPredicate } from "./qualification-predicates";
import { assertTaskLaunchDispatchAuthority } from "./launch-dispatch-authority";
import {
  lockTaskLaunchReservation,
  lockTaskLaunchBoundRun,
} from "./launch-locks";
import { emitTaskLaunchChanged } from "./launch-events";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { isManualTriageHold } from "./manual-launch-hold";

import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertLaunchIsolationBeforePreparation } from "@/lib/execution-isolation/preflight";
import { taskIsolationCapture } from "@/lib/execution-host/operation-demand";
import { admitDelegatedChild } from "@/lib/orchestrator/admission";
import {
  projects,
  tasks,
  taskLaunchIntents,
  taskLaunchRequests,
  runs,
  workspaces,
} from "@/lib/db/schema";
import {
  agentWorkdirPath,
  agentWorktreeBranchName,
  sharedAgentWorktreePath,
  agentReadOnlyWorkdirPath,
} from "@/lib/agents/workspace-paths";
import { findSharedTreeWorkspace } from "@/lib/runs/shared-tree";
import { runtimeRoot } from "@/lib/runtime-root";
import { worktreesRoot } from "@/lib/instance-config";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForIntent,
} from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import {
  countLiveAutoFlowRuns,
  countOutstandingC2Claims,
} from "@/lib/scheduler/c2-eligibility";
import {
  resolveAutoReserve,
  resolveEdgeDrain,
  resolveMaxInFlightAuto,
} from "@/lib/tasks/queue-settings";
import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  assertValidBranchContinuationWitness,
  branchContinuationReferenceDigests,
} from "@/lib/workbench-git/branch-continuation";
import { effectiveTaskLaunchHostId, releaseUnboundTaskLaunchReservation, reserveTaskLaunchHost, selectTaskLaunchHost } from "@/lib/execution-host/project-placement";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { localHostPressuredSince } from "@/lib/execution-host/host-pressure";

const claimAuthority = Symbol("claimed task launch");
const LEASE_SECONDS = 60;
const log = pino({
  name: "task-launch-claim",
  level: process.env.LOG_LEVEL ?? "info",
});

export type TaskLaunchClaim = Readonly<{
  [claimAuthority]: true;
  intentId: string;
  taskId: string;
  projectId: string;
  leaseToken: string;
  identity: TaskLaunchPreparationIdentity;
}>;

export type TaskLaunchFlowClaim = Omit<TaskLaunchClaim, "identity"> &
  Readonly<{ identity: TaskLaunchFlowPreparationIdentity }>;
export type TaskLaunchFlowPreparationClaim = Omit<TaskLaunchClaim, "identity"> &
  Readonly<{
    identity:
      | TaskLaunchFlowPreparationIdentity
      | TaskLaunchAddressedFlowPreparationIdentity;
  }>;
export type TaskLaunchAgentClaim = Omit<TaskLaunchClaim, "identity"> &
  Readonly<{
    identity: TaskLaunchAgentPreparationIdentity | TaskLaunchAddressedAgentPreparationIdentity;
  }>;
export function assertTaskLaunchFlowClaim(
  claim: TaskLaunchClaim,
): asserts claim is TaskLaunchFlowClaim {
  assertClaim(claim);
  if (claim.identity.version !== 1)
    throw launchRefusal("launch_target_unsupported", "PRECONDITION");
}
export function assertTaskLaunchFlowPreparationClaim(
  claim: TaskLaunchClaim,
): asserts claim is TaskLaunchFlowPreparationClaim {
  assertClaim(claim);
  if (claim.identity.version !== 1 && claim.identity.version !== 3)
    throw launchRefusal("launch_target_unsupported", "PRECONDITION");
}
export function assertTaskLaunchAgentClaim(
  claim: TaskLaunchClaim,
): asserts claim is TaskLaunchAgentClaim {
  assertClaim(claim);
  if (claim.identity.version !== 2 && claim.identity.version !== 4)
    throw launchRefusal("launch_target_unsupported", "PRECONDITION");
}

function assertClaim(claim: TaskLaunchClaim): void {
  if (claim?.[claimAuthority] !== true)
    throw launchRefusal("launch_worker_fenced");
}

/** Pure SQL ownership check; callers keep filesystem and Git effects outside this transaction. */
export async function lockedTaskLaunchClaim(
  db: Db,
  claim: TaskLaunchClaim,
): Promise<typeof taskLaunchIntents.$inferSelect> {
  assertClaim(claim);
  const [intent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.id, claim.intentId),
        eq(taskLaunchIntents.state, "preparing"),
        eq(taskLaunchIntents.leaseToken, claim.leaseToken),
        sql`${taskLaunchIntents.leaseExpiresAt}>clock_timestamp()`,
        isNull(taskLaunchIntents.dispatchCommittedAt),
      ),
    )
    .for("update");

  if (
    !intent ||
    intent.taskId !== claim.taskId ||
    intent.projectId !== claim.projectId ||
    intent.preparationIdentity?.incarnationId !== claim.identity.incarnationId
  )
    throw launchRefusal("launch_worker_fenced");

  return intent;
}

export async function claimTaskLaunchIntent(
  db: Db,
  intentId: string,
): Promise<TaskLaunchClaim | null> {
  const [initial] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, intentId));

  if (!initial || !["queued", "preparing"].includes(initial.state)) return null;
  await assertTaskLaunchDispatchAuthority(db, initial);
  return db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    // Project and link opt-outs disarm tasks under a project write lock.
    // Take the matching share before any Run, request or task row.
    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, initial.projectId))
      .for("share");

    if (!project) throw launchRefusal("launch_task_missing", "PRECONDITION");
    const localParent = () =>
      path.resolve(
        requireLocalProjectPath(project.repoPath, "tasks/launch-dispatch-claim"),
      );

    await lockTaskLaunchExecutionParent(tx, initial);
    await lockTaskLaunchReservation(tx, initial.taskId);
    await lockTaskLaunchBoundRun(tx, initial.id);
    const [intent] = await tx
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, intentId))
      .for("update");
    const [task] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, initial.taskId))
      .for("update");

    if (
      !intent ||
      !task ||
      intent.dispatchCommittedAt ||
      !["queued", "preparing"].includes(intent.state)
    )
      return null;
    if (intent.runId) {
      const [bound] = await tx
        .select()
        .from(runs)
        .where(eq(runs.id, intent.runId));

      if (
        !bound ||
        bound.status !== "Pending" ||
        intent.preparationPhase !== "run_bound" ||
        intent.preparationIdentity?.runId !== bound.id ||
        bound.taskLaunchIntentId !== intent.id
      )
        throw launchRefusal("launch_input_snapshot_incomplete", "PRECONDITION");
    }
    const due = await tx.execute<{
      eligible: boolean;
    }>(sql`SELECT (${intent.state}='queued' AND ${intent.dueAt}::timestamptz<=clock_timestamp()
      OR ${intent.state}='preparing' AND ${intent.leaseExpiresAt}::timestamptz<=clock_timestamp()) eligible`);

    if (!due.rows[0]?.eligible) return null;
    await assertTaskLaunchDispatchAuthority(tx, intent);
    if (task.queuePaused) throw launchRefusal("queue_paused", "PRECONDITION");
    if (isManualTriageHold(task))
      throw launchRefusal("launch_task_held", "PRECONDITION");
    if (
      intent.executionWitness?.role === "primary" &&
      intent.executionWitness.targetKind === "agent"
    ) {
      if (intent.reservationLane !== "ordinary") {
        throw launchRefusal("concurrent_primary_agent_forbidden", "CONFLICT");
      }
      if (
        task.assignedAgentLinkId !== intent.executionWitness.attachmentId ||
        task.targetRevision !== intent.executionWitness.targetRevision
      ) {
        throw launchRefusal("assignment_changed", "CONFLICT");
      }
      if (isAutomaticTaskLaunchDrain(intent)) {
        const [armed] = await tx.select({ id: tasks.id }).from(tasks)
          .where(and(eq(tasks.id, task.id), automaticAgentTargetEligibilityPredicate()));
        if (!armed) throw launchRefusal("launch_automation_not_armed", "PRECONDITION");
      }
    }
    const settings = intent.settingsSnapshot;
    await assertTaskLaunchIsolationBeforePreparation(tx, intent);
    const [placementRequest] = await tx.select().from(taskLaunchRequests).where(and(
      eq(taskLaunchRequests.id, intent.id), eq(taskLaunchRequests.policyVersion, 2),
    ));
    if (!placementRequest && !intent.effectiveExecutionHostId && await localHostPressuredSince(tx)) return null;

    if (settings.workspace !== "none" && !settings.baseCommit)
      throw launchRefusal("launch_target_unsupported", "PRECONDITION");
    const parentRunId =
      settings.version === 2
        ? settings.serverExecution?.execution.parentRunId
        : null;

    if (parentRunId && !intent.runId) {
      try {
        await admitDelegatedChild(tx, {
          parentRunId,
          launchIntentId: intent.id,
        });
      } catch (error) {
        if (
          !isMaisterError(error) ||
          error.details?.reason !== "delegation_fanout_exhausted"
        )
          throw error;
        if (!await reacquireTaskLaunchLeaseForDeferral(tx, intent)) return null;
        const [waiting] = await tx
          .update(taskLaunchIntents)
          .set({
            state: "queued",
            stateVersion:
              intent.state === "queued" &&
              intent.reason === "launch_parent_capacity_wait"
                ? intent.stateVersion
                : intent.stateVersion + 1,
            reason: "launch_parent_capacity_wait",
            dueAt: sql`clock_timestamp()+interval '1 second'`,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(taskLaunchIntents.id, intent.id))
          .returning();

        await releaseDeferredReservation(tx, waiting);
        if (waiting.stateVersion !== intent.stateVersion)
          await emitTaskLaunchChanged(tx, waiting, {
            type: "system",
            id: null,
          });

        return null;
      }
    }
    const pool = settings.kind;
    const effective = await effectivePoolCap(tx, pool);
    const live =
      (await countLiveRuns(tx, pool)) +
      (await countOutstandingC2Claims(tx, pool));
    const existingReservation =
      intent.state === "preparing" && intent.preparationIdentity !== null
        ? 1
        : 0;
    const automatic = isAutomaticTaskLaunchDrain(intent);
    const cap = upgradeMaintenanceEngaged() ? 0 : effective.cap;
    const poolAvailable =
      live - existingReservation < cap &&
      (!automatic ||
        (resolveEdgeDrain(project) &&
          (pool !== "flow" ||
            live - existingReservation < cap - resolveAutoReserve()) &&
          (await countLiveAutoFlowRuns(tx, intent.projectId)) -
            existingReservation <
            resolveMaxInFlightAuto(project)));
    const attachmentCap =
      pool === "agent"
        ? await checkAttachmentCapacityForIntent(tx, intent)
        : null;
    const attachmentAvailable = attachmentCap?.available ?? true;
    const available = poolAvailable && attachmentAvailable;

    if (!available) {
      const waitReason = !attachmentAvailable
        ? ATTACHMENT_CAPACITY_WAIT_REASON
        : "launch_capacity_wait";

      if (existingReservation) {
        if (!(await reacquireTaskLaunchLeaseForDeferral(tx, intent)))
          return null;
        const [queued] = await tx
          .update(taskLaunchIntents)
          .set({
            state: "queued",
            stateVersion: intent.stateVersion + 1,
            reason: waitReason,
            dueAt: sql`clock_timestamp()`,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(taskLaunchIntents.id, intent.id))
          .returning();

        log.info(
          {
            intentId: intent.id,
            taskId: intent.taskId,
            projectId: intent.projectId,
            pool,
            linkId: attachmentCap?.linkId ?? null,
            used: attachmentCap?.used ?? null,
            limit: attachmentCap?.limit ?? null,
            ownDebit: attachmentCap?.ownDebit ?? existingReservation,
            reason: waitReason,
          },
          "released task launch preparation slot on capacity wait",
        );
        await releaseDeferredReservation(tx, queued);
        await emitTaskLaunchChanged(tx, queued, { type: "system", id: null });
      } else if (
        !attachmentAvailable &&
        intent.state === "queued" &&
        intent.reason !== ATTACHMENT_CAPACITY_WAIT_REASON
      ) {
        const [waiting] = await tx
          .update(taskLaunchIntents)
          .set({
            reason: ATTACHMENT_CAPACITY_WAIT_REASON,
            stateVersion: intent.stateVersion + 1,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(taskLaunchIntents.id, intent.id))
          .returning();

        await emitTaskLaunchChanged(tx, waiting, { type: "system", id: null });
      }

      return null;
    }
    let identity = intent.preparationIdentity;
    let executionHostId = effectiveTaskLaunchHostId(intent);
    const selection = placementRequest ? await selectTaskLaunchHost(tx, intent, placementRequest) : null;
    if (selection && !selection.candidate) {
      if (!await reacquireTaskLaunchLeaseForDeferral(tx, intent)) return null;
      const [waiting] = await tx.update(taskLaunchIntents).set({
        state: "queued", stateVersion: intent.stateVersion + (intent.reason === selection.reason && intent.state === "queued" ? 0 : 1),
        reason: selection.reason, dueAt: sql`clock_timestamp()+interval '2 seconds'`,
        leaseToken: null, leaseExpiresAt: null, updatedAt: sql`clock_timestamp()`,
      }).where(eq(taskLaunchIntents.id, intent.id)).returning();
      await releaseDeferredReservation(tx, waiting);
      if (waiting.stateVersion !== intent.stateVersion)
        await emitTaskLaunchChanged(tx, waiting, { type: "system", id: null });
      return null;
    }
    executionHostId = selection?.candidate?.hostId ?? executionHostId;

    if (!identity) {
      const fixed =
        settings.version === 2
          ? settings.serverExecution?.fixedAllocation
          : undefined;
      const allocated = fixed
        ? null
        : await tx
            .update(tasks)
            .set({ attemptNumber: sql`${tasks.attemptNumber}+1` })
            .where(eq(tasks.id, task.id))
            .returning({ n: tasks.attemptNumber });
      const attemptNumber = fixed?.taskAttemptNumber ?? allocated?.[0]?.n;

      if (project.sourceKind === "remote" && (!executionHostId || fixed))
        throw launchRefusal("launch_target_unsupported", "PRECONDITION");
      if (
        !attemptNumber ||
        (fixed &&
          (fixed.taskAttemptNumber > task.attemptNumber ||
            fixed.worktreePath !==
              path.join(worktreesRoot(), project.slug, fixed.runId)))
      )
        throw launchRefusal(
          "launch_source_snapshot_incomplete",
          "PRECONDITION",
        );
      const triggerReservation =
        settings.version === 2
          ? settings.serverExecution?.execution.agentTriggerReservation
          : undefined;

      if (
        triggerReservation &&
        (settings.version !== 2 ||
          settings.serverExecution?.kind !== "agent_trigger" ||
          (fixed && fixed.runId !== triggerReservation.runId))
      )
        throw launchRefusal(
          "launch_source_snapshot_incomplete",
          "PRECONDITION",
        );
      const runId = fixed?.runId ?? triggerReservation?.runId ?? randomUUID();

      const common = {
        runId,
        taskAttemptNumber: attemptNumber,
        incarnationId: randomUUID(),
        inputDigest: intent.inputDigest,
        settingsDigest: intent.settingsDigest,
      };

      if (settings.kind === "agent") {
        if (settings.version !== 2 || !settings.agentSnapshot)
          throw launchRefusal(
            "launch_agent_snapshot_incomplete",
            "PRECONDITION",
          );
        const sharedRootRunId =
          settings.workspace === "worktree" &&
          settings.serverExecution?.execution.workspaceMode === "shared"
            ? settings.serverExecution.execution.rootRunId
            : null;

        if (
          settings.serverExecution?.execution.workspaceMode === "shared" &&
          settings.workspace === "worktree" &&
          (!sharedRootRunId || !/^[A-Za-z0-9_-]{1,256}$/.test(sharedRootRunId))
        )
          throw launchRefusal(
            "launch_source_snapshot_incomplete",
            "PRECONDITION",
          );
        if (sharedRootRunId) {
          if (settings.agentSnapshot.sharedRoot?.rootRunId !== sharedRootRunId)
            throw launchRefusal(
              "launch_agent_snapshot_incomplete",
              "PRECONDITION",
            );
          await assertTaskAgentSharedRootCurrent(tx, settings, intent.runId);
        }
        const branch = settings.workspace === "worktree"
          ? (settings.agentSnapshot.sharedRoot?.branch ??
            agentWorktreeBranchName({
              prefix: settings.agentSnapshot.project.branchPrefix ?? "maister/",
              agentId: settings.agentId,
              runId,
            }))
          : null;
        const continuationWitness = settings.returnContext?.branchContinuation
          ? assertValidBranchContinuationWitness(
              settings.returnContext.branchContinuation,
            )
          : null;

        if (continuationWitness) {
          if (
            branch !== null &&
            (branch === continuationWitness.published.branch ||
              branch === continuationWitness.target.branch)
          ) {
            throw new MaisterError(
              "PRECONDITION",
              "Allocated local branch collides with continuation destination or integration target",
              { details: { reason: "ref_separation_violated" } },
            );
          }
          log.debug(
            {
              intentId: intent.id,
              runId,
              localBranch: executionHostId ? null : branch,
              localDetached: Boolean(executionHostId),
              ...branchContinuationReferenceDigests(continuationWitness),
            },
            "verified continuation witness four-ref separation at dispatch claim",
          );
        }

        if (executionHostId) {
          if ((!placementRequest && fixed) || (sharedRootRunId &&
            settings.agentSnapshot.sharedRoot?.address?.hostId !== executionHostId))
            throw launchRefusal("launch_target_unsupported", "PRECONDITION");
          identity = {
            ...common,
            version: 4,
            kind: "agent",
            workspace: settings.workspace,
            executionHostId,
            parentRepoPath: null,
            worktreePath: null,
            runtimePath: null,
            branch,
            baseCommit: settings.baseCommit,
            resourceId: workspaceEvidenceDigest([
              project.id,
              executionHostId,
              settings.agentSnapshot.sharedRoot?.address?.handle ?? runId,
            ]),
          };
        } else {
          const parentRepoPath =
            settings.workspace === "none" ? null : localParent();
          const runtimePath = agentWorkdirPath(project.slug, runId);
          const sharedPath = sharedRootRunId
            ? sharedAgentWorktreePath(project.slug, sharedRootRunId)
            : null;
          const sharedOwner = sharedRootRunId
            ? await findSharedTreeWorkspace(tx, sharedRootRunId)
            : null;
          const [sharedWorkspace] = sharedOwner
            ? await tx
                .select()
                .from(workspaces)
                .where(eq(workspaces.id, sharedOwner.id))
            : [];

          if (
            sharedOwner &&
            (!sharedWorkspace ||
              sharedWorkspace.removedAt ||
              sharedWorkspace.worktreePath !== sharedPath)
          )
            throw launchRefusal("launch_workspace_changed", "PRECONDITION");
          const resourcePath =
            settings.workspace === "repo_read"
              ? settings.agentSnapshot.workspaceRef
                ? agentReadOnlyWorkdirPath(project.slug, runId)
                : localParent()
              : (sharedPath ?? runtimePath);
          const repoScope = parentRepoPath ?? runtimeRoot();

          identity = {
            ...common,
            version: 2,
            kind: "agent",
            workspace: settings.workspace,
            parentRepoPath,
            worktreePath: resourcePath,
            runtimePath,
            branch,
            baseCommit: settings.baseCommit,
            resourceId: createHash("sha256")
              .update(`${repoScope}\0${resourcePath}`)
              .digest("hex"),
          };
        }
      } else if (executionHostId) {
        if (!placementRequest && fixed)
          throw launchRefusal("launch_target_unsupported", "PRECONDITION");
        identity = {
          ...common,
          version: 3,
          executionHostId,
          parentRepoPath: null,
          worktreePath: null,
          branch: fixed?.branch ?? `${project.branchPrefix}task-${task.id}/attempt-${attemptNumber}`,
          baseCommit: settings.baseCommit,
          resourceId: workspaceEvidenceDigest([
            project.id,
            executionHostId,
            runId,
          ]),
        };
      } else {
        const parentRepoPath = localParent();
        const worktreePath =
          fixed?.worktreePath ??
          path.join(worktreesRoot(), project.slug, runId);
        identity = {
          ...common,
          version: 1,
          branch:
            fixed?.branch ??
            `${project.branchPrefix}task-${task.id}/attempt-${attemptNumber}`,
          parentRepoPath,
          worktreePath,
          resourceId: createHash("sha256")
            .update(`${parentRepoPath}\0${worktreePath}`)
            .digest("hex"),
          baseCommit: settings.baseCommit,
        };
      }
      if (selection?.candidate) await reserveTaskLaunchHost(tx, intent, runId, selection.candidate);
    }
    const leaseToken = randomUUID();
    const [claimed] = await tx
      .update(taskLaunchIntents)
      .set({
        state: "preparing",
        stateVersion:
          intent.state === "queued"
            ? intent.stateVersion + 1
            : intent.stateVersion,
        preparationIdentity: identity,
        preparationPhase: intent.preparationPhase ?? "reserved",
        leaseToken,
        reason: null,
        leaseExpiresAt: sql`clock_timestamp()+make_interval(secs=>${LEASE_SECONDS})`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(taskLaunchIntents.id, intent.id))
      .returning();

    if (intent.state !== "preparing")
      await emitTaskLaunchChanged(tx, claimed, { type: "system", id: null });

    return {
      [claimAuthority]: true,
      intentId,
      taskId: task.id,
      projectId: project.id,
      leaseToken,
      identity,
    } satisfies TaskLaunchClaim;
  });
}

/** Recheck the new-allocation floor while allowing an already-bound Run to recover. */
export async function assertTaskLaunchIsolationBeforePreparation(
  db: Db,
  intent: Pick<
    typeof taskLaunchIntents.$inferSelect,
    "runId" | "projectId" | "isolationCaptureVersion" | "settingsSnapshot"
  >,
): Promise<void> {
  if (intent.runId !== null) return;
  const settings = intent.settingsSnapshot;

  await assertLaunchIsolationBeforePreparation(db, {
    projectId: intent.projectId,
    runnerIds: settings.sessions.map(({ runnerId }) => runnerId),
    capture: taskIsolationCapture(intent.isolationCaptureVersion, settings),
  });
}

export async function releaseDeferredReservation(
  tx: Db, intent: typeof taskLaunchIntents.$inferSelect,
): Promise<void> {
  const version = intent.preparationIdentity?.version;

  if (!intent.runId && (version === 3 || version === 4))
    await releaseUnboundTaskLaunchReservation(tx, intent.id);
}

/** Fence the expired writer before publishing a deferral without executing any work. */
export async function reacquireTaskLaunchLeaseForDeferral(
  tx: Db, intent: typeof taskLaunchIntents.$inferSelect,
): Promise<boolean> {
  if (intent.state === "queued") return true;
  if (intent.state !== "preparing") return false;
  const [reclaimed] = await tx.update(taskLaunchIntents).set({
    leaseToken: randomUUID(),
    leaseExpiresAt: sql`clock_timestamp()+make_interval(secs=>${LEASE_SECONDS})`,
    updatedAt: sql`clock_timestamp()`,
  }).where(and(
    eq(taskLaunchIntents.id, intent.id),
    eq(taskLaunchIntents.state, "preparing"),
    eq(taskLaunchIntents.stateVersion, intent.stateVersion),
    sql`${taskLaunchIntents.leaseExpiresAt}<=clock_timestamp()`,
  )).returning({ id: taskLaunchIntents.id });
  return Boolean(reclaimed);
}

export async function renewTaskLaunchClaim(
  db: Db,
  claim: TaskLaunchClaim,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockedTaskLaunchClaim(tx, claim);
    await declareStageDPlacementWriter(tx);
    await tx
      .update(taskLaunchIntents)
      .set({
        leaseExpiresAt: sql`clock_timestamp()+make_interval(secs=>${LEASE_SECONDS})`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(eq(taskLaunchIntents.id, claim.intentId));
  });
}

export async function advanceTaskLaunchPreparation(
  db: Db,
  claim: TaskLaunchClaim,
  phase: TaskLaunchPreparationPhase,
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockedTaskLaunchClaim(tx, claim);
    await declareStageDPlacementWriter(tx);
    await tx
      .update(taskLaunchIntents)
      .set({ preparationPhase: phase, updatedAt: sql`clock_timestamp()` })
      .where(eq(taskLaunchIntents.id, claim.intentId));
  });
}
