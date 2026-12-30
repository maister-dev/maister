import "server-only";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";

import type { Db } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { PredecessorHandoffWitness } from "./execution-witness-types";
import type { TaskLaunchReturnContext } from "./launch-types";

import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { retryDigest } from "@/lib/agents/retry-digest";
import { projects, runs, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { REVIEW_FEEDBACK_SUMMARY_MAX_LENGTH } from "@/lib/review-comments/feedback-packet";
import { MAX_FEEDBACK_IDS, verifySelectedFeedbackInTx } from "./return-feedback";
import { snapshotDeliveryObligation } from "@/lib/runs/delivery-policy";
import {
  assertScratchRunVisibleForActor,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import { captureBranchContinuationWitness } from "./launch-continuation";
import { transferPredecessorTaskLaunchReservation, type TransferPredecessorTaskLaunchResult } from "./launch-handoff";
import { prepareInteractiveTaskLaunchHandoff } from "./launch-intent";
import { withHandoffReplay } from "./launch-handoff-replay";
import {
  assertCurrentReturnSource,
  authorizeReturnInTx,
  continuationDelivery,
  observeRemoteBranchContinuationHeads,
  previewAgentTaskReturn,
} from "./return-preview";
import { resolveReturnSeedCustody } from "./return-seed";

const log = pino({
  name: "task-return-for-corrections",
  level: process.env.LOG_LEVEL ?? "info",
});

export const returnSubmitBodySchema = z
  .object({
    expectedPreviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
    expectedTaskRevision: z.number().int().nonnegative(),
    expectedTargetRevision: z.number().int().nonnegative(),
    feedbackCommentIds: z
      .array(z.string().min(1).max(128))
      .max(MAX_FEEDBACK_IDS)
      .optional(),
    instructions: z
      .string()
      .max(REVIEW_FEEDBACK_SUMMARY_MAX_LENGTH)
      .optional(),
    reopenCompletedTask: z.boolean().optional(),
    continueExistingBranch: z.boolean().optional(),
  })
  .strict();

/**
 * ADR-255 / ADR-256 (P8/T41 / DAC-08): submit a reviewed return-for-corrections
 * decision through the atomic single-reservation P3 handoff.
 */
export async function submitAgentTaskReturn(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  input: Readonly<{
    runId: string;
    expectedPreviewDigest: string;
    expectedTaskRevision: number;
    expectedTargetRevision: number;
    feedbackCommentIds?: readonly string[];
    instructions?: string;
    reopenCompletedTask?: boolean;
    continueExistingBranch?: boolean;
  }>,
  requestKey: string,
): Promise<TransferPredecessorTaskLaunchResult> {
  assertInteractiveTaskLaunchPrincipal(principal);

  const parsed = returnSubmitBodySchema.safeParse({
    expectedPreviewDigest: input.expectedPreviewDigest,
    expectedTaskRevision: input.expectedTaskRevision,
    expectedTargetRevision: input.expectedTargetRevision,
    feedbackCommentIds: input.feedbackCommentIds,
    instructions: input.instructions,
    reopenCompletedTask: input.reopenCompletedTask,
    continueExistingBranch: input.continueExistingBranch,
  });

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      `Invalid return submission: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      { details: { reason: "return_submit_invalid" } },
    );
  }

  const submissionDigest = retryDigest({
    runId: input.runId,
    ...parsed.data,
    feedbackCommentIds: parsed.data.feedbackCommentIds ?? null,
    instructions: parsed.data.instructions ?? null,
    continueExistingBranch: parsed.data.continueExistingBranch ?? null,
    reopenCompletedTask: parsed.data.reopenCompletedTask ?? null,
  });
  // Check idempotent replay first so retrying an already-committed requestKey
  // succeeds cleanly even after the task transitioned Done -> InFlight!
  await assertScratchRunVisibleForActor(db, input.runId, principal.userId);
  const [predecessorRow] = await db
    .select({
      projectId: runs.projectId,
      taskId: runs.taskId,
    })
    .from(runs)
    .where(sharedRunById(input.runId));

  if (!predecessorRow?.projectId) throw unavailableScratchRun();
  const projectId = predecessorRow.projectId;
  const authorize = (tx: Db) => authorizeReturnInTx(tx, principal, projectId, input.runId);

  if (!predecessorRow.taskId) {
    await db.transaction(authorize);
    throw new MaisterError("PRECONDITION", "Run not found for return", {
      details: { reason: "run_not_found" },
    });
  }

  return withHandoffReplay(db, {
    principal,
    projectId,
    runId: input.runId,
    taskId: predecessorRow.taskId,
    requestKey,
    authorize,
    matches: (prior) => prior.settingsSnapshot.version === 2 &&
      prior.settingsSnapshot.returnContext?.submissionDigest === submissionDigest,
  }, async () => {
    // A completed snapshot can clear its claim while the host is being probed.
    // Bind this observation to one workspace row version until settlement.
    const [observed] = await db.select({ workspace: workspaces, version: sql<string>`xmin::text` })
      .from(workspaces).where(eq(workspaces.runId, input.runId));
    const preview = await previewAgentTaskReturn(db, principal, {
      runId: input.runId,
      feedbackCommentIds: parsed.data.feedbackCommentIds,
      instructions: parsed.data.instructions,
      continueExistingBranch: parsed.data.continueExistingBranch,
    });

    if (preview.reopenRequired && parsed.data.reopenCompletedTask !== true) {
      throw new MaisterError(
        "PRECONDITION",
        "Explicit confirmation is required to reopen a completed task",
        { details: { reason: "reopen_confirmation_required" } },
      );
    }

    if (
      preview.taskRevision !== parsed.data.expectedTaskRevision ||
      preview.targetRevision !== parsed.data.expectedTargetRevision ||
      preview.previewDigest !== parsed.data.expectedPreviewDigest
    ) {
      log.warn(
        {
          runId: preview.runId,
          taskId: preview.taskId,
          expectedPreviewDigest: parsed.data.expectedPreviewDigest,
          actualPreviewDigest: preview.previewDigest,
        },
        "return-for-corrections rejected: preview evidence changed",
      );
      throw new MaisterError(
        "CONFLICT",
        "Reviewed feedback, seed, or configuration changed after preview; reload and confirm again",
        { details: { reason: "return_preview_changed" } },
      );
    }

    if (!preview.seedReady) {
      throw new MaisterError(
        "PRECONDITION",
        "Cannot return work until unpublished changes are preserved",
        {
          details: {
            reason: preview.blockers[0] ?? "seed_unpreserved",
            blockers: [...preview.blockers],
          },
        },
      );
    }

    const feedbackIds = preview.feedbackReferences.map((r) => r.id);
    const predecessorHandoff: PredecessorHandoffWitness = {
      version: 1,
      kind: "return_for_corrections",
      predecessorRunId: preview.runId,
      hitlRequestId: null,
      acceptedAnswerId: null,
      verifiedSeedSha: preview.verifiedSeedSha,
      preservedSnapshotRef: preview.preservedSnapshotRef,
      ...(feedbackIds.length > 0 ? { feedbackIds } : {}),
      ...(preview.reopenRequired ? { reopenedCompletedTask: true } : {}),
    };

    const returnContext: TaskLaunchReturnContext = {
      version: 1,
      predecessorRunId: preview.runId,
      seedKind: preview.seedKind,
      verifiedSeedSha: preview.verifiedSeedSha,
      preservedSnapshotRef: preview.preservedSnapshotRef,
      priorResultRevision: preview.priorResultRevision,
      priorResultSha256: preview.priorResultSha256,
      feedbackReferences: preview.feedbackReferences.map((r) => ({
        id: r.id,
        kind: r.kind,
        updatedAt: r.updatedAt,
        contentSha256: r.contentSha256,
      })),
      formattedFeedback: preview.formattedFeedback,
      instructions: preview.instructions,
      previewDigest: preview.previewDigest,
      submissionDigest,
      reopenedCompletedTask: preview.reopenRequired,
      ...(preview.branchContinuation
        ? { branchContinuation: preview.branchContinuation }
        : {}),
    };

    const [predecessorRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, preview.runId));

    if (!predecessorRun) {
      throw new MaisterError("CONFLICT", "Predecessor run vanished", {
        details: { reason: "run_not_found" },
      });
    }

    const prepared = await prepareInteractiveTaskLaunchHandoff(
      db,
      principal,
      {
        taskId: preview.taskId,
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: preview.targetRevision,
        expectedSettingsToken: preview.settingsToken,
        agentId: preview.agentId,
        relaunchOfRunId: preview.runId,
        ...(preview.verifiedSeedSha
          ? { baseCommit: preview.verifiedSeedSha }
          : {}),
        ...continuationDelivery(preview.handoffDeliveryPolicy),
      },
      requestKey,
      undefined,
      predecessorRun,
      predecessorHandoff,
      returnContext,
    );

    const result = await transferPredecessorTaskLaunchReservation(db, {
      prepared,
      predecessorRunId: preview.runId,
      allowedPredecessorStatuses: ["Review", "Done"],
      handoffCause: "return_for_corrections",
      abandonReason: "returned_for_corrections",
      reopenCompletedTask: preview.reopenRequired,
      verifySeed: observed && (preview.preservedSnapshotRef || preview.branchContinuation) ? async () => {
        const [project] = await db.select().from(projects).where(eq(projects.id, projectId));

        if (!project) throw new MaisterError("UNAUTHORIZED", "Project unavailable for corrections");

        if (preview.preservedSnapshotRef) {
          const current = await resolveReturnSeedCustody({
            db,
            project,
            run: predecessorRun,
            workspace: observed.workspace,
            obligation: snapshotDeliveryObligation(predecessorRun.deliveryPolicySnapshot),
            hasValidResult: preview.priorResultRevision !== null,
          });

          if (!current.seedReady || current.verifiedSeedSha !== preview.verifiedSeedSha ||
            current.preservedSnapshotRef !== preview.preservedSnapshotRef) {
            throw new MaisterError("CONFLICT", "Correction seed changed during handoff. Review it again.", {
              details: { reason: "return_preview_changed" },
            });
          }
        }

        if (preview.branchContinuation) {
          const expectedContinuation = preview.branchContinuation;
          const hostObs = await observeRemoteBranchContinuationHeads(db, {
            project,
            workspace: observed.workspace,
            publishedBranch: expectedContinuation.published.branch,
            targetBranch: expectedContinuation.target.branch,
          });
          let currentContinuation;

          try {
            currentContinuation = await captureBranchContinuationWitness(db, {
              projectId: project.id,
              predecessorRunId: predecessorRun.id,
              localBranch: `maister/return-preview-${predecessorRun.id.slice(0, 8)}`,
              localDetached: false,
              logicalRunId: predecessorRun.id,
              targetBranch: expectedContinuation.target.branch,
              ...hostObs,
            });
          } catch (cause) {
            throw new MaisterError(
              "CONFLICT",
              "Published branch continuation changed during handoff. Review it again.",
              { cause, details: { reason: "return_preview_changed" } },
            );
          }

          if (
            currentContinuation.witnessDigest !== expectedContinuation.witnessDigest ||
            currentContinuation.preparation.commitSha !== preview.verifiedSeedSha
          ) {
            throw new MaisterError(
              "CONFLICT",
              "Published branch continuation changed during handoff. Review it again.",
              { details: { reason: "return_preview_changed" } },
            );
          }
        }
      } : undefined,
      hooks: {
        authorize,
        beforeSettlement: async (tx, ctx) => {
          // An intervening correction can be cancelled before binding. It
          // still supersedes this Run despite no active reservation remaining.
          await assertCurrentReturnSource(tx, preview.taskId, preview.runId);
          await verifySelectedFeedbackInTx(
            tx,
            preview.runId,
            preview.taskId,
            preview.feedbackReferences,
          );
          const [ws] = await tx.select({ promotionState: workspaces.promotionState })
            .from(workspaces).where(eq(workspaces.runId, ctx.predecessor.id));

          if (ws?.promotionState === "claiming") {
            throw new MaisterError(
              "CONFLICT",
              "Cannot return while promotion is in progress",
              { details: { reason: "promotion_in_progress" } },
            );
          }
          if (ctx.workspaceVersion !== (observed?.version ?? null)) {
            throw new MaisterError("CONFLICT", "Workspace changed during handoff. Review the seed again.", {
              details: { reason: "return_preview_changed" },
            });
          }
        },
      },
    });

    log.info(
      {
        taskId: preview.taskId,
        projectId: preview.projectId,
        predecessorRunId: preview.runId,
        successorIntentId: result.receipt.intentId,
        actorUserId: principal.userId,
        feedbackCount: feedbackIds.length,
        reopenedCompletedTask: preview.reopenRequired,
        outcome: result.kind,
      },
      "return-for-corrections handoff completed",
    );

    return result;
  });
}
