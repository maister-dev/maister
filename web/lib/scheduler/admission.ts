import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db as HostDb } from "@/lib/execution-host/db";
import type { HostCapacityWaitReason } from "@/lib/execution-host/host-capacity";
import type { PoolCapFence } from "@/lib/scheduler/capacity";
import type { DispatchFn } from "./promotion-dispatch";

import { and, count, eq, inArray, ne, sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { projects, runs, tasks } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { getLatestAssignment } from "@/lib/execution-host/assignments";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  readHostCapacityWaitReason,
  reserveRunHostCapacity,
} from "@/lib/execution-host/host-capacity";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";
import {
  countLiveAutoFlowRuns,
  countOutstandingC2Claims,
} from "@/lib/scheduler/c2-eligibility";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForRun,
} from "@/lib/scheduler/attachment-capacity";
import {
  countLiveRuns,
  effectivePoolCap,
  POOL_RUN_KINDS,
  poolForRunKind,
} from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { assignmentBudgetAllowsDispatchSql } from "@/lib/specialist-assignments/delegated-budget";
import {
  projectShareAllowsC2,
  reserveAllowsC2,
} from "@/lib/tasks/admission-selector";
import { prepareTaskLaunchFirstDispatch } from "@/lib/tasks/launch-first-dispatch";
import {
  resolveAutoReserve,
  resolveEdgeDrain,
  resolveMaxInFlightAuto,
} from "@/lib/tasks/queue-settings";
import { admitConditionWaitResume } from "@/lib/waits/lifecycle";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

import {
  assertPromotedHostCapacity,
  orchestratorActiveChildrenAtCap,
  pendingContinuationAvailable,
  pendingContinuationOrder,
  pendingWaitColumn,
  queuedRunFifo,
  scratchPreCreateReadySql,
  sharedWriterSiblingActive,
} from "./promotion-candidates";
import { promoteNextPending } from "./promotion-dispatch";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

export type SchedulerDbInput =
  | HostDb
  | NodePgDatabase<Record<string, never>>
  | Pick<HostDb, "select" | "transaction">;

export type TryStartRunResult =
  | { started: true }
  | {
      started: false;
      queuePosition: number;
      queueReason?: PoolCapFence;
    };

export async function tryStartRun(
  runId: string,
  opts: { db?: SchedulerDbInput } = {},
): Promise<TryStartRunResult> {
  const db = (opts.db ?? getDb()) as HostDb;
  const acceptedDispatch = await prepareTaskLaunchFirstDispatch(db, runId);

  return db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await acceptedDispatch?.lockPrerequisites(tx);

    // Lock `runs` BEFORE any `execution_hosts` lock (readHostCapacityWaitReason /
    // reserveRunHostCapacity) to match `ingestPreparedBatch` and prevent 40P01 deadlocks.
    const targetRows = await tx
      .select({
        runKind: runs.runKind,
        companyId: runs.companyId,
        projectId: runs.projectId,
        agentLinkId: runs.agentLinkId,
        sourceAgentId: runs.sourceAgentId,
        agentId: runs.agentId,
        taskLaunchIntentId: runs.taskLaunchIntentId,
        waitId: pendingWaitColumn("id").mapWith((v) =>
          typeof v === "string" ? v : null,
        ),
        waitQueuedAt: pendingWaitColumn("queued_at").mapWith(runs.startedAt),
        startedAt: runs.startedAt,
        workspaceMode: runs.workspaceMode,
        rootRunId: runs.rootRunId,
        parentRunId: runs.parentRunId,
        assignmentBudgetAvailable: assignmentBudgetAllowsDispatchSql(
          sql`runs.id`,
        ),
        workspacePreparationReady: workspacePreparationReadySql(sql`runs.id`),
        scratchPreCreateReady: scratchPreCreateReadySql(sql`runs.id`),
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    if (targetRows[0]?.runKind === "scratch") {
      throw new MaisterError(
        "PRECONDITION",
        "Scratch runs must start through scratch admission or C1 promotion",
        { details: { reason: "unsupported_run_kind", runId } },
      );
    }
    const pool = poolForRunKind(targetRows[0]?.runKind ?? "flow");
    const fenced = upgradeMaintenanceEngaged();
    const effective = await effectivePoolCap(tx, pool);
    const cap = fenced ? 0 : effective.cap;

    if (fenced) {
      log.info(
        { runId, pool, reason: "upgrade_maintenance_fence" },
        "tryStartRun → queued by the upgrade maintenance fence",
      );
    }
    if (effective.fence) {
      log.info(
        {
          runId,
          pool,
          reason: effective.fence,
          pressuredForMs: Math.max(
            0,
            Date.now() - (effective.pressuredSince?.getTime() ?? Date.now()),
          ),
        },
        "tryStartRun → queued by host pressure",
      );
    }

    const sharedBlocked =
      targetRows[0]?.workspaceMode === "shared" &&
      !!targetRows[0]?.rootRunId &&
      (await sharedWriterSiblingActive(tx, targetRows[0].rootRunId, runId));

    const activeChildren = targetRows[0]?.parentRunId
      ? await orchestratorActiveChildrenAtCap(
          tx,
          targetRows[0].parentRunId,
          runId,
        )
      : null;
    const activeChildrenBlocked = activeChildren?.atCap === true;
    const assignmentBudgetBlocked =
      targetRows[0]?.assignmentBudgetAvailable === false;

    if (activeChildrenBlocked) {
      log.info(
        {
          childRunId: runId,
          parentRunId: targetRows[0]?.parentRunId,
          active: activeChildren?.active,
          cap: activeChildren?.cap,
        },
        "[delegation.active-cap] queued — parent at its active-children cap",
      );
    }

    const liveCount = await countLiveRuns(tx, pool);
    const attachmentCap = targetRows[0]
      ? await checkAttachmentCapacityForRun(tx, {
          id: runId,
          runKind: targetRows[0].runKind,
          companyId: targetRows[0].companyId,
          projectId: targetRows[0].projectId,
          agentLinkId: targetRows[0].agentLinkId,
          sourceAgentId: targetRows[0].sourceAgentId,
          agentId: targetRows[0].agentId,
          taskLaunchIntentId: targetRows[0].taskLaunchIntentId,
        })
      : null;
    const attachmentBlocked = attachmentCap !== null && !attachmentCap.available;

    log.debug(
      {
        runId,
        pool,
        liveCount,
        cap,
        sharedBlocked,
        activeChildrenBlocked,
        attachmentLinkId: attachmentCap?.linkId ?? null,
        attachmentUsed: attachmentCap?.used ?? null,
        attachmentLimit: attachmentCap?.limit ?? null,
        attachmentOwnDebit: attachmentCap?.ownDebit ?? null,
        attachmentBlocked,
      },
      "tryStartRun cap-check",
    );
    let automaticAllowed = true;

    if (acceptedDispatch?.automaticDrain === true) {
      const [project] = await tx
        .select({ taskQueueSettings: projects.taskQueueSettings })
        .from(projects)
        .where(eq(projects.id, acceptedDispatch.projectId));
      const ownReservation = acceptedDispatch.ownsCapacity ? 1 : 0;

      automaticAllowed =
        resolveEdgeDrain(project ?? {}) &&
        (pool !== "flow" ||
          reserveAllowsC2(
            liveCount -
              ownReservation +
              (await countOutstandingC2Claims(tx, pool)),
            cap,
            resolveAutoReserve(),
          )) &&
        projectShareAllowsC2(
          (await countLiveAutoFlowRuns(tx, acceptedDispatch.projectId)) - 1,
          resolveMaxInFlightAuto(project ?? {}),
        );
    }

    const pendingWait =
      targetRows[0]?.waitId && targetRows[0].projectId
        ? {
            waitId: targetRows[0].waitId,
            projectId: targetRows[0].projectId,
            runId,
          }
        : null;

    let hostCapacityReason: HostCapacityWaitReason | null = null;

    if (
      automaticAllowed &&
      !attachmentBlocked &&
      !sharedBlocked &&
      !activeChildrenBlocked &&
      !assignmentBudgetBlocked &&
      targetRows[0]?.workspacePreparationReady !== false &&
      targetRows[0]?.scratchPreCreateReady !== false &&
      liveCount - (acceptedDispatch?.ownsCapacity ? 1 : 0) < cap
    ) {
      if (pendingWait) {
        const [head] = await tx
          .select({ id: runs.id })
          .from(runs)
          .leftJoin(tasks, eq(runs.taskId, tasks.id))
          .where(pendingContinuationAvailable(tx, pool))
          .orderBy(...pendingContinuationOrder())
          .limit(1);

        if (head?.id === runId) {
          const owner = await getLatestAssignment(tx, runId);

          hostCapacityReason = owner
            ? await readHostCapacityWaitReason(
                tx,
                owner.executionHostId,
                owner.state === "active" ? owner.id : undefined,
              )
            : null;
          if (
            !hostCapacityReason &&
            (await admitConditionWaitResume(tx, pendingWait))
          ) {
            await assertPromotedHostCapacity(tx, runId);

            return { started: true } satisfies TryStartRunResult;
          }
        }
      } else if (
        !(hostCapacityReason = await reserveRunHostCapacity(tx, runId))
      ) {
        await acceptedDispatch?.apply(tx);
        const startedRows = await tx
          .update(runs)
          .set({ status: "Running", startedAt: new Date() })
          .where(
            and(
              eq(runs.id, runId),
              eq(runs.status, "Pending"),
              ne(runs.runKind, "scratch"),
              workspacePreparationReadySql(sql`runs.id`),
              scratchPreCreateReadySql(sql`runs.id`),
              assignmentBudgetAllowsDispatchSql(sql`runs.id`),
            ),
          )
          .returning({ projectId: runs.projectId });

        if (startedRows[0]?.projectId != null) {
          await emitWebhookEvent({
            db: tx,
            type: "run.started",
            projectId: startedRows[0].projectId,
            runId,
            data: { trigger: "direct" },
          });
        }

        if (startedRows.length === 0)
          throw new MaisterError(
            "CONFLICT",
            "Run state changed before dispatch",
            { details: { reason: "run_state_changed", runId } },
          );

        log.info({ runId, pool, liveCount, cap }, "tryStartRun → started");

        return { started: true } satisfies TryStartRunResult;
      }
    }

    const queueReason =
      hostCapacityReason ??
      (attachmentBlocked ? ATTACHMENT_CAPACITY_WAIT_REASON : undefined) ??
      effective.fence;

    await acceptedDispatch?.releaseCapacity(tx, queueReason ?? undefined);

    const targetStartedAt =
      targetRows[0]?.waitQueuedAt ?? targetRows[0]?.startedAt ?? new Date();
    const aheadRows = await tx
      .select({ count: count() })
      .from(runs)
      .where(
        and(
          eq(runs.status, "Pending"),
          inArray(runs.runKind, POOL_RUN_KINDS[pool]),
          sql`${queuedRunFifo} < ${targetStartedAt}`,
        ),
      );

    const queuePosition = Number(aheadRows[0]?.count ?? 0) + 1;

    log.info(
      {
        runId,
        pool,
        liveCount,
        cap,
        queuePosition,
        fence: queueReason,
        attachmentBlocked,
        assignmentBudgetBlocked,
      },
      "tryStartRun → queued",
    );

    return {
      started: false,
      queuePosition,
      ...(queueReason ? { queueReason } : {}),
    } satisfies TryStartRunResult;
  });
}

// M8 D2: NeedsInputIdle does NOT count toward the cap.
export type ReleaseSlotOnIdleOptions = {
  runId: string;
  db?: SchedulerDbInput;
  runFlow?: DispatchFn;
};

export async function releaseSlotOnIdle(
  opts: ReleaseSlotOnIdleOptions,
): Promise<{ promotedRunId: string | null }> {
  log.debug(
    { runId: opts.runId },
    "releaseSlotOnIdle — NeedsInputIdle transition freed scheduler slot",
  );

  const db = (opts.db ?? getDb()) as HostDb;
  const rows = await db
    .select({ runKind: runs.runKind })
    .from(runs)
    .where(eq(runs.id, opts.runId));
  const pool = poolForRunKind(rows[0]?.runKind ?? "flow");
  runEventWakeBus.wakeProjection();
  const { promotedRunId } = await promoteNextPending({
    db: opts.db,
    runFlow: opts.runFlow,
    pool,
  });

  return { promotedRunId };
}
