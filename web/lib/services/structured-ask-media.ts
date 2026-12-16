import "server-only";

import type { FormSettings } from "@/lib/config.schema";
import type { hitlMediaUses } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { MediaStructuredAsk } from "@/lib/structured-ask";

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql,
} from "drizzle-orm";

import {
  artifactInstances,
  executionRuntimeObjects,
  executionAssignments,
  executionHosts,
  mediaPublications,
  nodeAttempts,
  productArtifactRevisions,
} from "@/lib/db/schema";
import {
  evaluateAssignmentCapability,
  type AiFileQuestionDomain,
} from "@/lib/execution-host/capability-decision";
import { MaisterError } from "@/lib/errors";
import { STRUCTURED_ASK_VERSION_UNAVAILABLE } from "./agent-question-contract";

type MediaUse = typeof hitlMediaUses.$inferInsert;

/** Admission uses the single typed Decision A evaluator for AI file questions. */
export async function readMediaQuestionVersion(
  tx: Db,
  assignmentId: string | null,
  runner: { adapter: string; model: string } | null,
  opts?: { domain?: AiFileQuestionDomain },
): Promise<"2" | undefined> {
  const decision = await evaluateAssignmentCapability(tx, assignmentId, {
    kind: "ai_file_question",
    runner,
    domain: opts?.domain,
  });

  return decision.allowed ? "2" : undefined;
}

export async function assertMediaQuestionAssignment(
  tx: Db,
  assignmentId: string | null,
  runner: { adapter: string; model: string } | null,
  opts?: { domain?: AiFileQuestionDomain },
): Promise<void> {
  if ((await readMediaQuestionVersion(tx, assignmentId, runner, opts)) !== "2") {
    throw new MaisterError(
      "PRECONDITION",
      "Structured Ask v2 is unavailable on this owner",
      {
        details: { reason: STRUCTURED_ASK_VERSION_UNAVAILABLE },
      },
    );
  }
}

/** Host-only data-plane media capability (run_attachment:publish, CLI/check form bindings). */
export async function readDataPlaneMediaCapability(
  tx: Db,
  assignmentId: string | null,
  opts?: {
    requireMultiWindowUpload?: boolean;
    requireWorkspaceFileRef?: boolean;
  },
): Promise<boolean> {
  const decision = await evaluateAssignmentCapability(tx, assignmentId, {
    kind: "data_plane_media",
    requireMultiWindowUpload: opts?.requireMultiWindowUpload,
    requireWorkspaceFileRef: opts?.requireWorkspaceFileRef,
  });

  return decision.allowed;
}

export async function assertDataPlaneMediaAssignment(
  tx: Db,
  assignmentId: string | null,
  opts?: {
    requireMultiWindowUpload?: boolean;
    requireWorkspaceFileRef?: boolean;
  },
): Promise<void> {
  if (!(await readDataPlaneMediaCapability(tx, assignmentId, opts))) {
    throw new MaisterError(
      "PRECONDITION",
      "Structured Ask v2 is unavailable on this owner",
      {
        details: { reason: STRUCTURED_ASK_VERSION_UNAVAILABLE },
      },
    );
  }
}

/** Lock the live sources before committing the question and its retention links. */
export async function pinStructuredAskAuthorMedia(
  tx: Db,
  runId: string,
  requestId: string,
  form: MediaStructuredAsk,
): Promise<MediaUse[]> {
  const uses: MediaUse[] = form.sections.flatMap((section) =>
    section.questions.flatMap((question) =>
      (question.attachments ?? []).map((attachment, ordinal) => ({
        requestId,
        fieldId: question.id,
        ordinal,
        role: "author" as const,
        ...(attachment.kind === "run_attachment"
          ? {
              sourceKind: "publication" as const,
              sourceId: attachment.attachmentId,
              publicationId: attachment.attachmentId,
            }
          : {
              sourceKind: "product_revision" as const,
              sourceId: attachment.revisionId,
              productRevisionId: attachment.revisionId,
            }),
      })),
    ),
  );
  const publicationIds = [
    ...new Set(
      uses.flatMap(({ publicationId }) =>
        publicationId ? [publicationId] : [],
      ),
    ),
  ];
  const revisionIds = [
    ...new Set(
      uses.flatMap(({ productRevisionId }) =>
        productRevisionId ? [productRevisionId] : [],
      ),
    ),
  ];

  if (publicationIds.length) {
    const rows = await tx
      .select({ id: mediaPublications.id })
      .from(mediaPublications)
      .innerJoin(
        executionRuntimeObjects,
        and(
          eq(executionRuntimeObjects.id, mediaPublications.objectId),
          eq(executionRuntimeObjects.runId, mediaPublications.runId),
          eq(executionRuntimeObjects.generation, mediaPublications.generation),
          eq(executionRuntimeObjects.sha256, mediaPublications.sha256),
          eq(executionRuntimeObjects.sizeBytes, mediaPublications.sizeBytes),
        ),
      )
      .where(
        and(
          eq(mediaPublications.runId, runId),
          inArray(mediaPublications.id, publicationIds),
          eq(mediaPublications.state, "available"),
          eq(executionRuntimeObjects.state, "available"),
          ne(mediaPublications.sourceKind, "responder_upload"),
        ),
      )
      .orderBy(asc(executionRuntimeObjects.id))
      .for("share");

    if (rows.length !== publicationIds.length) throw unavailableAuthorMedia();
  }

  if (revisionIds.length) {
    const rows = await tx
      .select({ id: productArtifactRevisions.id })
      .from(productArtifactRevisions)
      .innerJoin(
        artifactInstances,
        and(
          eq(artifactInstances.id, productArtifactRevisions.artifactId),
          eq(artifactInstances.runId, productArtifactRevisions.runId),
        ),
      )
      .where(
        and(
          eq(productArtifactRevisions.runId, runId),
          inArray(productArtifactRevisions.id, revisionIds),
          isNotNull(productArtifactRevisions.artifactId),
          isNull(productArtifactRevisions.abandonedAt),
        ),
      )
      .orderBy(asc(productArtifactRevisions.id))
      .for("share");

    if (rows.length !== revisionIds.length) throw unavailableAuthorMedia();
  }

  return uses;
}

/** Resolve package placeholders against the latest successful producer in this Run. */
export async function bindFormAuthorMedia(
  db: Db,
  runId: string,
  form: MediaStructuredAsk,
  bindings: NonNullable<FormSettings["form_attachment_bindings"]>,
): Promise<MediaStructuredAsk> {
  const resolved = new Map<string, string>();

  for (const section of form.sections) {
    for (const question of section.questions) {
      for (const attachment of question.attachments ?? []) {
        if (
          attachment.kind !== "run_attachment" ||
          resolved.has(attachment.attachmentId)
        )
          continue;
        const key = attachment.attachmentId;
        const binding = Object.hasOwn(bindings, key)
          ? bindings[key]
          : undefined;

        if (!binding) throw unavailableAuthorMedia();
        const [attempt] = await db
          .select({ id: nodeAttempts.id, status: nodeAttempts.status })
          .from(nodeAttempts)
          .where(
            and(
              eq(nodeAttempts.runId, runId),
              eq(nodeAttempts.nodeId, binding.node),
            ),
          )
          .orderBy(desc(nodeAttempts.attempt))
          .limit(1);
        if (attempt?.status !== "Succeeded") throw unavailableAuthorMedia();

        const artifacts = await db
          .select({
            locator: artifactInstances.locator,
            validity: artifactInstances.validity,
            hash: artifactInstances.hash,
            sizeBytes: artifactInstances.sizeBytes,
          })
          .from(artifactInstances)
          .where(
            and(
              eq(artifactInstances.runId, runId),
              eq(artifactInstances.nodeAttemptId, attempt.id),
              eq(artifactInstances.artifactDefId, binding.output),
            ),
          )
          .limit(2);
        const [artifact] = artifacts;
        if (artifacts.length > 1 || (artifact && artifact.validity !== "current"))
          throw unavailableAuthorMedia();
        const locator = artifact?.locator;
        if (locator?.kind === "execution-object" && (!artifact?.hash || artifact.sizeBytes === null))
          throw unavailableAuthorMedia();

        const candidates = await db
          .select({ id: mediaPublications.id })
          .from(mediaPublications)
          .where(
            and(
              eq(mediaPublications.runId, runId),
              eq(mediaPublications.sourceKind, "named_output"),
              eq(mediaPublications.state, "available"),
              sql`${mediaPublications.sourceWitness}->>'attemptId' = ${attempt.id}`,
              sql`${mediaPublications.sourceWitness}->>'outputName' = ${binding.output}`,
              locator?.kind === "execution-object" && artifact?.hash && artifact.sizeBytes !== null
                ? and(
                    eq(mediaPublications.objectId, locator.objectId),
                    eq(mediaPublications.sha256, artifact.hash),
                    eq(mediaPublications.sizeBytes, BigInt(artifact.sizeBytes)),
                  )
                : undefined,
            ),
          )
          .limit(2);
        if (candidates.length !== 1) throw unavailableAuthorMedia();
        resolved.set(key, candidates[0].id);
      }
    }
  }

  if (Object.keys(bindings).some((key) => !resolved.has(key)))
    throw new MaisterError("CONFIG", "Unused form attachment binding");

  return {
    ...form,
    sections: form.sections.map((section) => ({
      ...section,
      questions: section.questions.map((question) => {
        if (!question.attachments) return question;

        return {
          ...question,
          attachments: question.attachments.map((attachment) => {
            if (attachment.kind !== "run_attachment") return attachment;
            const attachmentId = resolved.get(attachment.attachmentId);
            if (!attachmentId) throw unavailableAuthorMedia();

            return { ...attachment, attachmentId };
          }),
        };
      }),
    })),
  };
}

function unavailableAuthorMedia(): MaisterError {
  return new MaisterError("PRECONDITION", "Author material is unavailable", {
    details: { reason: "author_material_unavailable" },
  });
}
