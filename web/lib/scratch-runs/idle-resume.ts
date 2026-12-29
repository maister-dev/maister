import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ExecutionHost } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { StoredScratchAttachment } from "@/lib/scratch-runs/types";

import { and, asc, desc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import pino from "pino";

import {
  completeOwnedScratchCreate,
  ScratchCreateHandoffPending,
  dispatchOwnedScratchCreatePrompt,
} from "./create-continuation";
import {
  abandonScratchQuestionRebind,
  assertScratchTurnProvenUnsent,
  rebindScratchQuestionMediaForEpoch,
  type ScratchQuestionRebind,
  rebindScratchTurnUploadsForEpoch,
} from "./epoch-rebind";
import { lockScratchRunRows } from "./turn-completion";

import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { mintPlacement } from "@/lib/execution-host";
import {
  readHostCapacityWaitReason,
  reserveRunHostCapacity,
} from "@/lib/execution-host/host-capacity";
import { assertUserHoldsLock } from "@/lib/local-packages/lock";
import {
  productScratchPrompt,
  readProductScratchInitialSource,
} from "@/lib/product-workspace/scratch-source";
import { countLiveAssistantRuns, maxConcurrentAssistantRunsCap } from "@/lib/scheduler";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import {
  promptAttachmentOrder,
  scratchPromptContentBlocks,
} from "@/lib/scratch-runs/attachments";
import { failScratchMessageTurn } from "@/lib/scratch-runs/crash-and-retry";
import { normalizeScratchPrompt } from "@/lib/scratch-runs/events";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import { resolveScratchPackageTokens } from "@/lib/scratch-runs/package-skills";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import {
  loadScratchRecoveryRows,
  respawnScratchSession,
  rollbackScratchClaim,
  type ScratchClaimObserved,
} from "@/lib/scratch-runs/respawn";

const { runs, scratchRuns } = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "scratch-idle-resume",
  level: process.env.LOG_LEVEL ?? "info",
});

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

export type ScratchIdleResumeClaim =
  | Readonly<{
      outcome: "claimed";
      assignmentId: string;
      // The pre-claim state, read under the claim's row lock. A rolled-back
      // respawn restores it — the queue key included, so a run the freed-slot
      // gate admitted keeps its place in the queue.
      observed: ScratchClaimObserved;
    }>
  | Readonly<{ outcome: "queued" }>
  // A project-less assistant whose launching user no longer holds the edit
  // lock: resuming would write into a working dir nobody holds (ADR-097).
  | Readonly<{ outcome: "not_locked" }>
  | Readonly<{ outcome: "noop" }>;

export type ClaimedScratchIdleResume = Extract<
  ScratchIdleResumeClaim,
  { outcome: "claimed" }
>;

/**
 * The one claim for a scratch run parked by the host's permission cap
 * (`NeedsInputIdle`, dialog still `NeedsInput`), shared by the respond route and
 * the freed-slot admission gate. The caller holds the scheduler lock: the cap
 * count and the `NeedsInputIdle → Running` CAS must be one decision. A project
 * run counts against the flow/scratch pool, a project-less assistant against
 * the assistant budget. At cap the FIFO key is coalesced, never overwritten, so
 * a waiting run keeps its place.
 */
export async function claimScratchIdleResume(
  tx: Db,
  runId: string,
  opts: { host: ExecutionHost },
): Promise<ScratchIdleResumeClaim> {
  const [run] = await tx
    .select({
      status: runs.status,
      runKind: runs.runKind,
      projectId: runs.projectId,
      currentStepId: runs.currentStepId,
      resumeRequestedAt: runs.resumeRequestedAt,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("update");

  if (!run || run.runKind !== "scratch" || run.status !== "NeedsInputIdle") {
    log.info(
      { runId, runKind: run?.runKind ?? null, status: run?.status ?? null },
      "scratch-idle-resume-not-parked",
    );

    return { outcome: "noop" };
  }
  // The choke point both admissions share: the freed-slot gate has no actor,
  // so the lock is re-checked here, under the run's row lock.
  // A queued one yields its FIFO place: the gate reads a `limit(cap)` window,
  // and a run only its owner can unblock would otherwise hold it until the TTL.
  // It stays queued, so it resumes on its own once the lock is taken again.
  if (!run.projectId && !(await assistantLockHeld(tx, runId))) {
    await tx
      .update(runs)
      .set({ resumeRequestedAt: sql`now()` })
      .where(and(eq(runs.id, runId), isNotNull(runs.resumeRequestedAt)));
    log.warn({ runId }, "scratch-idle-resume-edit-lock-not-held");

    return { outcome: "not_locked" };
  }

  // Host pressure and pinned host capacity fence both project and project-less
  // scratch respawns cleanly on the same FIFO queue.
  const flowCap = await effectivePoolCap(tx, "flow");
  const hostWaitReason = await readHostCapacityWaitReason(
    tx as ExecutionDb,
    opts.host.id,
  );
  const atCap =
    hostWaitReason !== null ||
    (run.projectId
      ? (await countLiveRuns(tx, "flow")) >= flowCap.cap
      : flowCap.fence !== null ||
        (await countLiveAssistantRuns(tx)) >= maxConcurrentAssistantRunsCap());

  if (atCap) {
    await tx
      .update(runs)
      .set({
        resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, now())`,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
    log.info(
      {
        runId,
        pool: run.projectId ? "flow" : "assistant",
        fence: flowCap?.fence ?? null,
        hostWaitReason,
      },
      "scratch-idle-resume-queued",
    );

    return { outcome: "queued" };
  }

  // `checkpoint_at` stays until the respawn lands: a rolled-back claim returns
  // the run to `NeedsInputIdle`, whose TTL is measured from it.
  const claimed = await tx
    .update(runs)
    .set({
      status: "Running",
      currentStepId: scratchStepId(),
      resumeRequestedAt: null,
      keepaliveUntil: null,
      resumeStartedAt: new Date(),
    })
    .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")))
    .returning({ id: runs.id });

  if (claimed.length === 0) return { outcome: "noop" };
  const assignment = await mintPlacement(tx as ExecutionDb, {
    runId,
    reason: "resume",
    host: opts.host,
  });
  const reserveWait = await reserveRunHostCapacity(tx as ExecutionDb, runId);

  if (reserveWait) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Selected execution host capacity changed during idle resume",
      { details: { reason: reserveWait } },
    );
  }

  log.info(
    { runId, placementId: assignment.id },
    "scratch-idle-resume-claimed",
  );

  return {
    outcome: "claimed",
    assignmentId: assignment.id,
    observed: {
      status: "NeedsInputIdle",
      currentStepId: run.currentStepId ?? null,
      resumeRequestedAt: run.resumeRequestedAt ?? null,
    },
  };
}

async function assistantLockHeld(tx: Db, runId: string): Promise<boolean> {
  const [scratch] = await tx
    .select({
      createdByUserId: scratchRuns.createdByUserId,
      localPackageId: scratchRuns.localPackageId,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));

  if (!scratch?.createdByUserId || !scratch.localPackageId) return false;
  try {
    await assertUserHoldsLock(
      scratch.localPackageId,
      scratch.createdByUserId,
      tx as never,
    );

    return true;
  } catch (err) {
    if (isMaisterError(err) && err.details?.reason === "edit_lock_not_held")
      return false;
    throw err;
  }
}

/**
 * The respawn half of a scratch idle resume, after its claim committed. A
 * resumed ACP session does not continue the interrupted turn: the session is
 * restored with `session/resume` and the interrupted turn's newest user row is
 * prompted again; when the agent raises the permission anew, the scratch
 * permission handler answers it from the stored row. The prompt is detached —
 * the caller answers at once. A definitive failed create restores the frozen
 * `NeedsInputIdle` state. A readiness-deferred create keeps its assignment and
 * private continuation for the existing continuation worker.
 */
export async function driveScratchIdleResume(args: {
  db: Db;
  hosts: ExecutionHosts;
  runId: string;
  assignmentId: string;
  // What the claim replaced, restored on a rollback.
  observed: ScratchClaimObserved;
  // The respond route's 202 audit commits with accepted private create admission,
  // including a retained Starting handoff; refused admission leaves no receipt.
  recordSuccessAudit?: (tx: Db) => Promise<void>;
}): Promise<void> {
  const { db, hosts, runId, observed } = args;
  const { runMessages, scratchAttachments } = schemaModule;
  let rows: Awaited<ReturnType<typeof loadScratchRecoveryRows>>;
  let acpSessionId: string;

  try {
    rows = await loadScratchRecoveryRows(db, runId);
    if (!rows.acpSessionId)
      throw new MaisterError(
        "PRECONDITION",
        `scratch run has no ACP resume session: ${runId}`,
      );
    acpSessionId = rows.acpSessionId;
  } catch (err) {
    // Nothing the claim could drive: it goes back rather than leaving the run
    // `Running` with no session until the sweep crashes it.
    await rollbackScratchClaim(
      db,
      runId,
      args.assignmentId,
      observed,
      "scratch_idle_resume_rollback",
    );
    throw err;
  }
  let questionRebind: ScratchQuestionRebind | null = null;
  const turn = await (db as ExecutionDb)
    .transaction(async (tx) => {
      await lockScratchRunRows(tx, runId);
      const [message] = await tx
        .select({
          id: runMessages.id,
          content: runMessages.content,
          delivery: runMessages.delivery,
          viaOperationId: runMessages.viaOperationId,
        })
        .from(runMessages)
        .where(
          and(
            eq(runMessages.runId, runId),
            eq(runMessages.role, "user"),
            // The interrupted turn's own prompt (the launch row carries no
            // delivery). A newer `queued` row is its own next turn, and a
            // `steered` one was folded into the turn the resumed session
            // restores.
            or(
              isNull(runMessages.delivery),
              eq(runMessages.delivery, "prompted"),
            ),
          ),
        )
        .orderBy(desc(runMessages.sequence))
        .limit(1);
      const attachments: StoredScratchAttachment[] = message
        ? await tx
            .select()
            .from(scratchAttachments)
            .where(eq(scratchAttachments.messageId, message.id))
            .orderBy(
              sql`${scratchAttachments.ordinal} ASC NULLS LAST`,
              asc(scratchAttachments.createdAt),
              asc(scratchAttachments.id),
            )
        : [];

      return { message, attachments };
    })
    .then(async ({ message, attachments }) => {
      const permissionResumeAssignmentId =
        observed.status === "NeedsInputIdle" ? args.assignmentId : undefined;
      let files = attachments;

      if (message) {
        await assertScratchTurnProvenUnsent(
          db as ExecutionDb,
          runId,
          message.id,
          { permissionResumeAssignmentId },
        );
        const hasUploads = attachments.some(
          (att) => att.kind === "uploaded_file",
        );
        const operationId = message.viaOperationId;

        if (hasUploads || operationId?.startsWith("scratch-ask:")) {
          const client = await hosts.forAssignment({ id: args.assignmentId });
          const input = {
            db: db as ExecutionDb,
            runId,
            messageId: message.id,
            client,
            executionHosts: hosts,
            permissionResumeAssignmentId,
          };

          questionRebind = await rebindScratchQuestionMediaForEpoch({
            ...input,
            operationId,
          });
          if (hasUploads) {
            files = (await rebindScratchTurnUploadsForEpoch(input)).attachments;
          }
        }
      }

      const orderedAttachments = promptAttachmentOrder([
        ...files,
        ...(questionRebind?.attachments ?? []),
      ]);
      const prompt = normalizeScratchPrompt(
        await resolveScratchPackageTokens(
          db,
          runId,
          message?.content ?? rows.scratch.initialPrompt ?? "",
        ),
        rows.executor.agent,
        { runId },
      );
      const contentBlocks = scratchPromptContentBlocks(
        prompt,
        orderedAttachments,
        {
          useWorkspaceFileRef: rows.workspaceOwnershipKind === "host_owned",
        },
      );
      const source = message
        ? await readProductScratchInitialSource(db, runId, message.id)
        : null;

      return {
        message,
        payload: {
          stepId: scratchStepId(),
          ...(source
            ? productScratchPrompt(prompt, contentBlocks, source.preview)
            : { prompt, contentBlocks }),
        },
      };
    })
    .catch(async (error: unknown) => {
      await abandonScratchQuestionRebind(
        db,
        questionRebind,
        "idle_prepare_failed",
        { preserveAvailable: false },
      );
      await rollbackScratchClaim(
        db,
        runId,
        args.assignmentId,
        observed,
        "scratch_idle_resume_rollback",
      );
      throw error;
    });
  let resumed: Awaited<ReturnType<typeof respawnScratchSession>>;

  try {
    resumed = await respawnScratchSession({
      db,
      hosts,
      runId,
      assignmentId: args.assignmentId,
      acpSessionId,
      rows,
      observed,
      releaseReason: "scratch_idle_resume_rollback",
      continuation: {
        version: 1,
        kind: "recovery",
        sourceMessageId: turn.message?.id ?? null,
        payload: turn.payload,
        recoveryState: {
          ...observed,
          resumeRequestedAt: observed.resumeRequestedAt?.toISOString() ?? null,
        },
      },
      recordSuccessAudit: args.recordSuccessAudit,
      questionRebind,
    });
  } catch (error) {
    if (error instanceof SessionCreatePending) {
      log.info(
        {
          runId,
          assignmentId: args.assignmentId,
          commandId: error.details?.commandId,
        },
        "scratch-idle-create-retained",
      );

      return;
    }
    await abandonScratchQuestionRebind(
      db,
      questionRebind,
      "idle_create_failed",
      { preserveAvailable: false },
    );
    throw error;
  }
  const { execution, session, createOwner } = resumed;
  const continuation = await completeOwnedScratchCreate(
    db,
    execution,
    createOwner,
    session,
  ).catch((error: unknown) => {
    if (error instanceof ScratchCreateHandoffPending) return null;
    throw error;
  });

  if (!continuation?.payload) return;

  log.info(
    {
      runId,
      assignmentId: args.assignmentId,
      hostSessionId: session.sessionId,
      messageId: turn.message?.id ?? null,
    },
    "scratch-idle-resume-reprompting",
  );
  void (async () => {
    try {
      await dispatchOwnedScratchCreatePrompt(
        db,
        execution,
        createOwner,
        session.sessionId,
        continuation,
      );
    } catch (err) {
      await failScratchMessageTurn({
        db,
        runId,
        executionHosts: hosts,
        // Only a row that never owned a message-key command may go back to
        // the queue: the launch row (sent under its generation's own key). A
        // `prompted` message row already owns `scratch_message:message:<id>`,
        // and re-driving it would collide with that command — the ledger
        // refuses a changed owner under one key — so it stays sent.
        messageId:
          turn.message && turn.message.delivery === null
            ? turn.message.id
            : null,
        hostSessionId: session.sessionId,
        isLocalPackageAssistant: !rows.run.projectId,
        err,
      }).catch((failErr: unknown) =>
        log.error(
          {
            runId,
            err: failErr instanceof Error ? failErr.message : String(failErr),
          },
          "scratch idle resume re-prompt failure handling failed",
        ),
      );
      log.warn(
        {
          runId,
          code: isMaisterError(err) ? err.code : "UNKNOWN",
          err: err instanceof Error ? err.message : String(err),
        },
        "scratch-idle-resume-reprompt-failed",
      );
    }
  })();
}
