import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { AmbientMemoryBundle } from "@/lib/brain/ambient-context";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import { canonicalCommandJson } from "../../../runtime/command-json";

import { asExecutionDb, log, type ScratchDb } from "./service-types";

import { resolveAmbientMemoryEnabled } from "@/lib/brain/ambient-config";
import {
  assembleAmbientMemoryContext,
  assertAmbientDeliveryCanBeOmitted,
  type AssembleAmbientContextInput,
} from "@/lib/brain/ambient-context";
import { replayConflict } from "@/lib/brain/ambient-evidence";
import { HYBRID_RANKER_VERSION } from "@/lib/brain/hybrid-search";
import { unavailableKnowledgeReference } from "@/lib/brain/knowledge-restrictions";
import {
  authorizeScratchAmbientSources,
  scratchAmbientSources,
} from "@/lib/brain/scratch-ambient-sources";
import { isMaisterError, MaisterError } from "@/lib/errors";

export async function resolveScratchCompanyId(
  db: ExecutionDb,
  userId: string | null,
): Promise<string | null> {
  if (!userId) return null;
  if (typeof (db as { execute?: unknown }).execute !== "function") return null;

  const rows = await db.execute(sql`
    SELECT company_id
    FROM company_grants
    WHERE principal_type = 'user'
      AND principal_id = ${userId}
      AND action = 'knowledge:read'
      AND revoked_at IS NULL
    LIMIT 1
  `);

  return rows &&
    Array.isArray(rows.rows) &&
    typeof rows.rows[0]?.company_id === "string"
    ? rows.rows[0].company_id
    : null;
}

export async function assembleScratchAmbientContext(args: {
  db: ScratchDb;
  runId: string;
  projectId: string | null;
  projectSlug?: string | null;
  brainContext: boolean | null;
  userId: string | null;
  queryText: string;
  scratchMessageId: string;
  scratchTurnSeq: number;
  persistSnapshot: boolean;
}): Promise<AmbientMemoryBundle | null> {
  const db = asExecutionDb(args.db);
  const trimmed = args.queryText.trim();
  const anchor = {
    surface: "scratch" as const,
    projectId: args.projectId,
    runId: args.runId,
    scratchMessageId: args.scratchMessageId,
    scratchTurnSeq: args.scratchTurnSeq,
  };

  if (typeof (db as { execute?: unknown }).execute !== "function") return null;
  if (!trimmed || !args.userId) {
    await assertAmbientDeliveryCanBeOmitted(db, anchor, trimmed);

    return null;
  }

  const policy = await resolveAmbientMemoryEnabled(db, {
    projectId: args.projectId,
    runOverride: args.brainContext,
  });

  if (!policy.effective) {
    log.debug(
      {
        runId: args.runId,
        scratchMessageId: args.scratchMessageId,
        projectId: args.projectId,
        skippedReason: "ambient_disabled",
      },
      "[ScratchService.ambient] skipped scratch ambient context",
    );

    await assertAmbientDeliveryCanBeOmitted(db, anchor, trimmed);

    return null;
  }

  const companyId = await resolveScratchCompanyId(db, args.userId);

  if (!args.projectId && !companyId) {
    log.debug(
      {
        runId: args.runId,
        scratchMessageId: args.scratchMessageId,
        skippedReason: "no_authorized_scope",
      },
      "[ScratchService.ambient] skipped scratch ambient context",
    );

    await assertAmbientDeliveryCanBeOmitted(db, anchor, trimmed);

    return null;
  }

  const input: AssembleAmbientContextInput = {
    db,
    anchor,
    actor: { type: "user", id: args.userId, userId: args.userId },
    queryText: trimmed,
    ...(args.projectId
      ? {
          projectScopes: [
            {
              projectId: args.projectId,
              ...(args.projectSlug ? { slug: args.projectSlug } : {}),
            },
          ],
        }
      : {}),
    ...(companyId ? { companyScope: { companyId } } : {}),
    persistSnapshot: false,
  };
  const bundle = await assembleAmbientMemoryContext(input);

  if (args.persistSnapshot && bundle.facts.length > 0) {
    const snapshotId = await db.transaction((tx) =>
      persistScratchAmbientSnapshotInTx(tx, { ...args, bundle }),
    );

    return snapshotId ? { ...bundle, snapshotId } : null;
  }

  log.info(
    {
      runId: args.runId,
      scratchMessageId: args.scratchMessageId,
      scratchTurnSeq: args.scratchTurnSeq,
      projectId: args.projectId,
      companyId,
      snapshotId: bundle.snapshotId,
      factCount: bundle.facts.length,
      retrievalMode: bundle.retrievalMode,
      skippedReason: bundle.skippedReason ?? null,
    },
    "[ScratchService.ambient] scratch ambient context prepared",
  );

  return bundle;
}

export async function persistScratchAmbientSnapshotInTx(
  txInput: ScratchDb,
  args: {
    runId: string;
    projectId: string | null;
    userId: string | null;
    scratchMessageId: string;
    scratchTurnSeq: number;
    bundle: AmbientMemoryBundle | null;
  },
): Promise<string | null> {
  const tx = asExecutionDb(txInput);
  const { bundle } = args;

  if (
    !bundle ||
    bundle.facts.length === 0 ||
    typeof (tx as { execute?: unknown }).execute !== "function"
  ) {
    return null;
  }

  if (!args.userId)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Scratch memory needs a current sender",
    );
  const sources = scratchAmbientSources(bundle.returnedItems);
  const current = await tx.execute(sql`
    SELECT ambient_sources FROM scratch_runs WHERE run_id=${args.runId} FOR UPDATE
  `);
  const existing: unknown = current.rows[0]?.ambient_sources ?? [];

  if (!Array.isArray(existing)) throw unavailableKnowledgeReference();
  const merged = [...existing, ...sources];

  if (
    !bundle.snapshotId &&
    merged.length > 256 &&
    new Set(merged.map((source) => canonicalCommandJson(source))).size > 256
  ) {
    log.info(
      { runId: args.runId, reason: "knowledge_reference_budget_exceeded" },
      "Scratch omitted new ambient memory at the source limit",
    );

    return null;
  }
  try {
    const checked = await authorizeScratchAmbientSources(
      tx,
      { kind: "user", userId: args.userId },
      merged,
    );

    if (!bundle.snapshotId && checked.visited.length > 256) {
      log.info(
        { runId: args.runId, reason: "knowledge_reference_budget_exceeded" },
        "Scratch omitted new ambient memory at the source limit",
      );

      return null;
    }
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "knowledge_reference_budget_exceeded"
    ) {
      if (bundle.snapshotId) throw replayConflict();
      log.info(
        { runId: args.runId, reason: error.details.reason },
        "Scratch omitted new ambient memory at the source limit",
      );

      return null;
    }
    throw error;
  }
  const effectiveEmbeddingModel =
    bundle.retrievalMode === "hybrid" ? bundle.embeddingModel : null;
  const effectiveRetrievalMode =
    effectiveEmbeddingModel !== null ? "hybrid" : "lexical-only";

  const inserted = await tx.execute(sql`
    INSERT INTO brain_snapshots (
      id, project_id, company_id, run_id, node_attempt_id,
      surface, librarian_turn_id, space_discussion_turn_id,
      scratch_message_id, scratch_turn_seq,
      actor_type, actor_id, trigger,
      query, query_hash, retrieval_mode, embedding_model,
      returned_items, rendered_chars, scope_counts, ranker_version
    )
    VALUES (
      ${randomUUID()}, ${args.projectId}, ${null}, ${args.runId}, ${null},
      'scratch', ${null}, ${null},
      ${args.scratchMessageId}, ${args.scratchTurnSeq},
      'user', ${args.userId}, 'ambient',
      ${bundle.query}, ${bundle.queryHash}, ${effectiveRetrievalMode}, ${effectiveEmbeddingModel},
      ${JSON.stringify(bundle.returnedItems)}::jsonb, ${bundle.renderedChars},
      ${JSON.stringify(bundle.scopeCounts)}::jsonb, ${HYBRID_RANKER_VERSION}
    )
    ON CONFLICT DO NOTHING
    RETURNING id
  `);

  const insertedId: unknown = inserted.rows[0]?.id;
  const snapshotId =
    typeof insertedId === "string"
      ? insertedId
      : (
          await tx.execute(sql`
    SELECT id FROM brain_snapshots WHERE run_id=${args.runId} AND scratch_message_id=${args.scratchMessageId}
      AND trigger='ambient' AND surface='scratch' AND actor_type='user' AND actor_id=${args.userId}
      AND project_id IS NOT DISTINCT FROM ${args.projectId} AND query_hash=${bundle.queryHash}
      AND returned_items=${JSON.stringify(bundle.returnedItems)}::jsonb
  `)
        ).rows[0]?.id;

  if (typeof snapshotId !== "string") {
    throw replayConflict();
  }
  await tx.execute(sql`
    UPDATE scratch_runs SET ambient_sources = (
      SELECT jsonb_agg(DISTINCT source ORDER BY source) FROM jsonb_array_elements(
        COALESCE(scratch_runs.ambient_sources, '[]'::jsonb) || ${JSON.stringify(sources)}::jsonb
      ) source
    ) WHERE run_id=${args.runId}
  `);

  return snapshotId;
}
