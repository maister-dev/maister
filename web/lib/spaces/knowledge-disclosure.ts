import "server-only";

import type { KnowledgeTransaction } from "@/lib/brain/knowledge-access";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { SpaceDb } from "./access";

import { and, eq, inArray, sql } from "drizzle-orm";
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

export async function isSpaceCompanyKnowledgeEnabled(
  transaction: KnowledgeTransaction,
  turnId: string,
): Promise<boolean> {
  const { rows } = await transaction.execute(sql`
    SELECT s.ambient_company_knowledge_enabled
    FROM space_discussion_turns t
    JOIN space_discussions d ON d.id = t.discussion_id
    JOIN spaces s ON s.id = d.space_id
    WHERE t.id = ${turnId}
      AND d.scope_kind = 'space'
      AND d.space_id IS NOT NULL
      AND s.status = 'active'
      AND s.retired_at IS NULL
    LIMIT 1
  `);

  return rows[0]?.ambient_company_knowledge_enabled === true;
}

export async function knowledgeSourcesWithinScope(
  transaction: KnowledgeTransaction,
  sourceProjects: ReadonlySet<string>,
  restrictions: readonly KnowledgeAccessRestriction[],
  opts?: { allowCompanyKnowledge?: boolean },
): Promise<boolean> {
  const allowCompanyKnowledge = opts?.allowCompanyKnowledge === true;
  const dependencyIds = new Set<string>();

  for (const restriction of restrictions) {
    if (restriction.kind === "record") {
      dependencyIds.add(restriction.recordId);
    } else if (restriction.kind === "company") {
      if (!allowCompanyKnowledge) return false;
    } else if (
      !("projectId" in restriction) ||
      !sourceProjects.has(restriction.projectId)
    ) {
      return false;
    }
  }
  if (dependencyIds.size > 0) {
    const { rows } = await transaction.execute(sql`
      SELECT id, project_id, company_id FROM brain_items
      WHERE id IN (${sql.join(
        [...dependencyIds].map((id) => sql`${id}`),
        sql`, `,
      )})
    `);

    if (rows.length !== dependencyIds.size) return false;

    for (const row of rows) {
      if (typeof row.project_id === "string") {
        if (!sourceProjects.has(row.project_id)) return false;
      } else if (
        row.project_id === null &&
        typeof row.company_id === "string"
      ) {
        if (!allowCompanyKnowledge) return false;
      } else {
        return false;
      }
    }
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
  opts?: { allowCompanyKnowledge?: boolean },
): Promise<void> {
  const allowCompanyKnowledge =
    opts?.allowCompanyKnowledge ??
    (sources.some((s) => s.owner.kind === "company")
      ? await isSpaceCompanyKnowledgeEnabled(transaction, consumer.turnId)
      : false);

  if (
    !(await knowledgeSourcesWithinScope(
      transaction,
      new Set(selectedProjectIds),
      sources.flatMap(({ restrictions }) => restrictions),
      { allowCompanyKnowledge },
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
        inArray(spaceDiscussionTurnSources.restrictionClass, [
          "knowledge_read",
          "company_knowledge_read",
        ]),
      ),
    );
  const seen = new Set(existing.map(({ digest }) => digest));
  const additions: (typeof spaceDiscussionTurnSources.$inferInsert)[] = [];

  for (const { id, revision, owner, restrictions } of sources) {
    if (owner.kind === "project") {
      if (!selectedProjectIds.includes(owner.projectId))
        throw unavailableKnowledgeReference();
    } else if (owner.kind === "company") {
      if (!allowCompanyKnowledge) throw unavailableKnowledgeReference();
    } else {
      throw unavailableKnowledgeReference();
    }

    const knowledgeRestrictions = canonicalKnowledgeRestrictions(restrictions);
    const sourceDigest = contentDigest({ id, revision, knowledgeRestrictions });

    if (seen.has(sourceDigest)) continue;
    seen.add(sourceDigest);
    additions.push({
      turnId: consumer.turnId,
      projectId: owner.kind === "project" ? owner.projectId : null,
      sourceKind: owner.kind === "project" ? "brain" : "company_knowledge",
      sourceId: id,
      sourceRevision: String(revision),
      sourceDigest,
      restrictionClass:
        owner.kind === "project" ? "knowledge_read" : "company_knowledge_read",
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
