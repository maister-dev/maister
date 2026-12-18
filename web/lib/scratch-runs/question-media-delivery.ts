import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { StoredScratchAttachment } from "./types";

import { and, asc, eq, inArray } from "drizzle-orm";

import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../runtime/object-integrity";

import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  executionRuntimeObjects,
  hitlMediaUses,
  hitlRequests,
  mediaPublications,
  runs,
  scratchRuns,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { deterministicRuntimeObjectId } from "@/lib/execution-host/runtime-objects";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

export function scratchAskRebindObjectId(args: {
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  hitlRequestId: string;
  publicationId: string;
  sha256: string;
  attempt?: number;
}): string {
  const attemptSuffix =
    args.attempt && args.attempt > 0 ? `:attempt:${args.attempt}` : "";

  return deterministicRuntimeObjectId({
    runId: args.runId,
    sourceKey: `scratch-ask-rebind:${args.assignmentId}:${args.assignmentEpoch}:${args.hitlRequestId}:${args.publicationId}${attemptSuffix}`,
    sha256: args.sha256,
  });
}

function unavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "The accepted answer file is unavailable to this Scratch turn",
    {
      details: { reason: "answer_media_delivery_unavailable" },
    },
  );
}

/** Resolve the original accepted publications and lock the answer owner's grants. */
export async function readAuthorizedScratchAnswerSources(
  tx: Db,
  input: Readonly<{
    runId: string;
    assignmentId: string;
    operationId: string | null;
  }>,
) {
  const { runId, assignmentId, operationId } = input;

  if (!operationId?.startsWith("scratch-ask:")) return [];
  const requestId = operationId.slice("scratch-ask:".length);
  const rows = await tx
    .select({
      use: hitlMediaUses,
      publication: mediaPublications,
      object: executionRuntimeObjects,
      attribution: hitlRequests.answerAttribution,
      projectId: runs.projectId,
      owner: scratchRuns.createdByUserId,
      activeAssignmentId: runs.executionAssignmentId,
    })
    .from(hitlMediaUses)
    .innerJoin(hitlRequests, eq(hitlRequests.id, hitlMediaUses.requestId))
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .leftJoin(
      mediaPublications,
      and(
        eq(mediaPublications.id, hitlMediaUses.publicationId),
        eq(mediaPublications.runId, runId),
      ),
    )
    .leftJoin(
      executionRuntimeObjects,
      and(
        eq(executionRuntimeObjects.id, mediaPublications.objectId),
        eq(executionRuntimeObjects.generation, mediaPublications.generation),
        eq(executionRuntimeObjects.runId, runId),
      ),
    )
    .where(
      and(
        eq(hitlRequests.runId, runId),
        eq(hitlRequests.id, requestId),
        eq(hitlMediaUses.role, "answer"),
      ),
    )
    .orderBy(asc(hitlMediaUses.fieldId));

  if (!rows.length) return [];
  const { owner, projectId, attribution, activeAssignmentId } = rows[0];

  if (
    !owner ||
    !projectId ||
    activeAssignmentId !== assignmentId ||
    attribution?.ownerUserId !== owner ||
    !(await lockProjectWriteGrant(tx, projectId, owner, [
      "operateScratchRun",
      "answerHitl",
    ]))
  )
    unavailable();
  await authorizeRunsKnowledgeDisclosure(tx, { kind: "user", userId: owner }, [
    runId,
  ]);

  return rows.map(({ object, publication }) => {
    if (
      !object?.sha256 ||
      object.sizeBytes === null ||
      object.state !== "available" ||
      object.kind !== "attachment" ||
      object.logicalName !== STRUCTURED_ASK_UPLOAD_OBJECT_NAME ||
      publication?.state !== "available" ||
      publication.sha256 !== object.sha256 ||
      publication.sizeBytes !== object.sizeBytes ||
      typeof publication.sourceWitness.name !== "string"
    )
      unavailable();

    return {
      object,
      publication,
      name: publication.sourceWitness.name,
      sha256: object.sha256,
    };
  });
}

/** Project only accepted files belonging to the exact native answer and current host assignment. */
export async function readScratchQuestionMediaForPrompt(
  tx: Db,
  input: Readonly<{
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    operationId: string | null;
  }>,
): Promise<StoredScratchAttachment[]> {
  const { runId, assignmentId, assignmentEpoch, operationId } = input;

  if (!operationId?.startsWith("scratch-ask:")) return [];
  const requestId = operationId.slice("scratch-ask:".length);
  const rows = await readAuthorizedScratchAnswerSources(tx, input);
  const result: StoredScratchAttachment[] = [];

  for (const { object: originalObject, publication, name, sha256 } of rows) {
    let object = originalObject;

    if (
      originalObject.executionAssignmentId !== assignmentId ||
      originalObject.assignmentEpoch !== assignmentEpoch
    ) {
      const [capture] = await tx
        .select({
          attemptCount: scratchTurnInputCaptures.attemptCount,
          executionAssignmentId: scratchTurnInputCaptures.executionAssignmentId,
          assignmentEpoch: scratchTurnInputCaptures.assignmentEpoch,
          itemValue: scratchTurnInputItems.value,
          itemRuntimeObjectId: scratchTurnInputItems.runtimeObjectId,
        })
        .from(scratchTurnInputCaptures)
        .innerJoin(
          scratchTurnInputItems,
          and(
            eq(scratchTurnInputItems.captureId, scratchTurnInputCaptures.id),
            eq(scratchTurnInputItems.runId, runId),
          ),
        )
        .where(
          and(
            eq(scratchTurnInputCaptures.runId, runId),
            eq(
              scratchTurnInputCaptures.turnScopeKey,
              `rebind-ask:${assignmentId}:${requestId}:${publication.id}`,
            ),
            inArray(scratchTurnInputCaptures.state, [
              "publishing",
              "published",
            ]),
          ),
        )
        .limit(1);

      if (
        !capture ||
        capture.executionAssignmentId !== assignmentId ||
        capture.assignmentEpoch !== assignmentEpoch
      )
        unavailable();

      const reboundId = scratchAskRebindObjectId({
        runId,
        assignmentId,
        assignmentEpoch,
        hitlRequestId: requestId,
        publicationId: publication.id,
        sha256,
        attempt: capture.attemptCount,
      });

      if (
        capture.itemValue !== reboundId ||
        capture.itemRuntimeObjectId !== reboundId
      )
        unavailable();

      const [rebound] = await tx
        .select()
        .from(executionRuntimeObjects)
        .where(
          and(
            eq(executionRuntimeObjects.id, reboundId),
            eq(executionRuntimeObjects.runId, runId),
          ),
        )
        .limit(1);

      if (
        !rebound ||
        rebound.kind !== "attachment" ||
        rebound.logicalName !== STRUCTURED_ASK_UPLOAD_OBJECT_NAME ||
        (rebound.state !== "available" &&
          !(rebound.state === "pending" && rebound.sealedAt !== null)) ||
        rebound.executionAssignmentId !== assignmentId ||
        rebound.assignmentEpoch !== assignmentEpoch ||
        rebound.sha256 !== sha256 ||
        rebound.sizeBytes !== publication.sizeBytes
      )
        unavailable();
      object = rebound;
    }

    result.push({
      kind: "uploaded_file",
      value: object.id,
      fileName: name,
      label: name,
      mimeType: publication.verifiedMediaType,
      sha256,
      byteSize: Number(object.sizeBytes),
      storagePath: null,
    });
  }

  return result;
}
