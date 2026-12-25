import "server-only";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import {
  failResumedRun,
  markResumed,
  rollbackResumedRun,
} from "./state-transitions";
import { continueResumeSessionCreate } from "./resume-session-create";

import { loadCurrentFlowNodeQuestionSession } from "@/lib/execution-host/flow-question-source";
import { getDb } from "@/lib/db/client";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { isCompanyFlowResource } from "@/lib/agents/operational-context";
import { loadCompanyFlowSessionContext } from "@/lib/agents/company-flow-session-context";
import {
  hasFlowPermissionResume,
  prepareFlowPermissionResult,
} from "@/lib/flows/graph/permission-resume";
import { failCheckpointedFlowPermission } from "@/lib/flows/graph/permission-rejection";
import * as schemaModule from "@/lib/db/schema";
import {
  isMaisterError,
  MaisterError,
  type MaisterErrorCode,
} from "@/lib/errors";
import { countLiveRuns, effectivePoolCap, type PoolCapFence } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import {
  createExecutionHosts,
  getLatestAssignment,
  hostForAssignment,
  isFencedError,
  localHost,
  type ExecutionHosts,
} from "@/lib/execution-host";

export { continueResumeSessionCreate } from "./resume-session-create";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { projects, runs, workspaces } = schemaModule as unknown as Record<
  string,
  any
>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "run-resume",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ResumeRunResult =
  | {
      ok: true;
      runStatus: "NeedsInput" | "Running";
      // Owned Flow creates its session under the graph driver lease.
      newSupervisorSessionId: string | null;
      acpSessionId: string;
      // ADR-166: the `resume` generation the claim minted — the resumed-session
      // driver binds to THIS row, so a later re-entry fences it structurally.
      assignmentId: string | null;
    }
  // M8 review finding #3: distinct outcome for the lost-claim
  // race so /respond can map it to 202 (concurrent resume in progress)
  // instead of treating it as a terminal 410.
  | { ok: false; code: "CLAIM_RACE"; retryable: false; message: string }
  // ADR-121 (T14, G4): the flow pool is at cap — the resume is DEFERRED, not
  // bypassed (closes the D2 over-cap bug). `resume_requested_at` is stamped so the
  // unified admission gate (C3) admits this run cap-safely on the next freed slot.
  // /respond maps it to 202 (resume-in-progress / queued).
  | { ok: false; code: "QUEUED"; retryable: false; message: string }
  | { ok: false; code: MaisterErrorCode; retryable: boolean; message: string };

export type ResumeRunOptions = {
  db?: Db;
  recordSuccessAudit?: (db: Db) => Promise<void>;
  executionHosts?: ExecutionHosts;
};

// M8 T9 / D7: resume a NeedsInputIdle run by spawning a fresh
// supervisor session against the prior acpSessionId. All identifiers
// are server-state (D7 identifier table); body-controlled values are
// forbidden on the locator surface.
//
// On the success path: markResumed (NeedsInputIdle → NeedsInput +
// fresh keepalive_until + clear checkpoint_at) BEFORE returning.
// ADR-121 (T14, G4): resumes are CAP-SAFE — the markResumed claim is gated by the
// scheduler cap (see the cap-gate below). When the flow pool is at cap the resume
// is DEFERRED (resume_requested_at stamped, QUEUED returned) and the unified
// admission gate's C3 source admits it on the next freed slot, instead of the old
// D2 bypass that could push the pool over its cap.
//
// Failure classification (D7 table):
//   supervisor 5xx / network → EXECUTOR_UNAVAILABLE, retryable, run stays NeedsInputIdle
//   supervisor 400         → CHECKPOINT, terminal, failResumedRun → Failed
//   201 empty acpSessionId  → CHECKPOINT, terminal, failResumedRun → Failed
//   supervisor 404         → CHECKPOINT, terminal, failResumedRun → Failed
export async function resumeRun(
  runId: string,
  opts: ResumeRunOptions = {},
): Promise<ResumeRunResult> {
  const db = opts.db ?? getDb();
  const startedAt = Date.now();

  const runRows = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      status: runs.status,
      currentStepId: runs.currentStepId,
      runKind: runs.runKind,
      companyId: runs.companyId,
      agentWorkspace: runs.agentWorkspace,
      flowQuestion: sql<boolean>`exists(select 1 from hitl_requests q where q.run_id=${runs.id} and q.step_id=${runs.currentStepId}
        and q.flow_node_attempt_id is not null and q.flow_answer_accepted_at is not null and q.responded_at is null and q.superseded_at is null)`,
      resultContract: runs.resultContract,
      companyExecutionSnapshot: runs.companyExecutionSnapshot,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  const baseRow = runRows[0];

  if (!baseRow) {
    log.warn({ runId }, "resumeRun: run not found");

    return {
      ok: false,
      code: "PRECONDITION",
      retryable: false,
      message: "run not found",
    };
  }

  if (baseRow.status !== "NeedsInputIdle") {
    log.warn(
      { runId, status: baseRow.status },
      "resumeRun: status guard mismatch — run is not NeedsInputIdle",
    );

    return {
      ok: false,
      code: "PRECONDITION",
      retryable: false,
      message: `run is ${baseRow.status}, not NeedsInputIdle`,
    };
  }

  // M42 (ADR-114): the resume handle + runner snapshot come from the run's
  // ACTIVE logical session (the one checkpointed at the idle boundary).
  const nodeQuestionSession = baseRow.flowQuestion
    ? await loadCurrentFlowNodeQuestionSession(db, runId)
    : null;

  if (baseRow.flowQuestion && !nodeQuestionSession) {
    return {
      ok: false,
      code: "CONFLICT",
      retryable: false,
      message: "The answered Flow node no longer owns its checkpointed session",
    };
  }
  const active = nodeQuestionSession ?? (await loadActiveRunSession(db, runId));
  const runRow = {
    ...baseRow,
    acpSessionId: active?.acpSessionId ?? null,
    runnerSnapshot: active?.runnerSnapshot ?? null,
  };

  if (!runRow.acpSessionId) {
    log.error(
      { runId },
      "resumeRun: NeedsInputIdle run missing acpSessionId — failing terminally",
    );
    await failResumedRun(runId, "missing-acp-session-id", { db });

    return {
      ok: false,
      code: "CHECKPOINT",
      retryable: false,
      message: "missing acpSessionId on NeedsInputIdle run",
    };
  }

  if (!runRow.runnerSnapshot) {
    log.error({ runId }, "resumeRun: runner snapshot missing");
    await failResumedRun(runId, "runner-snapshot-missing", { db });

    return {
      ok: false,
      code: "CHECKPOINT",
      retryable: false,
      message: "runner snapshot missing",
    };
  }

  if (isCompanyFlowResource(baseRow)) {
    await db.transaction((tx: Db) => loadCompanyFlowSessionContext(tx, runId));
  } else {
    const wsRows = await db
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(eq(workspaces.runId, runId));

    if (!wsRows[0]) {
      log.error({ runId }, "resumeRun: workspace row missing");
      await failResumedRun(runId, "workspace-missing", { db });

      return {
        ok: false,
        code: "CHECKPOINT",
        retryable: false,
        message: "workspace row missing",
      };
    }

    const projRows = await db
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, baseRow.projectId));

    if (!projRows[0]) {
      log.error(
        { runId, projectId: baseRow.projectId },
        "resumeRun: project row missing",
      );
      await failResumedRun(runId, "project-missing", { db });

      return {
        ok: false,
        code: "CHECKPOINT",
        retryable: false,
        message: "project row missing",
      };
    }
  }

  // The checkpoint belongs to its previous host and workspace. Resolve
  // it BEFORE the claim so an unavailable host is a retryable refusal with no
  // claim taken (the row stays NeedsInputIdle; the response stays stored).
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  let placementHost;

  try {
    const prior = await getLatestAssignment(db, runId);

    placementHost = prior
      ? await hostForAssignment(db, prior, { transport: hosts.transport })
      : await localHost({ db, transport: hosts.transport });
  } catch (err) {
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "resumeRun: assigned execution host unavailable — no claim taken, retryable",
    );

    return {
      ok: false,
      code: "EXECUTOR_UNAVAILABLE",
      retryable: true,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  let permissionResult: Awaited<ReturnType<typeof prepareFlowPermissionResult>>;

  try {
    permissionResult = await prepareFlowPermissionResult(
      db,
      runId,
      hosts.transport,
    );
  } catch (error) {
    if (
      !isMaisterError(error) ||
      !["EXECUTOR_UNAVAILABLE", "PRECONDITION"].includes(error.code)
    )
      throw error;
    log.warn(
      { runId, code: error.code },
      "permission result evidence unavailable; no resume claim taken",
    );

    return {
      ok: false,
      code: "EXECUTOR_UNAVAILABLE",
      retryable: true,
      message: error.message,
    };
  }
  if (permissionResult?.kind === "rejected") {
    await failCheckpointedFlowPermission(db, runId, permissionResult);

    return {
      ok: false,
      code: "HITL_TIMEOUT",
      retryable: false,
      message:
        "The checkpointed permission could not accept your answer. Relaunch the run.",
    };
  }
  if (permissionResult?.kind === "pending") {
    log.warn(
      { runId, reason: permissionResult.reason },
      "permission result evidence pending; no resume claim taken",
    );

    return {
      ok: false,
      code: "EXECUTOR_UNAVAILABLE",
      retryable: true,
      message: "Original permission delivery evidence is not yet complete",
    };
  }

  // ADR-121 (T14, G4): cap-gate the resume claim atomically. Under the scheduler
  // advisory lock, count the flow pool; if it is at cap, DEFER — stamp
  // `resume_requested_at` (the C3 FIFO key) and return QUEUED instead of claiming
  // a slot. This closes the D2 over-cap bypass: a burst of HITL answers can no
  // longer push the pool past its cap. The cap-check and the NeedsInputIdle →
  // NeedsInput claim run in the SAME locked transaction so two concurrent resumes
  // cannot both observe a free slot and both claim (the residual burst race).
  // NeedsInputIdle is not counted by countLiveRuns; the claim flips it to
  // NeedsInput (counted), so live < cap before the flip ⇒ live + 1 ≤ cap after.
  const capGate = await db.transaction(
    async (
      tx: Db,
    ): Promise<
      | { kind: "queued"; cap: number; fence: PoolCapFence | null }
      | { kind: "claim"; result: Awaited<ReturnType<typeof markResumed>> }
    > => {
      await takeSchedulerLock(tx);
      const live = await countLiveRuns(tx, "flow");
      const { cap, fence } = await effectivePoolCap(tx, "flow");

      if (live >= cap) {
        await tx
          .update(runs)
          .set({
            resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
          })
          .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));

        return { kind: "queued", cap, fence };
      }

      // M8 review finding #3: the markResumed CAS serializes concurrent
      // /respond retries — exactly one wins; the loser sees NeedsInput and gets
      // CLAIM_RACE. Run it INSIDE this locked tx so the cap-check + claim are atomic.
      const result = await markResumed(runId, {
        db: tx,
        placement: { host: placementHost, transport: hosts.transport },
        ...(permissionResult?.kind === "not_received"
          ? { undeliveredPermission: permissionResult }
          : permissionResult
            ? { permissionResult }
            : {}),
        ...(opts.recordSuccessAudit
          ? { recordSuccessAudit: opts.recordSuccessAudit }
          : {}),
      });

      return { kind: "claim", result };
    },
  );

  if (capGate.kind === "queued") {
    log.info(
      { runId, cap: capGate.cap, fence: capGate.fence },
      "resumeRun: flow pool at cap — deferred (resume_requested_at stamped, gate will admit)",
    );

    return {
      ok: false,
      code: "QUEUED",
      retryable: false,
      message: "flow pool at cap; resume queued for the next free slot",
    };
  }

  const claim = capGate.result;

  if (!claim.ok) {
    log.warn(
      { runId },
      "resumeRun: claim race lost — another /respond invocation owns the resume",
    );

    return {
      ok: false,
      code: "CLAIM_RACE",
      retryable: false,
      message: "concurrent resume in progress",
    };
  }

  const assignmentId = claim.assignment?.id ?? null;

  if (nodeQuestionSession || (await hasFlowPermissionResume(db, runId))) {
    log.info(
      {
        runId,
        assignmentId,
        kind: nodeQuestionSession ? "node_question" : "permission",
      },
      "owned Flow resume authorized",
    );

    return {
      ok: true,
      runStatus:
        permissionResult && permissionResult.kind !== "not_received"
          ? "Running"
          : "NeedsInput",
      newSupervisorSessionId: null,
      acpSessionId: runRow.acpSessionId,
      assignmentId,
    };
  }

  try {
    // Bound to the generation the claim just minted — never "the run's active
    // assignment", which a racing re-entry could have replaced; the workspace
    // handle was copied forward, so the create needs no re-adopt.
    const result = await continueResumeSessionCreate({
      runId,
      assignmentId,
      db,
      executionHosts: hosts,
    });

    if (!result.acpSessionId) {
      log.error(
        { runId, supervisorSessionId: result.sessionId },
        "resumeRun: supervisor returned empty acpSessionId — failing terminally",
      );
      await failResumedRun(runId, "supervisor-empty-acp-session", { db });

      return {
        ok: false,
        code: "CHECKPOINT",
        retryable: false,
        message: "supervisor 201 missing acpSessionId",
      };
    }

    log.info(
      {
        runId,
        acpSessionId: runRow.acpSessionId,
        newSupervisorSessionId: result.sessionId,
        latencyMs: Date.now() - startedAt,
      },
      "resumeRun success",
    );

    return {
      ok: true,
      runStatus: "NeedsInput",
      newSupervisorSessionId: result.sessionId,
      acpSessionId: result.acpSessionId,
      assignmentId,
    };
  } catch (err) {
    if (err instanceof SessionCreatePending) {
      log.warn(
        { runId, assignmentId, commandId: err.details?.commandId },
        "resume retains its original create for continuation",
      );

      return {
        ok: true,
        runStatus: "NeedsInput",
        newSupervisorSessionId: null,
        acpSessionId: runRow.acpSessionId,
        assignmentId,
      };
    }
    if (
      isMaisterError(err) &&
      err.details?.reason === "resume_create_source_unproven"
    ) {
      await rollbackResumedRun(runId, { db });

      return {
        ok: false,
        code: "PRECONDITION",
        retryable: false,
        message: err.message,
      };
    }
    // ADR-166 yield rule: a newer generation already owns this run — write no
    // run state (its own driver re-issues the stored intent).
    if (isFencedError(err)) {
      log.warn({ runId }, "resumeRun: driver-yielded — assignment fenced");

      return {
        ok: false,
        code: "CONFLICT",
        retryable: false,
        message: "another driver generation owns this run",
      };
    }
    if (isMaisterError(err)) {
      if (err.code === "EXECUTOR_UNAVAILABLE") {
        // Retryable spawn failure — roll back the claim so the
        // next /respond (or the next sweeper tick) sees the row in
        // NeedsInputIdle again. Without the rollback the row would
        // stay in NeedsInput indefinitely with no live worker — a
        // permanent split-brain.
        log.warn(
          { runId, err: err.message },
          "resumeRun: supervisor 5xx — rolling back claim and returning retryable",
        );
        await rollbackResumedRun(runId, { db });

        return {
          ok: false,
          code: "EXECUTOR_UNAVAILABLE",
          retryable: true,
          message: err.message,
        };
      }

      // PRECONDITION (404 from supervisor on resume), CHECKPOINT, ACP_PROTOCOL,
      // SPAWN, CRASH — all terminal for the resume attempt; mark Failed.
      log.warn(
        { runId, code: err.code, err: err.message },
        "resumeRun: supervisor non-retryable error — failing terminally",
      );
      await failResumedRun(runId, `supervisor-${err.code}`, { db });

      return {
        ok: false,
        code: "CHECKPOINT",
        retryable: false,
        message: err.message,
      };
    }

    log.error(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "resumeRun: unknown error — failing terminally",
    );
    await failResumedRun(runId, "unknown-error", { db });

    throw new MaisterError(
      "CHECKPOINT",
      `resumeRun(${runId}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
