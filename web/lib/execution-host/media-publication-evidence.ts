import "server-only";

import type { Db } from "./db";
import type { NamedVisualEvidence, VisualEvidence } from "@/lib/media-review/visual-evidence";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { executionRuntimeObjects, mediaPublications } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { queueSharedMediaLocation } from "./shared-media-locations";

const logger = pino({
  name: "media-publication-evidence",
  level: process.env.LOG_LEVEL ?? "info",
});

type CapturedSource = {
  workspaceId: string;
  workspaceGeneration: number;
  assignmentId: string;
  assignmentEpoch: number;
  executionHostId: string;
  base: string;
  displayName: string;
  witness: string;
  path: string;
  side: "base" | "index" | "worktree";
};

export type MediaPublicationSource =
  | ({
      kind: "named_output";
      attemptId: string;
      outputName: string;
      visualEvidence?: NamedVisualEvidence;
    } & Partial<CapturedSource>)
  | { kind: "named_output"; turnId: string; outputName: string }
  | ({ kind: "workspace_capture"; visualEvidence?: VisualEvidence } & CapturedSource)
  | {
      kind: "responder_upload";
      requestId: string;
      fieldId: string;
      responderId: string;
      name?: string;
      declaredMediaType?: string;
      assignmentId?: string;
      assignmentEpoch?: number;
    };

export type MediaPublication = typeof mediaPublications.$inferSelect;

type PublicationIntent = {
  runId: string;
  producerScope: string;
  intentKey: string;
  requestDigest: string;
  source: MediaPublicationSource;
};

/** Record the decision before asking the selected host to write bytes. */
export async function reserveMediaPublication(
  tx: Db,
  input: PublicationIntent,
): Promise<MediaPublication> {
  return (await reserveMediaPublicationIntent(tx, input)).publication;
}

export async function reserveMediaPublicationIntent(
  tx: Db,
  input: PublicationIntent,
): Promise<{ publication: MediaPublication; replayed: boolean }> {
  const { source, ...intent } = input;
  const [created] = await tx
    .insert(mediaPublications)
    .values({
      ...intent,
      id: randomUUID(),
      reservedObjectId: randomUUID(),
      sourceKind: source.kind,
      sourceWitness: source,
    })
    .onConflictDoNothing({
      target: [
        mediaPublications.runId,
        mediaPublications.producerScope,
        mediaPublications.intentKey,
      ],
    })
    .returning();

  if (created) {
    logger.debug(
      { publicationId: created.id, sourceKind: source.kind },
      "media-publication-reserved",
    );
    return { publication: created, replayed: false };
  }

  const [existing] = await tx
    .select()
    .from(mediaPublications)
    .where(
      and(
        eq(mediaPublications.runId, intent.runId),
        eq(mediaPublications.producerScope, intent.producerScope),
        eq(mediaPublications.intentKey, intent.intentKey),
      ),
    );

  if (!existing || existing.requestDigest !== intent.requestDigest) {
    logger.warn(
      { sourceKind: source.kind, reason: "intent_conflict" },
      "media-publication-refused",
    );
    throw new MaisterError(
      "CONFLICT",
      "media intent conflicts with an existing publication",
      {
        details: { reason: "intent_conflict" },
      },
    );
  }

  return { publication: existing, replayed: true };
}

/** Bind an available publication only from matching canonical host evidence. */
export async function bindMediaPublicationSeal(
  tx: Db,
  publication: MediaPublication,
  expected: {
    generation: number;
    sha256: string;
    sizeBytes: bigint;
    verifiedMediaType: string;
  },
): Promise<MediaPublication> {
  const refusal = (reason: "seal_unavailable" | "seal_conflict") => {
    logger.debug(
      { publicationId: publication.id, reason },
      "media-seal-refused",
    );
    return new MaisterError(
      "CONFLICT",
      "media publication seal is unavailable or differs",
      {
        details: { reason },
      },
    );
  };
  const [object] = await tx
    .select()
    .from(executionRuntimeObjects)
    .where(
      and(
        eq(executionRuntimeObjects.id, publication.reservedObjectId),
        eq(executionRuntimeObjects.runId, publication.runId),
      ),
    )
    .for("update");

  if (object?.state !== "available" || !object.sourceEventId ||
      (object.expiresAt && object.expiresAt.getTime() <= Date.now()))
    throw refusal("seal_unavailable");
  if (
    object.generation !== expected.generation ||
    object.sha256 !== expected.sha256 ||
    object.sizeBytes !== expected.sizeBytes
  ) {
    throw refusal("seal_conflict");
  }

  const [bound] = await tx
    .update(mediaPublications)
    .set({ ...expected, objectId: object.id, state: "available" })
    .where(
      and(
        eq(mediaPublications.id, publication.id),
        eq(mediaPublications.state, "pending"),
      ),
    )
    .returning();

  if (bound) {
    const profile = process.env.MAISTER_MEDIA_DEFAULT_SHARED_PROFILE;
    if (profile) await queueSharedMediaLocation(tx, bound, profile);
    logger.info(
      { publicationId: bound.id, generation: bound.generation },
      "media-publication-sealed",
    );
    return bound;
  }

  const [existing] = await tx
    .select()
    .from(mediaPublications)
    .where(eq(mediaPublications.id, publication.id));
  if (
    !existing ||
    existing.objectId !== object.id ||
    existing.generation !== expected.generation ||
    existing.sha256 !== expected.sha256 ||
    existing.sizeBytes !== expected.sizeBytes ||
    existing.verifiedMediaType !== expected.verifiedMediaType
  ) {
    throw refusal("seal_conflict");
  }

  return existing;
}
