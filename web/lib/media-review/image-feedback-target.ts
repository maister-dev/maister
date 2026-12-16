import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ImageRevisionAnchor } from "./image-anchor";

import { and, eq } from "drizzle-orm";

import { executionRuntimeObjects, mediaPublications } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { validatePassiveMedia } from "@/lib/execution-host/media-representation";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import {
  readPublishedRunMedia,
  visibleRunMediaSource,
} from "@/lib/services/workspace-media";

type Target = Readonly<{
  runId: string;
  userId: string;
  anchor: ImageRevisionAnchor;
}>;

function changed(): never {
  throw new MaisterError(
    "CONFLICT",
    "The selected image changed. Reopen it before adding feedback",
    {
      details: { reason: "image_revision_changed" },
    },
  );
}

export async function readImageFeedbackTarget(
  db: Db,
  input: Target,
  signal?: AbortSignal,
) {
  const { runId, userId, anchor } = input;
  const publication = await readPublishedRunMedia(db, {
    runId,
    userId,
    attachmentId: anchor.attachmentId,
  });
  if (
    publication.generation !== anchor.generation ||
    publication.sha256 !== anchor.sha256 ||
    (publication.mediaType !== "image/png" &&
      publication.mediaType !== "image/jpeg")
  )
    changed();
  const { content, object } = await readRuntimeObjectContent({
    db,
    runId,
    objectId: publication.objectId,
    authorizeWindow: () => db.transaction(publication.authorize),
    signal,
  });
  if (object.sha256 !== anchor.sha256) changed();
  const representation = await validatePassiveMedia(
    Buffer.from(content.bytes),
    publication.mediaType,
  );
  if (
    representation.kind !== "image" ||
    representation.sha256 !== anchor.renditionSha256
  )
    changed();

  return { publication, representation };
}

/** Acquire the source and object locks in the transaction that writes the feedback. */
export async function assertImageFeedbackTarget(
  tx: Db,
  runId: string,
  anchor: ImageRevisionAnchor,
): Promise<void> {
  const [available] = await tx
    .select({ id: mediaPublications.id })
    .from(mediaPublications)
    .innerJoin(
      executionRuntimeObjects,
      and(
        eq(executionRuntimeObjects.id, mediaPublications.objectId),
        eq(executionRuntimeObjects.runId, runId),
        eq(executionRuntimeObjects.state, "available"),
        eq(executionRuntimeObjects.generation, anchor.generation),
        eq(executionRuntimeObjects.sha256, anchor.sha256),
      ),
    )
    .where(
      and(
        eq(mediaPublications.id, anchor.attachmentId),
        eq(mediaPublications.runId, runId),
        eq(mediaPublications.state, "available"),
        eq(mediaPublications.generation, anchor.generation),
        eq(mediaPublications.sha256, anchor.sha256),
        visibleRunMediaSource(runId),
      ),
    )
    .for("share");
  if (!available) changed();
}
