import "server-only";

import type { HandlerArgs, PermissionClaim } from "./types";

import { and, eq, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import {
  deliveryUnavailableReason,
  log,
  recordSuccessAuditInTransaction,
} from "./shared";
import { markDeliveryFailure } from "../hitl-answer-receipt";
import { reconcileAgentPermissionResume } from "@/lib/agents/permission-resume";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isFencedError } from "@/lib/execution-host";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import { claimAgentIdleResumeInTransaction } from "@/lib/runs/state-transitions";
import {
  countLiveRuns,
  effectivePoolCap,
  takeSchedulerLock,
} from "@/lib/scheduler";
import { assertParkedAssistantAnswerable } from "@/lib/scratch-runs/authorization";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { hitlRequests, runs, scratchRuns } = schemaModule as unknown as Record<
  string,
  any
>;

// ADR-180 D14: ONE resume path, two callers. The race-window branch
// answers the same question as the idle branch — "park and resume" —
// so it calls this rather than growing a second path that would drift.
export async function runIdleResume(args: HandlerArgs): Promise<NextResponse> {
  const { db, hitlRow, runId, hitlRequestId, startedAt } = args;
  const { resumeRun } = await import("@/lib/runs/resume");
  const { scheduleResumedSessionDrive } =
    await import("@/lib/runs/resume-driver");
  const r = await resumeRun(runId, {
    db,
    executionHosts: args.executionHosts,
    ...(args.recordSuccessAudit
      ? {
          recordSuccessAudit: async (tx: any) => {
            await args.recordSuccessAudit?.(tx, 202);
          },
        }
      : {}),
  });

  if (r.ok) {
    // M8 review finding #2: schedule the actual driver.
    const driveId = scheduleResumedSessionDrive({
      runId,
      db,
      supervisorSessionId: r.newSupervisorSessionId,
      acpSessionId: r.acpSessionId,
      stepId: hitlRow.stepId,
      executionHosts: args.executionHosts,
      assignmentId: r.assignmentId,
    });

    log.info(
      {
        runId,
        hitlRequestId,
        branch: "idle",
        phase: "resume-authorized",
        newSupervisorSessionId: r.newSupervisorSessionId,
        driveId,
        latencyMs: Date.now() - startedAt,
      },
      "permission resume authorized; driver scheduled",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus: r.runStatus,
        state: "resume-in-progress",
      },
      { status: 202 },
    );
  }

  // M8 review finding #3: claim race lost is NOT a terminal failure.
  if (r.code === "CLAIM_RACE") {
    log.info(
      {
        runId,
        hitlRequestId,
        branch: "idle",
        phase: "claim-race",
        latencyMs: Date.now() - startedAt,
      },
      "concurrent resume in progress — returning 202",
    );

    await recordSuccessAuditInTransaction(args, 202);

    return NextResponse.json(
      {
        ok: true,
        runStatus: "NeedsInput",
        state: "resume-in-progress",
      },
      { status: 202 },
    );
  }

  // ADR-121 (T14, G4): the flow pool is at cap — resumeRun deferred the resume.
  if (r.code === "QUEUED") {
    log.info(
      {
        runId,
        hitlRequestId,
        branch: "idle",
        phase: "resume-queued",
        latencyMs: Date.now() - startedAt,
      },
      "permission stored; flow pool at cap — resume queued for the next free slot",
    );

    await recordSuccessAuditInTransaction(args, 202);

    return NextResponse.json(
      {
        ok: true,
        runStatus: "NeedsInputIdle",
        state: "resume-in-progress",
      },
      { status: 202 },
    );
  }

  if (r.retryable) {
    log.warn(
      {
        runId,
        hitlRequestId,
        branch: "idle",
        phase: "resume-retryable",
        code: r.code,
        details: { reason: "delivery_unavailable" },
        latencyMs: Date.now() - startedAt,
      },
      "resume spawn failed — caller may retry",
    );

    return NextResponse.json(
      {
        code: r.code,
        message:
          "Your answer is saved; delivery is pending. Retry delivery to send it.",
        details: { reason: "delivery_unavailable" },
        terminal: false,
      },
      { status: 503 },
    );
  }

  log.warn(
    {
      runId,
      hitlRequestId,
      branch: "idle",
      phase: "resume-terminal",
      code: r.code,
      latencyMs: Date.now() - startedAt,
    },
    "resume spawn failed terminally — run transitioned to Failed",
  );
  await systemCloseActiveAssignmentsForRun({
    db,
    runId,
    reason: `permission resume failed terminally: ${r.code}`,
  });

  return NextResponse.json(
    {
      code: r.code,
      message: r.message,
      ...(r.code === "HITL_TIMEOUT"
        ? { details: { reason: "permission_delivery_rejected" } }
        : {}),
      terminal: true,
    },
    { status: 410 },
  );
}

// The agent idle wake is its own claim (agent pool cap, its own resume
// evidence, `startAgentSession`). Preserves existing capacity semantics verbatim.
export async function runAgentIdleResume(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, runId, hitlRequestId, startedAt } = args;
  let placementHost: Awaited<ReturnType<typeof resolveRunPlacementHost>>;

  try {
    placementHost = await resolveRunPlacementHost(db, runId, {
      transport: args.executionHosts.transport,
    });
    await reconcileAgentPermissionResume(
      db,
      runId,
      args.executionHosts.transport,
    );
  } catch (err) {
    if (!isMaisterError(err) || err.code !== "EXECUTOR_UNAVAILABLE")
      throw err;
    await markDeliveryFailure(
      db,
      hitlRequestId,
      deliveryUnavailableReason(err),
    );
    log.warn(
      {
        runId,
        hitlRequestId,
        branch: "agent-idle",
        phase: "resume-retryable",
        details: { reason: deliveryUnavailableReason(err) },
        latencyMs: Date.now() - startedAt,
      },
      "agent idle permission resume unavailable",
    );

    return NextResponse.json(
      {
        code: "EXECUTOR_UNAVAILABLE",
        message:
          "Your answer is saved; delivery is pending. Retry delivery to send it.",
        details: { reason: deliveryUnavailableReason(err) },
        terminal: false,
      },
      { status: 503 },
    );
  }

  // ADR-121 (T14, G4): cap-gate the agent idle-resume claim atomically.
  const claimed = await db.transaction(async (tx: any) => {
    await takeSchedulerLock(tx);
    const live = await countLiveRuns(tx, "agent");

    if (live >= (await effectivePoolCap(tx, "agent")).cap) {
      await tx
        .update(runs)
        .set({
          resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
        })
        .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
      await args.recordSuccessAudit?.(tx, 202);

      return "queued" as const;
    }

    // ADR-166 D3: the idle wake is a new driver generation, minted inside
    // this claim; startAgentSession binds to it.
    const claim = await claimAgentIdleResumeInTransaction(tx, runId, {
      placement: { host: placementHost },
      recordSuccessAudit: async (t: any) => {
        await args.recordSuccessAudit?.(t, 202);
      },
    });

    return claim.ok
      ? { assignmentId: claim.assignment?.id ?? null }
      : claim.reason === "pending-evidence"
        ? ("pending" as const)
        : (false as const);
  });

  if (claimed === "queued" || claimed === "pending") {
    log.info(
      {
        runId,
        hitlRequestId,
        branch: "agent-idle",
        phase: "resume-queued",
        reason: claimed === "queued" ? "capacity" : "source-evidence",
        latencyMs: Date.now() - startedAt,
      },
      "permission stored; agent resume awaits its normal claim",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus: "NeedsInputIdle",
        state: "resume-in-progress",
      },
      { status: 202 },
    );
  }

  if (!claimed) {
    log.info(
      {
        runId,
        hitlRequestId,
        branch: "agent-idle",
        phase: "claim-race",
        latencyMs: Date.now() - startedAt,
      },
      "concurrent agent resume in progress — returning 202",
    );

    await recordSuccessAuditInTransaction(args, 202);

    return NextResponse.json(
      {
        ok: true,
        runStatus: "Running",
        state: "resume-in-progress",
      },
      { status: 202 },
    );
  }

  const { startAgentSession } = await import("@/lib/agents/launch");

  queueMicrotask(() => {
    void startAgentSession(runId, {
      db,
      assignmentId: claimed.assignmentId,
    }).catch((err: unknown) => {
      log.error(
        {
          runId,
          hitlRequestId,
          err: err instanceof Error ? err.message : String(err),
        },
        "agent idle permission resume failed",
      );
    });
  });

  log.info(
    {
      runId,
      hitlRequestId,
      branch: "agent-idle",
      phase: "resume-scheduled",
      latencyMs: Date.now() - startedAt,
    },
    "permission stored; agent resume scheduled — auto-deliver async",
  );

  return NextResponse.json(
    {
      ok: true,
      runStatus: "Running",
      state: "resume-in-progress",
    },
    { status: 202 },
  );
}

// A scratch run parked by the host's permission cap (dialog still
// `NeedsInput`).
export async function runScratchIdleResume(
  args: HandlerArgs,
  claimKind: PermissionClaim["kind"],
): Promise<NextResponse> {
  const { db, runRow, runId, hitlRequestId, startedAt } = args;
  const { claimScratchIdleResume, driveScratchIdleResume } =
    await import("@/lib/scratch-runs/idle-resume");
  // Whether Phase 1 stored this request's answer, or found it already stored.
  const storedHere = claimKind === "claimed";
  const retryable = (err: unknown): NextResponse => {
    log.warn(
      {
        runId,
        hitlRequestId,
        branch: "scratch-idle",
        phase: "resume-retryable",
        code: isMaisterError(err) ? err.code : "UNKNOWN",
        details: { reason: "delivery_unavailable" },
        latencyMs: Date.now() - startedAt,
      },
      "scratch idle permission resume unavailable",
    );

    return NextResponse.json(
      {
        code: "EXECUTOR_UNAVAILABLE",
        message:
          "Your answer is saved; delivery is pending. Retry delivery to send it.",
        details: { reason: "delivery_unavailable" },
        terminal: false,
      },
      { status: 503 },
    );
  };
  let placementHost: Awaited<ReturnType<typeof resolveRunPlacementHost>>;

  try {
    placementHost = await resolveRunPlacementHost(db, runId, {
      transport: args.executionHosts.transport,
    });
  } catch (err) {
    if (!isMaisterError(err) || err.code !== "EXECUTOR_UNAVAILABLE")
      throw err;

    return retryable(err);
  }
  const claimed = await db.transaction(async (tx: any) => {
    await takeSchedulerLock(tx);
    // Every entry into an assistant resume passes the ADR-097 gate here.
    const [parked] =
      runRow.projectId === null
        ? await tx
            .select({ status: runs.status })
            .from(runs)
            .where(eq(runs.id, runId))
            .for("update")
        : [];

    if (parked?.status === "NeedsInputIdle") {
      const [scratch] = await tx
        .select({
          createdByUserId: scratchRuns.createdByUserId,
          localPackageId: scratchRuns.localPackageId,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, runId));

      try {
        await assertParkedAssistantAnswerable(
          scratch ?? { createdByUserId: null, localPackageId: null },
          args.actor.kind === "user" ? args.actor.userId : null,
          tx,
        );
      } catch (err) {
        if (!isMaisterError(err)) throw err;
        // A refused answer this request stored is withdrawn, so nothing
        // resumes on it later and its owner can answer afresh.
        if (storedHere)
          await tx
            .update(hitlRequests)
            .set({ response: null })
            .where(
              and(
                eq(hitlRequests.id, hitlRequestId),
                isNull(hitlRequests.respondedAt),
              ),
            );
        log.warn(
          { runId, hitlRequestId, code: err.code, withdrawn: storedHere },
          "[FIX:assistant-resume-gate] scratch assistant resume refused",
        );

        return { outcome: "refused", error: err } as const;
      }
    }
    const claim = await claimScratchIdleResume(tx, runId, {
      host: placementHost,
    });

    if (claim.outcome === "queued" || claim.outcome === "noop")
      await args.recordSuccessAudit?.(tx, 202);

    return claim;
  });

  if (claimed.outcome === "refused") throw claimed.error;
  if (claimed.outcome === "not_locked")
    throw new MaisterError(
      "CONFLICT",
      "edit-lock not held — reopen the package editor to continue",
      { details: { reason: "edit_lock_not_held" } },
    );
  if (claimed.outcome !== "claimed") {
    log.info(
      {
        runId,
        hitlRequestId,
        branch: "scratch-idle",
        phase: claimed.outcome === "queued" ? "resume-queued" : "claim-race",
        latencyMs: Date.now() - startedAt,
      },
      claimed.outcome === "queued"
        ? "permission stored; scratch resume awaits a free slot"
        : "concurrent scratch resume in progress — returning 202",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus:
          claimed.outcome === "queued" ? "NeedsInputIdle" : "Running",
        state: "resume-in-progress",
      },
      { status: 202 },
    );
  }
  try {
    await driveScratchIdleResume({
      db,
      hosts: args.executionHosts,
      runId,
      assignmentId: claimed.assignmentId,
      observed: claimed.observed,
      recordSuccessAudit: async (tx: any) => {
        await args.recordSuccessAudit?.(tx, 202);
      },
    });
  } catch (err) {
    if (isFencedError(err)) throw err;
    if (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE")
      return retryable(err);
    throw err;
  }
  log.info(
    {
      runId,
      hitlRequestId,
      branch: "scratch-idle",
      phase: "resume-scheduled",
      latencyMs: Date.now() - startedAt,
    },
    "permission stored; scratch session resumed — auto-deliver async",
  );

  return NextResponse.json(
    { ok: true, runStatus: "Running", state: "resume-in-progress" },
    { status: 202 },
  );
}

export function runIdleResumeForKind(
  args: HandlerArgs,
  claimKind: PermissionClaim["kind"],
): Promise<NextResponse> {
  return args.runRow.runKind === "agent"
    ? runAgentIdleResume(args)
    : args.runRow.runKind === "scratch"
      ? runScratchIdleResume(args, claimKind)
      : runIdleResume(args);
}
