import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import {
  completeOwnedScratchCreate,
  ScratchCreateHandoffPending,
  dispatchOwnedScratchCreatePrompt,
} from "@/lib/scratch-runs/create-continuation";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { SCRATCH_MAX_JSON_BODY_BYTES } from "@/lib/scratch-runs/canonical-input";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import {
  classifyScratchRecovery,
  liveScratchHostSessionIds,
} from "@/lib/scratch-runs/recovery";
import { normalizeScratchPrompt } from "@/lib/scratch-runs/events";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import { verifyCurrentScratchSetup } from "@/lib/scratch-runs/launch-commit";
import { appendScratchMessage } from "@/lib/scratch-runs/messages";
import {
  isYieldedScratchTurn,
  ScratchPromptContinuationPending,
} from "@/lib/scratch-runs/prompt-owner";
import {
  loadScratchRecoveryRows,
  respawnScratchSession,
} from "@/lib/scratch-runs/respawn";
import { workbenchClaimHoldsTree } from "@/lib/runs/lifecycle-claim";
import {
  assertLocalPackageAssistantActor,
  markScratchCrashed,
  markScratchPromptRetryable,
  noteScratchAdmissionYield,
  queueScratchRecoverMessageBehind,
  wakeQueuedScratchDispatch,
} from "@/lib/scratch-runs/service";
import { readScratchDialogStatus } from "@/lib/scratch-runs/turn-completion";
import { createExecutionHosts, mintPlacement } from "@/lib/execution-host";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";

const { runs, scratchRuns, workspaces } = schemaModule as unknown as Record<
  string,
  any
>;

const log = pino({
  name: "api-scratch-recover",
  level: process.env.LOG_LEVEL ?? "info",
});

const recoverBodySchema = z
  .object({
    prompt: z.string().min(1).max(60_000).optional(),
  })
  .strict();

type RecoverBody = z.infer<typeof recoverBodySchema>;
type RouteParams = { params: Promise<{ runId: string }> };
type Db = {
  select: any;
  update: any;
  transaction: any;
};

function notRecoverable(
  runId: string,
  status: string,
  next?: "respond",
): MaisterError {
  return new MaisterError(
    "CONFLICT",
    `scratch run ${runId} is not recoverable (status ${status})`,
    {
      details: {
        reason: "scratch_not_recoverable",
        status,
        ...(next ? { next } : {}),
      },
    },
  );
}

// ADR-166: the recover re-enters the run under a new driver generation
// (`scratch_recover`) minted inside the Running flip; the resumed session is
// created through the client bound to that assignment (an unavailable host
// refuses the recover before the claim).
export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    // Auth-first: before the body is parsed or any row is read, so an
    // unauthenticated caller learns neither the body schema nor the run.
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);

    log.debug(
      {
        route: "POST /api/scratch-runs/[runId]/recover",
        runId,
        userId: user.id,
      },
      "scratch recover request",
    );

    const db = getDb() as unknown as Db;
    // Authorized on the one lookup that names the run's owner, before the
    // full load can refuse with anything about the run's state.
    const [owner] = await db
      .select({
        runKind: runs.runKind,
        projectId: runs.projectId,
        createdByUserId: runs.createdByUserId,
        localPackageId: runs.localPackageId,
      })
      .from(runs)
      .where(eq(runs.id, runId));

    if (!owner || owner.runKind !== "scratch") {
      throw unavailableScratchRun();
    }
    // ADR-097: project scratch runs enforce visibility + operate gate; a
    // project-less assistant run is bound to its launching user AND a live
    // working-dir lock — driving a resume writes into the locked dir.
    const authorizeRecovery = async (
      connection: ExecutionDb,
    ): Promise<void> => {
      if (owner.projectId) {
        await authorizeProjectScratchRun(
          connection,
          runId,
          user.id,
          "operateScratchRun",
          { authMode: "session" },
        );

        return;
      }
      await assertLocalPackageAssistantActor(
        owner,
        user.id,
        {
          requireLock: true,
        },
        connection,
      );
    };

    await authorizeRecovery(db as unknown as ExecutionDb);

    const rawBody = await readBoundedJson(req, SCRATCH_MAX_JSON_BODY_BYTES);
    const parsedBody = recoverBodySchema.safeParse(rawBody);

    if (!parsedBody.success) {
      throw new MaisterError("CONFIG", "Invalid recovery request body", {
        details: { reason: "invalid_request_body" },
      });
    }
    const body: RecoverBody = parsedBody.data;
    const rows = await loadScratchRecoveryRows(db, runId);
    const { run, scratch, workspaceRemoved, acpSessionId, hostSessionId } =
      rows;

    const hosts = createExecutionHosts({ db: db as unknown as ExecutionDb });
    const placementHost = await resolveRunPlacementHost(
      db as unknown as ExecutionDb,
      runId,
      {
        transport: hosts.transport,
      },
    );

    // The logical run session is the association authority. A targeted host
    // listing only diagnoses whether that already-associated host session is
    // still live; it must never discover a session for this run by scanning.
    let liveSessionIds = new Set<string>();

    if (hostSessionId) {
      try {
        const activeExecution = await hosts.executionFor(runId);

        liveSessionIds = liveScratchHostSessionIds(
          await activeExecution.admin.listSessions(),
        );
      } catch (err) {
        // The preceding crash/release can legitimately leave no active
        // assignment. Canonical state already selected the host session; a
        // diagnostic probe must not block same-host checkpoint recovery.
        log.info(
          {
            runId,
            hostSessionId,
            reason: isMaisterError(err) ? err.code : "diagnostic_unavailable",
          },
          "scratch-recover-host-diagnostic-unavailable",
        );
      }
    }
    const decision = classifyScratchRecovery({
      runStatus: run.status,
      dialogStatus: scratch.dialogStatus,
      acpSessionId,
      hostSessionId,
      workspaceRemoved,
      liveHostSessionIds: liveSessionIds,
    });
    const { action } = decision;

    if (action !== "recover")
      await authorizeRecovery(db as unknown as ExecutionDb);
    if (action === "open") {
      return NextResponse.json({
        runId,
        action,
        dialogStatus: scratch.dialogStatus,
      });
    }
    if (decision.action === "refuse") {
      log.info(
        { runId, status: decision.status, next: decision.next ?? null },
        "scratch-recover-refused",
      );
      throw notRecoverable(runId, decision.status, decision.next);
    }
    if (action !== "recover") {
      throw new MaisterError(
        "PRECONDITION",
        `scratch run cannot be recovered; action=${action}`,
      );
    }
    if (!body.prompt) {
      throw new MaisterError(
        "CONFIG",
        "prompt is required to recover a scratch session",
      );
    }
    if (!acpSessionId) {
      throw new MaisterError(
        "PRECONDITION",
        `scratch run has no ACP resume session: ${runId}`,
      );
    }

    const prompt = body.prompt;
    const preparedPayload = {
      stepId: scratchStepId(),
      prompt: normalizeScratchPrompt(prompt, rows.executor.agent, { runId }),
    };
    // Serialize admission, placement and the accepted prompt against hiding and
    // other Scratch lifecycle writers before dispatching to the host.
    // The CAS is the literal `Crashed`, never the status this request read: a
    // budget-`Failed` or a parked `NeedsInputIdle` run is not recoverable. The
    // create then rides the client bound to that generation; a create failure
    // rolls the claim back. The ADR-097 working-dir confinement rides the
    // adopted handle (directory adoption of the package dir), no longer a wire
    // field.
    const claimed = await db.transaction(async (tx: ExecutionDb) => {
      await lockScratchRunRows(tx, runId);
      await authorizeRecovery(tx);
      const [source] = await tx.select().from(runs).where(eq(runs.id, runId));

      if (source?.status !== "Crashed") return null;
      const claimedRows = await tx
        .update(runs)
        .set({
          status: "Running",
          currentStepId: scratchStepId(),
          resumeStartedAt: new Date(),
        })
        .where(and(eq(runs.id, runId), eq(runs.status, "Crashed")))
        .returning({ id: runs.id });

      if (claimedRows.length === 0) return null;

      // The dialog is part of the CAS: read under the run lock (the run row is
      // locked first on every scratch path), refuse without a trace.
      const [dialog] = await tx
        .select({ dialogStatus: scratchRuns.dialogStatus })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, runId));

      if (dialog?.dialogStatus !== "Crashed")
        throw notRecoverable(runId, "Crashed");

      // ADR-181 C26, the recover direction: one writer per worktree. The CAS
      // above holds the run row, so a workbench claim committed before it is
      // visible here, and one still in flight waits for this transaction and
      // then sees `Running`. Throwing rolls the flip back.
      const [workspace] = await tx
        .select({
          lifecycleOperationState: workspaces.lifecycleOperationState,
          lifecycleOperationLeaseExpiresAt:
            workspaces.lifecycleOperationLeaseExpiresAt,
          promotionState: workspaces.promotionState,
          promotionClaimedAt: workspaces.promotionClaimedAt,
        })
        .from(workspaces)
        .where(eq(workspaces.runId, runId));

      if (workspace && workbenchClaimHoldsTree(workspace)) {
        throw new MaisterError(
          "CONFLICT",
          `a workbench operation owns scratch run ${runId}'s worktree — retry once it finishes`,
          { details: { reason: "busy" } },
        );
      }

      const assignment = await mintPlacement(tx, {
        runId,
        reason: "scratch_recover",
        host: placementHost,
      });
      if (rows.workspaceOwnershipKind === "host_owned")
        await verifyCurrentScratchSetup(tx, runId, assignment.id);
      const capacityWaitReason = await reserveRunHostCapacity(tx, runId);

      if (capacityWaitReason) {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "The pinned execution host does not have available capacity for recovery",
          { details: { reason: capacityWaitReason } },
        );
      }
      const queued = await queueScratchRecoverMessageBehind(
        tx,
        runId,
        prompt,
        user.id,
      );
      const message = queued
        ? null
        : await appendScratchMessage(tx, {
            runId,
            role: "user",
            senderUserId: user.id,
            content: prompt,
            delivery: "prompted",
          });

      return {
        ...assignment,
        prepared: { queued, messageId: message?.id ?? null },
        observed: {
          status: "Crashed" as const,
          currentStepId: source.currentStepId as string | null,
          resumeRequestedAt: source.resumeRequestedAt as Date | null,
        },
      };
    });

    if (!claimed) {
      throw new MaisterError(
        "CONFLICT",
        `scratch run ${runId} left Crashed concurrently — recover refused`,
      );
    }
    const { observed, prepared } = claimed;
    const { execution, session, createOwner } = await respawnScratchSession({
      db,
      hosts,
      runId,
      assignmentId: claimed.id,
      acpSessionId,
      rows,
      observed,
      releaseReason: "scratch_recover_rollback",
      continuation: {
        version: 1,
        kind: "recovery",
        sourceMessageId: prepared.messageId,
        payload: prepared.queued ? null : preparedPayload,
        recoveryState: {
          ...observed,
          resumeRequestedAt: observed.resumeRequestedAt?.toISOString() ?? null,
        },
      },
    });
    const completed = await completeOwnedScratchCreate(
      db as unknown as ExecutionDb,
      execution,
      createOwner,
      session,
    );
    const persisted = {
      queued: prepared.queued || !completed?.payload,
      messageId: completed?.sourceMessageId ?? prepared.messageId,
    };

    if (persisted.queued) {
      wakeQueuedScratchDispatch(db as never, runId, hosts);

      return NextResponse.json(
        {
          runId,
          action,
          dialogStatus: "WaitingForUser",
          delivery: "queued",
        },
        { status: 202 },
      );
    }

    try {
      const promptResult = completed
        ? await dispatchOwnedScratchCreatePrompt(
            db as unknown as ExecutionDb,
            execution,
            createOwner,
            session.sessionId,
            completed,
          )
        : null;

      const dialogStatus = await readScratchDialogStatus(db as never, runId);

      return NextResponse.json(
        {
          runId,
          action,
          dialogStatus,
          stopReason: promptResult?.stopReason,
        },
        { status: 202 },
      );
    } catch (err) {
      // A fenced, superseded or owner-retained turn belongs to another owner —
      // its run state is not ours to crash (E-EH-11).
      if (isYieldedScratchTurn(err)) {
        log.warn(
          {
            runId,
            assignmentId: claimed.id,
            reason: isMaisterError(err) ? err.details?.reason : undefined,
          },
          "driver-yielded",
        );
        // The recovery prompt was issued and its owner applies the outcome:
        // the recovery is under way, not refused. A fenced or superseded
        // turn is another generation's, and stays a refusal.
        if (err instanceof ScratchPromptContinuationPending)
          return NextResponse.json(
            {
              runId,
              action,
              dialogStatus: await readScratchDialogStatus(db as never, runId),
            },
            { status: 202 },
          );
        throw err;
      }
      // The recovered session is live and nothing was admitted: keep the run
      // rather than crashing a recovery that worked. The Recover text goes
      // back to the queue, so the answer is the accepted state, not an error
      // that would invite a second copy of it.
      if (err instanceof PromptIncarnationPending) {
        noteScratchAdmissionYield(runId, err);
        const { requeued } = await markScratchPromptRetryable({
          db,
          runId,
          err,
          messageId: persisted.messageId,
        }).catch((markErr) => {
          log.error(
            {
              runId,
              errorType:
                markErr instanceof Error ? markErr.name : typeof markErr,
            },
            "failed to mark scratch recovery prompt retryable",
          );

          return { requeued: false };
        });

        if (requeued)
          return NextResponse.json(
            {
              runId,
              action,
              dialogStatus: "WaitingForUser",
              delivery: "queued",
            },
            { status: 202 },
          );
        throw err;
      }
      await markScratchCrashed({
        db,
        runId,
        err,
      }).catch((markErr) =>
        log.error(
          {
            runId,
            errorType: markErr instanceof Error ? markErr.name : typeof markErr,
          },
          "failed to mark scratch recovery prompt failure",
        ),
      );
      throw err;
    }
  } catch (err) {
    if (
      err instanceof SessionCreatePending ||
      err instanceof ScratchCreateHandoffPending
    )
      return NextResponse.json(
        {
          runId,
          action: "recover",
          dialogStatus: "Starting",
          delivery: "queued",
        },
        { status: 202 },
      );

    return scratchRouteErrorResponse(err, {
      log,
      route: "POST /api/scratch-runs/[runId]/recover",
      runId,
    });
  }
}
