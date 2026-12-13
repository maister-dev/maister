import "server-only";

import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";
import { knowledgeAccessCaptureSchema } from "@/lib/company/types";
import {
  librarianConversations,
  librarianMemoryItemRevisions,
  librarianMemoryItems,
  librarianMemoryReadReceipts,
  librarianTurns,
  tokenAuditLog,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { personalMemoryDependenciesReadable } from "@/lib/personal-memory/dependencies";

type LibrarianSources = readonly KnowledgeAccessRestriction[];
type LibrarianProjectSource = Extract<
  KnowledgeAccessRestriction,
  { kind: "project_visibility" }
>;

/** The projects the turn's tool calls touched, from its own audit rows — what
 * masks the reply for an owner who later loses one of them (LMM-09). */
export async function turnSourceProjectIds(
  tx: Db,
  turnId: string,
): Promise<string[]> {
  const rows = await tx
    .selectDistinct({ projectId: tokenAuditLog.project_id })
    .from(tokenAuditLog)
    .where(
      and(
        eq(tokenAuditLog.librarian_turn_id, turnId),
        isNotNull(tokenAuditLog.project_id),
      ),
    );

  return rows
    .map((row: { projectId: string | null }) => row.projectId)
    .filter((id: string | null): id is string => id !== null)
    .sort();
}

export function librarianProjectSources(
  projectIds: readonly string[],
): readonly LibrarianProjectSource[] {
  return [...new Set(projectIds)].map((projectId) => ({
    kind: "project_visibility",
    projectId,
  }));
}

/** Existing exact read receipts also protect replies written before project sources were captured at disclosure. */
export async function readLibrarianMemorySources(
  tx: Db,
  ownerId: string,
  turnIds: readonly string[],
): Promise<ReadonlyMap<string, readonly LibrarianProjectSource[] | null>> {
  if (!turnIds.length) return new Map();
  const receipt = librarianMemoryReadReceipts;
  const item = librarianMemoryItems;
  const revision = librarianMemoryItemRevisions;
  const rows = await tx
    .select({
      turnId: receipt.turnId,
      projectId: item.projectId,
      sourceProjectIds: item.sourceProjectIds,
      available: sql<boolean>`${revision.itemId} IS NOT NULL AND ${item.userId} = ${ownerId}
        AND ${item.forgottenAt} IS NULL AND (${item.validUntil} IS NULL OR ${item.validUntil} > now())
        AND ${personalMemoryDependenciesReadable(item.sourceRefs, receipt.userId)}`,
    })
    .from(receipt)
    .leftJoin(item, eq(item.id, receipt.itemId))
    .leftJoin(
      revision,
      and(
        eq(revision.itemId, receipt.itemId),
        eq(revision.revision, receipt.revision),
      ),
    )
    .where(
      and(
        eq(receipt.userId, ownerId),
        eq(receipt.consumerKind, "librarian"),
        eq(receipt.consumerId, receipt.turnId),
        inArray(receipt.turnId, [...turnIds]),
      ),
    );
  const sources = new Map<string, string[] | null>();

  for (const { turnId, available, projectId, sourceProjectIds } of rows) {
    const prior = sources.get(turnId);

    if (prior === null || !available || sourceProjectIds === null) {
      sources.set(turnId, null);
      continue;
    }
    const projects = prior ?? [];

    projects.push(...sourceProjectIds);
    if (projectId !== null) projects.push(projectId);
    sources.set(turnId, projects);
  }

  return new Map(
    [...sources].map(([id, projects]) => [
      id,
      projects === null ? null : librarianProjectSources(projects.sort()),
    ]),
  );
}

/** Retain the exact private sources of the assistant text that reaches a later turn. */
export function librarianSummaryReceiptId(summaryId: string): string {
  return `summary:${summaryId}`;
}

export async function retainLibrarianSummaryMemory(
  tx: Db,
  ownerId: string,
  summaryId: string,
  sourceTurnId: string,
): Promise<void> {
  const destination = librarianSummaryReceiptId(summaryId);

  await tx.execute(sql`
    INSERT INTO librarian_memory_read_receipts(user_id,consumer_kind,consumer_id,turn_id,item_id,revision,forget_generation)
    SELECT user_id,'librarian',${destination},${destination},item_id,revision,forget_generation
    FROM librarian_memory_read_receipts
    WHERE user_id=${ownerId} AND consumer_kind='librarian' AND consumer_id=${sourceTurnId} AND turn_id=${sourceTurnId}
    ON CONFLICT DO NOTHING
  `);
}

export async function inheritLibrarianMemoryReceipts(
  tx: Db,
  ownerId: string,
  turnId: string,
  inputs: { messageIds: readonly string[]; summaryIds: readonly string[] },
): Promise<void> {
  if (!inputs.messageIds.length && !inputs.summaryIds.length) return;
  await tx.execute(sql`
    WITH messages AS (
      SELECT m.turn_id
      FROM librarian_messages m
      WHERE m.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(inputs.messageIds)}::jsonb))
        AND m.author_kind <> 'owner'
      UNION
      SELECT m.turn_id
      FROM librarian_segment_summaries s
      JOIN librarian_messages m ON m.segment_id=s.segment_id AND m.seq BETWEEN s.from_seq AND s.to_seq
      WHERE s.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(inputs.summaryIds)}::jsonb))
        AND m.author_kind <> 'owner'
      UNION
      SELECT jsonb_array_elements_text(${JSON.stringify(inputs.summaryIds.map(librarianSummaryReceiptId))}::jsonb)
    )
    INSERT INTO librarian_memory_read_receipts(user_id,consumer_kind,consumer_id,turn_id,item_id,revision,forget_generation)
    SELECT DISTINCT source.user_id,'librarian',${turnId},${turnId},source.item_id,source.revision,source.forget_generation
    FROM librarian_memory_read_receipts source JOIN messages m ON m.turn_id=source.turn_id
    WHERE source.user_id=${ownerId} AND source.consumer_kind='librarian'
      AND source.consumer_id=source.turn_id AND source.turn_id<>${turnId}
    ON CONFLICT DO NOTHING
  `);
}

export function librarianMessageSources(
  message: {
    authorKind: string;
    sourceProjectIds: readonly string[];
    turnId: string | null;
  },
  turnSources: ReadonlyMap<string, LibrarianSources | null>,
): LibrarianSources | null {
  if (message.authorKind === "owner") return [];
  const exact = message.turnId ? turnSources.get(message.turnId) : [];

  if (!exact) return null;

  return [...exact, ...librarianProjectSources(message.sourceProjectIds)];
}

/** Lock coarse sources before committing a context that uses them. */
export async function recheckLibrarianProjects(
  tx: Db,
  ownerId: string,
  sources: LibrarianSources,
): Promise<void> {
  const projectIds = sources.flatMap((source) =>
    source.kind === "project_visibility" ? [source.projectId] : [],
  );

  if (projectIds.length === 0) return;
  await authorizeSourceRestrictions(
    tx,
    { kind: "user", userId: ownerId },
    librarianProjectSources(projectIds),
  );
}

export async function visibleLibrarianCapture(
  tx: Db,
  ownerId: string,
  capture: unknown,
): Promise<readonly KnowledgeAccessRestriction[] | null> {
  const restrictions = librarianCaptureRestrictions(capture);

  return restrictions && visibleLibrarianSources(tx, ownerId, restrictions);
}

function librarianCaptureRestrictions(
  capture: unknown,
): LibrarianSources | null {
  if (capture === null) return [];
  const checked = knowledgeAccessCaptureSchema.safeParse(capture);

  return checked.success && checked.data.state === "complete"
    ? checked.data.restrictions
    : null;
}

async function visibleLibrarianSources(
  tx: Db,
  ownerId: string,
  sources: LibrarianSources,
): Promise<LibrarianSources | null> {
  if (!sources.length) return sources;
  try {
    await authorizeSourceRestrictions(
      tx,
      { kind: "user", userId: ownerId },
      sources,
    );

    return sources;
  } catch (error) {
    if (!isMaisterError(error)) throw error;

    return null;
  }
}

/** Existing replies can have no source capture. A missing or malformed turn is never disclosed. */
export async function visibleLibrarianTurnSources(
  tx: Db,
  ownerId: string,
  turnIds: readonly string[],
) {
  const result = new Map<string, readonly KnowledgeAccessRestriction[] | null>(
    turnIds.map((id) => [id, null]),
  );

  if (turnIds.length === 0) return result;
  const selected = await tx
    .select({
      id: librarianTurns.id,
      knowledgeAccess: librarianTurns.knowledgeAccess,
    })
    .from(librarianTurns)
    .innerJoin(
      librarianConversations,
      eq(librarianConversations.id, librarianTurns.conversationId),
    )
    .where(
      and(
        eq(librarianConversations.userId, ownerId),
        inArray(librarianTurns.id, [...result.keys()]),
      ),
    );

  const memorySources = await readLibrarianMemorySources(
    tx,
    ownerId,
    selected.map(({ id }) => id),
  );

  for (const turn of selected) {
    const personal = memorySources.get(turn.id);
    const capture = librarianCaptureRestrictions(turn.knowledgeAccess);

    if (personal === null || capture === null) continue;
    const priorProjects = new Set(
      capture.flatMap((source) =>
        source.kind === "project_visibility" ? [source.projectId] : [],
      ),
    );
    const sources = [
      ...capture,
      ...(personal ?? []).filter(
        ({ projectId }) => !priorProjects.has(projectId),
      ),
    ];

    result.set(turn.id, await visibleLibrarianSources(tx, ownerId, sources));
  }

  return result;
}
