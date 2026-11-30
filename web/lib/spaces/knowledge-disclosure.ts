import "server-only";

import type { KnowledgeTransaction } from "@/lib/brain/knowledge-access";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { SpaceDb } from "./access";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { verifyActorTurnGrants } from "./turn-grants";

import { canonicalKnowledgeRestrictions } from "@/lib/brain/knowledge-disclosure";
import { unavailableKnowledgeReference } from "@/lib/brain/knowledge-restrictions";
import {
  spaceDiscussionTurnSources,
  spaceDiscussionTurns,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";

const log = pino({
  name: "spaces.knowledge",
  level: process.env.LOG_LEVEL ?? "info",
});
const MAX_TURN_KNOWLEDGE_SOURCES = 250;

export type SpaceKnowledgeRead = Readonly<{
  turnId: string;
  userId: string;
}>;

export async function lockSpaceKnowledgeRead(
  transaction: KnowledgeTransaction,
  consumer: SpaceKnowledgeRead,
): Promise<string[]> {
  const tx = transaction as SpaceDb;
  // Settlement locks this same row before reading its final source ledger.
  const [turn] = await tx
    .select()
    .from(spaceDiscussionTurns)
    .where(eq(spaceDiscussionTurns.id, consumer.turnId))
    .for("update");

  if (
    !turn ||
    turn.status !== "running" ||
    turn.requestedByUserId !== consumer.userId ||
    turn.startedAt === null
  )
    throw unavailableKnowledgeReference();

  const { discussion, selectedProjectIds } = await verifyActorTurnGrants(tx, {
    discussionId: turn.discussionId,
    actorUserId: consumer.userId,
    selectedProjectIds: turn.selectedProjectIds,
    expectedScopeGeneration: turn.scopeGeneration,
  });

  if (discussion.contextEpoch !== turn.contextEpoch)
    throw unavailableKnowledgeReference();

  return selectedProjectIds;
}

export async function knowledgeSourcesWithinScope(
  transaction: KnowledgeTransaction,
  sourceProjects: ReadonlySet<string>,
  restrictions: readonly KnowledgeAccessRestriction[],
): Promise<boolean> {
  const dependencyIds = new Set<string>();

  for (const restriction of restrictions) {
    if (restriction.kind === "record") dependencyIds.add(restriction.recordId);
    else if (
      !("projectId" in restriction) ||
      !sourceProjects.has(restriction.projectId)
    )
      return false;
  }
  if (dependencyIds.size > 0) {
    const { rows } = await transaction.execute(sql`
      SELECT id,project_id FROM brain_items
      WHERE id IN (${sql.join(
        [...dependencyIds].map((id) => sql`${id}`),
        sql`, `,
      )})
    `);

    if (
      rows.length !== dependencyIds.size ||
      rows.some(
        ({ project_id }) =>
          typeof project_id !== "string" || !sourceProjects.has(project_id),
      )
    )
      return false;
  }

  return true;
}

export async function recordSpaceKnowledgeRead(
  transaction: KnowledgeTransaction,
  consumer: SpaceKnowledgeRead,
  selectedProjectIds: readonly string[],
  sources: readonly Readonly<{
    id: string;
    revision: number;
    owner:
      | { kind: "project"; projectId: string }
      | { kind: "company"; companyId: string };
    restrictions: readonly KnowledgeAccessRestriction[];
  }>[],
): Promise<void> {
  if (
    !(await knowledgeSourcesWithinScope(
      transaction,
      new Set(selectedProjectIds),
      sources.flatMap(({ restrictions }) => restrictions),
    ))
  )
    throw unavailableKnowledgeReference();

  const tx = transaction as SpaceDb;
  const existing = await tx
    .select({ digest: spaceDiscussionTurnSources.sourceDigest })
    .from(spaceDiscussionTurnSources)
    .where(
      and(
        eq(spaceDiscussionTurnSources.turnId, consumer.turnId),
        eq(spaceDiscussionTurnSources.restrictionClass, "knowledge_read"),
      ),
    );
  const seen = new Set(existing.map(({ digest }) => digest));
  const additions: (typeof spaceDiscussionTurnSources.$inferInsert)[] = [];

  for (const { id, revision, owner, restrictions } of sources) {
    if (
      owner.kind !== "project" ||
      !selectedProjectIds.includes(owner.projectId)
    )
      throw unavailableKnowledgeReference();

    const knowledgeRestrictions = canonicalKnowledgeRestrictions(restrictions);
    const sourceDigest = contentDigest({ id, revision, knowledgeRestrictions });

    if (seen.has(sourceDigest)) continue;
    seen.add(sourceDigest);
    additions.push({
      turnId: consumer.turnId,
      projectId: owner.projectId,
      sourceKind: "brain",
      sourceId: id,
      sourceRevision: String(revision),
      sourceDigest,
      restrictionClass: "knowledge_read",
      knowledgeRestrictions,
      disclosed: true,
    });
  }

  if (seen.size > MAX_TURN_KNOWLEDGE_SOURCES)
    throw new MaisterError(
      "PRECONDITION",
      "Space knowledge source limit reached",
      {
        details: { reason: "knowledge_capture_limit" },
      },
    );
  if (additions.length > 0) {
    await tx.insert(spaceDiscussionTurnSources).values(additions);
    log.debug(
      { turnId: consumer.turnId, sourceCount: additions.length },
      "recorded scoped knowledge disclosure",
    );
  }
}
