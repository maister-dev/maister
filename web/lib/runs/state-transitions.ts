import "server-only";

import type { ExecutionAssignment, ExecutionHost, Run } from "@/lib/db/schema";
import type {
  PreparedPermissionHandoff,
  PreparedUndeliveredPermission,
} from "@/lib/flows/graph/permission-resume";
import type {
  ExecutionHostTransport,
  PlacementReason,
} from "@/lib/execution-host";

import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import pino from "pino";

import { nextKeepaliveAt } from "./keepalive-config";

import {
  childObligationCounts,
  hasUnobservedChildOutcome,
} from "@/lib/orchestrator/child-obligations";
import {
  authorizeGatePermissionResume,
  authorizeGatePermissionResult,
  authorizeGatePermissionContinuation,
} from "@/lib/flows/graph/gate-permission-resume";
import { endActiveTakeover } from "@/lib/flows/graph/ledger";
import { RELEASED_LIFECYCLE_CLAIM } from "@/lib/runs/lifecycle-claim";
import { CRASH_RECOVER_BUDGET_RESET } from "@/lib/runs/crash-recover";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import { isTerminalRunStatus } from "@/lib/runs/run-status-sets";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { closedAnswerResponse } from "@/lib/hitl-closed-answer";
import { settleSourceQuestionContinuations, supersedeOpenAssignedQuestions } from "@/lib/services/hitl/assigned-question-state";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { RUN_SYNC_TERMINAL_PHASES } from "@/lib/db/schema";
import {
  emitDomainEvent,
  runDomainEventScope,
} from "@/lib/domain-events/outbox";
import {
  causeReason,
  type RunReviewCause,
  type TerminalCause,
  type TerminalCauseSource,
} from "@/lib/domain-events/taxonomy";
import { isMaisterErrorCode } from "@/lib/errors-core";
import { emitDelegatedReviewIfChild } from "@/lib/runs/delegated-review-emit";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { mintPlacement } from "@/lib/execution-host/placement";
import {
  readHostCapacityWaitReason,
  reserveRunHostCapacity,
} from "@/lib/execution-host/host-capacity";
import { EXECUTION_HOST_PERMANENTLY_LOST } from "@/lib/execution-host/types";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import { closeConditionWaitsForRun } from "@/lib/waits/close";
import { gcAgeDays } from "@/lib/instance-config";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { authorizeFlowNodeAnswerResume } from "@/lib/services/flow-node-answer";
import { authorizeAssignmentQuestionNodeResume } from "@/lib/specialist-assignments/flow-question";
import { assignmentBudgetAllowsDispatchSql } from "@/lib/specialist-assignments/delegated-budget";
import {
  authorizeNodeInterruptResume,
  authorizeOrchestratorActionResume,
} from "@/lib/flows/graph/action-resume";
import {
  authorizeNodePermissionResume,
  authorizeNodePermissionResult,
  authorizeNodePermissionContinuation,
  consumeUndeliveredFlowPermission,
} from "@/lib/flows/graph/permission-resume";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { reconcileResumeCheckpoint } from "@/lib/runs/agent-pause-checkpoint";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { admitCompletedAgentResume } from "@/lib/agents/resume";
import { revokeAgentRunTokensForRun } from "@/lib/agents/tokens";
import { prepareAgentPermissionCheckpoint } from "@/lib/agents/writable-resume-snapshot";
import { blockDriftedAssignedResume, blockedWritablePressurePark } from "@/lib/agents/writable-resume-verify";
import {
  readAgentPermissionResume,
  authorizeAgentPermissionResume,
} from "@/lib/agents/permission-resume";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { hitlRequests, runs, workspaces, runSyncAttempts, nodeAttempts } =
  schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "run-state",
  level: process.env.LOG_LEVEL ?? "info",
});

export type StateTransitionResult =
  // `assignment` is the driver generation a claim transition minted (ADR-166
  // D3) — the caller binds its execution to THAT row, never to "the run's
  // active assignment" resolved later.
  | { ok: true; assignment?: ExecutionAssignment }
  | {
      ok: false;
      reason:
        | "status-guard-mismatch"
        | "not-found"
        | "capacity"
        | "pending-evidence"
        | "disposition-suppressed"
        | "assignment-budget";
    };

// ADR-141: a run that terminalizes MUST NOT strand a live branch-sync claim.
// `run_sync_attempts` and the workspace lifecycle slot outlive `runs.status`, and
// every sync recovery arm keys on a NON-terminal run — so a claim still held at
// crash time is invisible to all of them and refuses promotion (and all six other
// lifecycle ops) forever, with no exit but hand-written SQL. Runs in the SAME
// transaction as the terminal flip, so the pair can never half-apply.
//
// `name='sync'` is a sufficient guard HERE (unlike in the recovery sweeps, which
// must fence on the claim token): this runs inside the tx that just terminalized
// the run's attempts, and the sync claim tx re-validates the run's status under
// the same row lock this terminalization holds. The sync holding the slot was
// therefore admitted for the run's pre-terminal status — `Review`, or since
// ADR-181 (C25) any parked status an update may run in — and is exactly the one
// this terminalization cancels; no newer sync can hold it.
async function releaseSyncClaimOnTerminal(
  tx: Db,
  runId: string,
  errorCode: string,
): Promise<void> {
  const attempts = await tx
    .update(runSyncAttempts)
    .set({
      phase: "failed",
      errorCode,
      errorMessage: "run terminalized while a branch sync was in flight",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(runSyncAttempts.runId, runId),
        notInArray(
          runSyncAttempts.phase,
          RUN_SYNC_TERMINAL_PHASES as unknown as string[],
        ),
      ),
    )
    .returning({
      id: runSyncAttempts.id,
      workspaceId: runSyncAttempts.workspaceId,
    });

  // Terminalizing an attempt and freeing the slot are SEPARATE facts, and this used
  // to return early when no attempt was still non-terminal — on the assumption that
  // "no active attempt" implies "no claim held". It does not: a sync that wrote its
  // terminal phase and then died before releasing leaves exactly that shape, and it
  // is the one shape no recovery arm can see (they all filter to non-terminal
  // attempts). This is one of only three writers that reset the slot, so gating it
  // on the attempt write made the strand permanent for sync.
  //
  // The release is therefore driven by the WORKSPACE's own sync claim, not by
  // whether we won the attempt write. `name='sync'` remains a sufficient fence: the
  // claim tx re-validates the run's status under its row lock (C25, above), so no
  // newer sync can hold this slot behind a run we are terminalizing right here.
  const released = await tx
    .update(workspaces)
    .set(RELEASED_LIFECYCLE_CLAIM)
    .where(
      and(
        eq(workspaces.runId, runId),
        eq(workspaces.lifecycleOperationName, "sync"),
      ),
    )
    .returning({ workspaceId: workspaces.id });

  if (attempts.length === 0 && released.length === 0) return;

  log.warn(
    {
      runId,
      // Was logging `workspaceId` under the key `attemptId` — wrong value, wrong
      // name, on the one line that reports this repair.
      attemptId: attempts[0]?.id ?? null,
      workspaceId: released[0]?.workspaceId ?? attempts[0]?.workspaceId ?? null,
      terminalizedAttempt: attempts.length > 0,
      releasedClaim: released.length > 0,
    },
    "released a branch-sync claim stranded by a terminal run",
  );
}

export type StateTransitionOptions = {
  db?: Db;
  expectedCoordinator?: { nodeId: string; nodeAttemptId: string };
  recordSuccessAudit?: (db: Db) => Promise<void>;
  // ADR-166 D3: a claim transition that starts a new driver generation mints
  // its epoch inside the CAS tx. A caller that owns an outer transaction
  // passes an already resolved host.
  placement?: {
    host?: ExecutionHost;
    transport?: ExecutionHostTransport;
    // A claim site that is not the plain re-entry names its own reason (the
    // gate-chat idle resume mints `gate_chat`).
    reason?: PlacementReason;
  };
};

async function mintForClaim(
  tx: Db,
  runId: string,
  reason: PlacementReason,
  host: ExecutionHost,
  opts: StateTransitionOptions,
): Promise<ExecutionAssignment> {
  return mintPlacement(tx, {
    runId,
    reason: opts.placement?.reason ?? reason,
    host,
  });
}

// NeedsInput → NeedsInputIdle CAS + the ADR-166 assignment release in ONE tx:
// the checkpoint ends this driver incarnation (the resume mints the next epoch).
async function idleFromNeedsInput(
  db: Db,
  runId: string,
  { expiryId, assertCommit }: { expiryId?: string; assertCommit?: (tx: Db) => Promise<void> } = {},
): Promise<boolean> {
  const permission = await prepareAgentPermissionCheckpoint(db, runId);

  return db.transaction(async (tx: Db) => {
    await assertCommit?.(tx);
    const rows = await tx
      .update(runs)
      .set({
        status: "NeedsInputIdle",
        checkpointAt: new Date(),
        keepaliveUntil: null,
        ...(expiryId ? { budgetState: sql`${runs.budgetState} - 'pauseCheckpoint'` } : {}),
      })
      .where(and(
        eq(runs.id, runId),
        eq(runs.status, "NeedsInput"),
        // An issued checkpoint owns this pause until its HITL supersedes
        // any permission that arrived on the same prompt during checkpoint.
        expiryId ? and(
          sql`${runs.budgetState}->'pauseCheckpoint'->>'permissionExpiry' = 'true'`,
          sql`${runs.budgetState}->'pauseCheckpoint'->>'checkpointCommandId' = ${expiryId}`,
          sql`${runs.budgetState}->'pauseCheckpoint'->>'haltRule' IS NULL`,
        ) : sql`${runs.budgetState}->'pauseCheckpoint' IS NULL`,
        permission ? eq(runs.executionAssignmentId, permission.assignmentId) : undefined,
      ))
      .returning({ id: runs.id });

    if (rows.length === 0) return false;

    if (permission) {
      const captured = await tx.update(hitlRequests)
        .set({
          schema: sql`jsonb_set(${hitlRequests.schema}, '{parkedWorkspaceSnapshot}', ${JSON.stringify(permission.snapshot)}::jsonb)`,
        })
        .where(and(
          eq(hitlRequests.runId, runId),
          eq(hitlRequests.kind, "permission"),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
          sql`${hitlRequests.schema}->'agentPrompt'->>'assignmentId' = ${permission.assignmentId}`,
          sql`${hitlRequests.schema}->'agentPrompt'->>'commandId' = ${permission.commandId}`,
        ))
        .returning({ id: hitlRequests.id });

      log.debug({ runId, count: captured.length }, "captured parked permission worktree");
    }

    await releaseAssignmentForRun(tx, runId, "checkpointed");

    return true;
  });
}

/** Clear only our acknowledged permission checkpoint. A hook arriving during
 * delivery retains the command and owns superseding the permission. */
export function settleExpiredPermission(db: Db, runId: string, commandId: string): Promise<boolean> {
  return idleFromNeedsInput(db, runId, { expiryId: commandId });
}

// ADR-180: FIVE paths now perform NeedsInput → NeedsInputIdle — the sweeper's
// keep-alive arm, the sweeper's checkpointed arm (`runPass1Checkpointed`), the
// flow driver's and the scratch event consumer's `markCheckpointedFromExit`
// when each sees `session.exited{reason:"checkpoint"}` on its own stream, and
// the HITL response service's race-window branch. They are safe because all
// five go through `idleFromNeedsInput`'s CAS below. The invariant is not "one writer"
// but "every writer shares the CAS": a writer that bypassed it could double-park
// a run that had already moved on.
//
// M8 D3 / D5: NeedsInput → NeedsInputIdle on keep-alive expiry. The
// sweeper calls this AFTER the supervisor has acknowledged the graceful
// checkpoint (or after the supervisor was found to be no longer holding
// the session). Atomicity guarantee: the UPDATE WHERE-clause is a
// status guard — if the row moved to Running/Crashed/Failed/etc. in the
// meantime (e.g. operator manually resumed via /respond before the
// sweeper tick fired), the UPDATE is a no-op and we return
// `{ok: false, reason: "status-guard-mismatch"}`.
export async function markCheckpointed(
  runId: string,
  opts: StateTransitionOptions & { assertCommit?: (tx: Db) => Promise<void> } = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const idled = await idleFromNeedsInput(db, runId, { assertCommit: opts.assertCommit });

  if (!idled) {
    log.warn(
      { runId, from: "NeedsInput", to: "NeedsInputIdle" },
      "markCheckpointed: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "NeedsInput", to: "NeedsInputIdle" },
    "run-state transition",
  );

  return { ok: true };
}

// M8 Codex review fix #1: same NeedsInput → NeedsInputIdle as
// markCheckpointed, but called from the runner-agent's event consumer
// when it observes `session.exited.reason === "checkpoint"` on the SSE
// stream (rather than from the keep-alive sweeper). The SQL is identical
// — only the log message differs so the trigger is auditable. Idempotent
// with the sweeper path because both share the status guard.
export async function markCheckpointedFromExit(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const idled = await idleFromNeedsInput(db, runId);

  if (!idled) {
    log.warn(
      { runId, from: "NeedsInput", to: "NeedsInputIdle", trigger: "exit" },
      "markCheckpointedFromExit: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "NeedsInput", to: "NeedsInputIdle", trigger: "exit" },
    "run-state transition — runner-agent observed checkpoint reason",
  );

  return { ok: true };
}

// M8 D7 (success path) / D8 Phase 2: NeedsInputIdle → NeedsInput on
// resume. Sets a fresh `keepalive_until` so the resumed run cannot be
// re-checkpointed by the next sweeper tick before the operator has even
// finished interacting. Clears `checkpoint_at` so the run looks like a
// fresh live session for diagnostics.
export async function markResumed(
  runId: string,
  opts: StateTransitionOptions & {
    permissionResult?: PreparedPermissionHandoff;
    undeliveredPermission?: PreparedUndeliveredPermission;
  } = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const host =
    opts.placement?.host ??
    (await resolveRunPlacementHost(db, runId, {
      transport: opts.placement?.transport,
    }));

  return await (db as { transaction: any }).transaction(
    async (tx: Db): Promise<StateTransitionResult> => {
      const rows = await tx
        .update(runs)
        .set({
          status: "NeedsInput",
          keepaliveUntil: nextKeepaliveAt(),
          checkpointAt: null,
        })
        .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")))
        .returning({ id: runs.id });

      if (rows.length === 0) {
        log.warn(
          { runId, from: "NeedsInputIdle", to: "NeedsInput" },
          "markResumed: status-guard mismatch",
        );

        return { ok: false, reason: "status-guard-mismatch" };
      }

      // The resume is a new driver generation: mint inside the claim.
      if (opts.undeliveredPermission)
        await consumeUndeliveredFlowPermission(
          tx,
          runId,
          opts.undeliveredPermission,
        );
      const assignment = await mintForClaim(tx, runId, "resume", host, opts);

      if (assignment) {
        if (opts.permissionResult?.kind === "interrupted") {
          if (opts.permissionResult.domain === "gate")
            await authorizeGatePermissionContinuation(
              tx,
              assignment,
              opts.permissionResult,
            );
          else
            await authorizeNodePermissionContinuation(
              tx,
              assignment,
              opts.permissionResult,
            );
        } else if (opts.permissionResult?.domain === "gate")
          await authorizeGatePermissionResult(
            tx,
            assignment,
            opts.permissionResult,
          );
        else if (opts.permissionResult)
          await authorizeNodePermissionResult(
            tx,
            assignment,
            opts.permissionResult,
          );
        else if (!(await authorizeGatePermissionResume(tx, assignment))) {
          await authorizeNodePermissionResume(tx, assignment);
          await authorizeNodeInterruptResume(tx, assignment);
          await authorizeAssignmentQuestionNodeResume(tx, assignment);
          await authorizeFlowNodeAnswerResume(tx, assignment);
        }
      }
      await opts.recordSuccessAudit?.(tx);

      log.info(
        { runId, from: "NeedsInputIdle", to: "NeedsInput" },
        "run-state transition",
      );

      return { ok: true, assignment };
    },
  );
}

// NeedsInputIdle → Running for an AGENT run (hook_trip / budget-raise /
// permission idle-resume, orchestrator re-message). A checkpointed agent run
// released its generation with the checkpoint, so the wake mints the next
// epoch INSIDE the same CAS (ADR-166 D3); the caller binds startAgentSession
// to it. Runs inside the CALLER's transaction — every wake sits in a
// scheduler-locked cap gate — and clears the C3 FIFO key so a
// deferred-then-admitted run reads clean.
export async function claimAgentIdleResumeInTransaction(
  tx: Db,
  runId: string,
  opts: Pick<StateTransitionOptions, "recordSuccessAudit"> & {
    placement: NonNullable<StateTransitionOptions["placement"]> & {
      host: ExecutionHost;
    };
  },
): Promise<StateTransitionResult> {
  // NO KEY UPDATE matches claimNextPromotionInTx and avoids upgrading to
  // FOR UPDATE behind a concurrent child-table FK check (FOR KEY SHARE).
  const [current] = await tx
    .select({
      status: runs.status,
      executionRole: runs.executionRole,
      agentWorkspace: runs.agentWorkspace,
      assignmentId: runs.executionAssignmentId,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update");
  const permission = await readAgentPermissionResume(tx, runId);
  const blockedPressure = current?.status === "NeedsInputIdle" &&
    current.executionRole === "primary" && current.agentWorkspace === "worktree" &&
    current.assignmentId && await blockedWritablePressurePark(tx, runId, current.assignmentId);

  if (permission?.kind === "suppressed" || blockedPressure) {
    await tx
      .update(runs)
      .set({ resumeRequestedAt: null })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
    log.warn(
      { runId, reason: permission?.kind === "suppressed" ? permission.reason : "writable_pressure_checkpoint_unproven" },
      "agent-resume-suppressed-by-checkpoint",
    );

    return { ok: false, reason: "disposition-suppressed" };
  }

  const waitReason = await reconcileResumeCheckpoint(tx, runId, permission);

  if (waitReason) {
    await tx
      .update(runs)
      .set({
        resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
    log.info(
      { runId, reason: waitReason },
      "agent-resume-awaits-checkpoint-evidence",
    );

    return { ok: false, reason: "pending-evidence" };
  }
  if (
    permission?.kind === "ready" &&
    permission.source.hitl.assignedQuestionVersion !== null &&
    await blockDriftedAssignedResume(tx, runId, permission.source.hitl.id)
  ) return { ok: false, reason: "disposition-suppressed" };
  const rows = await tx
    .update(runs)
    .set({
      status: "Running",
      resumeRequestedAt: null,
      keepaliveUntil: null,
      checkpointAt: null,
    })
    .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")))
    .returning({ id: runs.id });

  if (rows.length === 0) {
    log.warn(
      { runId, from: "NeedsInputIdle", to: "Running" },
      "claimAgentIdleResumeInTransaction: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  const assignment = await mintForClaim(
    tx,
    runId,
    "resume",
    opts.placement.host,
    opts,
  );

  await authorizeAgentPermissionResume(tx, assignment);
  await admitCompletedAgentResume(tx, assignment);
  await opts.recordSuccessAudit?.(tx);

  log.info(
    { runId, from: "NeedsInputIdle", to: "Running" },
    "run-state transition — agent idle resume claimed",
  );

  return { ok: true, assignment };
}

// M37 (ADR-098): Running → WaitingOnChildren. The orchestrator node yields
// awaiting its delegated children; the run is checkpointed (the agent process
// is SIGTERMed, acp_session_id retained) and the caller releases its agent-pool
// slot so a parked coordinator never starves the cap. Status-guarded: a
// concurrent terminal/crash that moved the row off Running wins → no-op → 409.
export async function markWaitingOnChildren(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  // ADR-166 D2: a parked coordinator has no driver — its assignment ends with
  // the park (the wait-resume re-entry mints the next epoch), in the same tx
  // as the status CAS so the pair can never half-apply.
  const parked: boolean = await db.transaction(async (tx: Db) => {
    const rows = await tx
      .update(runs)
      .set({
        status: "WaitingOnChildren",
        checkpointAt: new Date(),
        keepaliveUntil: null,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "Running")))
      .returning({ id: runs.id });

    if (rows.length === 0) return false;

    await releaseAssignmentForRun(tx, runId, "waiting_on_children");

    return true;
  });

  if (!parked) {
    log.warn(
      { runId, from: "Running", to: "WaitingOnChildren" },
      "markWaitingOnChildren: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "Running", to: "WaitingOnChildren" },
    "run-state transition",
  );

  return { ok: true };
}

// M37 (ADR-098): WaitingOnChildren → Running. A child-terminal domain event (or
// a manual resume) wakes the parked orchestrator; the supervisor respawns +
// session/resume restores context. Status-guarded so a concurrent event-resume
// + manual-resume converge to a single winner (the loser → 409); clears
// checkpoint_at so the resumed run reads as a fresh live session.
export async function markResumedFromWait(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const host =
    opts.placement?.host ??
    (await resolveRunPlacementHost(db, runId, {
      transport: opts.placement?.transport,
    }));

  return await (db as { transaction: any }).transaction(
    async (tx: Db): Promise<StateTransitionResult> => {
      await takeSchedulerLock(tx);
      if (opts.expectedCoordinator) {
        const [owner]: Pick<Run, "companyId" | "parentRunId" | "rootRunId">[] =
          await tx
            .select({
              companyId: runs.companyId,
              parentRunId: runs.parentRunId,
              rootRunId: runs.rootRunId,
            })
            .from(runs)
            .where(eq(runs.id, runId));

        if (owner?.companyId && owner.parentRunId) {
          const ancestorIds = [
            ...new Set<string>([
              owner.parentRunId,
              ...(owner.rootRunId ? [owner.rootRunId] : []),
            ]),
          ];
          const ancestors: Array<
            Parameters<typeof currentBudgetTermination>[1] & {
              status: string;
              stop: Run["companyCancellationIntent"];
            }
          > = await tx
            .select({
              id: runs.id,
              status: runs.status,
              stop: runs.companyCancellationIntent,
              budgetState: runs.budgetState,
              executionAssignmentId: runs.executionAssignmentId,
              currentStepId: runs.currentStepId,
              flowDriverToken: runs.flowDriverToken,
            })
            .from(runs)
            .where(inArray(runs.id, ancestorIds))
            .orderBy(
              sql`CASE WHEN ${runs.id}=${owner.rootRunId} THEN 0 ELSE 1 END`,
            )
            // A terminal writer may hold an ancestor while settling a child.
            // Yield the wake instead of waiting while holding the scheduler lock.
            .for("share", { skipLocked: true });

          if (
            ancestors.length !== ancestorIds.length ||
            ancestors.some(
              ({ status, stop }) =>
                isTerminalRunStatus(status) || stop !== null,
            )
          )
            return { ok: false, reason: "status-guard-mismatch" };
          for (const ancestor of ancestors)
            if (await currentBudgetTermination(tx, ancestor))
              return { ok: false, reason: "status-guard-mismatch" };
        }
        const [current] = await tx
          .select({
            id: runs.id,
            status: runs.status,
            currentStepId: runs.currentStepId,
            failedChildWakeAt: runs.failedChildWakeAt,
            companyCancellationIntent: runs.companyCancellationIntent,
            executionAssignmentId: runs.executionAssignmentId,
            budgetState: runs.budgetState,
            flowDriverToken: runs.flowDriverToken,
          })
          .from(runs)
          .where(eq(runs.id, runId))
          .for("update");
        const [attempt] = await tx
          .select({
            id: nodeAttempts.id,
            status: nodeAttempts.status,
            nodeType: nodeAttempts.nodeType,
          })
          .from(nodeAttempts)
          .where(
            and(
              eq(nodeAttempts.runId, runId),
              eq(nodeAttempts.nodeId, opts.expectedCoordinator.nodeId),
            ),
          )
          .orderBy(sql`${nodeAttempts.attempt} DESC`)
          .limit(1);

        if (
          current?.status !== "WaitingOnChildren" ||
          current.currentStepId !== opts.expectedCoordinator.nodeId ||
          current.companyCancellationIntent ||
          (await currentBudgetTermination(tx, current)) ||
          attempt?.id !== opts.expectedCoordinator.nodeAttemptId ||
          attempt.status !== "NeedsInput"
        )
          return { ok: false, reason: "status-guard-mismatch" };
        const failureWake =
          attempt.nodeType === "orchestrator" &&
          (current.failedChildWakeAt !== null ||
            (await hasUnobservedChildOutcome(tx, runId)));

        if (
          !failureWake &&
          (await childObligationCounts(tx, runId)).pending > 0
        )
          return { ok: false, reason: "pending-evidence" };
      } else {
        // ADR-167 lock order: lock `runs` before `readHostCapacityWaitReason`
        // locks `execution_hosts`, matching `ingestPreparedBatch`.
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, runId))
          .for("update");
      }
      const [budget]: { allowed: boolean }[] = (
        await tx.execute(
          sql`SELECT ${assignmentBudgetAllowsDispatchSql(sql`${runId}`)} AS allowed`,
        )
      ).rows;

      if (budget?.allowed !== true)
        return { ok: false, reason: "assignment-budget" };
      const hostWait = await readHostCapacityWaitReason(tx, host.id);
      if (
        hostWait ||
        (await countLiveRuns(tx, "flow")) >=
          (await effectivePoolCap(tx, "flow")).cap
      ) {
        const deferred = await tx
          .update(runs)
          .set({
            resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
          })
          .where(and(eq(runs.id, runId), eq(runs.status, "WaitingOnChildren")))
          .returning({ id: runs.id });

        if (hostWait) {
          log.debug(
            { runId, hostId: host.id, waitReason: hostWait },
            "markResumedFromWait deferred by host capacity or availability",
          );
        }

        return {
          ok: false,
          reason: deferred.length > 0 ? "capacity" : "status-guard-mismatch",
        };
      }
      const rows = await tx
        .update(runs)
        .set({ status: "Running", checkpointAt: null, resumeRequestedAt: null })
        .where(and(eq(runs.id, runId), eq(runs.status, "WaitingOnChildren")))
        .returning({ id: runs.id });

      if (rows.length === 0) {
        log.warn(
          { runId, from: "WaitingOnChildren", to: "Running" },
          "markResumedFromWait: status-guard mismatch",
        );

        return { ok: false, reason: "status-guard-mismatch" };
      }

      // The woken coordinator is a new driver generation (ADR-166 D3).
      const assignment = await mintForClaim(
        tx,
        runId,
        "wait_resume",
        host,
        opts,
      );
      await reserveRunHostCapacity(tx, runId);

      await authorizeOrchestratorActionResume(tx, assignment);
      await opts.recordSuccessAudit?.(tx);

      log.info(
        { runId, from: "WaitingOnChildren", to: "Running" },
        "run-state transition",
      );

      return { ok: true, assignment };
    },
  );
}

// M37 (ADR-098) T5.2: Running → WaitingOnChildren rollback. After the resume
// consumer wins markResumedFromWait but the re-drive's session respawn fails
// RETRYABLY (supervisor 5xx / EXECUTOR_UNAVAILABLE), flip the run back to the
// parked state so a LATER child-terminal event can retry the wake. Status-guarded
// on Running so a run that the re-drive already advanced (re-parked, terminal, or
// concurrently resumed) is never clobbered → {ok:false}. Re-stamps checkpoint_at
// so the row reads as parked again.
export async function rollbackResumeFromWait(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rolledBack: boolean = await db.transaction(async (tx: Db) => {
    const rows = await tx
      .update(runs)
      .set({
        status: "WaitingOnChildren",
        checkpointAt: new Date(),
        keepaliveUntil: null,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "Running")))
      .returning({ id: runs.id });

    if (rows.length === 0) return false;

    // ADR-166: the generation minted by the wait-resume claim never drove.
    await releaseAssignmentForRun(tx, runId, "wait_resume_rollback");

    return true;
  });

  if (!rolledBack) {
    log.warn(
      { runId, from: "Running", to: "WaitingOnChildren (rollback)" },
      "rollbackResumeFromWait: status-guard mismatch — concurrent transition won",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "Running", to: "WaitingOnChildren (rollback)" },
    "run-state transition — resume rolled back after retryable respawn failure",
  );

  return { ok: true };
}

// M37 (ADR-100): Review → Running. `run_rework` re-opens a DELEGATED child whose
// turn produced a diff (Review) for another turn against its intact worktree.
// Status-guarded on Review so a concurrent promote (Review → Done) or a duplicate
// rework converges to ONE winner (loser → CONFLICT). Deliberately does NOT null
// `acp_session_id` (preserved on the delegated Review flip) so startAgentSession
// resumes with prior context; clears keepalive. The consume loop re-reviews on
// the next end_turn.
export async function markReworkFromReview(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rows = await db
    .update(runs)
    .set({ status: "Running", checkpointAt: null, keepaliveUntil: null })
    .where(and(eq(runs.id, runId), eq(runs.status, "Review")))
    .returning({ id: runs.id });

  if (rows.length === 0) {
    log.warn(
      { runId, from: "Review", to: "Running" },
      "markReworkFromReview: status-guard mismatch — concurrent promote/rework won",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "Review", to: "Running" },
    "run-state transition — child re-opened for rework",
  );

  return { ok: true };
}

// ADR-141: Review → Running. The branch-sync AI resolver opens a Review run for
// a conflicted rebase/merge. Bare status-guarded CAS (mirrors
// markReworkFromReview): a concurrent promote (Review → Done) or another sync
// converges to ONE winner (loser → CONFLICT at the caller). Touches NO runs
// session column (M42 dropped it); the caller wraps this in the FOR-UPDATE
// promotion fence + cap gate. Clears keepalive/checkpoint so the run reads live.
// ADR-160 + ADR-228: the rework claim's status CAS. Exact-allow-list
// `WHERE status = expectedFromStatus` — a set CAS would silently permit
// within-set transitions.
export async function markReworkClaim(
  runId: string,
  expectedFromStatus: "Review" | "Failed" | "Crashed",
  userId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rows = await db
    .update(runs)
    .set({ status: "HumanWorking" })
    .where(and(eq(runs.id, runId), eq(runs.status, expectedFromStatus)))
    .returning({ id: runs.id });

  log.debug(
    {
      runId,
      fromStatus: expectedFromStatus,
      toStatus: "HumanWorking",
      ok: rows.length > 0,
    },
    "[state-transitions.markReworkClaim]",
  );

  if (rows.length === 0) {
    log.warn(
      { runId, userId, from: expectedFromStatus, to: "HumanWorking" },
      "markReworkClaim: status-guard mismatch — concurrent claim/promote/sync/recover won",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, userId, from: expectedFromStatus, to: "HumanWorking" },
    "run-state transition — rework claim taken",
  );

  return { ok: true };
}

export async function markReworkClaimFromReview(
  runId: string,
  userId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  return markReworkClaim(runId, "Review", userId, opts);
}

// The Review re-entries below share one shape: an exact-status CAS onto
// `Review` plus the delegated-child `run.review` domain emit in the SAME
// transaction (ADR-163 — a Review a settled-event consumer waits on that
// nothing emits is a deadlock). `opts.db` may already be a transaction; the
// nested call becomes a savepoint. A `releaseReason` ends the run's driver
// generation (ADR-166 D7) in the same tx as the flip.
async function casToReviewAndEmit(
  db: Db,
  runId: string,
  set: Record<string, unknown>,
  fromStatus: string,
  cause: RunReviewCause,
  releaseReason?: string,
): Promise<{ id: string }[]> {
  return db.transaction(async (tx: Db) => {
    const rows = await tx
      .update(runs)
      .set(set)
      .where(and(eq(runs.id, runId), eq(runs.status, fromStatus)))
      .returning({
        id: runs.id,
        projectId: runs.projectId,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });

    if (rows.length > 0) {
      await emitDelegatedReviewIfChild(tx, { runId, ...rows[0], cause });
      if (releaseReason) {
        await releaseAssignmentForRun(tx, runId, releaseReason);
      }
    }

    return rows;
  });
}

// ADR-160: release a rework claim back to Review — NOT NeedsInput, because this
// provenance has no review HITL to re-open.
export async function markReviewFromReworkClaim(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rows = await casToReviewAndEmit(
    db,
    runId,
    { status: "Review" },
    "HumanWorking",
    "rework_released",
  );

  if (rows.length === 0) {
    log.warn(
      { runId, from: "HumanWorking", to: "Review" },
      "markReviewFromReworkClaim: status-guard mismatch — concurrent return/abandon won",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "HumanWorking", to: "Review" },
    "run-state transition — rework claim released back to Review",
  );

  return { ok: true };
}

// ADR-228: terminal no-gates `complete_node` settles directly to Review with
// full Review-entry invariants (`endedAt`, `reviewEnteredAt`, `graph_completed`
// cause, and `run_terminal` assignment release) matching `runner-graph.ts`.
export async function markReviewFromReworkCompleteNode(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const now = new Date();
  const rows = await casToReviewAndEmit(
    db,
    runId,
    {
      status: "Review",
      endedAt: now,
      reviewEnteredAt: now,
      currentStepId: null,
      resumeTargetStepId: null,
      ...CRASH_RECOVER_BUDGET_RESET,
    },
    "HumanWorking",
    "graph_completed",
    "run_terminal",
  );

  if (rows.length === 0) {
    log.warn(
      { runId, from: "HumanWorking", to: "Review" },
      "[FIX:ADR-228] markReviewFromReworkCompleteNode: status-guard mismatch — concurrent return/abandon won",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "HumanWorking", to: "Review", reviewEnteredAt: now },
    "[FIX:ADR-228] run-state transition — terminal complete_node settled directly to Review",
  );

  return { ok: true };
}

// ADR-228: release a Failed or Crashed rework claim back to its exact origin
// status (`Failed` or `Crashed`). `runs_settle_task_launch` (deferred trigger)
// automatically settles `task_launch_intents` back to `settled` with
// `terminal_outcome = targetStatus` at commit.
export async function markStatusFromReworkClaim(
  runId: string,
  targetStatus: "Failed" | "Crashed",
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rows = await db
    .update(runs)
    .set({ status: targetStatus })
    .where(and(eq(runs.id, runId), eq(runs.status, "HumanWorking")))
    .returning({ id: runs.id });

  log.debug(
    { runId, toStatus: targetStatus, ok: rows.length > 0 },
    "[state-transitions.markStatusFromReworkClaim]",
  );

  if (rows.length === 0) {
    log.warn(
      { runId, from: "HumanWorking", to: targetStatus },
      "markStatusFromReworkClaim: status-guard mismatch — concurrent return/abandon won",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "HumanWorking", to: targetStatus },
    "run-state transition — rework claim released back to origin status",
  );

  return { ok: true };
}

export async function markSyncFromReview(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rows = await db
    .update(runs)
    .set({ status: "Running", checkpointAt: null, keepaliveUntil: null })
    .where(and(eq(runs.id, runId), eq(runs.status, "Review")))
    .returning({ id: runs.id });

  if (rows.length === 0) {
    log.warn(
      { runId, from: "Review", to: "Running" },
      "markSyncFromReview: status-guard mismatch — concurrent promote/sync won",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "Review", to: "Running" },
    "run-state transition — sync AI resolver opened the run",
  );

  return { ok: true };
}

// ADR-141: Running → Review. The branch-sync AI resolver finalizes (success or
// failure) by returning the run to the status the sync started from. Status-
// guarded on Running (the markSyncFromReview flip); clears keepalive/checkpoint.
// Does NOT touch review_entered_at — the success finalize resets it only when
// HEAD moved (decision 13), the failure restore leaves it untouched.
export async function markSyncReviewFromRunning(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  // ADR-166 D7: the resolver's driver generation ends with the flip.
  const rows = await casToReviewAndEmit(
    db,
    runId,
    { status: "Review", keepaliveUntil: null, checkpointAt: null },
    "Running",
    "sync_returned",
    "sync_finished",
  );

  if (rows.length === 0) {
    log.warn(
      { runId, from: "Running", to: "Review" },
      "markSyncReviewFromRunning: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "Running", to: "Review" },
    "run-state transition — sync AI resolver returned the run to Review",
  );

  return { ok: true };
}

// ADR-141 W7: {NeedsInput, NeedsInputIdle} → Review. A sync resolver parks HERE by
// design (an ACP `requestPermission` moves the run to NeedsInput), so once its
// in-process driver is gone the prompt is unanswerable and the run would hold a
// pool slot and the sync claim forever. Status-guarded on the EXACT observed
// status so this cannot clobber a run that answered its prompt and resumed to
// `Running` concurrently — that row is W2/W5's, not this arm's.
export async function markSyncReviewFromNeedsInput(
  runId: string,
  fromStatus: "NeedsInput" | "NeedsInputIdle",
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  // ADR-166 D7: the resolver's driver generation ends with the flip.
  const rows = await casToReviewAndEmit(
    db,
    runId,
    { status: "Review", keepaliveUntil: null, checkpointAt: null },
    fromStatus,
    "sync_returned",
    "sync_finished",
  );

  if (rows.length === 0) {
    log.warn(
      { runId, from: fromStatus, to: "Review" },
      "markSyncReviewFromNeedsInput: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: fromStatus, to: "Review" },
    "run-state transition — orphaned sync resolver abandoned its HITL prompt",
  );

  return { ok: true };
}

// ADR-141 (decision 14): Done → Review. `reopen` pulls a finished run back to
// Review when its PR is still open or has fallen into conflict, so the branch can
// be synced and re-promoted against the moved target. `Done` is otherwise
// TERMINAL — this is the sole exact-allow-list CAS off it. Status-guarded on
// `Done` so a concurrent reopen (or any late terminal write) converges to ONE
// winner (loser → CONFLICT at the caller). Clears `ended_at`: a reopened run is
// live again, not terminal. The caller (reopenRun) stamps review_entered_at and
// flips promotion_state='reopened' in the SAME transaction.
export async function markReopenFromDone(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rows = await casToReviewAndEmit(
    db,
    runId,
    { status: "Review", endedAt: null },
    "Done",
    "pr_reopened",
  );

  if (rows.length === 0) {
    log.warn(
      { runId, from: "Done", to: "Review" },
      "markReopenFromDone: status-guard mismatch — run is no longer Done",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "Done", to: "Review" },
    "run-state transition — reopened for branch sync / re-promotion",
  );

  return { ok: true };
}

// M8 T7: activity ping extends the keep-alive window without changing
// status. Status guard: only Running and NeedsInput rows accept a bump.
// NeedsInputIdle rows do NOT accept bumps — the activity route returns
// 409 with a hint to /respond instead.
export async function bumpKeepalive(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rows = await db
    .update(runs)
    .set({ keepaliveUntil: nextKeepaliveAt() })
    .where(
      and(eq(runs.id, runId), inArray(runs.status, ["Running", "NeedsInput"])),
    )
    .returning({ id: runs.id });

  if (rows.length === 0) {
    log.debug({ runId }, "bumpKeepalive: status-guard mismatch");

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.debug({ runId }, "bumpKeepalive: extended");

  return { ok: true };
}

export type FailReason = string;

// B6 (ADR-177 amendment): a resume failure's cause. The reason names a code
// itself (`CHECKPOINT`) or the host's (`supervisor-<CODE>`); every other token
// is a crash of the resume itself. A driver reason may carry the failure's
// text after a colon (`prompt-failed:<message>`): only the token is kept, and a
// reason that only repeats the code adds nothing.
function resumeFailureCause(reason: FailReason): TerminalCause {
  const token = reason.split(":")[0]!;
  const hostCode = /^supervisor-(.+)$/.exec(token)?.[1];

  if (hostCode !== undefined && isMaisterErrorCode(hostCode))
    return { code: hostCode, reason: "supervisor_refused", source: "resume" };
  if (isMaisterErrorCode(token)) return { code: token, source: "resume" };

  return { code: "CRASH", reason: causeReason(token), source: "resume" };
}

// M8 D7 failure rows that produce terminal Failed via failResumedRun:
//   - supervisor 400 spawn refused (CHECKPOINT)
//   - supervisor 201 but empty acpSessionId (CHECKPOINT)
//   - supervisor 404 unknown checkpoint (CHECKPOINT)
//
// M8 review finding #3: with the new claim-before-spawn order in
// resumeRun the post-claim row is NeedsInput, not NeedsInputIdle. The
// status guard accepts both so the terminal Failed transition fires
// regardless of which side of the claim the spawn happened on.
export async function failResumedRun(
  runId: string,
  reason: FailReason,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();

  const failed: boolean = await db.transaction(async (tx: Db) => {
    const rows = await tx
      .update(runs)
      .set({ status: "Failed", endedAt: new Date(), resumeRequestedAt: null })
      .where(
        and(
          eq(runs.id, runId),
          isNull(runs.agentConversationId),
          inArray(runs.status, ["NeedsInputIdle", "NeedsInput"]),
        ),
      )
      .returning({
        id: runs.id,
        projectId: runs.projectId,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });

    if (rows.length === 0) return false;

    if (rows[0].runKind === "flow")
      await closeFlowNodeQuestions(tx, runId, "run failed during resume");
    if (rows[0].runKind === "agent")
      await retireAgentSession(tx, runId, new Date());
    await releaseAssignmentForRun(tx, runId, "failed");

    await emitWebhookEvent({
      db: tx,
      type: "run.failed",
      projectId: rows[0].projectId,
      runId,
      data: { errorCode: reason ?? null },
    });

    await emitDomainEvent({
      db: tx,
      kind: "run.failed",
      projectId: rows[0].projectId,
      runId,
      taskId: rows[0].taskId,
      actor: { type: "system", id: null },
      parentRunId: rows[0].parentRunId,
      cause: resumeFailureCause(reason),
      payload: {
        runId,
        taskId: rows[0].taskId,
        flowId: rows[0].flowId,
        runKind: rows[0].runKind,
        reason,
      },
    });

    return true;
  });

  if (!failed) {
    log.warn(
      { runId, to: "Failed", reason },
      "failResumedRun: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.warn(
    { runId, to: "Failed", reason },
    "run-state transition — failed during resume",
  );

  return { ok: true };
}

// M8 review finding #3: when the atomic claim path
// (markResumed BEFORE createSession) has to undo itself because the
// supervisor spawn failed with a RETRYABLE error, we transition the
// run back to NeedsInputIdle so the next operator response (or the
// next sweeper pass) sees the original state. Status guard restricted
// to `NeedsInput` so a concurrent terminal transition (e.g.
// crashResumedRun) cannot be overwritten by the rollback.
export async function rollbackResumedRun(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rolledBack: boolean = await db.transaction(async (tx: Db) => {
    const rows = await tx
      .update(runs)
      .set({
        status: "NeedsInputIdle",
        checkpointAt: new Date(),
        keepaliveUntil: null,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInput")))
      .returning({ id: runs.id });

    if (rows.length === 0) return false;

    // ADR-166: the fresh epoch the resume claim minted never got a driver.
    await releaseAssignmentForRun(tx, runId, "resume_rollback");

    return true;
  });

  if (!rolledBack) {
    log.warn(
      { runId, from: "NeedsInput", to: "NeedsInputIdle (rollback)" },
      "rollbackResumedRun: status-guard mismatch — concurrent transition won",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "NeedsInput", to: "NeedsInputIdle (rollback)" },
    "run-state transition — resume claim rolled back after retryable spawn failure",
  );

  return { ok: true };
}

// M11b D2 (ADR-030): NeedsInput → HumanWorking on a takeover claim. The
// reviewer parked at a human_review node claims the run to edit its worktree
// by hand. Status-guarded CAS: a concurrent claim loses and gets
// {ok:false} → the route maps it to 409 CONFLICT. The owner is recorded on
// the takeover node_attempts row (claimTakeover) — this helper only flips the
// run status. HumanWorking holds a concurrency slot and is session-less.
export async function markHumanWorking(
  runId: string,
  userId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const rows = await db
    .update(runs)
    .set({ status: "HumanWorking" })
    .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInput")))
    .returning({ id: runs.id });

  if (rows.length === 0) {
    log.warn(
      { runId, userId, from: "NeedsInput", to: "HumanWorking" },
      "markHumanWorking: status-guard mismatch — concurrent claim lost",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, userId, from: "NeedsInput", to: "HumanWorking" },
    "run-state transition — takeover claimed",
  );

  return { ok: true };
}

// M11b (ADR-030): HumanWorking → Running on takeover return. The AFTER-side
// idempotency marker of the two-phase return — set ONLY after git log/diff +
// recordTakeoverReturn + markDownstreamStale all succeed. Status-guarded so a
// duplicate return (already Running) loses → {ok:false} → 409 PRECONDITION.
export async function markReturnedToRunning(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const host =
    opts.placement?.host ??
    (await resolveRunPlacementHost(db, runId, {
      transport: opts.placement?.transport,
    }));
  const returned: ExecutionAssignment | null = await db.transaction(
    async (tx: Db) => {
      const rows = await tx
        .update(runs)
        .set({ status: "Running" })
        .where(and(eq(runs.id, runId), eq(runs.status, "HumanWorking")))
        .returning({ id: runs.id });

      if (rows.length === 0) return null;

      // The returned run is re-driven by a new generation (ADR-166 D3).
      return mintForClaim(tx, runId, "rework_return", host, opts);
    },
  );

  if (!returned) {
    log.warn(
      { runId, from: "HumanWorking", to: "Running" },
      "markReturnedToRunning: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "HumanWorking", to: "Running" },
    "run-state transition — takeover returned, resuming validation path",
  );

  return { ok: true, assignment: returned };
}

// M11b (ADR-030): HumanWorking → NeedsInput on release-without-changes. The
// reviewer claimed the run but made no edits; the original review HITL
// re-opens. Status-guarded; a non-HumanWorking row loses → {ok:false}. The
// status flip and the takeover ledger close commit in ONE transaction so a
// released/abandoned run never lingers with an open handoff
// (getActiveTakeover): release OR the abandon path (which calls this first)
// leaves NO active takeover.
export async function releaseHumanWorking(
  runId: string,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();

  const released: boolean = await db.transaction(async (tx: Db) => {
    const rows = await tx
      .update(runs)
      .set({ status: "NeedsInput" })
      .where(and(eq(runs.id, runId), eq(runs.status, "HumanWorking")))
      .returning({ id: runs.id });

    if (rows.length === 0) return false;

    await endActiveTakeover(runId, tx);

    return true;
  });

  if (!released) {
    log.warn(
      { runId, from: "HumanWorking", to: "NeedsInput" },
      "releaseHumanWorking: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "HumanWorking", to: "NeedsInput" },
    "run-state transition — takeover released (no changes)",
  );

  return { ok: true };
}

// M11b Phase 3.5 (Phase 0.10): user-facing run abandon. The abandon route
// (web/app/api/runs/[runId]/abandon/route.ts) calls this after first running
// releaseHumanWorking on a HumanWorking run, so the guard accepts the
// non-terminal abandonable set. Status-guarded so a duplicate/concurrent
// abandon on an already-terminal row loses → {ok:false} → 409. The caller runs
// promoteNextPending after a successful abandon to free the slot.
export const ABANDONABLE_STATUSES = [
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  // M37 (ADR-098): a parked orchestrator is directly abandonable; abandon
  // cascades to its run-tree (T7.4).
  "WaitingOnChildren",
  "Waiting",
  "Review",
  "Crashed",
] as const;

/** Database-only terminal owner. Callers commit before releasing physical resources. */
export async function abandonRunInTransaction(
  tx: Db,
  runId: string,
  cause?: TerminalCause,
  opts: { assignmentReleaseReason?: string } = {},
): Promise<boolean> {
  const endedAt = new Date();
  const hostLost = cause?.reason === EXECUTION_HOST_PERMANENTLY_LOST;
  const rows = await tx
    .update(runs)
    .set({ status: "Abandoned", endedAt, resumeRequestedAt: null })
    .where(
      and(eq(runs.id, runId), isNull(runs.agentConversationId), inArray(runs.status,
        hostLost ? [...ABANDONABLE_STATUSES, "HumanWorking"] : [...ABANDONABLE_STATUSES])),
    )
    .returning({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      flowId: runs.flowId,
      runKind: runs.runKind,
      parentRunId: runs.parentRunId,
    });

  if (rows.length === 0) return false;

  if (rows[0].projectId && rows[0].runKind === "flow") {
    await closeConditionWaitsForRun(tx, runId, "run_abandoned");
    await closeFlowNodeQuestions(tx, runId, "run abandoned");
  }
  if (rows[0].runKind === "agent")
    await retireAgentSession(tx, runId, endedAt);
  if (!hostLost) {
    await releaseSyncClaimOnTerminal(tx, runId, "CRASH");
    await releaseAssignmentForRun(
      tx,
      runId,
      opts.assignmentReleaseReason ?? "abandoned",
    );

    // Record the workspace GC deadline in the same transaction as the Run.
    const scheduledRemovalAt = new Date(
      endedAt.getTime() + gcAgeDays() * 86_400_000,
    );

    await tx
      .update(workspaces)
      .set({ scheduledRemovalAt })
      .where(eq(workspaces.runId, runId));

    log.debug(
      { runId, at: scheduledRemovalAt },
      "[scheduler] scheduled_removal_at stamped",
    );
  }

  await emitWebhookEvent({
    db: tx,
    type: "run.abandoned",
    projectId: rows[0].projectId,
    runId,
    data: { source: "user" },
  });

  await emitDomainEvent({
    db: tx,
    kind: "run.abandoned",
    projectId: rows[0].projectId,
    runId,
    taskId: rows[0].taskId,
    actor: { type: "system", id: null },
    parentRunId: rows[0].parentRunId,
    cause: cause ?? { code: null, reason: "user", source: "operator" },
    payload: {
      runId,
      taskId: rows[0].taskId,
      flowId: rows[0].flowId,
      runKind: rows[0].runKind,
      reason: "user",
    },
  });

  return true;
}

export async function markAbandoned(
  runId: string,
  // B6: why, when it is not the operator's abandon. The top-level
  // `payload.reason: "user"` stays as it is; the truth rides `cause`.
  opts: StateTransitionOptions & {
    cause?: TerminalCause;
    assignmentReleaseReason?: string;
  } = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();

  const abandoned = await db.transaction((tx: Db) =>
    abandonRunInTransaction(tx, runId, opts.cause, {
      assignmentReleaseReason: opts.assignmentReleaseReason,
    }),
  );

  if (!abandoned) {
    log.warn(
      { runId, to: "Abandoned" },
      "markAbandoned: status-guard mismatch — already terminal or gone",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  // ADR-157 (T32): an abandoned run's read-only sibling mounts are released from
  // the launch snapshot on `runs.context_mounts`. Lazy import mirrors the
  // ledger import above — keeps this leaf module out of the agent/social graph.
  try {
    const { releaseRunContextMounts } =
      await import("@/lib/context-mounts/terminal");

    await releaseRunContextMounts({ runId, db });
  } catch (err) {
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "context mount release on abandon failed — left to the GC backstop",
    );
  }

  log.info({ runId, to: "Abandoned" }, "run-state transition — abandoned");

  return { ok: true };
}

// M8 D9 / T11: NeedsInput → Crashed when the runner-agent's
// resume-prompt watchdog expires (the resumed session was supposed to
// re-issue session.permission_request within
// `MAISTER_RESUME_PROMPT_TIMEOUT_SECONDS` but did not).
export async function crashResumedRun(
  runId: string,
  reason: FailReason,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();

  const crashed: boolean = await db.transaction(async (tx: Db) => {
    const [current] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("no key update");

    if (current?.agentConversationId) return false;
    if (current && (await currentBudgetTermination(tx, current))) return false;
    const rows = await tx
      .update(runs)
      .set({ status: "Crashed", endedAt: new Date(), resumeRequestedAt: null })
      .where(and(eq(runs.id, runId), isNull(runs.agentConversationId), eq(runs.status, "NeedsInput")))
      .returning({
        id: runs.id,
        projectId: runs.projectId,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });

    if (rows.length === 0) return false;

    if (rows[0].runKind === "flow")
      await closeFlowNodeQuestions(tx, runId, "resumed run crashed");
    if (rows[0].runKind === "agent")
      await retireAgentSession(tx, runId, new Date());
    await releaseSyncClaimOnTerminal(tx, runId, reason ?? "CRASH");
    await releaseAssignmentForRun(tx, runId, "crashed");

    await emitWebhookEvent({
      db: tx,
      type: "run.crashed",
      projectId: rows[0].projectId,
      runId,
      data: { errorCode: reason ?? null },
    });

    await emitDomainEvent({
      db: tx,
      kind: "run.crashed",
      projectId: rows[0].projectId,
      runId,
      taskId: rows[0].taskId,
      actor: { type: "system", id: null },
      parentRunId: rows[0].parentRunId,
      cause: resumeFailureCause(reason),
      payload: {
        runId,
        taskId: rows[0].taskId,
        flowId: rows[0].flowId,
        runKind: rows[0].runKind,
        reason,
      },
    });

    return true;
  });

  if (!crashed) {
    log.warn(
      { runId, from: "NeedsInput", to: "Crashed", reason },
      "crashResumedRun: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.warn(
    { runId, from: "NeedsInput", to: "Crashed", reason },
    "run-state transition — crashed during resume",
  );

  return { ok: true };
}

// M19 Phase 1 (T1.A): Running → Crashed when reconciliation/GC finds a
// Running row whose worktree is gone, whose agent session has vanished, or
// that sits parked on a CLI step that is not retry-safe. Mirrors
// crashResumedRun's shape but guards on status='Running' and additionally
// clears current_step_id + resume_started_at so the row reads as a clean
// terminal crash. The caller (reconcile/GC) owns the promoteNextPending
// follow-up — this helper only flips the run state (§3.3).
export type CrashReason =
  | "wait-park-timeout"
  | "worktree-gone"
  | "agent-session-gone"
  | "cli-not-retry-safe"
  // M37 (ADR-098) T7.1: a Running child whose coordinator parent is gone.
  | "orphaned-child"
  // M37 (ADR-098) T7.1: a parked orchestrator with no resumable wake left.
  | "orchestrator-stuck"
  // ADR-177: the host restarted mid-turn and reported the turn lost. The one
  // crash reason that names a cause the manager PROVED rather than inferred
  // from age — and the run stays recoverable, unlike the `Failed` a decoded
  // lost turn produced before.
  | "turn-lost"
  // ADR-177 amendment 2026-09-26 (T3.2b): the adapter child crashed under a
  // live host while the node waited on its permission. The purge failed the
  // prompt and its owner applied that failure — nothing left to settle the run
  // but the crashed incarnation itself, which is the evidence. Recoverable,
  // like a lost turn.
  | "session-crashed"
  // ADR-177: the holding host's event stream is `lost`, so the turn's evidence
  // can never be ingested. An impasse, not a wait.
  | "stream-lost"
  // ADR-177: owner application is quarantined (`prompt_terminal_conflict`) or
  // poisoned. ONE member, not `owner-poisoned:<reason>` — the union is closed;
  // the sub-reason rides `node_attempts.error_code` and the structured log.
  | "owner-poisoned";

/** Retire all authority for this generation before releasing its assignment. */
async function retireAgentSession(tx: Db, runId: string, closedAt: Date): Promise<void> {
  await settleSourceQuestionContinuations(tx, runId);
  await supersedeOpenAssignedQuestions(tx, runId, closedAt);
  await revokeAgentRunTokensForRun(runId, tx);
}

export async function crashRunningRun(
  runId: string,
  reason: CrashReason,
  opts: StateTransitionOptions & {
    // The statuses the CAS admits. Default `Running` (the name's contract).
    // Reconcile passes the status it CLASSIFIED the run in, so a paused or
    // reviewing orphan of a dead coordinator can be crashed too — while a run
    // that moved since classification loses the CAS instead of being clobbered.
    fromStatuses?: readonly string[];
    // B6: who proved the crash — the sweep by default, the node's own owner
    // application when it closes a lost or crashed turn.
    causeSource?: TerminalCauseSource;
  } = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();
  const fromStatuses = [...(opts.fromStatuses ?? ["Running"])];

  log.debug(
    { runId, reason, fromStatuses },
    "[state-transitions.crashRunningRun] entry",
  );

  const crashed: boolean = await db.transaction(async (tx: Db) => {
    const [current] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("no key update");

    if (current?.agentConversationId) return false;
    if (current && (await currentBudgetTermination(tx, current))) return false;
    // M19 crash-recover (ADR-034): retain the crashed node id in
    // resume_target_step_id BEFORE nulling current_step_id, so Recover can resolve
    // the node kind (agent → --resume; session-less + retry_safe → re-dispatch).
    // current_step_id is still nulled for the clean-terminal reconcile read. The
    // SET right-hand sides evaluate against the pre-update row, so
    // resume_target_step_id captures the OLD current_step_id in one statement.
    const rows = await tx
      .update(runs)
      .set({
        status: "Crashed",
        endedAt: new Date(),
        resumeTargetStepId: sql`${runs.currentStepId}`,
        currentStepId: null,
        resumeRequestedAt: null,
        resumeStartedAt: null,
      })
      .where(and(eq(runs.id, runId), isNull(runs.agentConversationId), inArray(runs.status, fromStatuses)))
      .returning({
        id: runs.id,
        projectId: runs.projectId,
        companyId: runs.companyId,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });

    if (rows.length === 0) return false;

    // A paused run (NeedsInput/NeedsInputIdle) carries an open hitl_requests
    // row. Close it in the SAME tx, mirroring the keep-alive TTL abandon, so the
    // operator surfaces show it as settled rather than answerable under a
    // Crashed run. A no-op for a Running run, which has none open.
    const closedAt = new Date();

    await tx
      .update(hitlRequests)
      .set({
        respondedAt: closedAt,
        response: closedAnswerResponse("session_ended", closedAt),
      })
      .where(
        and(
          eq(hitlRequests.runId, runId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.flowNodeAttemptId),
          isNull(hitlRequests.assignedQuestionVersion),
        ),
      );
    if (rows[0].runKind === "agent")
      await retireAgentSession(tx, runId, closedAt);
    if (rows[0].runKind === "flow")
      await closeFlowNodeQuestions(tx, runId, "run crashed");
    await releaseSyncClaimOnTerminal(tx, runId, reason ?? "CRASH");
    await releaseAssignmentForRun(tx, runId, "crashed");

    const owner = runDomainEventScope(rows[0]);

    if (owner.projectId !== undefined)
      await emitWebhookEvent({
        db: tx,
        type: "run.crashed",
        projectId: owner.projectId,
        runId,
        data: { errorCode: reason ?? null },
      });

    await emitDomainEvent({
      db: tx,
      kind: "run.crashed",
      ...owner,
      runId,
      taskId: rows[0].taskId,
      actor: { type: "system", id: null },
      parentRunId: rows[0].parentRunId,
      cause: {
        code: "CRASH",
        reason: causeReason(reason),
        source: opts.causeSource ?? "reconcile",
      },
      payload: {
        runId,
        taskId: rows[0].taskId,
        flowId: rows[0].flowId,
        runKind: rows[0].runKind,
        reason,
      },
    });

    return true;
  });

  if (!crashed) {
    log.warn(
      { runId, from: fromStatuses, to: "Crashed", reason },
      "crashRunningRun: status-guard mismatch",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "Running", to: "Crashed", reason },
    "run-state transition — crashed (reconcile/GC)",
  );

  return { ok: true };
}

// M37 (ADR-098) T7.1: WaitingOnChildren → Crashed when reconcile finds a parked
// orchestrator that is genuinely stuck — no live session, no non-terminal
// children, past the grace window. Mirrors crashRunningRun (retains the parked
// node in resume_target_step_id, nulls current_step_id + resume_started_at,
// clears the checkpoint so the row reads as a clean terminal crash, and emits
// run.crashed with parent_run_id). Status-guarded on WaitingOnChildren so a
// concurrent wake (markResumedFromWait) that already moved the row to Running
// loses → {ok:false}. The caller cascades the leftover children FIRST, then
// crashes the coordinator, and owns the promoteNextPending follow-up.
export async function crashWaitingOnChildren(
  runId: string,
  reason: CrashReason,
  opts: StateTransitionOptions = {},
): Promise<StateTransitionResult> {
  const db = opts.db ?? getDb();

  const crashed: boolean = await db.transaction(async (tx: Db) => {
    const [current] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("no key update");

    if (current && (await currentBudgetTermination(tx, current))) return false;
    const rows = await tx
      .update(runs)
      .set({
        status: "Crashed",
        endedAt: new Date(),
        resumeTargetStepId: sql`${runs.currentStepId}`,
        currentStepId: null,
        resumeStartedAt: null,
        checkpointAt: null,
        keepaliveUntil: null,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "WaitingOnChildren")))
      .returning({
        id: runs.id,
        projectId: runs.projectId,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });

    if (rows.length === 0) return false;

    if (rows[0].runKind === "flow")
      await closeFlowNodeQuestions(tx, runId, "waiting run crashed");
    await releaseSyncClaimOnTerminal(tx, runId, reason ?? "CRASH");
    await releaseAssignmentForRun(tx, runId, "crashed");

    await emitWebhookEvent({
      db: tx,
      type: "run.crashed",
      projectId: rows[0].projectId,
      runId,
      data: { errorCode: reason ?? null },
    });

    await emitDomainEvent({
      db: tx,
      kind: "run.crashed",
      projectId: rows[0].projectId,
      runId,
      taskId: rows[0].taskId,
      actor: { type: "system", id: null },
      parentRunId: rows[0].parentRunId,
      cause: {
        code: "CRASH",
        reason: causeReason(reason),
        source: "reconcile",
      },
      payload: {
        runId,
        taskId: rows[0].taskId,
        flowId: rows[0].flowId,
        runKind: rows[0].runKind,
        reason,
      },
    });

    return true;
  });

  if (!crashed) {
    log.warn(
      { runId, from: "WaitingOnChildren", to: "Crashed", reason },
      "crashWaitingOnChildren: status-guard mismatch — concurrent wake won",
    );

    return { ok: false, reason: "status-guard-mismatch" };
  }

  log.info(
    { runId, from: "WaitingOnChildren", to: "Crashed", reason },
    "run-state transition — orchestrator crashed (reconcile)",
  );

  return { ok: true };
}
