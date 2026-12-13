import "server-only";

import type { Owner } from "@/lib/company/types";
import type { KnowledgePrincipal } from "./knowledge-types";
import type {
  KnowledgeTransaction,
  KnowledgeDatabase,
} from "./knowledge-access";
import type { KnowledgeAccessWalk } from "./knowledge-restrictions";
import type { KnowledgeWitnessDto } from "./knowledge-read-types";

export type KnowledgeWitnessSummaryDto = Omit<
  KnowledgeWitnessDto,
  "excerpt" | "excerptTruncated"
>;

import { sql } from "drizzle-orm";
import pino from "pino";
import { retainKnowledgeNavigation } from "./knowledge-navigation-receipts";
import {
  authorizeKnowledge,
  knowledgeOwner,
  resolveKnowledgePrincipal,
} from "./knowledge-access";
import {
  lockKnowledgeReadConsumer,
  recordKnowledgeDisclosure,
} from "./knowledge-disclosure";
import {
  knowledgeOwnerActionPolicy,
  knowledgeSourceRestrictionsReadable,
} from "./knowledge-query-policy";
import {
  authorizeSourceRestrictions,
  parseKnowledgeRestrictions,
  unavailableKnowledgeReference,
  restrictionsForKnowledgeAccess,
} from "./knowledge-restrictions";
import {
  knowledgeWitnessSchema,
  knowledgeWitnessSummarySchema,
} from "./knowledge-read-types";
import { sha256 } from "./codec";
import {
  assertScratchLessonWitnessSource,
  isScratchLessonWitness,
  scratchLessonWitnessIsReadable,
  scratchLessonWitnessReadPolicy,
} from "./lesson-source-authority";

import { MaisterError } from "@/lib/errors";
import { truncateUtf8 } from "@/lib/utf8";
import { postgresTextSchema } from "@/lib/text-schema";
import { redactQueryError } from "@/lib/db/pg-error";
import { databaseTimestamp as knowledgeTimestamp } from "@/lib/db/timestamp";

const log = pino({
  name: "brain:knowledge-witnesses",
  level: process.env.LOG_LEVEL ?? "info",
});

export { databaseTimestamp as knowledgeTimestamp } from "@/lib/db/timestamp";

/** Inspect pending-proposal proof without requiring a published carrier record. */
export async function getKnowledgeWitness(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  witnessId: string,
): Promise<KnowledgeWitnessDto> {
  return (await readKnowledgeWitness(db, principal, witnessId)).witness;
}

/** Resolve the exact authorized capture for a promoted vault revision. */
export async function getKnowledgeWitnessContent(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  witnessId: string,
): Promise<string> {
  const { content } = await readKnowledgeWitness(db, principal, witnessId);

  if (content === null) throw unavailableKnowledgeReference();

  return content;
}

async function readKnowledgeWitness(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  witnessId: string,
): Promise<{ witness: KnowledgeWitnessDto; content: string | null }> {
  if (!postgresTextSchema.min(1).max(128).safeParse(witnessId).success)
    throw new MaisterError("CONFIG", "Invalid evidence witness identity");
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      const consumer = await lockKnowledgeReadConsumer(tx, principal);

      await resolveKnowledgePrincipal(tx, principal, "knowledge:read");
      const inspection = await inspectKnowledgeWitnessCapture(
        tx,
        principal,
        witnessId,
      );

      await recordKnowledgeDisclosure(
        tx,
        consumer,
        restrictionsForKnowledgeAccess(inspection.access),
      );

      await retainKnowledgeNavigation(tx, consumer, "witness", { witnessId }, [
        { kind: "witness", id: witnessId },
      ]);
      return inspection;
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}

export async function inspectKnowledgeWitness(
  tx: KnowledgeTransaction,
  principal: KnowledgePrincipal,
  witnessId: string,
  access: KnowledgeAccessWalk = { visited: [], remaining: 256 },
): Promise<{ witness: KnowledgeWitnessDto; access: KnowledgeAccessWalk }> {
  const result = await inspectKnowledgeWitnessCapture(
    tx,
    principal,
    witnessId,
    access,
  );

  return { witness: result.witness, access: result.access };
}

/** Return retained capture bytes only after current owner and inherited-source authorization. */
async function inspectKnowledgeWitnessCapture(
  tx: KnowledgeTransaction,
  principal: KnowledgePrincipal,
  witnessId: string,
  access: KnowledgeAccessWalk = { visited: [], remaining: 256 },
): Promise<{
  witness: KnowledgeWitnessDto;
  access: KnowledgeAccessWalk;
  content: string | null;
}> {
  const row = (
    await tx.execute(sql`
    SELECT w.id,w.source_version,w.content_sha256,w.selector,w.restrictions,w.capture_locator,w.captured_at,
      ${isScratchLessonWitness(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)} AS has_scratch_origin,
      o.source_id,o.project_id,o.company_id,o.attribution,o.observed_at,o.source_at,o.independence_group_id
    FROM brain_evidence_witnesses w JOIN brain_evidence_observations o ON o.id=w.observation_id WHERE w.id=${witnessId} FOR SHARE OF w,o
  `)
  ).rows[0];

  if (!row) throw unavailableKnowledgeReference();
  const restrictions = parseKnowledgeRestrictions(row.restrictions);
  const authorized = await authorizeSourceRestrictions(
    tx,
    principal,
    [knowledgeOwner(row), ...(restrictions ?? [])],
    access,
  );

  if (row.has_scratch_origin === true)
    await assertScratchLessonWitnessSource(tx, witnessId);
  const locator = row.capture_locator as Readonly<{
    kind?: unknown;
    content?: unknown;
    recordId?: unknown;
    revision?: unknown;
    revisionId?: unknown;
  }>;
  let content = typeof locator.content === "string" ? locator.content : null;

  if (locator.kind === "vault_revision") {
    const source = restrictions?.find(
      (ref) =>
        ref.kind === "agent_vault_revision_v1" &&
        ref.revisionId === locator.revisionId,
    );

    if (source?.kind !== "agent_vault_revision_v1")
      throw unavailableKnowledgeReference();
    const result =
      await tx.execute(sql`SELECT content FROM agent_memory_revision_payloads
      WHERE (vault_id,note_id,revision_id)=(${source.vaultId},${source.noteId},${source.revisionId}) FOR SHARE`);

    if (typeof result.rows[0]?.content !== "string")
      throw unavailableKnowledgeReference();
    content = result.rows[0].content;
  }

  if (content !== null && sha256(content) !== row.content_sha256)
    throw new MaisterError(
      "CRASH",
      "Retained evidence bytes do not match their immutable witness",
      { details: { reason: "knowledge_capture_digest_mismatch" } },
    );
  const availability = await witnessAvailability(tx, row, locator, content);
  const result = knowledgeWitnessSchema.safeParse({
    id: row.id,
    sourceId: row.source_id,
    sourceVersion: row.source_version,
    sha256: row.content_sha256,
    selector: row.selector,
    availability,
    capturedAt: knowledgeTimestamp(row.captured_at),
    observedAt: knowledgeTimestamp(row.observed_at),
    sourceAt: knowledgeTimestamp(row.source_at),
    independenceGroupId: row.independence_group_id,
    attribution: row.attribution,
    excerpt: content === null ? null : truncateUtf8(content, 8192),
    excerptTruncated:
      content !== null && Buffer.byteLength(content, "utf8") > 8192,
  });

  if (!result.success)
    throw new MaisterError(
      "CONFIG",
      "Stored evidence does not match its native inspection contract",
    );

  return { witness: result.data, access: authorized, content };
}

async function witnessAvailability(
  tx: KnowledgeTransaction,
  row: Readonly<Record<string, unknown>>,
  locator: Readonly<{ kind?: unknown; recordId?: unknown; revision?: unknown }>,
  content: string | null,
): Promise<KnowledgeWitnessDto["availability"]> {
  if (locator.kind === "vault_revision")
    return content === null ? "missing" : "available";
  if (locator.kind === "record" && typeof locator.recordId === "string") {
    const record = (
      await tx.execute(
        sql`SELECT current_revision FROM brain_items WHERE id=${locator.recordId} FOR SHARE`,
      )
    ).rows[0];

    if (!record) return "missing";

    return Number(record.current_revision) === locator.revision
      ? "available"
      : "stale";
  }
  const source = (
    await tx.execute(
      sql`SELECT source_hash FROM brain_sources WHERE id=${row.source_id} FOR SHARE`,
    )
  ).rows[0];

  if (!source) return "missing";
  if (
    typeof source.source_hash === "string" &&
    typeof row.source_version === "string"
  ) {
    const version = row.source_version.startsWith("sha256:")
      ? row.source_version.slice(7)
      : row.source_version;

    if (source.source_hash !== version) return "stale";
  }

  return content === null ? "unknown" : "available";
}

function escapeLikePattern(input: string): string {
  return input.replace(/[!%_]/gu, (ch) => `!${ch}`);
}

/** Search recent accessible evidence witnesses for the Witness Picker. */
export async function listKnowledgeWitnesses(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  options: Readonly<{ owner?: Owner; q?: string; limit?: number }> = {},
): Promise<readonly KnowledgeWitnessSummaryDto[]> {
  const startedAt = Date.now();
  const rawQuery = options.q?.trim() ?? "";

  if (
    rawQuery.length > 0 &&
    !postgresTextSchema.max(256).safeParse(rawQuery).success
  ) {
    throw new MaisterError("CONFIG", "Invalid witness search query");
  }

  const limit = Math.min(Math.max(1, options.limit ?? 20), 50);
  const likePattern = rawQuery ? `%${escapeLikePattern(rawQuery)}%` : null;

  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      const consumer = await lockKnowledgeReadConsumer(tx, principal);
      const identity = await resolveKnowledgePrincipal(
        tx,
        principal,
        "knowledge:read",
      );

      if (options.owner) {
        await authorizeKnowledge(
          tx,
          principal,
          options.owner,
          "knowledge:read",
        );
      }

      const ownerScope = options.owner
        ? options.owner.kind === "project"
          ? sql`AND o.project_id=${options.owner.projectId}`
          : sql`AND o.company_id=${options.owner.companyId}`
        : sql``;
      const searchFilter = likePattern
        ? sql`AND (w.id ILIKE ${likePattern} ESCAPE '!' OR w.selector ILIKE ${likePattern} ESCAPE '!' OR coalesce(w.source_version, '') ILIKE ${likePattern} ESCAPE '!')`
        : sql``;
      const policy = knowledgeOwnerActionPolicy(
        identity,
        sql`o.project_id`,
        sql`o.company_id`,
        "knowledge:read",
      );

      const witnesses = (
        await tx.execute(sql`
          SELECT w.id,w.source_version,w.content_sha256,w.selector,w.restrictions,w.capture_locator,w.captured_at,
            ${isScratchLessonWitness(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)} AS has_scratch_origin,
            o.source_id,o.project_id,o.company_id,o.attribution,o.observed_at,o.source_at,o.independence_group_id
          FROM brain_evidence_witnesses w
          JOIN brain_evidence_observations o ON o.id=w.observation_id
          WHERE (${policy})
            AND (${knowledgeSourceRestrictionsReadable(identity, sql`w.restrictions`)})
            AND (${scratchLessonWitnessReadPolicy(sql`w.id`, sql`w.capture_locator`, sql`w.selector`)})
            ${ownerScope}
            ${searchFilter}
          ORDER BY w.captured_at DESC, w.id DESC
          LIMIT ${limit}
          FOR SHARE OF w,o
        `)
      ).rows;

      let access: KnowledgeAccessWalk = { visited: [], remaining: 256 };
      const items: KnowledgeWitnessSummaryDto[] = [];

      for (const row of witnesses) {
        if (
          row.has_scratch_origin === true &&
          !(await scratchLessonWitnessIsReadable(tx, String(row.id)))
        )
          continue;
        const restrictions = parseKnowledgeRestrictions(row.restrictions);

        access = await authorizeSourceRestrictions(
          tx,
          principal,
          [knowledgeOwner(row), ...(restrictions ?? [])],
          access,
        );

        const locator = row.capture_locator as Readonly<{
          kind?: unknown;
          content?: unknown;
          recordId?: unknown;
          revision?: unknown;
          revisionId?: unknown;
        }>;
        let hasPayload = typeof locator.content === "string";

        if (locator.kind === "vault_revision") {
          const source = restrictions?.find(
            (ref) =>
              ref.kind === "agent_vault_revision_v1" &&
              ref.revisionId === locator.revisionId,
          );

          if (source?.kind === "agent_vault_revision_v1") {
            const payload = await tx.execute(
              sql`SELECT 1 FROM agent_memory_revision_payloads WHERE (vault_id,note_id,revision_id)=(${source.vaultId},${source.noteId},${source.revisionId}) LIMIT 1`,
            );

            hasPayload = payload.rows.length > 0;
          } else {
            hasPayload = false;
          }
        }

        const availability = await witnessAvailability(
          tx,
          row,
          locator,
          hasPayload ? "" : null,
        );
        const parsed = knowledgeWitnessSummarySchema.safeParse({
          id: row.id,
          sourceId: row.source_id,
          sourceVersion: row.source_version,
          sha256: row.content_sha256,
          selector: row.selector,
          availability,
          capturedAt: knowledgeTimestamp(row.captured_at),
          observedAt: knowledgeTimestamp(row.observed_at),
          sourceAt: knowledgeTimestamp(row.source_at),
          independenceGroupId: row.independence_group_id,
          attribution: row.attribution,
        });

        if (!parsed.success)
          throw new MaisterError(
            "CONFIG",
            "Stored evidence does not match its native summary contract",
          );
        items.push(parsed.data);
      }

      await recordKnowledgeDisclosure(
        tx,
        consumer,
        restrictionsForKnowledgeAccess(access),
      );

      log.debug(
        {
          ownerKind: options.owner?.kind ?? "all",
          hasQuery: rawQuery.length > 0,
          count: items.length,
          durationMs: Date.now() - startedAt,
        },
        "[KnowledgeWitnesses.list] listed accessible witnesses",
      );

      return items;
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}
