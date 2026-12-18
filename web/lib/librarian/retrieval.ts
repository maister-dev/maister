import "server-only";

import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { Db } from "@/lib/execution-host/db";
import type { ComposerMessage, ComposerRevisioned } from "./composer";
import type { LibrarianSubject } from "./types";

import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  librarianMessageSources,
  librarianProjectSources,
  librarianSummaryReceiptId,
  readLibrarianMemorySources,
  visibleLibrarianCapture,
  visibleLibrarianTurnSources,
} from "./disclosed-context";
import { memoryContentDigest } from "./memory";
import { queueLibrarianSummary } from "./summary";

import {
  assembleAmbientMemoryContext,
  type AmbientContextDb,
  type AmbientMemoryBundle,
} from "@/lib/brain/ambient-context";
import {
  buildFtsMatchPredicateSql,
  buildFtsRankSql,
  buildMultilingualTsQuerySql,
  buildTrigramPredicateSql,
  buildTrigramRankSql,
  fuseRrfRankings,
  normalizeSearchQuery,
  type RrfLegCandidate,
} from "@/lib/brain/hybrid-search";
import {
  librarianMemoryItemRevisions,
  librarianMemoryItems,
  librarianMemoryReadReceipts,
  librarianMemoryTombstones,
  librarianConversations,
  librarianMessages,
  librarianSegmentSummaries,
  librarianTurns,
  platformRuntimeSettings,
  projects,
  users,
} from "@/lib/db/schema";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { personalMemoryDependenciesReadable } from "@/lib/personal-memory/dependencies";

const log = pino({
  name: "librarian.retrieval",
  level: process.env.LOG_LEVEL ?? "info",
});

const LIBRARIAN_AMBIENT_MIN_RRF_FLOOR = 0.25;
const MAX_LIBRARIAN_PROJECT_SCOPES = 20;

const PERSONAL_DIRECTIVE_EN_RE =
  /^(?:(?:hey|hi|ok|okay|please),?\s+)*(?:remember(?:\s+that)?|memorize(?:\s+that)?|keep\s+in\s+mind(?:\s+that)?|note(?:\s+that|\s+down)?\s*:?|save\s+(?:this\s+)?to\s+(?:my\s+)?memory|don'?t\s+forget(?:\s+that)?|never\s+forget(?:\s+that)?|forget(?:\s+(?:that|about|my))?)\b/iu;

const PERSONAL_DIRECTIVE_RU_RE =
  /^(?:(?:привет|пожалуйста|слушай),?\s+)*(?:запомни(?:\s*,?\s*что|\s*:)?|запиши(?:\s+в\s+память)?|учти(?:\s*,?\s*что)?|имей\s+в\s+виду(?:\s*,?\s*что)?|не\s+забудь(?:\s*,?\s*что)?|забудь(?:\s+про|\s*,?\s*что)?|сохрани\s+в\s+(?:личную\s+)?память)(?=$|[^\p{L}\p{N}_])/iu;

const WORKSPACE_SUBJECT_EN_RE =
  /\b(?:project|projects|workspace|workspaces|repo|repository|repositories|codebase|task|tasks|run|runs|flow|flows|sprint|branch|pull\s+request|knowledge|brain|runbook|company|space|spaces|initiative|initiatives|ticket|tickets|stand|stands)\b/iu;

const WORKSPACE_SUBJECT_RU_RE =
  /(?:^|[^\p{L}\p{N}_])(?:проект\p{L}*|репозитор\p{L}*|задач\p{L}*|запуск\p{L}*|ран(?:а|у|ом|е|ы|ов|ам|ами|ах)?|воркспейс\p{L}*|пространств\p{L}*|знани\p{L}*|баз\p{L}*\s+знани\p{L}*|ранбук\p{L}*|инцидент\p{L}*|стенд\p{L}*|ветк\p{L}*|коммит\p{L}*|кодов\p{L}*\s+баз\p{L}*|компан\p{L}*)(?=$|[^\p{L}\p{N}_])/iu;

const TASK_KEY_RE = /\b[A-Z]{2,10}-\d+\b/u;
const FILE_OR_CODE_PATH_RE =
  /(?:\/[\w.-]+){2,}|\b[\w.-]+\.(?:ts|tsx|js|jsx|mjs|py|sql|yaml|yml|md|json)\b/iu;

const CONVERSATIONAL_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "how",
  "what",
  "why",
  "where",
  "when",
  "who",
  "which",
  "do",
  "does",
  "did",
  "can",
  "could",
  "should",
  "would",
  "will",
  "is",
  "are",
  "was",
  "were",
  "we",
  "you",
  "i",
  "our",
  "my",
  "your",
  "please",
  "tell",
  "me",
  "about",
  "explain",
  "check",
  "show",
  "find",
  "get",
  "use",
  "in",
  "on",
  "at",
  "to",
  "for",
  "of",
  "with",
  "and",
  "or",
  "как",
  "что",
  "почему",
  "зачем",
  "где",
  "когда",
  "кто",
  "какой",
  "какая",
  "какие",
  "ли",
  "мы",
  "нам",
  "нас",
  "вы",
  "вам",
  "я",
  "мне",
  "наш",
  "наша",
  "наши",
  "мой",
  "моя",
  "пожалуйста",
  "расскажи",
  "покажи",
  "проверь",
  "объясни",
  "найди",
  "про",
  "для",
  "при",
  "или",
  "и",
  "в",
  "на",
  "о",
  "об",
  "с",
]);

function extractAmbientSearchQuery(text: string): string {
  const trimmed = text.normalize("NFC").trim();

  if (trimmed.length === 0) return "";

  const tokens = trimmed
    .split(/\s+/u)
    .map((tok) => tok.replace(/^[?!.,:;()[\]"'«»]+|[?!.,:;()[\]"'«»]+$/gu, ""))
    .filter((tok) => tok.length > 0);
  const filtered = tokens.filter(
    (tok) => !CONVERSATIONAL_STOPWORDS.has(tok.toLowerCase()),
  );

  return (filtered.length > 0 ? filtered : tokens).join(" ");
}

/**
 * Pure ADR-213 intent classifier: returns true ONLY for explicit EN/RU personal
 * memory directives (`remember`/`forget`/`запомни`/`забудь`) with no workspace,
 * project, knowledge, task, code, or company subject.
 */
export function isPurePersonalMemoryDirective(
  text: string,
  subject?: LibrarianSubject | null,
): boolean {
  if (
    subject &&
    ((typeof subject.projectSlug === "string" &&
      subject.projectSlug.trim().length > 0) ||
      (Array.isArray(subject.taskIds) && subject.taskIds.length > 0) ||
      (typeof subject.runId === "string" && subject.runId.trim().length > 0))
  ) {
    return false;
  }

  const trimmed = text.normalize("NFC").trim();

  if (trimmed.length === 0) return false;

  const matchesDirective =
    PERSONAL_DIRECTIVE_EN_RE.test(trimmed) ||
    PERSONAL_DIRECTIVE_RU_RE.test(trimmed);

  if (!matchesDirective) return false;

  if (
    WORKSPACE_SUBJECT_EN_RE.test(trimmed) ||
    WORKSPACE_SUBJECT_RU_RE.test(trimmed) ||
    TASK_KEY_RE.test(trimmed) ||
    FILE_OR_CODE_PATH_RE.test(trimmed)
  ) {
    return false;
  }

  return true;
}

export async function isAmbientMemoryEnabledForLibrarian(
  db: Db,
  projectId: string | null,
): Promise<boolean> {
  const [platformRow] = await db
    .select({
      ambientMemoryEnabled: platformRuntimeSettings.ambientMemoryEnabled,
    })
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"))
    .limit(1);
  const platformDefault =
    platformRow?.ambientMemoryEnabled === false ? false : true;

  if (!platformDefault) return false;
  if (!projectId) return true;

  const [projectRow] = await db
    .select({ ambientMemoryEnabled: projects.ambientMemoryEnabled })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);

  if (projectRow?.ambientMemoryEnabled === false) return false;
  if (projectRow?.ambientMemoryEnabled === true) return true;

  return platformDefault;
}

export async function prefetchLibrarianWorkspaceBrain(
  db: Db,
  turnId: string,
): Promise<AmbientMemoryBundle | null> {
  const startedAt = Date.now();
  const [row] = await db
    .select({
      turnVariant: librarianTurns.variant,
      userId: librarianConversations.userId,
      userRole: users.role,
      messageBody: librarianMessages.body,
      subject: librarianMessages.subject,
    })
    .from(librarianTurns)
    .innerJoin(
      librarianConversations,
      eq(librarianConversations.id, librarianTurns.conversationId),
    )
    .innerJoin(users, eq(users.id, librarianConversations.userId))
    .innerJoin(
      librarianMessages,
      eq(librarianMessages.id, librarianTurns.messageId),
    )
    .where(eq(librarianTurns.id, turnId))
    .limit(1);

  if (!row || row.turnVariant !== "owner_message") return null;

  const subject = (row.subject ?? null) as LibrarianSubject | null;

  if (subject?.includeWorkspaceKnowledge === false) {
    log.debug(
      { turnId, skippedReason: "include_workspace_knowledge_false" },
      "[LibrarianRetrieval.ambient] skipped workspace Brain prefetch",
    );

    return null;
  }

  if (isPurePersonalMemoryDirective(row.messageBody, subject)) {
    log.debug(
      { turnId, skippedReason: "pure_personal_directive" },
      "[LibrarianRetrieval.ambient] skipped workspace Brain prefetch",
    );

    return null;
  }

  const visibleIds = await getVisibleProjectIds(row.userId, row.userRole, db);
  const visibleProjects =
    visibleIds.length > 0
      ? await db
          .select({
            id: projects.id,
            slug: projects.slug,
            brainEnabled: projects.brainEnabled,
            ambientMemoryEnabled: projects.ambientMemoryEnabled,
          })
          .from(projects)
          .where(inArray(projects.id, visibleIds))
      : [];

  const subjectProject =
    typeof subject?.projectSlug === "string" && subject.projectSlug.length > 0
      ? (visibleProjects.find((p) => p.slug === subject.projectSlug) ?? null)
      : null;

  const ambientEnabled = await isAmbientMemoryEnabledForLibrarian(
    db,
    subjectProject?.id ?? null,
  );

  if (!ambientEnabled) {
    log.debug(
      { turnId, skippedReason: "ambient_disabled" },
      "[LibrarianRetrieval.ambient] skipped workspace Brain prefetch",
    );

    return null;
  }

  const eligibleProjects = visibleProjects.filter(
    (p) => p.brainEnabled && p.ambientMemoryEnabled !== false,
  );
  const orderedProjects = subjectProject
    ? [
        ...eligibleProjects.filter((p) => p.id === subjectProject.id),
        ...eligibleProjects.filter((p) => p.id !== subjectProject.id),
      ]
    : eligibleProjects;
  const projectScopes = orderedProjects
    .slice(0, MAX_LIBRARIAN_PROJECT_SCOPES)
    .map((p) => ({ projectId: p.id, slug: p.slug }));

  const companyRes = await db.execute(sql`SELECT id FROM companies LIMIT 1`);
  const companyId =
    typeof companyRes.rows[0]?.id === "string"
      ? companyRes.rows[0].id
      : undefined;

  const ambientQuery = extractAmbientSearchQuery(row.messageBody);

  const bundle = await assembleAmbientMemoryContext({
    db: db as unknown as AmbientContextDb,
    anchor: { surface: "librarian", librarianTurnId: turnId },
    actor: {
      type: "user",
      id: row.userId,
      userId: row.userId,
      role: row.userRole,
    },
    queryText: ambientQuery,
    minRrfFloor: LIBRARIAN_AMBIENT_MIN_RRF_FLOOR,
    projectScopes,
    ...(companyId ? { companyScope: { companyId } } : {}),
    persistSnapshot: false,
  });

  log.info(
    {
      turnId,
      projectScopeCount: projectScopes.length,
      hasCompanyScope: Boolean(companyId),
      factCount: bundle.facts.length,
      retrievalMode: bundle.retrievalMode,
      skippedReason: bundle.skippedReason ?? null,
      durationMs: Date.now() - startedAt,
    },
    "[LibrarianRetrieval.ambient] workspace Brain prefetch finished",
  );

  return bundle.facts.length > 0 ? bundle : null;
}

async function rankPersonalMemoryIds(
  tx: Db,
  ownerId: string,
  accessibleIds: readonly string[],
  queryText: string,
): Promise<Map<string, bigint>> {
  const scores = new Map<string, bigint>();

  if (accessibleIds.length === 0) return scores;

  const normalized = normalizeSearchQuery(queryText);

  if (normalized.isEmpty) return scores;

  const tsQuery = buildMultilingualTsQuerySql(normalized);
  const idList = sql.join(
    accessibleIds.map((id) => sql`${id}`),
    sql`, `,
  );

  const ftsCandidates: RrfLegCandidate[] = [];

  if (tsQuery) {
    const tsvExpr = sql`public.maister_build_multilingual_tsv('', r.content, '', '')`;
    const ftsPred = buildFtsMatchPredicateSql(tsvExpr, tsQuery);
    const ftsRank = buildFtsRankSql(tsvExpr, tsQuery);
    const ftsRes = await tx.execute(sql`
      SELECT i.id, i.updated_at AS created_at, ${ftsRank} AS leg_score
      FROM librarian_memory_items i
      JOIN librarian_memory_item_revisions r
        ON r.item_id = i.id AND r.revision = i.revision
      WHERE i.user_id = ${ownerId}
        AND i.id IN (${idList})
        AND ${ftsPred}
      ORDER BY leg_score DESC, i.updated_at DESC, i.id DESC
      LIMIT 50
    `);

    for (const row of ftsRes.rows) {
      ftsCandidates.push({
        id: String(row.id),
        createdAt: row.created_at as Date | string,
        legScore: Number(row.leg_score ?? 0),
      });
    }
  }

  const trgmCandidates: RrfLegCandidate[] = [];

  if (normalized.trigramQuery.length > 0) {
    const trgmCols = [sql`left(r.content, 4000)`];
    const trgmPred = buildTrigramPredicateSql(
      trgmCols,
      normalized.trigramQuery,
    );
    const trgmRank = buildTrigramRankSql(trgmCols, normalized.trigramQuery);
    const trgmRes = await tx.execute(sql`
      SELECT i.id, i.updated_at AS created_at, ${trgmRank} AS leg_score
      FROM librarian_memory_items i
      JOIN librarian_memory_item_revisions r
        ON r.item_id = i.id AND r.revision = i.revision
      WHERE i.user_id = ${ownerId}
        AND i.id IN (${idList})
        AND ${trgmPred}
      ORDER BY leg_score DESC, i.updated_at DESC, i.id DESC
      LIMIT 50
    `);

    for (const row of trgmRes.rows) {
      trgmCandidates.push({
        id: String(row.id),
        createdAt: row.created_at as Date | string,
        legScore: Number(row.leg_score ?? 0),
      });
    }
  }

  if (ftsCandidates.length === 0 && trgmCandidates.length === 0) {
    return scores;
  }

  const fused = fuseRrfRankings(
    [
      { leg: "fts", items: ftsCandidates },
      { leg: "trigram", items: trgmCandidates },
    ],
    { activeLegs: ["fts", "trigram"] },
  );

  for (const hit of fused) {
    scores.set(hit.id, hit.scoreScaled);
  }

  return scores;
}

export async function retrieveLibrarianContext(
  tx: Db,
  input: {
    ownerId: string;
    segmentId: string;
    beforeSeq: bigint;
    forgetGeneration: number;
    historyGeneration: number;
    useMemory: boolean;
    queryText?: string;
    includeWorkspaceKnowledge?: boolean;
  },
): Promise<{
  history: ComposerMessage[];
  summaries: ComposerRevisioned[];
  memoryItems: ComposerRevisioned[];
  guardedHistory: boolean;
  sourceMessages: ReadonlyMap<string, readonly KnowledgeAccessRestriction[]>;
  sourceSummaries: ReadonlyMap<string, readonly KnowledgeAccessRestriction[]>;
  sourceMemoryItems: ReadonlyMap<string, readonly KnowledgeAccessRestriction[]>;
}> {
  const [owner] = await tx
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, input.ownerId));
  const visible = new Set(
    owner ? await getVisibleProjectIds(input.ownerId, owner.role, tx) : [],
  );
  const historyRows = await tx
    .select({
      id: librarianMessages.id,
      seq: librarianMessages.seq,
      authorKind: librarianMessages.authorKind,
      body: librarianMessages.body,
      sourceProjectIds: librarianMessages.sourceProjectIds,
      turnId: librarianMessages.turnId,
    })
    .from(librarianMessages)
    .where(
      and(
        eq(librarianMessages.segmentId, input.segmentId),
        lte(librarianMessages.seq, input.beforeSeq - 1n),
        inArray(librarianMessages.authorKind, ["owner", "librarian", "update"]),
        inArray(librarianMessages.deliveryState, ["accepted", "processed"]),
      ),
    )
    .orderBy(asc(librarianMessages.seq));
  const disclosures = await visibleLibrarianTurnSources(
    tx,
    input.ownerId,
    historyRows.flatMap(({ turnId }) => (turnId ? [turnId] : [])),
  );
  const sourceMessages = new Map<
    string,
    readonly KnowledgeAccessRestriction[]
  >();

  const visibleHistory = historyRows.filter((row) => {
    const sources = librarianMessageSources(row, disclosures);

    if (
      !sources ||
      (row.authorKind !== "owner" &&
        row.sourceProjectIds.some((id) => !visible.has(id)))
    )
      return false;
    if (sources.length > 0) sourceMessages.set(row.id, sources);

    return true;
  }) as ComposerMessage[];

  const summaryRows = await tx
    .select()
    .from(librarianSegmentSummaries)
    .where(
      and(
        eq(librarianSegmentSummaries.segmentId, input.segmentId),
        eq(librarianSegmentSummaries.forgetGeneration, input.forgetGeneration),
        eq(
          librarianSegmentSummaries.historyGeneration,
          input.historyGeneration,
        ),
        isNull(librarianSegmentSummaries.invalidatedAt),
        lte(librarianSegmentSummaries.toSeq, input.beforeSeq - 1n),
      ),
    )
    .orderBy(asc(librarianSegmentSummaries.fromSeq));
  const tombstones = await tx
    .select({ digest: librarianMemoryTombstones.contentDigest })
    .from(librarianMemoryTombstones)
    .where(eq(librarianMemoryTombstones.userId, input.ownerId));
  const forgotten = new Set(tombstones.map((row) => row.digest));
  const summaries: ComposerRevisioned[] = [];
  const sourceSummaries = new Map<
    string,
    readonly KnowledgeAccessRestriction[]
  >();
  let dropped = historyRows.length - visibleHistory.length;
  let coveredToSeq = 0n;
  let invalidated = 0;
  const summaryMemory = await readLibrarianMemorySources(
    tx,
    input.ownerId,
    summaryRows.map((row) => librarianSummaryReceiptId(row.id)),
  );

  for (const row of summaryRows) {
    const personal = summaryMemory.get(librarianSummaryReceiptId(row.id));
    const sources = await visibleLibrarianCapture(
      tx,
      input.ownerId,
      row.knowledgeAccess,
    );

    if (
      sources === null ||
      personal === null ||
      personal?.some(({ projectId }) => !visible.has(projectId))
    ) {
      dropped += 1;
      continue;
    }
    if (row.sourceProjectIds.some((id) => !visible.has(id))) {
      await tx
        .update(librarianSegmentSummaries)
        .set({ invalidatedAt: new Date() })
        .where(eq(librarianSegmentSummaries.id, row.id));
      dropped += 1;
      invalidated += 1;
      continue;
    }
    const summarySources = [
      ...sources,
      ...(personal ?? []),
      ...librarianProjectSources(row.sourceProjectIds),
    ];

    if (summarySources.length > 0) sourceSummaries.set(row.id, summarySources);
    const kept = {
      decisions: row.content.decisions.filter(
        (value) => !forgotten.has(memoryContentDigest(value)),
      ),
      proposals: row.content.proposals.filter(
        (value) => !forgotten.has(memoryContentDigest(value)),
      ),
      uncertainties: row.content.uncertainties.filter(
        (value) => !forgotten.has(memoryContentDigest(value)),
      ),
    };

    summaries.push({
      id: row.id,
      revision: row.revision,
      text: JSON.stringify({
        fromSeq: row.fromSeq.toString(),
        toSeq: row.toSeq.toString(),
        ...kept,
      }),
    });
    if (row.toSeq > coveredToSeq) coveredToSeq = row.toSeq;
  }
  if (invalidated > 0) {
    const [conversation] = await tx
      .select()
      .from(librarianConversations)
      .where(eq(librarianConversations.userId, input.ownerId));

    if (conversation)
      await queueLibrarianSummary(tx, conversation, input.segmentId);
  }
  const history = visibleHistory.filter((row) => row.seq > coveredToSeq);
  const memoryRows = input.useMemory
    ? await tx
        .select()
        .from(librarianMemoryItems)
        .where(
          and(
            eq(librarianMemoryItems.userId, input.ownerId),
            isNull(librarianMemoryItems.forgottenAt),
            personalMemoryDependenciesReadable(
              librarianMemoryItems.sourceRefs,
              librarianMemoryItems.userId,
            ),
          ),
        )
    : [];
  const accessible = memoryRows.filter(
    (row) =>
      (!row.validUntil || row.validUntil > new Date()) &&
      row.sourceProjectIds.every((id) => visible.has(id)) &&
      (!row.projectId || visible.has(row.projectId)),
  );

  dropped += memoryRows.length - accessible.length;

  let rankedScores = new Map<string, bigint>();

  if (
    input.useMemory &&
    accessible.length > 1 &&
    input.queryText &&
    input.queryText.trim().length > 0
  ) {
    rankedScores = await rankPersonalMemoryIds(
      tx,
      input.ownerId,
      accessible.map((row) => row.id),
      input.queryText,
    );
  }

  const orderedAccessible = [...accessible].sort((a, b) => {
    const scoreA = rankedScores.get(a.id) ?? 0n;
    const scoreB = rankedScores.get(b.id) ?? 0n;

    if (scoreA !== scoreB) return scoreB > scoreA ? 1 : -1;
    const timeDiff = b.updatedAt.getTime() - a.updatedAt.getTime();

    if (timeDiff !== 0) return timeDiff;

    return a.id.localeCompare(b.id);
  });

  const revisions =
    orderedAccessible.length > 0
      ? await tx
          .select()
          .from(librarianMemoryItemRevisions)
          .where(
            inArray(
              librarianMemoryItemRevisions.itemId,
              orderedAccessible.map((row) => row.id),
            ),
          )
      : [];
  const contentByRevision = new Map(
    revisions.map((row) => [`${row.itemId}:${row.revision}`, row.content]),
  );
  const sourceMemoryItems = new Map<
    string,
    readonly KnowledgeAccessRestriction[]
  >();
  const memoryItems = orderedAccessible.map((row) => {
    const text = contentByRevision.get(`${row.id}:${row.revision}`);
    const sources = librarianProjectSources(
      row.projectId
        ? [...row.sourceProjectIds, row.projectId]
        : row.sourceProjectIds,
    );

    if (!text)
      throw new Error(`memory revision ${row.id}:${row.revision} missing`);
    if (sources.length > 0) sourceMemoryItems.set(row.id, sources);

    return { id: row.id, revision: row.revision, text };
  });

  log.debug(
    {
      ownerId: input.ownerId,
      dropped,
      history: history.length,
      summaries: summaries.length,
      memory: memoryItems.length,
      rankedMatchCount: rankedScores.size,
    },
    "[LibrarianRetrieval.ambient] librarian context retrieved",
  );

  // Keep the knowledge probe eligible for the partial segment index. A
  // receipt alone also guards history, even on a turn with no capture.
  const segment = eq(librarianTurns.segmentId, input.segmentId);
  const [guardedTurn] = await tx
    .select({ id: librarianTurns.id })
    .from(librarianTurns)
    .where(and(segment, isNotNull(librarianTurns.knowledgeAccess)))
    .unionAll(
      tx
        .select({ id: librarianTurns.id })
        .from(librarianTurns)
        .innerJoin(
          librarianMemoryReadReceipts,
          eq(librarianMemoryReadReceipts.turnId, librarianTurns.id),
        )
        .where(
          and(
            segment,
            eq(librarianMemoryReadReceipts.userId, input.ownerId),
            eq(librarianMemoryReadReceipts.consumerKind, "librarian"),
            eq(librarianMemoryReadReceipts.consumerId, librarianTurns.id),
          ),
        ),
    )
    .limit(1);

  return {
    history,
    summaries,
    memoryItems,
    guardedHistory:
      guardedTurn !== undefined || visibleHistory.length < historyRows.length,
    sourceMessages,
    sourceSummaries,
    sourceMemoryItems,
  };
}
