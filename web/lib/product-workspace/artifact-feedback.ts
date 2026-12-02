import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";

import { and, desc, eq, isNotNull } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { readProductArtifactTarget } from "./artifact-target";

import { requireActiveSession, requireProjectActionForUser } from "@/lib/authz";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import {
  productArtifactFeedback,
  productArtifactRevisions,
  runMessages,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";
import { sendScratchUserMessage } from "@/lib/scratch-runs/service";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "product-artifact-feedback",
  level: process.env.LOG_LEVEL ?? "info",
});
const sha = (value: string | Uint8Array): string =>
  createHash("sha256").update(value).digest("hex");

export const productFeedbackSchema = z
  .object({
    intentKey: z.string().uuid(),
    revisionId: z.string().uuid(),
    targetId: z.string().regex(/^[1-9][0-9]{0,2}$/),
    comment: z.string().trim().min(1).max(4000),
  })
  .strict();

export async function sendProductFeedback(
  runId: string,
  input: z.infer<typeof productFeedbackSchema>,
) {
  const actor = await requireActiveSession();
  const db = getDb() as Db;

  await authorizeProjectScratchRun(db, runId, actor.id, "readRepoFiles", {
    allowMissingScratchRowForNonScratch: true,
  });
  const { run, canReadTranscript } = await authorizePeekRun(actor.id, runId);

  if (
    !run.projectId ||
    run.runKind !== "scratch" ||
    run.companyId ||
    run.localPackageId ||
    !canReadTranscript
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "This conversation cannot accept feedback",
    );
  const projectId = run.projectId;

  await authorizeProjectScratchRun(db, runId, actor.id, "operateScratchRun");
  const id = sha(JSON.stringify([runId, actor.id, input.intentKey]));
  const requestDigest = sha(
    JSON.stringify([input.revisionId, input.targetId, input.comment]),
  );

  async function readReceipt() {
    const [row] = await db
      .select({
        requestDigest: productArtifactFeedback.requestDigest,
        messageId: productArtifactFeedback.messageId,
        delivery: runMessages.delivery,
      })
      .from(productArtifactFeedback)
      .innerJoin(
        runMessages,
        eq(runMessages.id, productArtifactFeedback.messageId),
      )
      .where(eq(productArtifactFeedback.id, id));

    if (!row) return null;
    if (row.requestDigest !== requestDigest)
      throw new MaisterError(
        "CONFLICT",
        "Feedback intent already has different input",
      );

    return { messageId: row.messageId, delivery: row.delivery };
  }
  const previous = await readReceipt();

  if (previous) return previous;

  const { revision, target } = await readProductArtifactTarget({
    actorId: actor.id,
    projectId,
    revisionId: input.revisionId,
    targetId: input.targetId,
    runId,
  });

  try {
    const response = await sendScratchUserMessage({
      runId,
      body: {
        attachments: [],
        content: `Feedback on result ${revision.resultId}, revision ${revision.id} (v${revision.revision}).\nSelected element ${target.id}: ${target.label}\n\n${input.comment}\n\nFor the next version, publish with this result ID and expected revision ID.`,
      },
      async recordAccepted(tx, messageId, delivery) {
        if (delivery === "steered")
          throw new MaisterError(
            "CONFLICT",
            "Try again when the current turn settles",
            {
              details: { reason: "feedback_turn_busy" },
            },
          );
        await authorizeProjectScratchRun(
          tx,
          runId,
          actor.id,
          "operateScratchRun",
        );
        if (
          !(await lockProjectWriteGrant(tx, projectId, actor.id, [
            "operateScratchRun",
            "readRepoFiles",
          ]))
        )
          throw new MaisterError("UNAUTHORIZED", "Feedback access changed");
        await authorizeRunsKnowledgeDisclosure(
          tx,
          { kind: "user", userId: actor.id },
          [runId],
        );
        const [head] = await tx
          .select({ id: productArtifactRevisions.id })
          .from(productArtifactRevisions)
          .where(
            and(
              eq(productArtifactRevisions.runId, runId),
              eq(productArtifactRevisions.resultId, revision.resultId),
              isNotNull(productArtifactRevisions.artifactId),
            ),
          )
          .orderBy(desc(productArtifactRevisions.revision))
          .limit(1);

        if (head?.id !== revision.id)
          throw new MaisterError(
            "CONFLICT",
            "This preview has a newer revision. Open it before sending",
            {
              details: { reason: "superseded_preview" },
            },
          );
        const [accepted] = await tx
          .insert(productArtifactFeedback)
          .values({
            id,
            runId,
            revisionId: revision.id,
            actorId: actor.id,
            messageId,
            targetId: target.id,
            targetLabel: target.label,
            requestDigest,
          })
          .onConflictDoNothing({ target: productArtifactFeedback.id })
          .returning({ id: productArtifactFeedback.id });

        if (!accepted)
          throw new MaisterError(
            "CONFLICT",
            "Feedback intent was already applied",
          );
      },
    });

    log.info(
      {
        runId,
        revisionId: revision.id,
        targetId: target.id,
        messageId: response.messageId,
      },
      "Artifact feedback accepted by native conversation",
    );

    return { messageId: response.messageId, delivery: response.delivery };
  } catch (error) {
    await authorizeProjectScratchRun(db, runId, actor.id, "operateScratchRun");
    await authorizePeekRun(actor.id, runId);
    await requireProjectActionForUser(actor.id, projectId, "operateScratchRun");
    const replay = await readReceipt();

    if (replay) return replay;
    throw error;
  }
}
