import "server-only";

import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";

import { claimAndResumeAgentRun, scheduleResume } from "./resume-slots";
import { lockHitlRow, log } from "./shared";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import * as schemaModule from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError } from "@/lib/errors";
import { isMaisterErrorCode } from "@/lib/errors-core";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { hitlRequests, runs } = schemaModule as unknown as Record<string, any>;

// infra_recovery (A2 auto_retry exhaustion escalation): a human chooses
// `retry` or `abandon` on a run paused after the in-run auto-retries were spent.
// Idempotent on a responded row. Human-actor-only (enforced in respondToHitl).
export async function handleInfraRecoveryResponse(args: {
  db: any;
  hitlRow: any;
  runRow: any;
  body: { optionId?: string };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
}): Promise<NextResponse> {
  const {
    db,
    hitlRow,
    runRow,
    body,
    runId,
    hitlRequestId,
    startedAt,
    recordSuccessAudit,
  } = args;
  const decision = body.optionId;

  if (decision !== "retry" && decision !== "abandon") {
    throw new MaisterError(
      "PRECONDITION",
      'infra_recovery response requires optionId "retry" or "abandon"',
    );
  }

  const outcome = await db.transaction(async (tx: any) => {
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked) {
      throw new MaisterError(
        "PRECONDITION",
        `hitl request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      const [r] = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      return {
        transition: "already-delivered",
        runStatus: (r?.status as string | undefined) ?? runRow.status,
      } as const;
    }

    await tx
      .update(hitlRequests)
      .set({ respondedAt: new Date() })
      .where(eq(hitlRequests.id, hitlRequestId));

    if (decision === "abandon") {
      const terminal = await tx
        .update(runs)
        .set({ status: "Failed", endedAt: new Date() })
        .where(
          and(
            eq(runs.id, runId),
            inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
          ),
        )
        .returning({
          projectId: runs.projectId,
          taskId: runs.taskId,
          flowId: runs.flowId,
          runKind: runs.runKind,
          parentRunId: runs.parentRunId,
        });

      if (terminal.length > 0) {
        if (terminal[0].runKind === "flow")
          await closeFlowNodeQuestions(tx, runId, "infra-recovery abandoned");
        await releaseAssignmentForRun(tx, runId, "failed");
        const errorCode =
          (hitlRow.schema as { code?: string } | null)?.code ??
          "EXECUTOR_UNAVAILABLE";

        await emitWebhookEvent({
          db: tx,
          type: "run.failed",
          projectId: terminal[0].projectId,
          runId,
          data: { errorCode, reason: "infra_recovery_abandoned" },
        });
        await emitDomainEvent({
          db: tx,
          kind: "run.failed",
          projectId: terminal[0].projectId,
          runId,
          taskId: terminal[0].taskId,
          actor: { type: "system", id: null },
          parentRunId: terminal[0].parentRunId,
          cause: {
            code: isMaisterErrorCode(errorCode) ? errorCode : null,
            reason: "infra_recovery_abandoned",
            source: "hitl",
          },
          payload: {
            runId,
            taskId: terminal[0].taskId,
            flowId: terminal[0].flowId,
            runKind: terminal[0].runKind,
            reason: "infra_recovery_abandoned",
          },
        });
      }
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId,
        reason: "infra-recovery abandoned",
      });
      await recordSuccessAudit?.(tx, 200);

      return { transition: "abandoned" } as const;
    }

    // retry: close the assignment; the runner re-runs the node on resume.
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "infra-recovery retry",
    });
    await emitWebhookEvent({
      db: tx,
      type: "hitl.responded",
      projectId: runRow.projectId,
      runId,
      data: { hitlRequestId, kind: "infra_recovery", via: "user" },
    });
    await recordSuccessAudit?.(tx, 200);

    return { transition: "retry" } as const;
  });

  if (outcome.transition === "already-delivered") {
    if (outcome.runStatus === "NeedsInput") {
      scheduleResume(runId);
    }

    return NextResponse.json(
      { ok: true, runStatus: outcome.runStatus, idempotent: true },
      { status: 200 },
    );
  }

  if (outcome.transition === "abandoned") {
    log.info(
      { runId, hitlRequestId, decision, latencyMs: Date.now() - startedAt },
      "infra_recovery abandoned — run Failed",
    );

    return NextResponse.json(
      { ok: true, runStatus: "Failed" },
      { status: 200 },
    );
  }

  // retry → the runner re-runs the failed node (worktree preserved)
  scheduleResume(runId);
  log.info(
    { runId, hitlRequestId, decision, latencyMs: Date.now() - startedAt },
    "infra_recovery retry — resuming (re-run node)",
  );

  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput", state: "resume-in-progress" },
    { status: 202 },
  );
}

// ADR-108 (M40): respond to a guardrail trip (NeedsInput hook_trip HITL).
export async function handleHookTripResponse(args: {
  db: any;
  hitlRow: any;
  runRow: any;
  body: { optionId?: string };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
}): Promise<NextResponse> {
  const {
    db,
    runRow,
    body,
    runId,
    hitlRequestId,
    startedAt,
    recordSuccessAudit,
  } = args;
  const decision = body.optionId;

  if (decision !== "resume" && decision !== "abort") {
    throw new MaisterError(
      "PRECONDITION",
      'hook_trip response requires optionId "resume" or "abort"',
    );
  }

  const isAgent = runRow.runKind === "agent";

  const outcome = await db.transaction(async (tx: any) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked) {
      throw new MaisterError(
        "PRECONDITION",
        `hitl request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      if (locked.response?.optionId && locked.response.optionId !== decision)
        throw new MaisterError(
          "CONFLICT",
          "hook_trip already has a different decision",
        );
      const [r] = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      return {
        transition: "already-delivered",
        runStatus: (r?.status as string | undefined) ?? runRow.status,
      } as const;
    }

    await tx
      .update(hitlRequests)
      .set({ respondedAt: new Date(), response: { optionId: decision } })
      .where(eq(hitlRequests.id, hitlRequestId));

    if (decision === "abort") {
      const terminal = await tx
        .update(runs)
        .set({ status: "Failed", endedAt: new Date() })
        .where(
          and(
            eq(runs.id, runId),
            inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
          ),
        )
        .returning({
          projectId: runs.projectId,
          taskId: runs.taskId,
          flowId: runs.flowId,
          runKind: runs.runKind,
          parentRunId: runs.parentRunId,
        });

      if (terminal.length > 0) {
        if (terminal[0].runKind === "flow")
          await closeFlowNodeQuestions(tx, runId, "hook trip aborted");
        await releaseAssignmentForRun(tx, runId, "failed");
      }

      if (terminal.length > 0 && terminal[0].projectId) {
        await emitWebhookEvent({
          db: tx,
          type: "run.failed",
          projectId: terminal[0].projectId,
          runId,
          data: { errorCode: "PRECONDITION", reason: "hook_trip_abandoned" },
        });
        await emitDomainEvent({
          db: tx,
          kind: "run.failed",
          projectId: terminal[0].projectId,
          runId,
          taskId: terminal[0].taskId,
          actor: { type: "system", id: null },
          parentRunId: terminal[0].parentRunId,
          cause: {
            code: "PRECONDITION",
            reason: "hook_trip_abandoned",
            source: "hitl",
          },
          payload: {
            runId,
            taskId: terminal[0].taskId,
            flowId: terminal[0].flowId,
            runKind: terminal[0].runKind,
            reason: "hook_trip_abandoned",
          },
        });
      }
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId,
        reason: "hook_trip aborted",
      });
      await recordSuccessAudit?.(tx, 200);

      return { transition: "aborted" } as const;
    }

    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "hook_trip resumed",
    });
    await recordSuccessAudit?.(tx, 202);

    return { transition: "resume" } as const;
  });

  if (outcome.transition === "already-delivered") {
    if (
      isAgent &&
      (outcome.runStatus === "NeedsInput" ||
        outcome.runStatus === "NeedsInputIdle")
    ) {
      claimAndResumeAgentRun(runId, db);
    } else if (!isAgent && outcome.runStatus === "NeedsInput") {
      scheduleResume(runId);
    }

    return NextResponse.json(
      { ok: true, runStatus: outcome.runStatus, idempotent: true },
      { status: 200 },
    );
  }

  if (outcome.transition === "aborted") {
    log.info(
      { runId, hitlRequestId, decision, latencyMs: Date.now() - startedAt },
      "hook_trip aborted — run Failed",
    );

    return NextResponse.json(
      { ok: true, runStatus: "Failed" },
      { status: 200 },
    );
  }

  if (isAgent) {
    claimAndResumeAgentRun(runId, db);
  } else {
    scheduleResume(runId);
  }

  log.info(
    {
      runId,
      hitlRequestId,
      decision,
      runKind: runRow.runKind,
      latencyMs: Date.now() - startedAt,
    },
    "hook_trip resumed — re-entering run",
  );

  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput", state: "resume-in-progress" },
    { status: 202 },
  );
}
