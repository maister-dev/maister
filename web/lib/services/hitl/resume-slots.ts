import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { AgentResumeClaim, HitlDb } from "./types";

import { and, eq, inArray, sql } from "drizzle-orm";

import { log } from "./shared";

import {
  readAgentPermissionResume,
  reconcileAgentPermissionResume,
} from "@/lib/agents/permission-resume";
import { runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  createExecutionHosts,
  releaseAssignmentForRun,
  type ExecutionHosts,
} from "@/lib/execution-host";
import {
  readHostCapacityWaitReason,
  reserveRunHostCapacity,
} from "@/lib/execution-host/host-capacity";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import { runFlow } from "@/lib/flows/runner";
import {
  claimAgentIdleResumeInTransaction,
  markResumed,
} from "@/lib/runs/state-transitions";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

type PlacementHost = Awaited<ReturnType<typeof resolveRunPlacementHost>>;

export type AgentIdleSlotClaimResult =
  | { outcome: "claimed"; assignmentId: string | null }
  | { outcome: "queued" }
  | { outcome: "pending-evidence" }
  | { outcome: "noop" };

/**
 * Shared transactional HPL-02 host-capacity + agent pool cap + SAVEPOINT
 * slot-reservation claim for `NeedsInputIdle` agent runs. Must be called under
 * `takeSchedulerLock(tx)`.
 */
export async function claimAgentIdleSlotInTx(
  tx: Db,
  opts: {
    runId: string;
    placementHost: PlacementHost;
    recordSuccessAudit?: (tx: Db) => Promise<void>;
  },
): Promise<AgentIdleSlotClaimResult> {
  const { runId, placementHost, recordSuccessAudit } = opts;
  const hostWait = await readHostCapacityWaitReason(tx, placementHost.id);

  if (
    hostWait ||
    (await countLiveRuns(tx, "agent")) >=
      (await effectivePoolCap(tx, "agent")).cap
  ) {
    await tx
      .update(runs)
      .set({
        resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
    await recordSuccessAudit?.(tx);
    if (hostWait) {
      log.debug(
        { runId, hostId: placementHost.id, waitReason: hostWait },
        "agent idle resume deferred by host capacity or availability",
      );
    }

    return { outcome: "queued" };
  }

  // ADR-166 D3: the idle wake is a new driver generation, minted inside
  // this claim. Guard capacity reservation with a SAVEPOINT so refusal
  // never leaks a mutated checkpointAt, burned epoch, or bound handoff.
  await tx.execute(sql`SAVEPOINT agent_idle_resume_claim`);
  const claim = await claimAgentIdleResumeInTransaction(tx, runId, {
    placement: { host: placementHost },
    ...(recordSuccessAudit ? { recordSuccessAudit } : {}),
  });

  if (claim.ok) {
    const capacityWait = await reserveRunHostCapacity(tx, runId);

    if (capacityWait) {
      await tx.execute(sql`ROLLBACK TO SAVEPOINT agent_idle_resume_claim`);
      await tx.execute(sql`RELEASE SAVEPOINT agent_idle_resume_claim`);
      await tx
        .update(runs)
        .set({
          resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
        })
        .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
      await recordSuccessAudit?.(tx);
      log.warn(
        { runId, hostId: placementHost.id, waitReason: capacityWait },
        "agent idle resume deferred after host capacity reservation refusal",
      );

      return { outcome: "queued" };
    }
  }
  await tx.execute(sql`RELEASE SAVEPOINT agent_idle_resume_claim`);

  if (claim.ok) {
    return {
      outcome: "claimed",
      assignmentId: claim.assignment?.id ?? null,
    };
  }

  return claim.reason === "pending-evidence"
    ? { outcome: "pending-evidence" }
    : { outcome: "noop" };
}

// Schedule a runner wake-up for a delivered HITL row. Called from both
// the first-success path and the same-payload retry path so a process
// restart between Phase 3 commit and the original microtask cannot
// strand the run in NeedsInput.
export function scheduleResume(runId: string): void {
  queueMicrotask(
    () =>
      void runFlow(runId).catch((err: unknown) =>
        log.error(
          {
            runId,
            code: isMaisterError(err) ? err.code : undefined,
            reason: isMaisterError(err) ? err.details?.reason : undefined,
            err: err instanceof Error ? err.message : String(err),
          },
          "background runFlow on resume failed",
        ),
      ),
  );
}

export async function claimGraphResumeSlot(
  db: Db,
  runId: string,
  executionHosts?: ExecutionHosts,
): Promise<"ready" | "queued" | "noop"> {
  const placementHost = await resolveRunPlacementHost(db, runId, {
    transport: executionHosts?.transport,
  });

  return db.transaction(async (tx) => {
    await takeSchedulerLock(tx);

    const [current]: Array<{ status: string }> = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId));

    if (!current) return "noop";

    if (current.status === "NeedsInput") return "ready";

    if (current.status !== "NeedsInputIdle") return "noop";

    if (
      (await countLiveRuns(tx, "flow")) >=
      (await effectivePoolCap(tx, "flow")).cap
    ) {
      await tx
        .update(runs)
        .set({
          resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
        })
        .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));

      return "queued";
    }

    const resumed = await markResumed(runId, {
      db: tx,
      placement: { host: placementHost },
    });

    if (!resumed.ok) return "noop";
    await tx
      .update(runs)
      .set({ resumeRequestedAt: null, keepaliveUntil: null })
      .where(eq(runs.id, runId));

    return "ready";
  });
}

// ADR-121 (INV-1): cap-safe agent idle-resume claim, shared by the hook_trip
// (claimAndResumeAgentRun) and budget-raise (scheduleBudgetBreachResume) wakes —
// the same D2 over-cap bypass T14 closed on the permission idle-resume path.
export async function claimAgentResumeSlot(
  dbInput: HitlDb,
  runId: string,
  executionHosts?: ExecutionHosts,
): Promise<AgentResumeClaim> {
  const db = dbInput as Db;
  const hosts = executionHosts ?? createExecutionHosts({ db });
  const [current] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  let placementHost: Awaited<ReturnType<typeof resolveRunPlacementHost>>;

  try {
    placementHost = await resolveRunPlacementHost(db, runId, {
      transport: hosts.transport,
    });
  } catch (err) {
    const reason = isMaisterError(err) ? err.details?.reason : undefined;

    if (
      isMaisterError(err) &&
      err.code === "EXECUTOR_UNAVAILABLE" &&
      (reason === "host_channel_unavailable" ||
        reason === "host_unavailable") &&
      (current?.status === "NeedsInputIdle" || current?.status === "NeedsInput")
    ) {
      await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        await tx
          .update(runs)
          .set({
            resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
          })
          .where(
            and(
              eq(runs.id, runId),
              inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
            ),
          );
      });
      log.debug(
        { runId, waitReason: reason },
        "agent resume deferred while assigned execution host channel is unavailable",
      );

      return { outcome: "queued" };
    }
    throw err;
  }

  if (current?.status === "NeedsInputIdle" || current?.status === "NeedsInput")
    await reconcileAgentPermissionResume(db, runId, hosts.transport);

  return db.transaction(async (tx): Promise<AgentResumeClaim> => {
    await takeSchedulerLock(tx);

    const [cur]: Array<{
      status: string;
      executionAssignmentId: string | null;
    }> = await tx
      .select({
        status: runs.status,
        executionAssignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    if (!cur) return { outcome: "noop" };

    // NeedsInput holds the slot — flip directly, no cap gate needed.
    if (cur.status === "NeedsInput") {
      const handoff = await readAgentPermissionResume(tx, runId);

      if (handoff?.kind === "pending") {
        await tx
          .update(runs)
          .set({
            resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
          })
          .where(eq(runs.id, runId));

        return { outcome: "queued" };
      }
      if (handoff?.kind === "ready" && handoff.source.pause) {
        await tx
          .update(runs)
          .set({ status: "NeedsInputIdle", checkpointAt: new Date() })
          .where(eq(runs.id, runId));
        await releaseAssignmentForRun(tx, runId, "checkpointed");
        const hostWait = await readHostCapacityWaitReason(tx, placementHost.id);

        if (hostWait) {
          await tx
            .update(runs)
            .set({
              resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
            })
            .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
          log.debug(
            { runId, hostId: placementHost.id, waitReason: hostWait },
            "agent resume deferred by host capacity or availability",
          );

          return { outcome: "queued" };
        }
        await tx.execute(sql`SAVEPOINT agent_resume_claim`);
        const claim = await claimAgentIdleResumeInTransaction(tx, runId, {
          placement: { host: placementHost },
        });

        if (claim.ok) {
          const capacityWait = await reserveRunHostCapacity(tx, runId);

          if (capacityWait) {
            await tx.execute(sql`ROLLBACK TO SAVEPOINT agent_resume_claim`);
            await tx.execute(sql`RELEASE SAVEPOINT agent_resume_claim`);
            await tx
              .update(runs)
              .set({
                resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
              })
              .where(
                and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")),
              );
            log.warn(
              { runId, hostId: placementHost.id, waitReason: capacityWait },
              "agent resume deferred after host capacity reservation refusal",
            );

            return { outcome: "queued" };
          }
        }
        await tx.execute(sql`RELEASE SAVEPOINT agent_resume_claim`);

        return claim.ok
          ? { outcome: "claimed", assignmentId: claim.assignment?.id ?? null }
          : { outcome: "noop" };
      }
      const flipped = await tx
        .update(runs)
        .set({ status: "Running", keepaliveUntil: null, checkpointAt: null })
        .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInput")))
        .returning({ id: runs.id });

      return flipped.length > 0
        ? { outcome: "claimed", assignmentId: cur.executionAssignmentId }
        : { outcome: "noop" };
    }

    // NeedsInputIdle freed the slot — cap-gate the reclaim (INV-1 + HPL-02 host slot cap).
    if (cur.status === "NeedsInputIdle") {
      const idleClaim = await claimAgentIdleSlotInTx(tx, {
        runId,
        placementHost,
      });

      return idleClaim.outcome === "pending-evidence"
        ? { outcome: "noop" }
        : idleClaim;
    }

    return { outcome: "noop" };
  });
}

// ADR-108 (M40): idempotent agent hook_trip resume claim. The agent run is left
// NeedsInput|NeedsInputIdle through the response tx; the claim happens HERE, off
// the response path (the runner — not the response tx — owns the transition,
// mirroring runFlow for a flow run). Cap-safe via claimAgentResumeSlot (ADR-121
// INV-1): at cap a checkpointed run defers to the C3 admission gate instead of
// bypassing the agent pool cap. Called from BOTH the first-success path and the
// already-delivered retry so a process restart between the respondedAt commit and
// the original claim cannot strand the run. The post-claim crash window (Running,
// no live session yet) is recovered by the crash-reconcile sweep, as for any run.
export function claimAndResumeAgentRun(runId: string, db: Db): void {
  void (async () => {
    const claim = await claimAgentResumeSlot(db, runId);

    if (claim.outcome === "queued") {
      log.info(
        { runId },
        "agent hook_trip resume — agent pool at cap; deferred (resume_requested_at stamped, gate will admit)",
      );

      return;
    }

    if (claim.outcome === "noop") {
      log.debug(
        { runId },
        "agent hook_trip resume — run already advanced, no re-claim",
      );

      return;
    }

    const { startAgentSession } = await import("@/lib/agents/launch");

    await startAgentSession(runId, { db, assignmentId: claim.assignmentId });
  })().catch((err: unknown) =>
    log.error(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "agent hook_trip resume failed",
    ),
  );
}

// Wake a run after a budget raise (ADR-106 M39 Phase 5).
export async function scheduleBudgetBreachResume(args: {
  db: Db;
  executionHosts: ExecutionHosts;
  runId: string;
  runKind: string;
  stepId: string;
}): Promise<void> {
  const { db, executionHosts, runId, runKind, stepId } = args;

  if (runKind === "agent") {
    // ADR-121 (INV-1): cap-safe reclaim — at cap a checkpointed run defers to the
    // C3 admission gate instead of bypassing the agent pool cap.
    const claim = await claimAgentResumeSlot(db, runId);

    if (claim.outcome === "queued") {
      log.info(
        { runId },
        "agent budget-raise resume — agent pool at cap; deferred (resume_requested_at stamped, gate will admit)",
      );

      return;
    }

    if (claim.outcome === "noop") return;
    const { startAgentSession } = await import("@/lib/agents/launch");

    queueMicrotask(() => {
      void startAgentSession(runId, {
        db,
        assignmentId: claim.assignmentId,
      }).catch((err: unknown) =>
        log.error(
          { runId, err: err instanceof Error ? err.message : String(err) },
          "agent budget-raise resume failed",
        ),
      );
    });

    return;
  }

  // flow: the paused status decides the resume path.
  const [cur] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  if (cur?.status === "NeedsInputIdle") {
    const { resumeRun } = await import("@/lib/runs/resume");
    const { scheduleResumedSessionDrive } =
      await import("@/lib/runs/resume-driver");
    const r = await resumeRun(runId, { db, executionHosts });

    if (r.ok) {
      scheduleResumedSessionDrive({
        runId,
        db,
        supervisorSessionId: r.newSupervisorSessionId,
        acpSessionId: r.acpSessionId,
        stepId,
        executionHosts,
        assignmentId: r.assignmentId,
      });
    }

    return;
  }

  // flow + NeedsInput (escalate): runFlow claims NeedsInput→Running.
  scheduleResume(runId);
}
