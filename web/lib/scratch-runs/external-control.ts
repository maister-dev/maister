import "server-only";
import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";
import type {
  ExternalWrite,
  ExternalReceipt,
} from "@/lib/tokens/external-operation";

import { eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { launchScratchBranch } from "./branch-launch";
import { discardScratchRun } from "./discard";
import {
  ownScratch,
  personalScope,
  reviewedScratch,
  scratchError,
} from "./external-view";
import { recoverScratchRun } from "./recover";
import { interruptScratchRun, stopScratchWorkbench } from "./service";
import { lockScratchRunRows } from "./turn-completion";

import { getDb } from "@/lib/db/client";
import { assertLaunchIsolationBeforePreparation } from "@/lib/execution-isolation/preflight";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { executionAssignments, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { handleExt } from "@/lib/tokens/ext-handler";
import { auditedResponse, publicWrite } from "@/lib/tokens/project-write";
import { qualifiedNativeUUID } from "@/lib/tokens/external-operation-key";
import {
  bindExternalOperation,
  claimExternalOperation,
  findExternalReplay,
  bindScratchCommand,
  settleScratchControl,
} from "@/lib/tokens/external-operation";

const log = pino({
  name: "scratch-control",
  level: process.env.LOG_LEVEL ?? "info",
});
const id = z.string().min(1).max(256);
const message = z.string().trim().min(1).max(60000);
const expectedRevision = z.int().positive();
const guard = { expectedRevision, attemptId: id };
const destructive = z.strictObject({ ...guard, confirm: z.literal(true) });
const inputs = {
  branch: z.strictObject({ expectedRevision, checkpointId: id, message }),
  interrupt: z.strictObject(guard),
  stop: destructive,
  recover: z.strictObject({ ...guard, prompt: message }),
  discard: destructive,
};
const kinds = {
  branch: "externalScratchBranch",
  interrupt: "externalScratchInterrupt",
  stop: "externalScratchStop",
  recover: "externalScratchRecover",
  discard: "externalScratchDiscard",
} as const;

type Action = keyof typeof inputs;
type Input = z.infer<(typeof inputs)[Action]>;
type Audit = { context: ExtCtx; request: Request; endpoint: string };

async function execute(
  db: Db,
  audit: Audit,
  runId: string,
  action: Action,
  input: Input,
  write: ExternalWrite,
) {
  const { context } = audit;
  const { actor } = context;
  const { ownerUserId: userId } = personalScope(context);
  const respond = (tx: Db, { httpStatus, ...value }: ExternalReceipt) =>
    auditedResponse(tx, audit, value, httpStatus, value.operationId);
  const replay = () =>
    db.transaction(async (tx) => {
      const prior = await findExternalReplay(tx, actor, write);

      if (!prior) return null;
      await ownScratch(tx, context, runId);

      return respond(tx, prior);
    });
  const prior = await replay();

  if (prior) return prior;
  const validate = async (tx: Db) => {
    const view = await reviewedScratch(
      tx,
      context,
      runId,
      input.expectedRevision,
    );

    if (
      ("attemptId" in input && input.attemptId !== view.attemptId) ||
      !view.allowedActions.includes(action)
    )
      throw new MaisterError("CONFLICT", "Unavailable Scratch control", {
        details: { reason: "stale_revision" },
      });

    return view;
  };

  const isBranch = action === "branch";
  let admission: ExternalReceipt | undefined;
  let priorAttemptId: string | undefined;
  const onAdmission = async (tx: Db, nativeId = runId) => {
    const claim = await claimExternalOperation(tx, actor, write);

    if (claim.replay)
      throw new MaisterError("CONFLICT", "Control already admitted");
    await lockScratchRunRows(tx, runId);
    const view = await validate(tx);

    priorAttemptId = view.attemptId ?? undefined;

    admission = await bindExternalOperation(tx, claim, {
      nativeId,
      nativeKind: "scratch_run",
      status: isBranch ? "accepted" : "unknown",
      controlAttempt: isBranch ? undefined : view.attemptId,
      httpStatus: 202,
    });
    await respond(tx, admission);
    log.info(
      { runId, control: action, turnId: view.turnId, state: view.status },
      "Scratch control admitted",
    );
  };

  const operation = () => {
    if (!admission)
      throw new MaisterError("CONFLICT", "Missing control admission");

    return admission.operationId;
  };
  const onIssued = (tx: Db, id: string) =>
    bindScratchCommand(tx, operation(), id);
  const onStopped = async (tx: Db, applied: boolean) => {
    await settleScratchControl(tx, operation(), runId, applied);
  };

  try {
    await db.transaction(validate);

    if (isBranch || action === "recover") {
      const session = await loadActiveRunSession(db, runId);

      await assertLaunchIsolationBeforePreparation(db, {
        projectId: context.projectId,
        runnerIds: session?.runnerId ? [session.runnerId] : [],
        allowOptionalCapture: true,
      });
    }

    if ("checkpointId" in input) {
      await launchScratchBranch({
        runId,
        userId,
        messageId: input.checkpointId,
        content: input.message,
        attachmentIds: [],
        requestId: qualifiedNativeUUID(actor.tokenId, write),
        onAllocation: onAdmission,
      });
    } else if ("prompt" in input) {
      await recoverScratchRun({
        runId,
        userId,
        authMode: "user",
        body: { prompt: input.prompt },
        onAdmission,
        backgroundPrompt: true,
      });
      if (admission) {
        await db.transaction(async (tx) => {
          await settleScratchControl(tx, admission!.operationId, runId, true, {
            status: "accepted",
            httpStatus: 202,
          });
        });
      }
    } else if (action === "discard") {
      await discardScratchRun({
        runId,
        userId,
        authMode: "user",
        onAdmission,
        onIssued,
        onRemoved: (tx) => onStopped(tx, true),
      });
    } else if (action === "stop") {
      await stopScratchWorkbench(runId, {
        userId,
        onAdmission,
        onIssued,
        onStopped,
      });
    } else {
      await interruptScratchRun(runId, { userId }, { onAdmission, onIssued });
    }
  } catch (error) {
    if (action === "recover" && admission) {
      const rolledBack = await db.transaction(async (tx) => {
        await lockScratchRunRows(tx, runId);
        const [runRow] = await tx
          .select({
            status: runs.status,
            assignmentId: runs.executionAssignmentId,
          })
          .from(runs)
          .where(eq(runs.id, runId))
          .limit(1);
        const [assignmentRow] = runRow?.assignmentId
          ? await tx
              .select({
                state: executionAssignments.state,
                releasedReason: executionAssignments.releasedReason,
              })
              .from(executionAssignments)
              .where(eq(executionAssignments.id, runRow.assignmentId))
              .limit(1)
          : [];

        if (
          runRow?.status === "Crashed" &&
          (!priorAttemptId ||
            !runRow.assignmentId ||
            runRow.assignmentId === priorAttemptId ||
            (assignmentRow?.state === "released" &&
              assignmentRow.releasedReason === "scratch_recover_rollback"))
        ) {
          await settleScratchControl(tx, admission!.operationId, runId, false);

          return true;
        }

        return false;
      });

      if (rolledBack) throw error;
    }
    const recovered = await replay();

    if (!recovered) throw error;
    log.warn(
      { runId, control: action },
      "Returning original admission after control interruption",
    );

    return recovered;
  }
  const receipt = await replay();

  if (!receipt)
    throw new MaisterError("CONFLICT", "No current owner for this action");

  return receipt;
}

export async function scratchControlResponse(
  request: Request,
  { slug, runId }: { slug: string; runId: string },
  action: Action,
) {
  const db = getDb();
  const endpoint =
    "POST /api/v1/ext/projects/[slug]/scratch-runs/[runId]/" + action;

  return handleExt(
    request,
    {
      db,
      slug,
      method: "POST",
      endpoint,
      scopeLabel: "scratch:control",
      publicCredentials: ["P"],
      successAuditInWork: true,
    },
    async (context) => {
      try {
        const parsed = inputs[action].safeParse(
          await readBoundedJson(request, 262144),
        );

        if (!parsed.success)
          throw new MaisterError("CONFIG", "Invalid Scratch command");
        const write = publicWrite({
          context,
          request,
          kind: kinds[action],
          destination:
            "/api/v1/ext/projects/" +
            encodeURIComponent(slug) +
            "/scratch-runs/" +
            encodeURIComponent(runId) +
            "/" +
            action,
          body: parsed.data,
        });

        if (!write) throw new MaisterError("CONFIG", "Missing Idempotency-Key");

        return await execute(
          db,
          { request, context, endpoint },
          runId,
          action,
          parsed.data,
          write,
        );
      } catch (error) {
        return scratchError(error);
      }
    },
  );
}
