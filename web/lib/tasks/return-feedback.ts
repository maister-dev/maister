import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ComposeThread } from "@/lib/review-comments/serialize";

import { createHash } from "node:crypto";

import { and, asc, desc, eq, inArray, or } from "drizzle-orm";
import pino from "pino";

import { reviewComments, taskComments } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { compareThreadReplies, compareThreadRoots } from "@/lib/review-comments/order";
import { resolveActorLabels } from "@/lib/social/actors";
import { composeReworkPayload } from "@/lib/review-comments/serialize";

const log = pino({ name: "task-return-feedback", level: process.env.LOG_LEVEL ?? "info" });
const FORMATTED_FEEDBACK_MAX_BYTES = 16_384;
export const MAX_FEEDBACK_IDS = 50;

export type ReturnFeedbackReference = Readonly<{
  id: string;
  kind: "review_comment" | "task_comment";
  updatedAt: string;
  contentSha256: string;
  excerpt: string;
  authorLabel: string;
  authorKind?: "former_user" | "agent" | "system";
}>;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function reviewCommentFeedbackDigest(
  row: Pick<
    typeof reviewComments.$inferSelect,
    "id" | "body" | "status" | "filePath" | "side" | "line" | "createdAt" | "updatedAt"
  >,
): { updatedAt: string; contentSha256: string } {
  const updated = (row.updatedAt ?? row.createdAt).toISOString();

  return {
    updatedAt: updated,
    contentSha256: sha256Hex(
      JSON.stringify({
        id: row.id,
        body: row.body,
        status: row.status,
        filePath: row.filePath,
        side: row.side,
        line: row.line,
        updatedAt: updated,
      }),
    ),
  };
}

export function taskCommentFeedbackDigest(
  row: Pick<
    typeof taskComments.$inferSelect,
    "id" | "body" | "actorType" | "createdAt"
  >,
): { updatedAt: string; contentSha256: string } {
  const created = row.createdAt.toISOString();

  return {
    updatedAt: created,
    contentSha256: sha256Hex(
      JSON.stringify({
        id: row.id,
        body: row.body,
        actorType: row.actorType,
        createdAt: created,
      }),
    ),
  };
}

/**
 * Re-lock (`FOR SHARE`, ordered by `id`) and verify the exact content digests of
 * every selected review/task comment inside the settlement transaction so an
 * edit or deletion between preview and commit cannot silently alter feedback.
 */
export async function verifySelectedFeedbackInTx(
  tx: Db,
  runId: string,
  taskId: string,
  references: readonly Pick<
    ReturnFeedbackReference,
    "id" | "kind" | "contentSha256"
  >[],
): Promise<void> {
  if (references.length === 0) return;

  const reviewRefs = references.filter((r) => r.kind === "review_comment");
  const taskRefs = references.filter((r) => r.kind === "task_comment");

  if (reviewRefs.length > 0) {
    const reviewIds = [...new Set(reviewRefs.map((r) => r.id))].sort();
    const lockedReview = await tx
      .select({
        id: reviewComments.id,
        body: reviewComments.body,
        status: reviewComments.status,
        filePath: reviewComments.filePath,
        side: reviewComments.side,
        line: reviewComments.line,
        createdAt: reviewComments.createdAt,
        updatedAt: reviewComments.updatedAt,
      })
      .from(reviewComments)
      .where(
        and(
          eq(reviewComments.runId, runId),
          inArray(reviewComments.id, reviewIds),
        ),
      )
      .orderBy(asc(reviewComments.id))
      .for("share");
    const byId = new Map(lockedReview.map((row) => [row.id, row]));

    for (const ref of reviewRefs) {
      const current = byId.get(ref.id);

      if (
        !current ||
        reviewCommentFeedbackDigest(current).contentSha256 !== ref.contentSha256
      ) {
        log.warn(
          { runId, taskId, commentId: ref.id, kind: ref.kind },
          "selected return feedback changed during handoff settlement",
        );
        throw new MaisterError(
          "CONFLICT",
          "Reviewed feedback changed during handoff; reload and confirm again",
          { details: { reason: "return_preview_changed" } },
        );
      }
    }
  }

  if (taskRefs.length > 0) {
    const taskCommentIds = [...new Set(taskRefs.map((r) => r.id))].sort();
    const lockedTask = await tx
      .select({
        id: taskComments.id,
        body: taskComments.body,
        actorType: taskComments.actorType,
        createdAt: taskComments.createdAt,
      })
      .from(taskComments)
      .where(
        and(
          eq(taskComments.taskId, taskId),
          inArray(taskComments.id, taskCommentIds),
        ),
      )
      .orderBy(asc(taskComments.id))
      .for("share");
    const byId = new Map(lockedTask.map((row) => [row.id, row]));

    for (const ref of taskRefs) {
      const current = byId.get(ref.id);

      if (
        !current ||
        taskCommentFeedbackDigest(current).contentSha256 !== ref.contentSha256
      ) {
        log.warn(
          { runId, taskId, commentId: ref.id, kind: ref.kind },
          "selected return feedback changed during handoff settlement",
        );
        throw new MaisterError(
          "CONFLICT",
          "Reviewed feedback changed during handoff; reload and confirm again",
          { details: { reason: "return_preview_changed" } },
        );
      }
    }
  }
}

export async function previewCorrectionFeedback(
  db: Db,
  runId: string,
  taskId: string,
  input: Readonly<{ feedbackCommentIds?: readonly string[]; instructions?: string }>,
): Promise<{
  selectedReferences: ReturnFeedbackReference[];
  availableComments: ReturnFeedbackReference[];
  instructions: string;
  formattedFeedback: string;
}> {
  const requestedIds = [...new Set(input.feedbackCommentIds ?? [])];
  // Keep older selections valid when new comments arrive during review.
  const recentReview = db.select({ id: reviewComments.id }).from(reviewComments)
    .where(eq(reviewComments.runId, runId))
    .orderBy(desc(reviewComments.createdAt), desc(reviewComments.id))
    .limit(MAX_FEEDBACK_IDS);
  const recentTask = db.select({ id: taskComments.id }).from(taskComments)
    .where(eq(taskComments.taskId, taskId))
    .orderBy(desc(taskComments.createdAt), desc(taskComments.id))
    .limit(MAX_FEEDBACK_IDS);
  const [runReviewComments, taskCommentRows] = await Promise.all([
    db
      .select()
      .from(reviewComments)
      .where(and(
        eq(reviewComments.runId, runId),
        or(inArray(reviewComments.id, recentReview), inArray(reviewComments.id, requestedIds)),
      ))
      .orderBy(asc(reviewComments.createdAt), asc(reviewComments.id)),
    db
      .select()
      .from(taskComments)
      .where(and(
        eq(taskComments.taskId, taskId),
        or(inArray(taskComments.id, recentTask), inArray(taskComments.id, requestedIds)),
      ))
      .orderBy(asc(taskComments.createdAt), asc(taskComments.id)),
  ]);

  const authorNames = await resolveActorLabels(taskCommentRows, db);
  const taskCommentById = new Map(taskCommentRows.map((row) => [row.id, row]));

  const availableComments: ReturnFeedbackReference[] = [
    ...runReviewComments.map((row) => {
      const { updatedAt, contentSha256 } = reviewCommentFeedbackDigest(row);

      return {
        id: row.id,
        kind: "review_comment" as const,
        updatedAt,
        contentSha256,
        excerpt: row.body.slice(0, 200),
        authorLabel: row.authorLabel,
      };
    }),
    ...taskCommentRows.map((row) => {
      const { updatedAt, contentSha256 } = taskCommentFeedbackDigest(row);
      const name = row.actorType === "user" && row.actorId ? authorNames.get(row.actorId) : null;
      const authorKind = row.actorType === "user" ? "former_user" as const
        : row.actorType === "agent" ? "agent" as const : "system" as const;

      return {
        id: row.id,
        kind: "task_comment" as const,
        updatedAt,
        contentSha256,
        excerpt: row.body.slice(0, 200),
        authorLabel: name ?? authorKind,
        ...(!name && { authorKind }),
      };
    }),
  ];
  const availableById = new Map(availableComments.map((c) => [c.id, c]));

  const selectedReferences: ReturnFeedbackReference[] = [];

  for (const id of requestedIds) {
    const found = availableById.get(id);

    if (!found) {
      log.warn(
        { runId, taskId, commentId: id },
        "return preview referenced missing or unauthorized feedback comment",
      );
      throw new MaisterError(
        "CONFLICT",
        "Selected feedback comment is unavailable or changed",
        { details: { reason: "feedback_source_unavailable", commentId: id } },
      );
    }
    selectedReferences.push(found);
  }

  // Format selected review threads via existing composeReworkPayload + selected task comments.
  const selectedReviewSet = new Set(
    selectedReferences
      .filter((r) => r.kind === "review_comment")
      .map((r) => r.id),
  );
  const selectedThreads: ComposeThread[] = [];

  if (selectedReviewSet.size > 0) {
    const selectedRows = runReviewComments.filter((row) =>
      selectedReviewSet.has(row.id),
    );
    const repliesByParent = new Map<string, typeof runReviewComments>();

    for (const row of selectedRows) {
      if (row.parentId && selectedReviewSet.has(row.parentId)) {
        const list = repliesByParent.get(row.parentId) ?? [];

        list.push(row);
        repliesByParent.set(row.parentId, list);
      }
    }

    const roots = selectedRows
      .filter((row) => !row.parentId || !selectedReviewSet.has(row.parentId))
      .sort(compareThreadRoots);

    for (const root of roots) {
      selectedThreads.push({
        root,
        replies: (repliesByParent.get(root.id) ?? []).sort(
          compareThreadReplies,
        ),
      });
    }
  }

  const selectedTaskCommentText = selectedReferences
    .filter((r) => r.kind === "task_comment")
    .map((r) => {
      const row = taskCommentById.get(r.id);

      return row ? `- [comment:${row.id}] ${row.body}` : null;
    })
    .filter((line): line is string => line !== null);

  const instructions = (input.instructions ?? "").trim();
  const baseFormatted = composeReworkPayload(
    instructions,
    selectedThreads,
    [],
  );
  const combinedFeedback = [
    baseFormatted,
    selectedTaskCommentText.length > 0
      ? `### Selected task comments\n${selectedTaskCommentText.join("\n")}`
      : "",
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
  const bytes = Buffer.byteLength(combinedFeedback, "utf8");

  if (bytes > FORMATTED_FEEDBACK_MAX_BYTES) {
    log.warn({ runId, taskId, bytes, selectedCount: selectedReferences.length },
      "[FIX:N04] selected feedback would exceed the correction prompt budget");
    throw new MaisterError("CONFIG", "Shorten the instructions or select fewer comments to fit 16 KiB", {
      details: { reason: "feedback_too_large" },
    });
  }

  return { selectedReferences, availableComments, instructions, formattedFeedback: combinedFeedback };
}
