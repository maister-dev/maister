import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, desc, eq, isNull } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  productGalleryFeedback,
  reviewComments,
  runMessages,
  runs,
  scratchRuns,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { imageRevisionAnchor } from "@/lib/media-review/image-anchor";
import {
  assertImageFeedbackTarget,
  readImageFeedbackTarget,
} from "@/lib/media-review/image-feedback-target";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { sendScratchUserMessage } from "@/lib/scratch-runs/service";
import {
  authorizeRunMediaReader,
  readPublishedRunMedia,
} from "@/lib/services/workspace-media";

const log = pino({
  name: "product-gallery-feedback",
  level: process.env.LOG_LEVEL ?? "info",
});

export const galleryFeedbackInput = z.strictObject({
  intentKey: z.uuid(),
  targetRunId: z.uuid(),
  anchor: imageRevisionAnchor,
  body: z.string().trim().min(1).max(4_000),
});

export async function listGalleryFeedback(
  db: Db,
  input: Readonly<{
    runId: string;
    userId: string;
    attachmentId: string;
    targetRunId?: string;
  }>,
) {
  const { runId, userId, attachmentId, targetRunId } = input;
  const publication = await readPublishedRunMedia(db, input);
  return db.transaction(async (tx) => {
    await publication.authorize(tx);
    if (targetRunId)
      await authorizeNativeRecipient(tx, runId, targetRunId, userId);
    const rows = targetRunId
      ? await tx
          .select({
            id: productGalleryFeedback.messageId,
            anchor: productGalleryFeedback.imageAnchor,
            content: runMessages.content,
          })
          .from(productGalleryFeedback)
          .innerJoin(
            runMessages,
            and(
              eq(runMessages.id, productGalleryFeedback.messageId),
              eq(runMessages.runId, targetRunId),
            ),
          )
          .where(
            and(
              eq(productGalleryFeedback.sourceRunId, runId),
              eq(productGalleryFeedback.targetRunId, targetRunId),
              eq(productGalleryFeedback.actorId, userId),
              eq(productGalleryFeedback.sourcePublicationId, attachmentId),
            ),
          )
          .orderBy(
            desc(productGalleryFeedback.createdAt),
            desc(productGalleryFeedback.id),
          )
          .limit(30)
      : await tx
          .select({
            id: reviewComments.id,
            anchor: reviewComments.imageAnchor,
            content: reviewComments.body,
          })
          .from(reviewComments)
          .where(
            and(
              eq(reviewComments.runId, runId),
              eq(reviewComments.imagePublicationId, attachmentId),
            ),
          )
          .orderBy(desc(reviewComments.createdAt), desc(reviewComments.id))
          .limit(30);
    const items = rows.flatMap(({ id, anchor, content }) => {
      if (
        !anchor ||
        anchor.generation !== publication.generation ||
        anchor.sha256 !== publication.sha256
      )
        return [];
      const body = targetRunId
        ? content.slice(content.indexOf("\n\n") + 2)
        : content;
      return [{ id, anchor, body }];
    });
    if (items[0]) await assertImageFeedbackTarget(tx, runId, items[0].anchor);

    return { items };
  });
}

async function authorizeNativeRecipient(
  tx: Db,
  sourceRunId: string,
  targetRunId: string,
  userId: string,
): Promise<void> {
  await authorizeRunMediaReader(sourceRunId, userId)(tx);
  const [target] = await tx
    .select({
      projectId: scratchRuns.projectId,
      source: scratchRuns.productSource,
    })
    .from(scratchRuns)
    .innerJoin(runs, eq(runs.id, scratchRuns.runId))
    .where(
      and(
        eq(scratchRuns.runId, targetRunId),
        eq(scratchRuns.createdByUserId, userId),
        isNull(runs.companyId),
        isNull(runs.localPackageId),
      ),
    )
    .for("share", { of: scratchRuns });
  if (
    !target?.projectId ||
    (targetRunId !== sourceRunId && target.source?.runId !== sourceRunId) ||
    !(await lockProjectWriteGrant(tx, target.projectId, userId, [
      "operateScratchRun",
      "readRepoFiles",
    ]))
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "This conversation cannot accept the selected image feedback",
    );
}

/** Deliver the oriented raster and revision-pinned feedback through the existing Scratch message owner. */
export async function sendGalleryFeedback(
  db: Db,
  sourceRunId: string,
  userId: string,
  input: z.infer<typeof galleryFeedbackInput>,
  signal: AbortSignal,
) {
  const { targetRunId, anchor, body } = input;
  const id = contentDigest({
    sourceRunId,
    targetRunId,
    userId,
    intentKey: input.intentKey,
  });
  const requestDigest = contentDigest({ anchor, body });
  const readReceipt = () =>
    db.transaction(async (tx) => {
      await authorizeNativeRecipient(tx, sourceRunId, targetRunId, userId);
      const [stored] = await tx
        .select({
          requestDigest: productGalleryFeedback.requestDigest,
          messageId: productGalleryFeedback.messageId,
          delivery: runMessages.delivery,
        })
        .from(productGalleryFeedback)
        .innerJoin(
          runMessages,
          eq(runMessages.id, productGalleryFeedback.messageId),
        )
        .where(eq(productGalleryFeedback.id, id));
      if (!stored) return null;
      if (stored.requestDigest !== requestDigest)
        throw new MaisterError(
          "CONFLICT",
          "This visual feedback intent already has different input",
        );

      return { messageId: stored.messageId, delivery: stored.delivery };
    });
  const previous = await readReceipt();
  if (previous) return previous;
  const { representation } = await readImageFeedbackTarget(
    db,
    { runId: sourceRunId, userId, anchor },
    signal,
  );
  const mimeType = representation.mediaType;
  const extension = mimeType === "image/png" ? "png" : "jpg";

  try {
    const message = await sendScratchUserMessage({
      runId: targetRunId,
      operatorUserId: userId,
      viaOperationId: `gallery-feedback:${id}`,
      body: {
        content: `Feedback on image ${anchor.attachmentId}, generation ${anchor.generation}.\nRendition: sha256:${anchor.renditionSha256}; coordinates: ${JSON.stringify(anchor.region)}\n\n${body}`,
        attachments: [],
      },
      uploadedFiles: [
        {
          fileName: `reviewed-image.${extension}`,
          mimeType,
          byteSize: representation.bytes.byteLength,
          bytes: representation.bytes,
        },
      ],
      async recordAccepted(tx, messageId, delivery) {
        if (delivery === "steered")
          throw new MaisterError(
            "CONFLICT",
            "Try again when the current turn settles",
            {
              details: { reason: "feedback_turn_busy" },
            },
          );
        await authorizeNativeRecipient(tx, sourceRunId, targetRunId, userId);
        await assertImageFeedbackTarget(tx, sourceRunId, anchor);
        const [accepted] = await tx
          .insert(productGalleryFeedback)
          .values({
            id,
            targetRunId,
            sourceRunId,
            actorId: userId,
            sourcePublicationId: anchor.attachmentId,
            imageAnchor: anchor,
            messageId,
            requestDigest,
          })
          .onConflictDoNothing({ target: productGalleryFeedback.id })
          .returning({ id: productGalleryFeedback.id });
        if (!accepted)
          throw new MaisterError(
            "CONFLICT",
            "Visual feedback already has a native receipt",
          );
      },
    });

    log.info(
      {
        sourceRunId,
        targetRunId,
        attachmentId: anchor.attachmentId,
        generation: anchor.generation,
        messageId: message.messageId,
        anchorKind: anchor.region.kind,
      },
      "gallery-feedback-accepted",
    );

    return { messageId: message.messageId, delivery: message.delivery };
  } catch (error) {
    const replay = await readReceipt();
    if (replay) return replay;
    log.warn(
      {
        sourceRunId,
        targetRunId,
        attachmentId: anchor.attachmentId,
        code: isMaisterError(error) ? error.code : "CRASH",
        reason: isMaisterError(error) ? error.details?.reason : undefined,
        causeCode: isMaisterError(error) ? error.details?.causeCode : undefined,
      },
      "gallery-feedback-refused",
    );
    throw error;
  }
}
