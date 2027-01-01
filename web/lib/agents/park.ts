import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ParkedWritableWorktreeSnapshot } from "./writable-resume-snapshot";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { agentTurns, runs } from "@/lib/db/schema";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import { releaseSlotOnIdle } from "@/lib/scheduler";

const log = pino({
  name: "agent-park",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AgentParkApplication =
  | Readonly<{ parked: false }>
  | Readonly<{
      parked: true;
      checkpointAt: Date;
      assignmentId: string | null;
    }>;

/** DB-only park; owned callers lock their exact turn before this transition. */
export async function applyPersistentAgentPark(
  tx: Db,
  runId: string,
): Promise<AgentParkApplication> {
  return applyAgentPark(tx, runId);
}

/** ADR-183 D-M3: the host-pressure park is the persistent park for ANY agent
 * run — a one-shot run parked by its host is not done, it is interrupted — and
 * asks for a resume even if its interrupted turn left no queued successor.
 * An unrepresentable checkout releases capacity without scheduling a wake. */
export async function applyAgentPark(
  tx: Db,
  runId: string,
  opts?: { cause: "host_pressure"; workspaceLimit?: ParkedWritableWorktreeSnapshot["limitAxis"] },
): Promise<AgentParkApplication> {
  const [current] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update");

  if (current && (await currentBudgetTermination(tx, current))) {
    log.info(
      { runId, cause: opts?.cause ?? "persistent" },
      "[FIX] agent park retained for budget stop owner",
    );

    return { parked: false };
  }
  const queuedSince = sql`(SELECT min(${agentTurns.createdAt}) FROM ${agentTurns}
        WHERE ${agentTurns.runId} = ${runId} AND ${agentTurns.state} = 'queued')`;
  const hostPark = opts?.cause === "host_pressure";
  const [parked] = await tx
    .update(runs)
    .set({
      status: "NeedsInputIdle",
      checkpointAt: new Date(),
      keepaliveUntil: null,
      resumeRequestedAt: opts?.workspaceLimit
        ? null
        : hostPark
          ? sql`coalesce(${queuedSince}, clock_timestamp())`
          : queuedSince,
    })
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.runKind, "agent"),
        ...(hostPark ? [] : [eq(runs.persistent, true)]),
        eq(runs.status, "Running"),
      ),
    )
    .returning({
      checkpointAt: runs.checkpointAt,
      assignmentId: runs.executionAssignmentId,
    });

  if (!parked?.checkpointAt) return { parked: false };
  await releaseAssignmentForRun(tx, runId, "parked");
  if (opts?.workspaceLimit)
    log.warn(
      { runId, assignmentId: parked.assignmentId, limitAxis: opts.workspaceLimit },
      "[FIX] Host pressure park retained without a writable resume",
    );

  return {
    parked: true,
    checkpointAt: parked.checkpointAt,
    assignmentId: parked.assignmentId,
  };
}

/** Scheduler hint; the agent tick independently retries durable queued work. */
export async function afterPersistentAgentPark(
  db: Db,
  runId: string,
  application: AgentParkApplication,
): Promise<void> {
  if (!application.parked) return;
  const [current] = await db.select().from(runs).where(eq(runs.id, runId));

  if (
    current?.status !== "NeedsInputIdle" ||
    current.executionAssignmentId !== application.assignmentId ||
    current.checkpointAt?.getTime() !== application.checkpointAt.getTime()
  )
    return;
  await releaseSlotOnIdle({ runId, db });
  log.info(
    { runId, assignmentId: application.assignmentId },
    "persistent-agent-parked",
  );
}
