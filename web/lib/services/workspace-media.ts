import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { MediaPublication } from "@/lib/execution-host/media-publication-evidence";

import { isDeepStrictEqual } from "node:util";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  isLiteralRepositoryPath,
  isPublicChangePath,
} from "../../../runtime/workspace-change-preview";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  executionRuntimeObjects,
  hitlMediaUses,
  hitlRequests,
  mediaPublications,
  runs,
  scratchRuns,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { settleWorkspaceMedia } from "@/lib/execution-host/workspace-media-publication";
import { captureAddressedWorkspaceMedia } from "@/lib/execution-host/workspace-review";
import { lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";
import {
  assertScratchRunVisibleForActor,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "workspace-media",
  level: process.env.LOG_LEVEL ?? "info",
});

export const mediaIntentKey = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/);
const mediaPublicationBase = z.strictObject({
  intentKey: mediaIntentKey,
  name: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\x00-\x1f\x7f/\\]+$/u),
});
const worktreeSource = z.strictObject({
  kind: z.literal("workspace_capture"),
  workspaceId: z.string().min(1).max(256),
  witness: z.string().regex(/^[a-f0-9]{64}$/),
  path: z.string().refine(isLiteralRepositoryPath).refine(isPublicChangePath),
  side: z.enum(["base", "index", "worktree"]),
});
export const workspaceMediaPublicationInput = mediaPublicationBase.extend({
  source: worktreeSource,
});
export const scopedMediaPublicationInput = mediaPublicationBase.extend({
  source: z.discriminatedUnion("kind", [
    worktreeSource,
    z.strictObject({
      kind: z.literal("named_output"),
      name: z.string().min(1).max(256),
    }),
  ]),
});
type PublicationInput = z.infer<typeof workspaceMediaPublicationInput>;

function unavailable(): MaisterError {
  return new MaisterError("PRECONDITION", "Attachment source is unavailable", {
    details: { reason: "resource_unavailable" },
  });
}

export function workspaceMediaReceipt(publication: MediaPublication) {
  return publication.state === "available"
    ? {
        intentId: publication.id,
        state: "sealed" as const,
        attachmentId: publication.id,
      }
    : { intentId: publication.id, state: "pending" as const };
}

export function authorizeRunMediaReader(
  runId: string,
  userId: string,
): (db: Db) => Promise<void> {
  return async (db) => {
    const [run] = await db
      .select({
        kind: runs.runKind,
        projectId: runs.projectId,
      })
      .from(runs)
      .where(sharedRunById(runId));

    if (!run?.projectId) throw unavailable();
    if (run.kind === "scratch") {
      try {
        await assertScratchRunVisibleForActor(db, runId, userId);
      } catch (error) {
        if (isRunUnavailableError(error)) throw unavailable();
        throw error;
      }
    }
    if (!(await lockProjectRepositoryReadGrant(db, run.projectId, userId))) {
      log.debug(
        { runId, reason: "repository_read_required" },
        "run-media-read-refused",
      );
      throw unavailable();
    }
    await authorizeRunsKnowledgeDisclosure(db, { kind: "user", userId }, [
      runId,
    ]);
  };
}

/** Browser publication on Scratch belongs to its author, independently of shared reads. */
export async function authorizeRunMediaPublisher(db: Db, runId: string, userId: string): Promise<void> {
  await authorizeRunMediaReader(runId, userId)(db);
  const [scratch] = await db.select({ author: scratchRuns.createdByUserId })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));
  if (scratch && scratch.author !== userId) throw unavailable();
}

export async function publishUserWorkspaceMedia(
  db: Db,
  input: Readonly<{
    runId: string;
    userId: string;
    declaration: PublicationInput;
    signal: AbortSignal;
  }>,
) {
  const { runId, userId, declaration, signal } = input;
  const authorize = (tx: Db) => authorizeRunMediaPublisher(tx, runId, userId);
  const existing = await db.transaction(async (tx) => {
    await authorize(tx);

    return readUserWorkspaceIntent(tx, runId, userId, declaration.intentKey);
  });
  if (existing) {
    const witness = existing.sourceWitness;
    const { workspaceId, path, side } = declaration.source;
    if (
      witness.workspaceId !== workspaceId ||
      witness.path !== path ||
      witness.side !== side ||
      witness.witness !== declaration.source.witness ||
      witness.displayName !== declaration.name
    )
      throw new MaisterError(
        "CONFLICT",
        "Media intent conflicts with an existing publication",
        { details: { reason: "intent_conflict" } },
      );
    const prior = await settleWorkspaceMedia({
      db,
      publication: existing,
      authorize,
      signal,
    });
    if (prior.state === "available")
      return { publication: prior, replayed: true };
  }
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(
      and(
        eq(workspaces.id, declaration.source.workspaceId),
        eq(workspaces.runId, runId),
      ),
    );
  if (!workspace) throw unavailable();
  const { publication, replayed, seal, authorize: authorizeCapture } = await captureAddressedWorkspaceMedia({
    db,
    workspace,
    producerScope: `user:${userId}`,
    selection: {
      ...declaration.source,
      intentKey: declaration.intentKey,
      displayName: declaration.name,
    },
    signal,
    authorize,
  });

  const settled = await settleWorkspaceMedia({
    db,
    publication,
    authorize: authorizeCapture,
    signal,
    hostSeal: seal,
  });

  return { publication: settled, replayed };
}

async function readUserWorkspaceIntent(
  tx: Db,
  runId: string,
  userId: string,
  intentKey: string,
) {
  const [entry] = await tx
    .select()
    .from(mediaPublications)
    .where(
      and(
        eq(mediaPublications.runId, runId),
        eq(mediaPublications.intentKey, intentKey),
        eq(mediaPublications.producerScope, `user:${userId}`),
        eq(mediaPublications.sourceKind, "workspace_capture"),
      ),
    );

  return entry ?? null;
}

export async function recoverUserWorkspaceMedia(
  db: Db,
  input: Readonly<{
    runId: string;
    userId: string;
    intentKey: string;
    signal: AbortSignal;
  }>,
) {
  const { runId, userId, intentKey, signal } = input;
  const authorize = authorizeRunMediaReader(runId, userId);
  const publication = await db.transaction(async (tx) => {
    await authorize(tx);
    const entry = await readUserWorkspaceIntent(tx, runId, userId, intentKey);
    if (!entry) throw unavailable();

    return entry;
  });

  return settleWorkspaceMedia({ db, publication, authorize, signal });
}

/** Accepted responder media inherits the Run's read authority only after a native claim. */
export function visibleRunMediaSource(runId: string) {
  return sql`(${mediaPublications.sourceKind} <> 'responder_upload' OR EXISTS (
    SELECT 1 FROM ${hitlMediaUses} JOIN ${hitlRequests} ON ${hitlRequests.id} = ${hitlMediaUses.requestId}
    WHERE ${hitlMediaUses.publicationId} = ${mediaPublications.id} AND ${hitlMediaUses.role} = 'answer'
      AND ${hitlRequests.runId} = ${runId} AND ${hitlRequests.response} IS NOT NULL
  ))`;
}

export async function readPublishedRunMedia(
  db: Db,
  input: Readonly<{
    runId: string;
    userId: string;
    attachmentId: string;
    authorizeCredential?: (tx: Db) => Promise<void>;
  }>,
) {
  const { runId, userId, attachmentId } = input;
  const authorizeReader = authorizeRunMediaReader(runId, userId);
  const authorize = async (tx: Db) => {
    await authorizeReader(tx);
    await input.authorizeCredential?.(tx);
  };
  const loadPublication = async (tx: Db) => {
    await authorize(tx);
    const [publication] = await tx
      .select()
      .from(mediaPublications)
      .where(
        and(
          eq(mediaPublications.runId, runId),
          eq(mediaPublications.id, attachmentId),
          eq(mediaPublications.state, "available"),
          visibleRunMediaSource(runId),
          sql`EXISTS (SELECT 1 FROM ${executionRuntimeObjects} o
            WHERE o.id = ${mediaPublications.objectId} AND o.run_id = ${mediaPublications.runId}
              AND o.generation = ${mediaPublications.generation} AND o.sha256 = ${mediaPublications.sha256}
              AND o.size_bytes = ${mediaPublications.sizeBytes})`,
        ),
      );
    const name =
      publication?.sourceWitness.displayName ?? publication?.sourceWitness.name;
    if (
      !publication?.objectId ||
      publication.generation === null ||
      !publication.sha256 ||
      !publication.verifiedMediaType ||
      publication.sizeBytes === null ||
      typeof name !== "string"
    )
      throw unavailable();

    return {
      name,
      objectId: publication.objectId,
      generation: publication.generation,
      sourceKind: publication.sourceKind,
      sha256: publication.sha256,
      mediaType: publication.verifiedMediaType,
      byteSize: Number(publication.sizeBytes),
    };
  };
  const selected = await db.transaction(loadPublication);
  return {
    ...selected,
    async authorize(tx: Db): Promise<void> {
      const current = await loadPublication(tx);
      if (!isDeepStrictEqual(selected, current)) throw unavailable();
    },
  };
}
