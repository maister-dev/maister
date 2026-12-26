import "server-only";

import type { HitlRequest, NodeAttempt, Run } from "@/lib/db/schema";
import type { Db as LaunchDb } from "@/lib/execution-host/db";
import type {
  HitlActor,
  HitlDb,
  HostPausedInterruptSummary,
  NodeInterruptResumeClaim,
} from "./types";

import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { claimGraphResumeSlot, scheduleResume } from "./resume-slots";
import {
  assertHumanHitlActor,
  isRecord,
  lockHitlRow,
  lockHitlRunForAssignmentClose,
  log,
} from "./shared";

import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { hitlRequests, nodeAttempts, runs, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  createExecutionHosts,
  mintPlacement,
  type ExecutionHosts,
} from "@/lib/execution-host";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import {
  getNodeAttemptsForRun,
  markDownstreamStale,
  markNodeReworked,
  OPERATOR_INTERRUPT_DECISION,
} from "@/lib/flows/graph/ledger";
import { maxOperatorRestarts } from "@/lib/instance-config";
import {
  OPERATOR_CORRECTION_MAX,
  WORKSPACE_POLICY_IDS,
  type NodeInterruptActor,
} from "@/lib/runs/node-interrupt";
import { markResumed } from "@/lib/runs/state-transitions";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import {
  createResumeBackoff,
  RESUME_STUCK_FAILURES,
} from "@/lib/services/host-pressure-resume-backoff";
import { isStoppableRunStatus } from "@/lib/workbench-lifecycle/policy";
import { stopWorkbenchRun } from "@/lib/workbench-lifecycle/service";

type WorkspacePolicy = (typeof WORKSPACE_POLICY_IDS)[number];

function isWorkspacePolicy(value: string): value is WorkspacePolicy {
  return (WORKSPACE_POLICY_IDS as readonly string[]).includes(value);
}

/** ADR-183 N11: resume a parked interrupt on its own attempt. `NeedsInput`
 * still holds its generation and slot; an idle run mints the next generation
 * through `markResumed`, whose hook rebinds the attempt and its ACP handle. */
export async function claimNodeInterruptResume(
  dbInput: HitlDb,
  runId: string,
  executionHosts?: ExecutionHosts,
): Promise<NodeInterruptResumeClaim> {
  const db = dbInput as LaunchDb;
  const [current] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  if (current?.status === "NeedsInput") {
    scheduleResume(runId);

    return "ready";
  }
  if (current?.status !== "NeedsInputIdle") return "noop";
  const hosts = executionHosts ?? createExecutionHosts({ db });
  const placementHost = await resolveRunPlacementHost(db, runId, {
    transport: hosts.transport,
  });
  const claim = await db.transaction(
    async (tx): Promise<NodeInterruptResumeClaim> => {
      await takeSchedulerLock(tx);
      const { cap, fence } = await effectivePoolCap(tx, "flow");

      if ((await countLiveRuns(tx, "flow")) >= cap) {
        log.info(
          { runId, cap, fence },
          "node_interrupt resume deferred — flow pool full or host pressured",
        );

        return "deferred";
      }
      const resumed = await markResumed(runId, {
        db: tx,
        placement: { host: placementHost, transport: hosts.transport },
      });

      return resumed.ok ? "ready" : "noop";
    },
  );

  if (claim === "ready") scheduleResume(runId);

  return claim;
}

/** ADR-183 D-M2: the `resume` answer to a `node_interrupt`, extracted so the
 * operator's route and the sweep's auto-resume apply the SAME transition. */
export async function applyNodeInterruptResume(
  dbInput: HitlDb,
  args: {
    runId: string;
    hitlRequestId: string;
    actor: NodeInterruptActor;
    recordSuccessAudit?: (db: LaunchDb, statusCode: number) => Promise<void>;
    executionHosts?: ExecutionHosts;
  },
): Promise<{
  transition: "resume" | "already-delivered";
  runStatus: string;
  claim: NodeInterruptResumeClaim;
}> {
  const db = dbInput as LaunchDb;
  const { runId, hitlRequestId, actor } = args;
  const answered = await db.transaction(async (tx) => {
    await lockHitlRunForAssignmentClose(tx, runId);
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked || locked.runId !== runId || locked.kind !== "node_interrupt") {
      throw new MaisterError(
        "PRECONDITION",
        `node_interrupt request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      if (!isRecord(locked.response) || locked.response.optionId !== "resume") {
        log.info(
          { runId, hitlRequestId, actorType: actor.type },
          "[FIX] node interrupt resume lost to a different decision",
        );
        if (actor.type === "user") {
          throw new MaisterError(
            "CONFLICT",
            `node_interrupt request ${hitlRequestId} was already answered with a different decision`,
          );
        }
      }

      return "already-delivered" as const;
    }
    const cause =
      (locked.schema as { cause?: unknown } | null)?.cause === "host_pressure"
        ? "host_pressure"
        : "operator";

    await tx
      .update(hitlRequests)
      .set({
        respondedAt: new Date(),
        response: { optionId: "resume", actor, cause },
      })
      .where(eq(hitlRequests.id, hitlRequestId));
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "node_interrupt resumed",
    });
    await args.recordSuccessAudit?.(tx, 202);

    return "resume" as const;
  });
  // A stale open candidate must never wake a Run. The sweep's second query
  // re-drives only the latest answered resume on the current step.
  const claim =
    actor.type === "system" && answered === "already-delivered"
      ? "noop"
      : await claimNodeInterruptResume(db, runId, args.executionHosts);
  const [run] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  return {
    transition: answered,
    runStatus: (run?.status as string | undefined) ?? "NeedsInput",
    claim,
  };
}

// ADR-183 D-M2: at most this many host-paused interrupts are resumed per
// sweep tick, oldest first; a row whose resume throws this many times is left
// to the operator (poison policy — the count is per process).
export const HOST_PRESSURE_RESUME_BATCH = 25;
const interruptResumeBackoff = createResumeBackoff();

function noteInterruptResumeFailure(
  summary: HostPausedInterruptSummary,
  row: { runId: string; hitlRequestId: string },
  err: unknown,
): void {
  const { failures, stuck } = interruptResumeBackoff.failed(row.hitlRequestId);
  const fields = {
    runId: row.runId,
    hitlRequestId: row.hitlRequestId,
    failures,
    err: err instanceof Error ? err.message : String(err),
  };

  log.warn(fields, "run-host-pressure-resume-failed");
  if (stuck) log.error(fields, "run-host-pressure-resume-stuck");
  if (failures >= RESUME_STUCK_FAILURES)
    summary.resumeFailures.push(row.hitlRequestId);
}

/** ADR-183 D-M2 / W4, run by the `system_sweep` after its health sample. */
export async function resumeHostPausedInterrupts(
  dbInput: HitlDb,
  opts: { autoResume: boolean; executionHosts?: ExecutionHosts },
): Promise<HostPausedInterruptSummary> {
  const db = dbInput as LaunchDb;
  const summary: HostPausedInterruptSummary = {
    resumed: 0,
    redriven: 0,
    resumeFailures: [],
  };

  interruptResumeBackoff.startTick();
  if (opts.autoResume) {
    const open: Array<{
      runId: string;
      hitlRequestId: string;
      createdAt: Date;
    }> = await db
      .select({
        runId: hitlRequests.runId,
        hitlRequestId: hitlRequests.id,
        createdAt: hitlRequests.createdAt,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.kind, "node_interrupt"),
          isNull(hitlRequests.respondedAt),
          sql`${hitlRequests.schema}->>'cause' = 'host_pressure'`,
        ),
      )
      .orderBy(asc(hitlRequests.createdAt))
      .limit(HOST_PRESSURE_RESUME_BATCH);

    for (const row of open) {
      if (!interruptResumeBackoff.due(row.hitlRequestId)) continue;
      try {
        const outcome = await applyNodeInterruptResume(db, {
          runId: row.runId,
          hitlRequestId: row.hitlRequestId,
          actor: { type: "system" },
          executionHosts: opts.executionHosts,
        });
        interruptResumeBackoff.succeeded(row.hitlRequestId);
        if (outcome.transition === "already-delivered") continue;
        summary.resumed += 1;
        log.info(
          {
            runId: row.runId,
            hitlRequestId: row.hitlRequestId,
            pressuredForMs: Math.max(0, Date.now() - row.createdAt.getTime()),
          },
          "run-host-pressure-resumed",
        );
      } catch (err) {
        noteInterruptResumeFailure(summary, row, err);
      }
    }
  }

  const answered = await db.execute(sql`
    SELECT r.id AS "runId", h.id AS "hitlRequestId"
      FROM runs r
      JOIN LATERAL (
        SELECT id, kind, step_id, responded_at, response
          FROM hitl_requests
         WHERE run_id = r.id
         ORDER BY created_at DESC
         LIMIT 1
      ) h ON true
     WHERE r.run_kind = 'flow'
       AND r.status IN ('NeedsInput', 'NeedsInputIdle')
       AND h.kind = 'node_interrupt'
       AND h.step_id = r.current_step_id
       AND h.responded_at IS NOT NULL
       AND h.response->>'optionId' = 'resume'
     LIMIT ${HOST_PRESSURE_RESUME_BATCH}
  `);

  for (const row of (answered.rows ?? []) as Array<{
    runId: string;
    hitlRequestId: string;
  }>) {
    if (!interruptResumeBackoff.due(row.hitlRequestId)) continue;
    try {
      if (
        (await claimNodeInterruptResume(db, row.runId, opts.executionHosts)) ===
        "ready"
      )
        summary.redriven += 1;
      interruptResumeBackoff.succeeded(row.hitlRequestId);
    } catch (err) {
      noteInterruptResumeFailure(summary, row, err);
    }
  }

  return summary;
}

async function handleNodeInterruptStop(params: {
  db: LaunchDb;
  runId: string;
  hitlRequestId: string;
  optionId: string;
  startedAt: number;
  recordSuccessAudit?: (db: LaunchDb, statusCode: number) => Promise<void>;
}): Promise<NextResponse> {
  const { db, runId, hitlRequestId, optionId, startedAt, recordSuccessAudit } =
    params;

  const outcome = await db.transaction(async (tx) => {
    const runStatus = await lockHitlRunForAssignmentClose(tx, runId);
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked) {
      throw new MaisterError(
        "PRECONDITION",
        `hitl request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      const stored = (locked.response ?? {}) as { optionId?: string };

      if (stored.optionId !== undefined && stored.optionId !== optionId) {
        throw new MaisterError(
          "CONFLICT",
          `node_interrupt request ${hitlRequestId} was already answered with a different decision`,
        );
      }
      return {
        transition: "already-delivered",
        runStatus,
      } as const;
    }

    await tx
      .update(hitlRequests)
      .set({ respondedAt: new Date(), response: { optionId } })
      .where(eq(hitlRequests.id, hitlRequestId));
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "node_interrupt stopped",
    });
    await recordSuccessAudit?.(tx, 200);

    return { transition: "stop" } as const;
  });

  if (outcome.transition === "already-delivered") {
    if (isStoppableRunStatus(outcome.runStatus)) {
      await stopWorkbenchRun(runId);
    }

    return NextResponse.json(
      { ok: true, runStatus: "Review", idempotent: true },
      { status: 200 },
    );
  }

  await stopWorkbenchRun(runId);

  log.info(
    { runId, hitlRequestId, optionId, latencyMs: Date.now() - startedAt },
    "node_interrupt stopped — delegated to the existing terminal stop",
  );

  return NextResponse.json({ ok: true, runStatus: "Review" }, { status: 200 });
}

async function resolveNodeInterruptRestartContext(params: {
  db: LaunchDb;
  runId: string;
  interruptedNodeId: string;
  targetNodeId: string | undefined;
  workspacePolicy: WorkspacePolicy;
  ledger: NodeAttempt[];
}): Promise<{
  effectiveWorkspacePolicy: WorkspacePolicy;
  resolvedCheckpointRef: string | null;
  resolvedWorktreePath: string | null;
  addressedCheckpoint: string | null;
  staleSet: string[] | null;
}> {
  const {
    db,
    runId,
    interruptedNodeId,
    targetNodeId,
    workspacePolicy,
    ledger,
  } = params;
  let effectiveWorkspacePolicy = workspacePolicy;
  let resolvedCheckpointRef: string | null = null;
  let resolvedWorktreePath: string | null = null;
  let addressedCheckpoint: string | null = null;

  if (workspacePolicy !== "keep") {
    const targetCheckpointRef = (
      ledger.filter(
        (r: { nodeId: string }) => r.nodeId === targetNodeId,
      ) as Array<{ checkpointRef: string | null }>
    )
      .map((r) => r.checkpointRef)
      .filter((ref): ref is string => typeof ref === "string" && ref.length > 0)
      .at(-1);
    const workspaceRows = await db
      .select({
        worktreePath: workspaces.worktreePath,
        ownershipKind: workspaces.ownershipKind,
      })
      .from(workspaces)
      .where(eq(workspaces.runId, runId));

    const worktreePath = workspaceRows[0]?.worktreePath as
      string | null | undefined;

    if (workspaceRows[0]?.ownershipKind === "host_owned") {
      if (!targetCheckpointRef || !targetNodeId)
        throw new MaisterError(
          "CHECKPOINT",
          "The interrupted target has no retained checkpoint",
          {
            details: { reason: "workspace_checkpoint_unknown" },
          },
        );
      addressedCheckpoint = targetCheckpointRef;
    } else if (!targetCheckpointRef || !worktreePath) {
      log.warn(
        { runId, targetNodeId, workspacePolicy },
        "[node-interrupt] no checkpoint_ref for the target — degrading workspace policy to keep",
      );
      effectiveWorkspacePolicy = "keep";
    } else {
      resolvedCheckpointRef = targetCheckpointRef;
      resolvedWorktreePath = worktreePath;
    }
  }

  const staleSet =
    targetNodeId !== interruptedNodeId
      ? await (async () => {
          const target = targetNodeId as string;

          try {
            const { loadRunManifest } =
              await import("@/lib/queries/run-manifest");
            const loaded = await loadRunManifest(runId, db);

            if (!loaded?.manifest) return [target];
            const { compileManifest } =
              await import("@/lib/flows/graph/compile");
            const { downstreamOf } =
              await import("@/lib/flows/graph/runner-graph");

            return [
              target,
              ...downstreamOf(compileManifest(loaded.manifest), target),
            ];
          } catch (err) {
            log.error(
              {
                runId,
                targetNodeId,
                err: err instanceof Error ? err.message : String(err),
              },
              "[node-interrupt] could not derive the downstream stale set — staling the target only",
            );

            return [target];
          }
        })()
      : null;

  return {
    effectiveWorkspacePolicy,
    resolvedCheckpointRef,
    resolvedWorktreePath,
    addressedCheckpoint,
    staleSet,
  };
}

async function claimNodeInterruptRestartInTx(params: {
  db: LaunchDb;
  runId: string;
  hitlRequestId: string;
  optionId: string;
  interruptedNodeId: string;
  targetNodeId: string | undefined;
  effectiveWorkspacePolicy: WorkspacePolicy;
  addressedCheckpoint: string | null;
  staleSet: string[] | null;
  correction: string | undefined;
  actor: HitlActor;
  placementHost: Awaited<ReturnType<typeof resolveRunPlacementHost>>;
  recordSuccessAudit?: (db: LaunchDb, statusCode: number) => Promise<void>;
}) {
  const {
    db,
    runId,
    hitlRequestId,
    optionId,
    interruptedNodeId,
    targetNodeId,
    effectiveWorkspacePolicy,
    addressedCheckpoint,
    staleSet,
    correction,
    actor,
    placementHost,
    recordSuccessAudit,
  } = params;

  return db.transaction(async (tx) => {
    const runStatus = await lockHitlRunForAssignmentClose(tx, runId);
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked) {
      throw new MaisterError(
        "PRECONDITION",
        `hitl request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      const stored = (locked.response ?? {}) as {
        optionId?: string;
        workspacePolicy?: string;
        targetNodeId?: string;
      };

      return {
        transition: "already-delivered",
        runStatus,
        sameDecision:
          stored.optionId === optionId &&
          stored.workspacePolicy === effectiveWorkspacePolicy &&
          stored.targetNodeId === targetNodeId,
      } as const;
    }

    const parkedRows: Array<{ id: string }> = await tx
      .select({ id: nodeAttempts.id })
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, runId),
          eq(nodeAttempts.nodeId, interruptedNodeId),
          eq(nodeAttempts.status, "NeedsInput"),
        ),
      )
      .orderBy(asc(nodeAttempts.attempt));
    const parked = parkedRows.at(-1);

    if (!parked) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has no parked attempt at ${interruptedNodeId} to restart`,
      );
    }

    let addressedRestore:
      { checkpointId: string; actorId: string; attemptId: string } | undefined;

    if (addressedCheckpoint) {
      if (actor.kind !== "user" || !targetNodeId)
        throw new MaisterError(
          "UNAUTHORIZED",
          "A human restart decision is required",
        );
      const { verifiedAttemptCheckpoint } =
        await import("@/lib/execution-host/workspace-checkpoint");
      const checkpoint = await verifiedAttemptCheckpoint(
        tx,
        runId,
        targetNodeId,
      );

      if (checkpoint.ref !== addressedCheckpoint)
        throw new MaisterError(
          "CHECKPOINT",
          "The interrupted target checkpoint changed",
          {
            details: { reason: "workspace_checkpoint_unknown" },
          },
        );
      addressedRestore = {
        checkpointId: checkpoint.id,
        actorId: actor.userId,
        attemptId: parked.id,
      };
    }

    await tx
      .update(hitlRequests)
      .set({
        respondedAt: new Date(),
        response: {
          optionId,
          workspacePolicy: effectiveWorkspacePolicy,
          targetNodeId,
          ...(addressedRestore ? { addressedRestore } : {}),
          ...(typeof correction === "string" && correction.length > 0
            ? { correction: correction.slice(0, OPERATOR_CORRECTION_MAX) }
            : {}),
        },
      })
      .where(eq(hitlRequests.id, hitlRequestId));

    await markNodeReworked(
      parked.id,
      {
        decision: OPERATOR_INTERRUPT_DECISION,
        workspacePolicy: effectiveWorkspacePolicy,
      },
      tx,
    );

    if (staleSet) {
      await markDownstreamStale(runId, staleSet, tx);
    }

    await tx
      .update(runs)
      .set({ currentStepId: targetNodeId })
      .where(eq(runs.id, runId));

    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "node_interrupt restarted",
    });
    await mintPlacement(tx, {
      runId,
      reason: "node_interrupt",
      host: placementHost,
    });
    await recordSuccessAudit?.(tx, 202);

    return { transition: "restart" } as const;
  });
}

export async function handleNodeInterruptResponse(args: {
  db: LaunchDb;
  hitlRow: HitlRequest;
  runRow: Run;
  body: {
    optionId?: string;
    workspacePolicy?: string;
    targetNodeId?: string;
    correction?: string;
  };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  recordSuccessAudit?: (db: LaunchDb, statusCode: number) => Promise<void>;
  executionHosts: ExecutionHosts;
  actor: HitlActor;
}): Promise<NextResponse> {
  const {
    db,
    hitlRow,
    body,
    runId,
    hitlRequestId,
    startedAt,
    recordSuccessAudit,
    executionHosts,
    actor,
  } = args;
  const optionId = body.optionId;

  if (
    optionId !== "resume" &&
    optionId !== "restart_node" &&
    optionId !== "restart_from" &&
    optionId !== "stop"
  ) {
    throw new MaisterError(
      "PRECONDITION",
      'node_interrupt response requires optionId "resume", "restart_node", "restart_from", or "stop"',
    );
  }

  const interruptedNodeId = hitlRow.stepId as string;

  if (optionId === "stop") {
    return handleNodeInterruptStop({
      db,
      runId,
      hitlRequestId,
      optionId,
      startedAt,
      recordSuccessAudit,
    });
  }

  const ledger = await getNodeAttemptsForRun(runId, db);
  const targetNodeId =
    optionId === "restart_from" ? body.targetNodeId : interruptedNodeId;

  if (optionId === "restart_from") {
    if (typeof targetNodeId !== "string" || targetNodeId.length === 0) {
      throw new MaisterError(
        "PRECONDITION",
        "restart_from requires a targetNodeId",
      );
    }

    const ranBefore = ledger.some(
      (r: { nodeId: string }) => r.nodeId === targetNodeId,
    );

    if (!ranBefore || targetNodeId === interruptedNodeId) {
      throw new MaisterError(
        "PRECONDITION",
        `node ${targetNodeId} has no prior attempt in this run — forward skips are not supported`,
      );
    }
  }

  const workspacePolicy = body.workspacePolicy ?? "keep";

  if (!isWorkspacePolicy(workspacePolicy)) {
    throw new MaisterError(
      "PRECONDITION",
      `unknown workspacePolicy "${workspacePolicy}"`,
    );
  }

  if (optionId === "resume") {
    assertHumanHitlActor(
      actor,
      "a node_interrupt-kind HITL request requires a human actor",
    );
    const outcome = await applyNodeInterruptResume(db, {
      runId,
      hitlRequestId,
      actor: { type: "user", id: actor.userId },
      recordSuccessAudit,
      executionHosts,
    });

    if (outcome.transition === "already-delivered") {
      return NextResponse.json(
        { ok: true, runStatus: outcome.runStatus, idempotent: true },
        { status: 200 },
      );
    }

    log.info(
      {
        runId,
        hitlRequestId,
        optionId,
        claim: outcome.claim,
        latencyMs: Date.now() - startedAt,
      },
      "node_interrupt resumed — same attempt continues via session/resume",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus: outcome.runStatus,
        state:
          outcome.claim === "deferred" ? "resume-queued" : "resume-in-progress",
      },
      { status: 202 },
    );
  }

  const restartCount = ledger.filter(
    (r: { decision: string | null }) =>
      r.decision === OPERATOR_INTERRUPT_DECISION,
  ).length;
  const cap = maxOperatorRestarts();

  if (restartCount >= cap) {
    log.warn(
      { runId, restartCount, cap },
      "[node-interrupt] operator-restart safety cap reached",
    );

    throw new MaisterError(
      "CONFLICT",
      `this run has already used ${restartCount} operator restarts (MAISTER_MAX_OPERATOR_RESTARTS=${cap})`,
    );
  }

  const {
    effectiveWorkspacePolicy,
    resolvedCheckpointRef,
    resolvedWorktreePath,
    addressedCheckpoint,
    staleSet,
  } = await resolveNodeInterruptRestartContext({
    db,
    runId,
    interruptedNodeId,
    targetNodeId,
    workspacePolicy,
    ledger,
  });

  async function applyResolvedWorkspacePolicy(): Promise<void> {
    if (
      effectiveWorkspacePolicy === "keep" ||
      !resolvedCheckpointRef ||
      !resolvedWorktreePath
    ) {
      return;
    }

    const { applyWorkspacePolicy } =
      await import("@/lib/flows/graph/workspace-checkpoint");

    await applyWorkspacePolicy({
      policy: effectiveWorkspacePolicy,
      worktreePath: resolvedWorktreePath,
      checkpointRef: resolvedCheckpointRef,
    });
    log.info(
      { runId, targetNodeId, workspacePolicy: effectiveWorkspacePolicy },
      "[node-interrupt] workspace policy applied against the target checkpoint",
    );
  }

  const placementHost = await resolveRunPlacementHost(db, runId, {
    transport: executionHosts.transport,
  });

  const outcome = await claimNodeInterruptRestartInTx({
    db,
    runId,
    hitlRequestId,
    optionId,
    interruptedNodeId,
    targetNodeId,
    effectiveWorkspacePolicy,
    addressedCheckpoint,
    staleSet,
    correction: body.correction,
    actor,
    placementHost,
    recordSuccessAudit,
  });

  if (outcome.transition === "already-delivered") {
    if (outcome.sameDecision) {
      await applyResolvedWorkspacePolicy();

      const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

      if (resume === "ready") scheduleResume(runId);
    } else {
      log.warn(
        { runId, hitlRequestId, optionId },
        "[node-interrupt] request lost the response race and carries a different decision — no workspace mutation",
      );
    }

    return NextResponse.json(
      { ok: true, runStatus: outcome.runStatus, idempotent: true },
      { status: 200 },
    );
  }

  await applyResolvedWorkspacePolicy();

  const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

  if (resume === "ready") scheduleResume(runId);
  log.info(
    {
      runId,
      hitlRequestId,
      optionId,
      interruptedNodeId,
      targetNodeId,
      workspacePolicy,
      correctionChars: body.correction?.length ?? 0,
      latencyMs: Date.now() - startedAt,
    },
    "node_interrupt restart recorded — fresh attempt will be appended",
  );

  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput", state: "restart-scheduled" },
    { status: 202 },
  );
}
