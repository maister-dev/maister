import "server-only";

import type { HitlRequest, Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { claimAndResumeAgentRun, scheduleResume } from "./resume-slots";
import {
  isRecord,
  lockHitlRow,
  log,
  terminalizeHitlRunFailedInTx,
} from "./shared";

import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { hitlRequests, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { isMaisterErrorCode } from "@/lib/errors-core";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

// infra_recovery (A2 auto_retry exhaustion escalation): a human chooses
// `retry` or `abandon` on a run paused after the in-run auto-retries were spent.
// Idempotent on a responded row. Human-actor-only (enforced in respondToHitl).
export async function handleInfraRecoveryResponse(args: {
  db: Db;
  hitlRow: HitlRequest;
  runRow: Run;
  body: { optionId?: string };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  recordSuccessAudit?: (db: Db, statusCode: number) => Promise<void>;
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

  const outcome = await db.transaction(async (tx) => {
    // Canonical lock order: runs -> hitl_requests (matches permission, review,
    // budget, and node_interrupt handlers).
    const lockedRunRows = await tx
      .select({ status: runs.status })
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
      const stored = (locked.response ?? {}) as { optionId?: string };

      if (stored.optionId !== undefined && stored.optionId !== decision) {
        throw new MaisterError(
          "CONFLICT",
          `infra_recovery request ${hitlRequestId} was already answered with a different decision`,
        );
      }

      return {
        transition: "already-delivered",
        runStatus:
          (lockedRunRows[0]?.status as string | undefined) ?? runRow.status,
      } as const;
    }

    await tx
      .update(hitlRequests)
      .set({ respondedAt: new Date(), response: { optionId: decision } })
      .where(eq(hitlRequests.id, hitlRequestId));

    if (decision === "abandon") {
      const errorCode =
        isRecord(hitlRow.schema) && typeof hitlRow.schema.code === "string"
          ? hitlRow.schema.code
          : "EXECUTOR_UNAVAILABLE";

      await terminalizeHitlRunFailedInTx({
        tx,
        runId,
        flowQuestionCloseReason: "infra-recovery abandoned",
        assignmentCloseReason: "infra-recovery abandoned",
        webhookData: { errorCode, reason: "infra_recovery_abandoned" },
        domainCause: {
          code: isMaisterErrorCode(errorCode) ? errorCode : null,
          reason: "infra_recovery_abandoned",
          source: "hitl",
        },
        domainReason: "infra_recovery_abandoned",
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
    if (runRow.projectId) {
      await emitWebhookEvent({
        db: tx,
        type: "hitl.responded",
        projectId: runRow.projectId,
        runId,
        data: { hitlRequestId, kind: "infra_recovery", via: "user" },
      });
    }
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
  db: Db;
  hitlRow: HitlRequest;
  runRow: Run;
  body: { optionId?: string };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  recordSuccessAudit?: (db: Db, statusCode: number) => Promise<void>;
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

  const outcome = await db.transaction(async (tx) => {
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
      if (
        isRecord(locked.response) &&
        locked.response.optionId &&
        locked.response.optionId !== decision
      )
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
      await terminalizeHitlRunFailedInTx({
        tx,
        runId,
        flowQuestionCloseReason: "hook trip aborted",
        assignmentCloseReason: "hook_trip aborted",
        webhookData: {
          errorCode: "PRECONDITION",
          reason: "hook_trip_abandoned",
        },
        domainCause: {
          code: "PRECONDITION",
          reason: "hook_trip_abandoned",
          source: "hitl",
        },
        domainReason: "hook_trip_abandoned",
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
