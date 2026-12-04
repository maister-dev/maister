import "server-only";

import type { HitlRequest } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";

import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";

import {
  executionRuntimeObjects,
  hitlMediaDrafts,
  hitlMediaUploads,
  hitlMediaUses,
  mediaPublications,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockPersonalMediaGrant, PERSONAL_ANSWER_UPLOAD_SCOPE } from "./human-hitl-authority";
import {
  structuredAskDeclaration,
  structuredAskResponseSchema,
  versionedStructuredAskPublicationSchema,
} from "@/lib/structured-ask";

const attachment = z.strictObject({ attachmentId: z.uuid() });
const answerCap = 32 * 1024 * 1024;

function unavailable(): never {
  throw new MaisterError("NEEDS_INPUT", "An answer attachment is unavailable", {
    details: { reason: "upload_unavailable" },
  });
}

/** The native owner calls this with the open request locked in its answer transaction. */
export async function claimStructuredAskMedia(
  tx: Db,
  request: Pick<HitlRequest, "id" | "runId" | "schema">,
  attribution: HumanAnswerAttribution,
  response: unknown,
): Promise<void> {
  const declaration = versionedStructuredAskPublicationSchema.safeParse(
    structuredAskDeclaration(request.schema),
  );
  if (!declaration.success || declaration.data.version !== 2) return;
  const { answers } = structuredAskResponseSchema.parse(response);
  const requested = declaration.data.sections.flatMap(({ questions }) =>
    questions.flatMap((field) => {
      if (
        (field.type !== "file" && field.type !== "image") ||
        !Object.hasOwn(answers, field.id)
      )
        return [];
      const parsed = attachment.safeParse(answers[field.id]);
      if (!parsed.success) return unavailable();

      return [{ field, publicationId: parsed.data.attachmentId }];
    }),
  );
  if (!requested.length) return;
  if (!attribution.ownerUserId)
    unavailable();
  if (attribution.answeredVia === "personal_token" &&
      await lockPersonalMediaGrant(tx, attribution.tokenId, PERSONAL_ANSWER_UPLOAD_SCOPE) !== attribution.ownerUserId)
    unavailable();
  const ids = [...new Set(requested.map(({ publicationId }) => publicationId))];
  if (ids.length !== requested.length) unavailable();

  const stages = await tx
    .select({
      upload: hitlMediaUploads,
      publication: mediaPublications,
      object: executionRuntimeObjects,
    })
    .from(hitlMediaUploads)
    .innerJoin(
      hitlMediaDrafts,
      and(
        eq(hitlMediaDrafts.requestId, hitlMediaUploads.requestId),
        eq(hitlMediaDrafts.fieldId, hitlMediaUploads.fieldId),
        eq(hitlMediaDrafts.responderId, hitlMediaUploads.responderId),
        eq(hitlMediaDrafts.uploadId, hitlMediaUploads.id),
      ),
    )
    .innerJoin(
      mediaPublications,
      and(
        eq(mediaPublications.id, hitlMediaUploads.publicationId),
        eq(mediaPublications.runId, hitlMediaUploads.runId),
      ),
    )
    .innerJoin(
      executionRuntimeObjects,
      and(
        eq(executionRuntimeObjects.id, mediaPublications.objectId),
        eq(executionRuntimeObjects.generation, mediaPublications.generation),
        eq(executionRuntimeObjects.runId, request.runId),
      ),
    )
    .where(
      and(
        eq(hitlMediaUploads.requestId, request.id),
        eq(hitlMediaUploads.runId, request.runId),
        eq(hitlMediaUploads.responderId, attribution.ownerUserId),
        eq(hitlMediaUploads.state, "sealed"),
        gt(hitlMediaUploads.expiresAt, sql`now()`),
        eq(mediaPublications.state, "available"),
        eq(mediaPublications.sourceKind, "responder_upload"),
        eq(executionRuntimeObjects.state, "available"),
        isNotNull(executionRuntimeObjects.sourceEventId),
        inArray(mediaPublications.id, ids),
      ),
    )
    .orderBy(executionRuntimeObjects.id)
    .for("update", { of: executionRuntimeObjects });
  if (stages.length !== requested.length) unavailable();
  const byId = new Map(stages.map((stage) => [stage.publication.id, stage]));
  let total = 0;

  for (const { field, publicationId } of requested) {
    const stage = byId.get(publicationId);
    if (
      !stage ||
      stage.upload.fieldId !== field.id ||
      stage.object.sha256 !== stage.upload.sha256 ||
      stage.publication.sha256 !== stage.upload.sha256 ||
      stage.object.sizeBytes !== BigInt(stage.upload.sizeBytes) ||
      stage.publication.sizeBytes !== stage.object.sizeBytes ||
      stage.publication.sourceWitness.requestId !== request.id ||
      stage.publication.sourceWitness.fieldId !== field.id ||
      stage.publication.sourceWitness.responderId !== attribution.ownerUserId ||
      (field.type === "image" &&
        !["image/png", "image/jpeg"].includes(
          stage.publication.verifiedMediaType ?? "",
        ))
    )
      unavailable();
    total += stage.upload.sizeBytes;
  }
  if (total > answerCap)
    throw new MaisterError(
      "NEEDS_INPUT",
      "Answer attachments exceed their combined limit",
      {
        details: { reason: "answer_media_limit" },
      },
    );

  const updated = await tx
    .update(hitlMediaUploads)
    .set({ state: "claimed" })
    .where(
      and(
        inArray(
          hitlMediaUploads.id,
          stages.map(({ upload }) => upload.id),
        ),
        eq(hitlMediaUploads.state, "sealed"),
        gt(hitlMediaUploads.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: hitlMediaUploads.id });
  if (updated.length !== requested.length) unavailable();
  await tx.insert(hitlMediaUses).values(
    requested.map<typeof hitlMediaUses.$inferInsert>(
      ({ field, publicationId }) => ({
        requestId: request.id,
        fieldId: field.id,
        role: "answer",
        ordinal: 0,
        sourceKind: "publication",
        sourceId: publicationId,
        publicationId,
      }),
    ),
  );
}
