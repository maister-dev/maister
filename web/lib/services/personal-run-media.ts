import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "@/lib/tokens/verify";

import { and, asc, eq, gt, isNotNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import { objectDigest } from "../../../runtime/object-integrity";
import { isPdfReviewCandidate } from "../../../runtime/passive-media-profile";

import { privateJson } from "@/lib/api/private-json";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { mediaPublications } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { mediaPreviewResponse, pdfMediaPreviewResponse, validatePassiveMedia } from "@/lib/execution-host/media-representation";
import { recordingRepresentation } from "@/lib/execution-host/recording-representation";
import { isRecordingMediaType } from "../../../runtime/recording-media";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { safeDownloadHeaders } from "@/lib/http/safe-download";
import { lockPersonalMediaGrant, PERSONAL_MEDIA_READ_SCOPE } from "./human-hitl-authority";
import { authorizeRunMediaReader, readPublishedRunMedia, visibleRunMediaSource } from "./workspace-media";

const previewType = z.enum(["image/png", "image/jpeg", "text/plain", "application/json",
  "text/html", "text/csv", "text/tab-separated-values"]);

function unavailable(): never {
  throw new MaisterError("PRECONDITION", "Attachment unavailable", { details: { reason: "resource_unavailable" } });
}

function credentialFor(actor: TokenActor, runId: string) {
  const userId = actor.ownerUserId;
  if (actor.tokenKind !== "user" || !userId || actor.projectId !== null || actor.companyId || actor.boundRunId)
    throw new MaisterError("UNAUTHORIZED", "An exact global personal media grant is required");
  return {
    userId,
    async authorizeCredential(tx: Db) {
      if (await lockPersonalMediaGrant(tx, actor.tokenId, PERSONAL_MEDIA_READ_SCOPE) !== userId)
        unavailable();
      await authorizeRunKnowledgeDisclosure(tx, { kind: "token", tokenId: actor.tokenId }, runId);
    },
  };
}

export async function listPersonalRunMedia(db: Db, request: Request, actor: TokenActor, runId: string) {
  const after = new URL(request.url).searchParams.get("after");
  if (after !== null && !z.uuid().safeParse(after).success)
    throw new MaisterError("CONFIG", "Invalid media cursor", { details: { reason: "invalid_request" } });
  const { userId, authorizeCredential } = credentialFor(actor, runId);
  const page = await db.transaction(async (tx) => {
    await authorizeRunMediaReader(runId, userId)(tx);
    await authorizeCredential(tx);
    return tx.select({
      attachmentId: mediaPublications.id, witness: mediaPublications.sourceWitness,
      mediaType: mediaPublications.verifiedMediaType, generation: mediaPublications.generation,
      sha256: mediaPublications.sha256, byteSize: mediaPublications.sizeBytes,
    }).from(mediaPublications)
      .where(and(eq(mediaPublications.runId, runId), eq(mediaPublications.state, "available"),
        visibleRunMediaSource(runId), isNotNull(mediaPublications.sha256),
        after ? gt(mediaPublications.id, after) : undefined))
      .orderBy(asc(mediaPublications.id)).limit(51);
  });
  const items = page.slice(0, 50).map(({ witness, byteSize, ...item }) => ({
    ...item, name: witness.displayName ?? witness.name, byteSize: Number(byteSize),
  }));
  return privateJson({ items, nextCursor: page.length > 50 ? items.at(-1)?.attachmentId : null });
}

export async function respondPersonalRunAttachment(
  db: Db, request: Request, actor: TokenActor, runId: string, attachmentId: string,
  representation?: "original" | "preview",
) {
  if (!z.uuid().safeParse(attachmentId).success) unavailable();
  const publication = await readPublishedRunMedia(db, { runId, attachmentId, ...credentialFor(actor, runId) });
  if (!representation)
    return privateJson({
      attachmentId, name: publication.name, generation: publication.generation,
      ...(isPdfReviewCandidate(publication.name) && { previewMediaType: "application/pdf" }),
      representations: [{ kind: "original", mediaType: publication.mediaType,
        byteSize: publication.byteSize, sha256: publication.sha256,
        path: `/api/v1/ext/runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(attachmentId)}/representations/original`,
      }],
    });
  const type = previewType.safeParse(publication.mediaType);
  const recording = isRecordingMediaType(publication.mediaType) ? publication.mediaType : null;
  if (representation === "preview" && !type.success && !recording && !isPdfReviewCandidate(publication.name))
    return privateJson({ message: "Representation is unavailable", details: { reason: "unsupported_representation" } }, 415);
  const { content } = await readRuntimeObjectContent({
    db, runId, objectId: publication.objectId, signal: request.signal,
    authorizeWindow: () => db.transaction(publication.authorize),
  });
  const response = representation === "original" ? new Response(new Uint8Array(content.bytes), {
    headers: { ...safeDownloadHeaders({ fileName: publication.name, mediaClass: "opaque" }),
      "Content-Digest": objectDigest(publication.sha256), Vary: "Authorization" },
  }) : recording
    ? recordingRepresentation(request, content.bytes, recording, publication)
    : type.success
    ? mediaPreviewResponse(await validatePassiveMedia(Buffer.from(content.bytes), type.data))
    : await pdfMediaPreviewResponse(Buffer.from(content.bytes), request);
  await db.transaction(publication.authorize);
  return new NextResponse(response.body, { status: response.status, headers: response.headers });
}
