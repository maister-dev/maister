import "server-only";

import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";
import type { MediaStructuredAsk } from "@/lib/structured-ask";

import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { objectDigest, STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../runtime/object-integrity";
import { isPdfReviewCandidate } from "../../../runtime/passive-media-profile";
import { isRecordingMediaType } from "../../../runtime/recording-media";

import { privateJson } from "@/lib/api/private-json";
import { executionRuntimeObjects, hitlMediaUses, mediaPublications, mediaQuestionSubjects, productArtifactRevisions, runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { deterministicRuntimeObjectId, publishRuntimeObject, readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { mediaPreviewResponse, pdfMediaPreviewResponse, validatePassiveMedia } from "@/lib/execution-host/media-representation";
import { recordingRepresentation } from "@/lib/execution-host/recording-representation";
import { safeDownloadHeaders } from "@/lib/http/safe-download";
import { authorizeRunMediaReader } from "./workspace-media";
import { pinStructuredAskAuthorMedia } from "./structured-ask-media";

const log = pino({ name: "conversation-question-media", level: process.env.LOG_LEVEL ?? "info" });

type AnswerSource = Readonly<{ runId: string; requestId: string; userId: string }>;
type Recipient = Readonly<{
  client: BoundClient;
  turnId: string;
  authorize: (tx: Db) => Promise<readonly AnswerSource[]>;
}>;

function unavailable(): never {
  throw new MaisterError("PRECONDITION", "Answer media is unavailable to this conversation turn", {
    details: { reason: "answer_media_delivery_unavailable" },
  });
}

async function materials(tx: Db, { client, turnId, authorize }: Recipient) {
  const sources = await authorize(tx);
  if (!sources.length) return [];
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId: client.assignment.runId, assignmentId: client.assignment.id,
  });
  if (!assignment || assignment.epoch !== client.assignment.epoch)
    unavailable();
  const resources = [];
  for (const source of sources) {
    const rows = await tx.select({ publication: mediaPublications, object: executionRuntimeObjects })
      .from(hitlMediaUses)
      .innerJoin(mediaQuestionSubjects, and(
        eq(mediaQuestionSubjects.id, hitlMediaUses.requestId),
        eq(mediaQuestionSubjects.runId, source.runId),
      ))
      .leftJoin(mediaPublications, and(eq(mediaPublications.id, hitlMediaUses.publicationId),
        eq(mediaPublications.runId, source.runId)))
      .leftJoin(executionRuntimeObjects, and(
        eq(executionRuntimeObjects.id, mediaPublications.objectId),
        eq(executionRuntimeObjects.runId, source.runId),
        eq(executionRuntimeObjects.generation, mediaPublications.generation),
      ))
      .where(and(eq(hitlMediaUses.requestId, source.requestId), eq(hitlMediaUses.role, "answer")))
      .orderBy(asc(hitlMediaUses.fieldId));
    for (const { publication, object } of rows) {
      if (!publication?.verifiedMediaType || publication.state !== "available" ||
          publication.sourceKind !== "responder_upload" ||
          publication.sourceWitness.responderId !== source.userId ||
          typeof publication.sourceWitness.name !== "string" ||
          !object?.sha256 || object.state !== "available" || !object.sourceEventId ||
          object.kind !== "attachment" || object.logicalName !== STRUCTURED_ASK_UPLOAD_OBJECT_NAME ||
          object.sha256 !== publication.sha256 || object.sizeBytes !== publication.sizeBytes)
        unavailable();
      resources.push({
        sourceRunId: source.runId, sourceId: object.id, sha256: object.sha256,
        name: publication.sourceWitness.name, mimeType: publication.verifiedMediaType,
        objectId: deterministicRuntimeObjectId({
          runId: assignment.runId,
          sourceKey: `conversation-answer:${source.requestId}:${turnId}:${assignment.id}:${publication.id}:${object.generation}`,
          sha256: object.sha256,
        }),
      });
    }
  }
  return resources;
}

export async function prepareConversationQuestionMedia(db: Db, recipient: Recipient, signal?: AbortSignal) {
  const resources = await db.transaction((tx) => materials(tx, recipient));
  for (const resource of resources) {
    signal?.throwIfAborted();
    const { object, content } = await readRuntimeObjectContent({
      db, runId: resource.sourceRunId, objectId: resource.sourceId, signal,
    });
    if (object.sha256 !== resource.sha256) unavailable();
    await db.transaction((tx) => assertConversationQuestionMedia(tx, recipient, resources));
    await publishRuntimeObject({
      client: recipient.client, objectId: resource.objectId, kind: "attachment",
      mimeType: resource.mimeType, logicalName: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
      retentionClass: "run", bytes: content.bytes,
    });
  }
  if (resources.length)
    log.info({
      turnId: recipient.turnId, runId: recipient.client.assignment.runId,
      assignmentEpoch: recipient.client.assignment.epoch, resources: resources.length,
    }, "conversation-answer-files-materialized");
  return resources.map(({ objectId, name, mimeType }) => ({ type: "runtime_object" as const, objectId, name, mimeType }));
}

export async function assertConversationQuestionMedia(
  tx: Db, recipient: Recipient, expected: readonly Readonly<{ objectId: string }>[],
): Promise<void> {
  const current = await materials(tx, recipient);
  if (current.length !== expected.length || current.some(({ objectId }, index) => expected[index]?.objectId !== objectId))
    unavailable();
}

/** Projects only IDs already claimed by the currently authorized conversation owner. */
export async function projectConversationAttachmentIds(db: Db, requestId: string, runId: string) {
  const rows = await db.select({ fieldId: hitlMediaUses.fieldId, attachmentId: mediaPublications.id })
    .from(hitlMediaUses)
    .innerJoin(mediaPublications, and(eq(mediaPublications.id, hitlMediaUses.publicationId),
      eq(mediaPublications.runId, runId), eq(mediaPublications.state, "available")))
    .where(and(eq(hitlMediaUses.requestId, requestId), eq(hitlMediaUses.role, "answer")));
  return Object.fromEntries(rows.map(({ fieldId, attachmentId }) => [fieldId, { attachmentId }]));
}

function authoredSelections(form: MediaStructuredAsk) {
  return form.sections.flatMap(({ questions }) => questions.flatMap(({ attachments }) => attachments ?? []));
}

async function readAuthorSourceIds(
  db: Db, publicationIds: readonly string[], revisionIds: readonly string[],
) {
  const [publications, revisions] = await Promise.all([
    publicationIds.length ? db.select({ id: mediaPublications.id, runId: mediaPublications.runId })
      .from(mediaPublications).where(and(inArray(mediaPublications.id, [...publicationIds]), eq(mediaPublications.state, "available"))) : [],
    revisionIds.length ? db.select({ id: productArtifactRevisions.id, runId: productArtifactRevisions.runId })
      .from(productArtifactRevisions).where(and(inArray(productArtifactRevisions.id, [...revisionIds]),
        isNotNull(productArtifactRevisions.artifactId), isNull(productArtifactRevisions.abandonedAt))) : [],
  ]);
  return {
    publications: new Map(publications.map(({ id, runId }) => [id, runId])),
    revisions: new Map(revisions.map(({ id, runId }) => [id, runId])),
  };
}

async function authorizeConversationAuthorRun(tx: Db, runId: string, userId: string, projectIds: readonly string[]) {
  const [run] = await tx.select({ projectId: runs.projectId }).from(runs).where(eq(runs.id, runId));
  if (!run?.projectId || !projectIds.includes(run.projectId))
    throw new MaisterError("PRECONDITION", "Attachment source is unavailable", { details: { reason: "resource_unavailable" } });
  await authorizeRunMediaReader(runId, userId)(tx);
}

export async function pinConversationAuthorMaterial(
  tx: Db, form: MediaStructuredAsk, requestId: string, userId: string, projectIds: readonly string[],
): Promise<void> {
  const selections = authoredSelections(form);
  if (!selections.length) return;
  const sources = await readAuthorSourceIds(tx,
    selections.flatMap((entry) => entry.kind === "run_attachment" ? [entry.attachmentId] : []),
    selections.flatMap((entry) => entry.kind === "product_artifact_revision" ? [entry.revisionId] : []));
  const runOf = (entry: (typeof selections)[number]) => entry.kind === "run_attachment"
    ? sources.publications.get(entry.attachmentId) : sources.revisions.get(entry.revisionId);
  const sourceRuns = new Set<string>();
  for (const item of selections) {
    const runId = runOf(item);
    if (!runId)
      throw new MaisterError("PRECONDITION", "Attachment source is unavailable", { details: { reason: "resource_unavailable" } });
    sourceRuns.add(runId);
  }
  for (const runId of [...sourceRuns].sort()) {
    await authorizeConversationAuthorRun(tx, runId, userId, projectIds);
    const uses = await pinStructuredAskAuthorMedia(tx, runId, requestId, {
      ...form,
      sections: form.sections.map((section) => ({ ...section, questions: section.questions.map((field) => ({
        ...field,
        attachments: field.attachments?.filter((entry) => runOf(entry) === runId),
      })) })),
    });
    const positions = new Map(form.sections.flatMap(({ questions }) => questions.map(
      (field) => [field.id, (field.attachments ?? []).flatMap((entry, index) => runOf(entry) === runId ? [index] : [])] as const,
    )));
    await tx.insert(hitlMediaUses).values(uses.map((use) => ({
      ...use, ordinal: positions.get(use.fieldId)![use.ordinal],
    })));
  }
}

export async function projectConversationAuthorMaterial(
  db: Db, requestId: string, userId: string, projectIds: readonly string[],
  source: MediaStructuredAsk, definition: MediaStructuredAsk,
): Promise<MediaStructuredAsk> {
  if (!authoredSelections(source).length) return definition;
  const pinned = await db.select().from(hitlMediaUses)
    .where(and(eq(hitlMediaUses.requestId, requestId), eq(hitlMediaUses.role, "author")))
    .orderBy(asc(hitlMediaUses.ordinal));
  const sources = await readAuthorSourceIds(db,
    pinned.flatMap((row) => row.publicationId ? [row.publicationId] : []),
    pinned.flatMap((row) => row.productRevisionId ? [row.productRevisionId] : []));
  const visible = new Set<string>();
  for (const runId of new Set([...sources.publications.values(), ...sources.revisions.values()])) {
    try {
      await db.transaction((tx) => authorizeConversationAuthorRun(tx, runId, userId, projectIds));
      visible.add(runId);
    } catch (error) {
      if (!isMaisterError(error) || !["resource_unavailable", "knowledge_reference_unavailable"].includes(String(error.details?.reason)))
        throw error;
    }
  }
  return {
    ...definition,
    sections: definition.sections.map((section) => ({
      ...section,
      questions: section.questions.map((field) => {
        const attachments = pinned.filter((row) => row.fieldId === field.id).flatMap<
          NonNullable<MediaStructuredAsk["sections"][number]["questions"][number]["attachments"]>[number]
        >((row) => {
          if (row.publicationId && visible.has(sources.publications.get(row.publicationId) ?? ""))
            return [{ kind: "run_attachment", attachmentId: row.publicationId }];
          if (row.productRevisionId && visible.has(sources.revisions.get(row.productRevisionId) ?? ""))
            return [{ kind: "product_artifact_revision", revisionId: row.productRevisionId }];
          return [];
        });
        return attachments.length ? { ...field, attachments } : field;
      }),
    })),
  };
}

const previewType = z.enum(["image/png", "image/jpeg", "application/json", "text/plain",
  "text/html", "text/csv", "text/tab-separated-values"]);

export async function serveConversationQuestionAttachment(
  db: Db, request: Request, attachmentId: string, tail: readonly string[],
  authorize: (tx: Db) => Promise<{ requestId: string; runId: string; userId: string; projectIds: readonly string[] }>,
) {
  if (!z.uuid().safeParse(attachmentId).success)
    return privateJson({ message: "not found" }, 404);
  if (tail.length === 1 && tail[0] === "product") {
    const runId = await db.transaction(async (tx) => {
      const { requestId, userId, projectIds } = await authorize(tx);
      const [revision] = await tx.select({ runId: productArtifactRevisions.runId })
        .from(hitlMediaUses).innerJoin(productArtifactRevisions, and(
          eq(productArtifactRevisions.id, hitlMediaUses.productRevisionId),
          isNotNull(productArtifactRevisions.artifactId), isNull(productArtifactRevisions.abandonedAt),
        ))
        .where(and(eq(hitlMediaUses.requestId, requestId), eq(hitlMediaUses.role, "author"),
          eq(hitlMediaUses.productRevisionId, attachmentId))).limit(1);
      if (!revision) throw new MaisterError("PRECONDITION", "Attachment unavailable", { details: { reason: "not_found" } });
      await authorizeConversationAuthorRun(tx, revision.runId, userId, projectIds);
      return revision.runId;
    });
    return new Response(null, { status: 307, headers: {
      "Cache-Control": "private, no-store", Vary: "Cookie, Authorization",
      Location: `/product/shared/${encodeURIComponent(runId)}?artifact=${encodeURIComponent(attachmentId)}`,
    } });
  }
  const { runId, publication, name } = await db.transaction(async (tx) => {
    const { requestId, runId, userId, projectIds } = await authorize(tx);
    const [publication] = await tx.select({ data: mediaPublications, role: hitlMediaUses.role }).from(hitlMediaUses)
      .innerJoin(mediaPublications, and(
        eq(mediaPublications.id, hitlMediaUses.publicationId),
        eq(mediaPublications.state, "available"),
      ))
      .where(and(eq(hitlMediaUses.requestId, requestId),
        eq(hitlMediaUses.publicationId, attachmentId)))
      .limit(1);
    const name = publication?.data.sourceWitness.displayName ?? publication?.data.sourceWitness.name;
    if (!publication?.data.objectId || !publication.data.sha256 ||
        !publication.data.verifiedMediaType || typeof name !== "string" ||
        (publication.role === "answer" && publication.data.runId !== runId))
      throw new MaisterError("PRECONDITION", "Attachment unavailable", { details: { reason: "not_found" } });
    if (publication.role === "author") await authorizeConversationAuthorRun(tx, publication.data.runId, userId, projectIds);
    return { runId: publication.data.runId, role: publication.role,
      publication: { ...publication.data, objectId: publication.data.objectId, sha256: publication.data.sha256 }, name };
  });
  if (!tail.length)
    return privateJson({
      attachmentId, name, generation: publication.generation,
      ...(isPdfReviewCandidate(name) && { previewMediaType: "application/pdf" }),
      representations: [{ kind: "original", mediaType: publication.verifiedMediaType,
        sha256: publication.sha256, byteSize: Number(publication.sizeBytes) }],
    });
  const [resource, kind] = tail;
  if (tail.length !== 2 || resource !== "representations" || (kind !== "original" && kind !== "preview"))
    return privateJson({ message: "not found" }, 404);
  const type = previewType.safeParse(publication.verifiedMediaType);
  const recording = publication.verifiedMediaType && isRecordingMediaType(publication.verifiedMediaType)
    ? publication.verifiedMediaType : null;
  if (kind === "preview" && !type.success && !recording && !isPdfReviewCandidate(name))
    return privateJson({ message: "Representation is unavailable", details: { reason: "unsupported_representation" } }, 415);
  const { object, content } = await readRuntimeObjectContent({
    db, runId, objectId: publication.objectId, signal: request.signal,
  });
  const response = kind === "original" ? new Response(new Uint8Array(content.bytes), {
    headers: { ...safeDownloadHeaders({ fileName: name, mediaClass: "opaque" }),
      "Content-Digest": objectDigest(publication.sha256), Vary: "Cookie, Authorization" },
  }) : recording
    ? recordingRepresentation(request, content.bytes, recording, { generation: object.generation, sha256: publication.sha256 })
    : type.success
    ? mediaPreviewResponse(await validatePassiveMedia(Buffer.from(content.bytes), type.data))
    : await pdfMediaPreviewResponse(Buffer.from(content.bytes), request);
  await db.transaction(async (tx) => {
    const scope = await authorize(tx);
    if (runId !== scope.runId) await authorizeConversationAuthorRun(tx, runId, scope.userId, scope.projectIds);
  });
  return response;
}
