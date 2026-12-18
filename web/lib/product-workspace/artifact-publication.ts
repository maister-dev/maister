import "server-only";

import type { PublicationOwner } from "./artifact-publisher";
import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";

import {
  and,
  asc,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { canonicalCommandJson } from "../../../runtime/command-json";

import {
  artifactInstances,
  executionRuntimeObjects,
  productArtifactFeedback,
  productArtifactRevisions,
  runs,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";
import { projectCanonicalRuntimeObjects } from "@/lib/execution-host/events/runtime-object-projector";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { publishRuntimeObject } from "@/lib/execution-host/runtime-objects";
import { ARTIFACT_PREVIEW_MAX_BYTES } from "@/lib/http/artifact-preview";

export const productPublicationIntentKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);

export const productPublicationSchema = z
  .object({
    version: z.literal(1),
    intentKey: productPublicationIntentKeySchema,
    turnId: z.string().min(1).max(128),
    title: z.string().trim().min(1).max(120),
    html: z
      .string()
      .min(1)
      .refine(
        (value) =>
          Buffer.byteLength(value, "utf8") <= ARTIFACT_PREVIEW_MAX_BYTES,
      ),
    resultId: z.string().uuid().optional(),
    expectedRevisionId: z.string().uuid().optional(),
  })
  .strict()
  .refine(
    (value) => Boolean(value.resultId) === Boolean(value.expectedRevisionId),
  );

export type ProductPublication = z.infer<typeof productPublicationSchema>;
type Revision = typeof productArtifactRevisions.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type CaptureProducerAuthority = PublicationOwner | Readonly<{
  kind: "driver";
  tokenDigest: string;
  specialistOwnerEpoch?: number;
}>;

export interface ProductPublisher {
  producerAuthority?: CaptureProducerAuthority;
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  turnId: string;
  recheck: (tx: Tx) => Promise<void>;
}
export type ProductPublicationReceipt =
  | { state: "pending"; intentId: string }
  | {
      state: "sealed";
      intentId: string;
      resultId: string;
      revisionId: string;
      artifactId: string;
      digest: string;
      reference: {
        kind: "product_artifact_revision";
        revisionId: string;
        href: string;
      };
    };

const log = pino({
  name: "product-artifact-publication",
  level: process.env.LOG_LEVEL ?? "info",
});
const sha = (value: string): string =>
  createHash("sha256").update(value).digest("hex");
const reconciliationDelayMs = 60_000;

function receipt(row: Revision): ProductPublicationReceipt {
  return row.artifactId
    ? {
        state: "sealed",
        intentId: row.id,
        revisionId: row.id,
        resultId: row.resultId,
        artifactId: row.artifactId,
        digest: row.contentDigest,
        reference: {
          kind: "product_artifact_revision",
          revisionId: row.id,
          href: `?artifact=${row.id}`,
        },
      }
    : { state: "pending", intentId: row.id };
}

async function reserve(
  db: Db,
  publisher: ProductPublisher,
  input: ProductPublication,
): Promise<{ revision: Revision; replayed: boolean }> {
  const requestDigest = sha(
    canonicalCommandJson(JSON.parse(JSON.stringify(input))),
  );
  const reservation = await db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, publisher.runId))
      .for("update");

    if (!owner) throw new MaisterError("PRECONDITION", "Run unavailable");
    await publisher.recheck(tx);
    const [prior] = await tx
      .select()
      .from(productArtifactRevisions)
      .where(
        and(
          eq(productArtifactRevisions.runId, publisher.runId),
          eq(productArtifactRevisions.intentKey, input.intentKey),
        ),
      );

    if (prior) {
      if (
        prior.requestDigest !== requestDigest ||
        prior.turnId !== publisher.turnId
      )
        throw new MaisterError(
          "CONFLICT",
          "Publication intent already has different input",
        );
      if (
        prior.abandonedAt ||
        (!prior.artifactId &&
          (prior.assignmentId !== publisher.assignmentId ||
            prior.assignmentEpoch !== publisher.assignmentEpoch))
      )
        throw new MaisterError(
          "CONFLICT",
          "Publication intent belongs to a previous assignment",
        );

      return { revision: prior, replayed: true };
    }
    const [latest] = input.resultId
      ? await tx
          .select()
          .from(productArtifactRevisions)
          .where(
            and(
              eq(productArtifactRevisions.runId, publisher.runId),
              eq(productArtifactRevisions.resultId, input.resultId),
            ),
          )
          .orderBy(desc(productArtifactRevisions.revision))
          .limit(1)
      : [];
    let head = latest?.artifactId ? latest : undefined;

    if (latest && !latest.artifactId && !latest.abandonedAt) {
      if (
        latest.assignmentId === publisher.assignmentId &&
        latest.assignmentEpoch === publisher.assignmentEpoch &&
        latest.turnId === publisher.turnId
      ) {
        throw new MaisterError(
          "CONFLICT",
          "The result has a pending publication",
        );
      }
      // The Run lock fences the old writer and the sweep. Give an already
      // projected host receipt a chance to seal before retiring the reservation.
      let sealed: ProductPublicationReceipt | undefined;

      try {
        sealed = await sealFromWitness(tx, latest);
      } catch (error) {
        if (
          !isMaisterError(error) ||
          ![
            "runtime_object_integrity_mismatch",
            "runtime_object_missing",
          ].includes(String(error.details?.reason))
        )
          throw error;
      }
      if (sealed?.state === "sealed") {
        head = { ...latest, artifactId: sealed.artifactId };
      } else {
        await tx
          .update(productArtifactRevisions)
          .set({ abandonedAt: new Date() })
          .where(eq(productArtifactRevisions.id, latest.id));
        log.info(
          {
            runId: latest.runId,
            revisionId: latest.id,
            previousTurnId: latest.turnId,
            currentTurnId: publisher.turnId,
          },
          "[FIX] fenced pending publication retired",
        );
      }
    }
    if (input.resultId && !head) {
      [head] = await tx
        .select()
        .from(productArtifactRevisions)
        .where(
          and(
            eq(productArtifactRevisions.runId, publisher.runId),
            eq(productArtifactRevisions.resultId, input.resultId),
            isNotNull(productArtifactRevisions.artifactId),
          ),
        )
        .orderBy(desc(productArtifactRevisions.revision))
        .limit(1);
    }
    if (
      input.resultId &&
      (!head?.artifactId || head.id !== input.expectedRevisionId)
    ) {
      return null;
    }
    const [feedback] = await tx
      .select({ revisionId: productArtifactFeedback.revisionId })
      .from(productArtifactFeedback)
      .where(
        and(
          eq(productArtifactFeedback.runId, publisher.runId),
          eq(productArtifactFeedback.messageId, publisher.turnId),
        ),
      );

    if (feedback && head?.id !== feedback.revisionId)
      throw new MaisterError(
        "CONFLICT",
        "The feedback turn must revise its selected result",
      );
    const id = randomUUID();
    const [row] = await tx
      .insert(productArtifactRevisions)
      .values({
        id,
        runId: publisher.runId,
        resultId: head?.resultId ?? id,
        revision: (latest?.revision ?? 0) + 1,
        predecessorId: head?.id,
        turnId: publisher.turnId,
        assignmentId: publisher.assignmentId,
        assignmentEpoch: publisher.assignmentEpoch,
        title: input.title,
        objectId: randomUUID(),
        intentKey: input.intentKey,
        contentDigest: sha(input.html),
        requestDigest,
      })
      .returning();

    log.debug(
      { runId: row.runId, revisionId: row.id, number: row.revision },
      "publication reserved",
    );

    return { revision: row, replayed: false };
  });

  if (!reservation)
    throw new MaisterError("CONFLICT", "The result head changed or is pending");

  return reservation;
}

async function sealFromWitness(
  tx: Tx,
  row: Revision,
): Promise<ProductPublicationReceipt> {
  const [object] = await tx
    .select()
    .from(executionRuntimeObjects)
    .where(eq(executionRuntimeObjects.id, row.objectId))
    .for("update");

  if (!object || object.state === "pending") return receipt(row);
  if (
    object.state !== "available" ||
    object.kind !== "generated_artifact" ||
    object.retentionClass !== "run" ||
    object.runId !== row.runId ||
    object.executionAssignmentId !== row.assignmentId ||
    object.assignmentEpoch !== row.assignmentEpoch ||
    object.generation !== 1 ||
    object.sha256 !== row.contentDigest ||
    object.sizeBytes === null ||
    object.sizeBytes <= 0n ||
    object.sizeBytes > BigInt(ARTIFACT_PREVIEW_MAX_BYTES)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Publication receipt does not match the sealed object",
      { details: { reason: "runtime_object_integrity_mismatch" } },
    );
  }
  await assertRuntimeObjectsReferenceable(tx, [object.id]);
  await tx.insert(artifactInstances).values({
    id: row.id,
    runId: row.runId,
    kind: "preview",
    producer: "runner",
    locator: { kind: "execution-object", objectId: object.id },
    hash: row.contentDigest,
    sizeBytes: Number(object.sizeBytes),
  });
  const [sealed] = await tx
    .update(productArtifactRevisions)
    .set({ artifactId: row.id })
    .where(eq(productArtifactRevisions.id, row.id))
    .returning();

  log.info(
    { runId: row.runId, revisionId: row.id, size: Number(object.sizeBytes) },
    "publication sealed",
  );

  return receipt(sealed);
}

async function settle(
  db: Db,
  publisher: ProductPublisher,
  revision: Revision,
): Promise<ProductPublicationReceipt> {
  return db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, publisher.runId))
      .for("update");

    if (!owner) throw new MaisterError("PRECONDITION", "Run unavailable");
    await publisher.recheck(tx);
    const [row] = await tx
      .select()
      .from(productArtifactRevisions)
      .where(eq(productArtifactRevisions.id, revision.id))
      .for("update");

    if (!row)
      throw new MaisterError("PRECONDITION", "Publication no longer exists");
    if (row.artifactId) return receipt(row);
    if (
      row.abandonedAt ||
      row.assignmentId !== publisher.assignmentId ||
      row.assignmentEpoch !== publisher.assignmentEpoch
    )
      throw new MaisterError(
        "CONFLICT",
        "Publication belongs to a previous assignment",
      );

    return sealFromWitness(tx, row);
  });
}

/** Recover already accepted host evidence without the producing session. */
export async function reconcileProductArtifactPublications(
  db: Db,
): Promise<number> {
  const pending = productArtifactRevisions;
  const object = executionRuntimeObjects;
  const candidates = await db
    .select({ id: pending.id, runId: pending.runId })
    .from(pending)
    .innerJoin(object, eq(pending.objectId, object.id))
    .where(
      and(
        isNull(pending.artifactId),
        isNull(pending.abandonedAt),
        or(
          isNull(pending.reconcileAfter),
          lte(pending.reconcileAfter, new Date()),
        ),
        eq(object.state, "available"),
        eq(object.kind, "generated_artifact"),
        eq(object.retentionClass, "run"),
        eq(object.runId, pending.runId),
        eq(object.executionAssignmentId, pending.assignmentId),
        eq(object.assignmentEpoch, pending.assignmentEpoch),
        eq(object.generation, 1),
        eq(object.sha256, pending.contentDigest),
        gt(object.sizeBytes, 0n),
        lte(object.sizeBytes, BigInt(ARTIFACT_PREVIEW_MAX_BYTES)),
      ),
    )
    .orderBy(
      sql`${pending.reconcileAfter} ASC NULLS FIRST`,
      asc(pending.createdAt),
      asc(pending.id),
    )
    .limit(32);
  let reconciled = 0;

  for (const candidate of candidates) {
    try {
      const recovered = await db.transaction(async (tx) => {
        const [owner] = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, candidate.runId))
          .for("update", { skipLocked: true });

        if (!owner) return false;
        const [revision] = await tx
          .select()
          .from(pending)
          .where(
            and(
              eq(pending.id, candidate.id),
              isNull(pending.artifactId),
              isNull(pending.abandonedAt),
            ),
          )
          .for("update");

        return revision
          ? (await sealFromWitness(tx, revision)).state === "sealed"
          : false;
      });

      if (recovered) reconciled++;
    } catch (error) {
      log.warn(
        {
          runId: candidate.runId,
          revisionId: candidate.id,
          code: isMaisterError(error) ? error.code : "CRASH",
          reason: isMaisterError(error) ? error.details?.reason : undefined,
        },
        "[FIX] publication reconciliation deferred",
      );
      await db
        .update(pending)
        .set({ reconcileAfter: new Date(Date.now() + reconciliationDelayMs) })
        .where(
          and(
            eq(pending.id, candidate.id),
            isNull(pending.artifactId),
            isNull(pending.abandonedAt),
          ),
        );
    }
  }

  return reconciled;
}

export async function publishProductArtifact(
  db: Db,
  publisher: ProductPublisher,
  input: ProductPublication,
): Promise<{ receipt: ProductPublicationReceipt; replayed: boolean }> {
  if (input.turnId !== "current" && input.turnId !== publisher.turnId)
    throw new MaisterError("CONFLICT", "Producing turn changed");
  const { revision: pending, replayed } = await reserve(db, publisher, input);
  const prior = await settle(db, publisher, pending);

  if (prior.state === "sealed") return { receipt: prior, replayed: true };
  const client = await createExecutionHosts({ db }).forAssignment({
    id: pending.assignmentId,
  });

  await publishRuntimeObject({
    client,
    objectId: pending.objectId,
    kind: "generated_artifact",
    logicalName: "preview.html",
    mimeType: "text/html; charset=utf-8",
    retentionClass: "run",
    bytes: new TextEncoder().encode(input.html),
  });
  await projectCanonicalRuntimeObjects({ db, runId: publisher.runId });

  return { receipt: await settle(db, publisher, pending), replayed };
}

export async function readProductPublication(
  db: Db,
  publisher: ProductPublisher,
  intentKey: string,
): Promise<ProductPublicationReceipt | null> {
  const [row] = await db
    .select()
    .from(productArtifactRevisions)
    .where(
      and(
        eq(productArtifactRevisions.runId, publisher.runId),
        eq(productArtifactRevisions.intentKey, intentKey),
      ),
    );

  return row?.turnId === publisher.turnId ? settle(db, publisher, row) : null;
}
