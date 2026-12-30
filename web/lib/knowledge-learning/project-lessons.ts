import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { ScratchLessonWitnessOrigin } from "@/lib/brain/lesson-source-authority";
import type { DecisionEpisode } from "./decision-history";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { createTwoFilesPatch } from "diff";
import pino from "pino";
import { z } from "zod";

import {
  readExactTaskDecisionSources,
  readExactTaskRunEvidence,
  readTaskRunDecisionHistory,
  decisionEpisode,
} from "./decision-history";
import {
  distillLessonPacket,
  lessonContent,
  requireLessonProvider,
} from "./distill-packet";
import {
  lockScratchEvidence,
  readScratchEvidence,
  scratchSelectedEvidenceSchema,
} from "./scratch-evidence";

import {
  authorizeKnowledge,
  resolveKnowledgePrincipal,
} from "@/lib/brain/knowledge-access";
import { inspectKnowledgeProposal } from "@/lib/brain/knowledge-proposal-read";
import { createKnowledgeProposalInTransaction } from "@/lib/brain/knowledge-proposals";
import { readKnowledgeRecord } from "@/lib/brain/knowledge-records";
import {
  canonicalKnowledgeRestrictions,
  lockKnowledgeWriteConsumer,
  configureKnowledgeReadExecution,
} from "@/lib/brain/knowledge-disclosure";
import { knowledgeReadPolicyCte } from "@/lib/brain/knowledge-query-policy";
import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";
import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { retainSourceCapture } from "@/lib/brain/knowledge-source-capture";
import { authorizeWorkspaceRun } from "@/lib/brain/knowledge-workspace-sources";
import { knowledgeRestrictionsSchema } from "@/lib/company/types";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { parseCursorPayload, signCursorPayload } from "@/lib/keyset-cursor";
import {
  readMemoryAuthoringRevision,
  readMemoryAuthoringSettings,
} from "@/lib/memory-authoring/settings";
import { lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";
import { TERMINAL_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { truncateUtf16 } from "@/lib/utf8";

const log = pino({
  name: "knowledge-learning.project-lessons",
  level: process.env.LOG_LEVEL ?? "info",
});
const namespace = "maister.lesson-preview.project.v1";
const key = decisionEpisode.shape.key;
const targetSchema = z.strictObject({
  id: z.string(),
  revision: z.number().int().positive(),
  title: z.string(),
  assertion: z.string(),
});
const saved = z.object({
  evidence: decisionEpisode.shape.evidence,
  sourceRestrictions: knowledgeRestrictionsSchema.optional(),
  guideRevision: z.string(),
  language: z.enum(["en", "ru"]),
  proposed: lessonContent.nullable(),
  target: targetSchema.nullable(),
});
const generation = z.object({
  state: z.enum(["pending", "ready", "insufficient"]),
  candidate: saved.nullable(),
  proposal_id: z.string().nullable(),
  candidate_version: z.number(),
});
const previewSchema = z.object({
  runId: z.string(),
  userId: z.string(),
  keys: z.array(key).max(12),
  versions: z.array(z.number().int().positive()).max(12),
  until: z.number(),
  scratch: scratchSelectedEvidenceSchema.optional(),
});

export const projectLessonSelection = z.strictObject({
  previewToken: z.string().min(1).max(2048),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
  selected: z
    .array(z.strictObject({ candidateId: key }))
    .min(1)
    .max(12),
});
type ProposalSelection = z.infer<typeof projectLessonSelection>;
type Actor = Readonly<{
  runId: string;
  userId: string;
  automaticGeneration?: string;
  scratch?: z.infer<typeof scratchSelectedEvidenceSchema>;
}>;

function unavailable(): MaisterError {
  return new MaisterError("PRECONDITION", "Run evidence is not eligible.", {
    details: { reason: "lesson_source_ineligible" },
  });
}

function stalePreview(): MaisterError {
  return new MaisterError("CONFLICT", "Refresh the lesson preview", {
    details: { reason: "stale_lesson_preview" },
  });
}

async function authorizeTaskEvidence(tx: SqlTransaction, actor: Actor) {
  await configureKnowledgeReadExecution(tx, "user");
  if (actor.scratch) {
    const run = await lockScratchEvidence(tx, actor, "project");

    if (!run.project_id) throw unavailable();
    const owner = { kind: "project" as const, projectId: run.project_id };
    const principal = { kind: "user" as const, userId: actor.userId };
    const authority = await authorizeKnowledge(
      tx,
      principal,
      owner,
      "knowledge:propose",
    );
    const [project] = (
      await tx.execute(
        sql`SELECT knowledge_language FROM projects WHERE id=${run.project_id} FOR SHARE`,
      )
    ).rows;

    return {
      owner,
      principal,
      authority,
      restrictions: canonicalKnowledgeRestrictions([
        owner,
        ...run.sourceRestrictions,
      ]),
      language:
        project?.knowledge_language === "en" ||
        project?.knowledge_language === "ru"
          ? project.knowledge_language
          : null,
    };
  }
  const [row] = (
    await tx.execute(sql`
    SELECT r.project_id,r.task_id,r.status,r.run_kind,p.knowledge_language,p.brain_enabled,
      p.lesson_suggestion_generation,r.lesson_suggestion_generation AS run_generation
    FROM runs r JOIN projects p ON p.id=r.project_id AND p.archived_at IS NULL
    WHERE r.id=${actor.runId} AND r.agent_conversation_id IS NULL FOR SHARE OF r,p
  `)
  ).rows;

  if (
    typeof row?.project_id !== "string" ||
    typeof row.task_id !== "string" ||
    row.run_kind === "scratch"
  )
    throw unavailable();
  if (
    !([...TERMINAL_RUN_STATUSES, "Review"] as readonly unknown[]).includes(
      row.status,
    )
  )
    throw unavailable();
  if (
    actor.automaticGeneration &&
    (row.brain_enabled !== true ||
      row.lesson_suggestion_generation !== actor.automaticGeneration ||
      row.run_generation !== actor.automaticGeneration)
  )
    throw unavailable();
  const owner = { kind: "project" as const, projectId: row.project_id };
  const principal = { kind: "user" as const, userId: actor.userId };
  const authority = await authorizeKnowledge(
    tx,
    principal,
    owner,
    "knowledge:propose",
  );

  if (!(await lockProjectRepositoryReadGrant(tx, row.project_id, actor.userId)))
    throw new MaisterError("UNAUTHORIZED", "Run evidence is unavailable");
  const source = await authorizeWorkspaceRun(tx, principal, owner, actor.runId);

  log.debug(
    { runId: actor.runId, restrictionCount: source.restrictions.length },
    "[FIX:task-lesson-source] authorized full Run source closure",
  );

  return {
    owner,
    principal,
    authority,
    restrictions: canonicalKnowledgeRestrictions([
      owner,
      ...source.restrictions,
    ]),
    language:
      row.knowledge_language === "en" || row.knowledge_language === "ru"
        ? row.knowledge_language
        : null,
  };
}

async function readLessonEpisodes(
  tx: SqlTransaction,
  actor: Actor,
): Promise<DecisionEpisode[]> {
  if (!actor.scratch) return readTaskRunDecisionHistory(tx, actor.runId);
  const entries = await readScratchEvidence(
    tx,
    actor,
    "project",
    actor.scratch,
  );

  return entries.map(({ key, kind, identity, href, excerpt, digest }) => ({
    key,
    evidence: [{ kind, identity, href, excerpt, digest }],
  }));
}

async function authorizeCandidateEvidence(
  tx: SqlTransaction,
  actor: Actor,
  candidate: z.infer<typeof saved>,
  access: Awaited<ReturnType<typeof authorizeTaskEvidence>>,
): Promise<readonly KnowledgeAccessRestriction[]> {
  const restrictions = canonicalKnowledgeRestrictions([
    ...(candidate.sourceRestrictions ?? []),
    ...access.restrictions,
  ]);

  await authorizeSourceRestrictions(tx, access.principal, restrictions);
  const current = actor.scratch
    ? (await readLessonEpisodes(tx, actor)).flatMap(({ evidence }) => evidence)
    : await readExactTaskRunEvidence(
        tx,
        actor.runId,
        candidate.evidence.map(({ identity }) => identity),
      );

  if (
    !candidate.evidence.every((entry) =>
      current.some(
        (source) =>
          entry.identity === source.identity &&
          entry.excerpt === source.excerpt &&
          entry.digest === source.digest,
      ),
    )
  ) {
    log.debug(
      { runId: actor.runId, evidenceCount: candidate.evidence.length },
      "[FIX:task-lesson-source] retained decision evidence changed",
    );
    throw unavailable();
  }

  return restrictions;
}

async function chooseTarget(
  tx: SqlTransaction,
  actor: Actor,
  projectId: string,
  title: string,
  existingId?: string,
) {
  const principal = { kind: "user" as const, userId: actor.userId };
  const identity = await resolveKnowledgePrincipal(
    tx,
    principal,
    "knowledge:read",
  );
  const match = existingId
    ? sql`i.id=${existingId}`
    : sql`normalize(lower(btrim(i.title)),NFC)=${title.trim().toLowerCase().normalize("NFC")}`;
  const gate = knowledgeReadPolicyCte(
    identity,
    sql`i.project_id=${projectId} AND i.status='active' AND i.kind='lesson' AND ${match}`,
  );
  const { rows } = await tx.execute(
    sql`${gate} SELECT id,current_revision FROM knowledge_readable_records ORDER BY id LIMIT 2`,
  );
  const row = rows[0];

  if (
    rows.length !== 1 ||
    typeof row?.id !== "string" ||
    typeof row.current_revision !== "number"
  )
    return null;
  const { record } = await readKnowledgeRecord(tx, principal, {
    recordId: row.id,
    revision: row.current_revision,
  });

  return record.assertionTruncated
    ? null
    : targetSchema.parse({
        id: record.id,
        revision: record.revision,
        title: record.title,
        assertion: record.assertion,
      });
}

async function refreshCandidateTarget(
  tx: SqlTransaction,
  actor: Actor,
  projectId: string,
  episodeKey: string,
  row: z.infer<typeof generation>,
): Promise<z.infer<typeof generation>> {
  const candidate = row.candidate;

  if (!candidate?.proposed) return row;
  if (row.proposal_id) {
    if (candidate.target)
      await readKnowledgeRecord(
        tx,
        { kind: "user", userId: actor.userId },
        {
          recordId: candidate.target.id,
          revision: candidate.target.revision,
        },
      );

    return row;
  }

  const target = await chooseTarget(
    tx,
    actor,
    projectId,
    candidate.proposed.title,
    candidate.target?.id,
  );

  if (
    target?.id === candidate.target?.id &&
    target?.revision === candidate.target?.revision
  )
    return row;
  const next = { ...candidate, target };
  const [updated] = (
    await tx.execute(sql`
    UPDATE brain_lesson_extractions SET candidate=${JSON.stringify(next)}::jsonb,candidate_version=candidate_version+1
    WHERE project_id=${projectId} AND run_id=${actor.runId} AND episode_key=${episodeKey} AND candidate_slot=0
    RETURNING state,candidate,proposal_id,candidate_version
  `)
  ).rows;

  if (!updated) throw unavailable();
  const refreshed = generation.parse(updated);

  log.info(
    { runId: actor.runId, candidateVersion: refreshed.candidate_version },
    "lesson preview target refreshed",
  );

  return refreshed;
}

async function generateCandidate(
  db: Db,
  actor: Actor,
  episode: DecisionEpisode,
) {
  const installation = await readMemoryAuthoringSettings(db);
  const lease = randomUUID();
  const claimed = await db.transaction(async (tx) => {
    const access = await authorizeTaskEvidence(tx, actor);
    const initial = {
      evidence: episode.evidence,
      sourceRestrictions: access.restrictions,
      language: access.language ?? installation.knowledgeLanguage,
      guideRevision: installation.authoringGuide.revision,
      proposed: null,
      target: null,
    };

    await tx.execute(sql`
      INSERT INTO brain_lesson_extractions(project_id,run_id,episode_key,candidate_slot,state,candidate)
      VALUES(${access.owner.projectId},${actor.runId},${episode.key},0,'pending',${JSON.stringify(initial)}::jsonb) ON CONFLICT DO NOTHING
    `);
    const [row] = (
      await tx.execute(sql`
      SELECT state,candidate,proposal_id,candidate_version FROM brain_lesson_extractions
      WHERE project_id=${access.owner.projectId} AND run_id=${actor.runId} AND episode_key=${episode.key} AND candidate_slot=0 FOR UPDATE
    `)
    ).rows;

    if (!row) throw unavailable();
    const retained = generation.parse(row);

    if (retained.state !== "pending") {
      if (retained.candidate?.proposed)
        await authorizeCandidateEvidence(tx, actor, retained.candidate, access);

      return {
        retained: await refreshCandidateTarget(
          tx,
          actor,
          access.owner.projectId,
          episode.key,
          retained,
        ),
        access,
        leased: false,
      };
    }
    const acquired = await tx.execute(sql`
      UPDATE brain_lesson_extractions SET lease_token=${lease},lease_until=clock_timestamp()+interval '3 minutes'
      WHERE project_id=${access.owner.projectId} AND run_id=${actor.runId} AND episode_key=${episode.key} AND candidate_slot=0
        AND (lease_until IS NULL OR lease_until<clock_timestamp()) RETURNING run_id
    `);

    return { retained, access, leased: acquired.rows.length > 0 };
  });

  if (claimed.retained.state !== "pending") return claimed.retained;
  if (!claimed.leased) throw stalePreview();
  const draft = saved.parse(claimed.retained.candidate);

  try {
    const guide = await readMemoryAuthoringRevision(db, draft.guideRevision);
    const complete = await requireLessonProvider(db);
    const proposed = await distillLessonPacket(
      { guide, language: draft.language },
      draft.evidence,
      async (prompt) => {
        await db.transaction(async (tx) => {
          const access = await authorizeTaskEvidence(tx, actor);

          await authorizeCandidateEvidence(tx, actor, draft, access);
        });

        return complete(prompt);
      },
    );

    return await db.transaction(async (tx) => {
      const access = await authorizeTaskEvidence(tx, actor);
      const sourceRestrictions = await authorizeCandidateEvidence(
        tx,
        actor,
        draft,
        access,
      );
      const target = proposed
        ? await chooseTarget(tx, actor, access.owner.projectId, proposed.title)
        : null;
      const next = { ...draft, proposed, target, sourceRestrictions };
      const [row] = (
        await tx.execute(sql`
        UPDATE brain_lesson_extractions SET state=${proposed ? "ready" : "insufficient"},candidate=${JSON.stringify(next)}::jsonb,
          lease_token=NULL,lease_until=NULL WHERE project_id=${access.owner.projectId} AND run_id=${actor.runId}
          AND episode_key=${episode.key} AND candidate_slot=0 AND lease_token=${lease} AND lease_until>clock_timestamp()
        RETURNING state,candidate,proposal_id,candidate_version
      `)
      ).rows;

      if (!row) throw stalePreview();

      return generation.parse(row);
    });
  } catch (error) {
    await db.execute(
      sql`UPDATE brain_lesson_extractions SET lease_token=NULL,lease_until=NULL
        WHERE project_id=${claimed.access.owner.projectId} AND run_id=${actor.runId}
          AND episode_key=${episode.key} AND candidate_slot=0 AND lease_token=${lease}`,
    );
    throw error;
  }
}

export async function previewTaskRunLessons(db: Db, actor: Actor) {
  const episodes = await db.transaction(async (tx) => {
    await authorizeTaskEvidence(tx, actor);

    return (await readLessonEpisodes(tx, actor)).slice(0, 12);
  });
  const candidates = [];
  const retainedRestrictions: z.infer<typeof knowledgeRestrictionsSchema> = [];

  for (const episode of episodes) {
    const row = await generateCandidate(db, actor, episode);
    const candidate = row.candidate;
    const document = candidate?.proposed;

    if (!document || !candidate) continue;
    const target = candidate.target;

    retainedRestrictions.push(...(candidate.sourceRestrictions ?? []));
    candidates.push({
      candidateId: episode.key,
      candidateVersion: row.candidate_version,
      title: document.title,
      ...(target && {
        target: {
          kind: "knowledge" as const,
          id: target.id,
          label: target.title,
          revision: target.revision,
        },
      }),
      diff: truncateUtf16(
        createTwoFilesPatch(
          target?.title ?? "",
          document.title,
          target?.assertion ?? "",
          document.markdown,
        ),
        32000,
      ),
      evidence: candidate.evidence.map(
        ({ identity, digest: _digest, ...entry }) => ({
          ...entry,
          excerpt: truncateUtf16(entry.excerpt, 2000),
          anchor: identity,
        }),
      ),
    });
  }
  await db.transaction(async (tx) => {
    const access = await authorizeTaskEvidence(tx, actor);

    await authorizeSourceRestrictions(
      tx,
      access.principal,
      canonicalKnowledgeRestrictions(retainedRestrictions),
    );
  });

  return candidates.length
    ? {
        outcome: "ready" as const,
        candidates,
        previewToken: signCursorPayload(namespace, {
          ...actor,
          keys: candidates.map(({ candidateId }) => candidateId),
          versions: candidates.map(({ candidateVersion }) => candidateVersion),
          until: Date.now() + 30 * 60_000,
        }),
      }
    : { outcome: "insufficient_evidence" as const, candidates };
}

export async function suggestLessonsFromFinishedTaskRun(
  db: Db,
  runId: string,
): Promise<void> {
  const [row] = (
    await db.execute(sql`
    SELECT r.created_by_user_id,r.lesson_suggestion_generation
    FROM runs r JOIN projects p ON p.id=r.project_id
    WHERE r.id=${runId} AND r.agent_conversation_id IS NULL AND r.task_id IS NOT NULL AND r.run_kind<>'scratch'
      AND p.brain_enabled AND p.archived_at IS NULL
      AND r.lesson_suggestion_generation IS NOT NULL AND r.lesson_suggestion_generation=p.lesson_suggestion_generation
  `)
  ).rows;

  if (
    typeof row?.lesson_suggestion_generation !== "string" ||
    typeof row.created_by_user_id !== "string"
  )
    return;
  const actor = {
    runId,
    userId: row.created_by_user_id,
    automaticGeneration: row.lesson_suggestion_generation,
  };

  for (const attempt of [1, 2]) {
    try {
      const preview = await previewTaskRunLessons(db, actor);

      if (preview.outcome === "ready" && preview.previewToken) {
        await submitTaskRunLessons(db, actor, {
          previewToken: preview.previewToken,
          idempotencyKey: `auto-lessons:${runId}`,
          selected: preview.candidates.map(({ candidateId }) => ({
            candidateId,
          })),
        });
      }

      return;
    } catch (error) {
      if (isRunKnowledgeUnavailable(error)) {
        log.debug(
          { runId, reason: error.details?.reason },
          "[FIX:task-lesson-harvest] skipped Run with unavailable source",
        );

        return;
      }
      if (!isMaisterError(error)) throw error;
      if (
        error.details?.reason === "lesson_source_ineligible" ||
        error.details?.reason === "run_unavailable" ||
        [
          "UNAUTHORIZED",
          "ACCOUNT_INACTIVE",
          "PASSWORD_CHANGE_REQUIRED",
        ].includes(error.code)
      )
        return;
      if (attempt === 2 || error.details?.reason !== "stale_lesson_preview")
        throw error;
      log.debug(
        { runId, attempt },
        "retrying automatic lesson after a concurrent edit",
      );
    }
  }
}

export async function submitTaskRunLessons(
  db: Db,
  session: Actor,
  input: ProposalSelection,
  surface: "task" | "scratch" = "task",
) {
  const parsed = previewSchema.safeParse(
    parseCursorPayload(namespace, input.previewToken),
  );

  if (!parsed.success) throw stalePreview();
  const preview = parsed.data;
  const actor = { ...session, scratch: preview.scratch };

  if ((surface === "scratch") !== !!actor.scratch) throw unavailable();
  const selected = [
    ...new Set(input.selected.map(({ candidateId }) => candidateId)),
  ].sort();

  if (
    preview.runId !== actor.runId ||
    preview.userId !== actor.userId ||
    preview.until < Date.now() ||
    selected.some((candidateId) => !preview.keys.includes(candidateId))
  )
    throw stalePreview();

  return db.transaction(async (tx) => {
    await lockKnowledgeWriteConsumer(tx, {
      kind: "user",
      userId: actor.userId,
    });
    const access = await authorizeTaskEvidence(tx, actor);
    const items = [];

    for (const candidateId of selected) {
      const [row] = (
        await tx.execute(sql`
        SELECT state,candidate,proposal_id,candidate_version FROM brain_lesson_extractions
        WHERE project_id=${access.owner.projectId} AND run_id=${actor.runId} AND episode_key=${candidateId} AND candidate_slot=0 FOR UPDATE
      `)
      ).rows;

      if (!row) throw unavailable();
      const receipt = generation.parse(row);
      const proposed = receipt.candidate?.proposed;

      if (!proposed || !receipt.candidate) throw unavailable();
      if (
        preview.versions[preview.keys.indexOf(candidateId)] !==
        receipt.candidate_version
      )
        throw stalePreview();
      const restrictions = await authorizeCandidateEvidence(
        tx,
        actor,
        receipt.candidate,
        access,
      );

      if (receipt.proposal_id) {
        const retained = await inspectKnowledgeProposal(
          {
            execute: (query) => tx.execute(query),
            transaction: (read) => read(tx),
          },
          access.principal,
          receipt.proposal_id,
        );

        items.push({
          candidateId,
          reviewId: receipt.proposal_id,
          destination: "project_review",
          status: retained.proposal.status,
          reused: true,
        });
        continue;
      }
      const target = receipt.candidate.target;

      if (target) {
        const [currentHead] = (
          await tx.execute(sql`
          SELECT current_revision FROM brain_items WHERE id=${target.id} AND project_id=${access.owner.projectId}
            AND status='active' AND kind='lesson' FOR UPDATE
        `)
        ).rows;

        await readKnowledgeRecord(tx, access.principal, {
          recordId: target.id,
        });
        if (currentHead?.current_revision !== target.revision)
          throw stalePreview();
      }
      const evidence = [];

      for (const entry of receipt.candidate.evidence) {
        const origin: ScratchLessonWitnessOrigin | undefined =
          actor.scratch &&
          (entry.kind === "message" || entry.kind === "result") &&
          entry.digest
            ? {
                runId: actor.runId,
                kind: entry.kind,
                identity: entry.identity,
                digest: entry.digest,
              }
            : undefined;

        if (actor.scratch && !origin) throw stalePreview();
        const witness = await retainSourceCapture(tx, {
          actor: access.authority.actor,
          restrictions,
          scratchLessonSource: origin,
          content: {
            owner: access.owner,
            title: `Run evidence · ${entry.kind}`,
            content: entry.href + "\n\n" + entry.excerpt,
            idempotencyKey: candidateId,
          },
        });

        evidence.push({
          relation: "derived_from" as const,
          reference: { kind: "witness" as const, id: witness.witnessId },
        });
      }
      const proposal = await createKnowledgeProposalInTransaction(
        tx,
        {
          owner: access.owner,
          principal: access.principal,
          kind: target ? "knowledge_correct" : "knowledge_add",
          idempotencyKey: `lesson:${candidateId}`,
          ...(target && {
            targetRecordId: target.id,
            expectedRecordRevision: target.revision,
          }),
          inheritedRestrictions: restrictions,
          draft: {
            title: proposed.title,
            kind: "lesson",
            assertion: proposed.markdown,
            basis: "inferred",
            evidence,
            limitations: [],
            missingEvidence: [],
          },
        },
        { runId: actor.runId, attemptId: null },
      );

      await tx.execute(sql`UPDATE brain_lesson_extractions SET proposal_id=${proposal.id}
        WHERE project_id=${access.owner.projectId} AND run_id=${actor.runId} AND episode_key=${candidateId} AND candidate_slot=0`);
      items.push({
        candidateId,
        reviewId: proposal.id,
        destination: "project_review",
        status: proposal.status,
        reused: false,
      });
    }

    return { items };
  });
}

type TaskEvidenceReader = Readonly<{ runId: string; userId: string }>;
type AgentDecisionReader = TaskEvidenceReader & Readonly<{
  projectId: string;
  taskId: string;
  agentId: string;
  agentLinkId: string;
}>;

async function withAuthorizedTaskEvidence<T>(
  db: Db,
  input: TaskEvidenceReader,
  read: (tx: SqlTransaction, restrictions: readonly KnowledgeAccessRestriction[]) => Promise<T>,
): Promise<T | null> {
  try {
    return await db.transaction(async (tx) => {
      const [run] = (
        await tx.execute(
          sql`SELECT project_id,task_id,run_kind FROM runs
            WHERE id=${input.runId} AND agent_conversation_id IS NULL FOR SHARE`,
        )
      ).rows;

      if (
        typeof run?.project_id !== "string" ||
        !run.task_id ||
        run.run_kind === "scratch"
      )
        return null;
      if (
        !(await lockProjectRepositoryReadGrant(
          tx,
          run.project_id,
          input.userId,
        ))
      )
        return null;
      const { restrictions } = await authorizeWorkspaceRun(
        tx,
        { kind: "user", userId: input.userId },
        { kind: "project", projectId: run.project_id },
        input.runId,
      );
      return read(tx, restrictions);
    });
  } catch (error) {
    if (
      isMaisterError(error) &&
      (error.code === "UNAUTHORIZED" ||
        error.details?.reason === "knowledge_reference_unavailable")
    )
      return null;
    throw error;
  }
}

export async function readAuthorizedTaskEvidence(
  db: Db,
  input: TaskEvidenceReader & { evidenceId: string },
) {
  return withAuthorizedTaskEvidence(db, input, async (tx) => {
    const [source] = await readExactTaskRunEvidence(tx, input.runId, [input.evidenceId]);

    return source ?? null;
  });
}

/** Restrict discovery and replay to a single witnessed agent Run under the inspector grants. */
export async function readAuthorizedTaskDecisions(
  db: Db,
  input: AgentDecisionReader,
  selected?: readonly string[],
) {
  return withAuthorizedTaskEvidence(db, input, async (tx, restrictions) => {
    const [bound] = (await tx.execute(sql`
      SELECT 1 FROM runs WHERE id=${input.runId} AND project_id=${input.projectId}
        AND task_id=${input.taskId} AND source_agent_id=${input.agentId}
        AND agent_link_id=${input.agentLinkId} AND agent_conversation_id IS NULL
    `)).rows;

    if (!bound) return null;
    const ids = selected ?? (await readTaskRunDecisionHistory(tx, input.runId))
      .flatMap((episode) => episode.evidence)
      .reverse()
      .filter(({kind}) => kind !== "result" && kind !== "check")
      .slice(0,4)
      .map((item) => item.identity);
    const sources = await readExactTaskDecisionSources(tx, input.runId, ids);

    return { sources, restrictions: [...restrictions] };
  });
}
