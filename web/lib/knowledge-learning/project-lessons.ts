import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type { DecisionEpisode } from "./decision-history";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";

import {
  readTaskRunDecisionHistory,
  decisionEpisode,
} from "./decision-history";
import { distillLessonPacket, lessonContent } from "./distill-packet";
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
import { retainSourceCapture } from "@/lib/brain/knowledge-source-capture";
import { authorizeWorkspaceRun } from "@/lib/brain/knowledge-workspace-sources";
import { getBrainEmbeddingClient } from "@/lib/brain/openai-compatible";
import { knowledgeAccessCaptureSchema } from "@/lib/company/types";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { parseCursorPayload, signCursorPayload } from "@/lib/keyset-cursor";
import {
  readMemoryAuthoringRevision,
  readMemoryAuthoringSettings,
} from "@/lib/memory-authoring/settings";
import { requireProjectActionForUser } from "@/lib/authz";
import { TERMINAL_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { truncateUtf16 } from "@/lib/utf8";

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
      restrictions: canonicalKnowledgeRestrictions([owner]),
      language:
        project?.knowledge_language === "en" ||
        project?.knowledge_language === "ru"
          ? project.knowledge_language
          : null,
    };
  }
  const [row] = (
    await tx.execute(sql`
    SELECT r.project_id,r.task_id,r.status,r.run_kind,r.knowledge_access,p.knowledge_language,
      p.lesson_suggestion_generation,r.lesson_suggestion_generation AS run_generation
    FROM runs r JOIN projects p ON p.id=r.project_id AND p.archived_at IS NULL
    WHERE r.id=${actor.runId} FOR SHARE OF r,p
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
    (row.lesson_suggestion_generation !== actor.automaticGeneration ||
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

  await requireProjectActionForUser(
    actor.userId,
    row.project_id,
    "readRepoFiles",
  );
  await authorizeWorkspaceRun(tx, principal, owner, actor.runId);
  const capture = knowledgeAccessCaptureSchema
    .nullable()
    .parse(row.knowledge_access);

  return {
    owner,
    principal,
    authority,
    restrictions: canonicalKnowledgeRestrictions([
      owner,
      ...(capture?.restrictions ?? []),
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

async function chooseTarget(
  tx: SqlTransaction,
  actor: Actor,
  projectId: string,
  title: string,
) {
  const principal = { kind: "user" as const, userId: actor.userId };
  const identity = await resolveKnowledgePrincipal(
    tx,
    principal,
    "knowledge:read",
  );
  const gate = knowledgeReadPolicyCte(
    identity,
    sql`i.project_id=${projectId} AND i.status='active' AND i.kind='lesson'
    AND normalize(lower(btrim(i.title)),NFC)=${title.trim().toLowerCase().normalize("NFC")}`,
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
    const retained = generation.parse(row);

    if (retained.state !== "pending")
      return { retained, access, leased: false };
    const acquired = await tx.execute(sql`
      UPDATE brain_lesson_extractions SET lease_token=${lease},lease_until=clock_timestamp()+interval '3 minutes'
      WHERE project_id=${access.owner.projectId} AND run_id=${actor.runId} AND episode_key=${episode.key} AND candidate_slot=0
        AND (lease_until IS NULL OR lease_until<clock_timestamp()) RETURNING run_id
    `);

    return { retained, access, leased: acquired.rows.length > 0 };
  });

  if (claimed.retained.state !== "pending") return claimed.retained;
  if (!claimed.leased)
    throw new MaisterError(
      "CONFLICT",
      "Lesson extraction is already in progress",
    );
  const draft = saved.parse(claimed.retained.candidate);
  const evidence = new Set(
    episode.evidence.map(({ identity, excerpt }) => identity + "\n" + excerpt),
  );

  try {
    if (
      draft.evidence.some(
        ({ identity, excerpt }) => !evidence.has(identity + "\n" + excerpt),
      )
    )
      throw unavailable();
    const guide = await readMemoryAuthoringRevision(db, draft.guideRevision);
    const client = await getBrainEmbeddingClient(db).catch((error: unknown) => {
      if (!isMaisterError(error)) throw error;
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The lesson provider is unavailable",
        { cause: error },
      );
    });
    const proposed = await distillLessonPacket(
      { guide, language: draft.language },
      draft.evidence,
      async (prompt) => {
        await db.transaction((tx) => authorizeTaskEvidence(tx, actor));

        return client.complete(prompt, { json: true, maxTokens: 2000 });
      },
    );

    return await db.transaction(async (tx) => {
      const access = await authorizeTaskEvidence(tx, actor);
      const target = proposed
        ? await chooseTarget(tx, actor, access.owner.projectId, proposed.title)
        : null;
      const next = { ...draft, proposed, target };
      const [row] = (
        await tx.execute(sql`
        UPDATE brain_lesson_extractions SET state=${proposed ? "ready" : "insufficient"},candidate=${JSON.stringify(next)}::jsonb,
          lease_token=NULL,lease_until=NULL WHERE project_id=${access.owner.projectId} AND run_id=${actor.runId}
          AND episode_key=${episode.key} AND candidate_slot=0 AND lease_token=${lease} AND lease_until>clock_timestamp()
        RETURNING state,candidate,proposal_id,candidate_version
      `)
      ).rows;

      if (!row)
        throw new MaisterError(
          "CONFLICT",
          "The lesson extraction lease changed",
        );

      return generation.parse(row);
    });
  } catch (error) {
    await db.execute(
      sql`UPDATE brain_lesson_extractions SET lease_token=NULL,lease_until=NULL WHERE lease_token=${lease}`,
    );
    if (isMaisterError(error) && error.code === "EMBEDDING_UNAVAILABLE")
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The lesson provider is unavailable",
        { cause: error },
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

  for (const episode of episodes) {
    const row = await generateCandidate(db, actor, episode);
    const candidate = row.candidate;
    const document = candidate?.proposed;

    if (!document || !candidate) continue;
    const target = candidate.target;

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
      evidence: candidate.evidence
        .filter(({ identity }) => document.evidence.includes(identity))
        .map(({ identity, digest: _digest, ...entry }) => ({
          ...entry,
          excerpt: truncateUtf16(entry.excerpt, 2000),
          anchor: identity,
        })),
    });
  }
  await db.transaction((tx) => authorizeTaskEvidence(tx, actor));

  return candidates.length
    ? {
        outcome: "ready" as const,
        candidates,
        previewToken: signCursorPayload(namespace, {
          ...actor,
          keys: candidates.map(({ candidateId }) => candidateId),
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
    WHERE r.id=${runId} AND r.task_id IS NOT NULL AND r.run_kind<>'scratch'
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
  } catch (error) {
    if (
      !isMaisterError(error) ||
      (error.details?.reason !== "lesson_source_ineligible" &&
        error.code !== "UNAUTHORIZED")
    )
      throw error;
  }
}

export async function submitTaskRunLessons(
  db: Db,
  session: Actor,
  input: ProposalSelection,
  surface: "task" | "scratch" = "task",
) {
  const preview = previewSchema.parse(
    parseCursorPayload(namespace, input.previewToken),
  );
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
    throw new MaisterError("CONFLICT", "Refresh the lesson preview", {
      details: { reason: "stale_lesson_preview" },
    });

  return db.transaction(async (tx) => {
    await lockKnowledgeWriteConsumer(tx, {
      kind: "user",
      userId: actor.userId,
    });
    const access = await authorizeTaskEvidence(tx, actor);
    const current = await readLessonEpisodes(tx, actor);
    const byKey = new Map(current.map(({ key, evidence }) => [key, evidence]));
    const items = [];

    for (const candidateId of selected) {
      const [row] = (
        await tx.execute(sql`
        SELECT state,candidate,proposal_id,candidate_version FROM brain_lesson_extractions
        WHERE project_id=${access.owner.projectId} AND run_id=${actor.runId} AND episode_key=${candidateId} AND candidate_slot=0 FOR UPDATE
      `)
      ).rows;
      const receipt = generation.parse(row);
      const proposed = receipt.candidate?.proposed;
      const episode = byKey.get(candidateId);

      if (!proposed || !receipt.candidate || !episode) throw unavailable();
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
      const evidence = [];

      for (const entry of receipt.candidate.evidence) {
        if (!proposed.evidence.includes(entry.identity)) continue;
        if (
          !episode.some(
            (revision) =>
              revision.identity === entry.identity &&
              revision.excerpt === entry.excerpt &&
              revision.digest === entry.digest,
          )
        )
          throw unavailable();
        const witness = await retainSourceCapture(tx, {
          actor: access.authority.actor,
          restrictions: access.restrictions,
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
          inheritedRestrictions: access.restrictions,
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

export async function readAuthorizedTaskEvidence(
  db: Db,
  input: { runId: string; userId: string; evidenceId: string },
) {
  try {
    return await db.transaction(async (tx) => {
      const [run] = (
        await tx.execute(
          sql`SELECT project_id,task_id,run_kind FROM runs WHERE id=${input.runId} FOR SHARE`,
        )
      ).rows;

      if (
        typeof run?.project_id !== "string" ||
        !run.task_id ||
        run.run_kind === "scratch"
      )
        return null;
      await requireProjectActionForUser(
        input.userId,
        run.project_id,
        "readRepoFiles",
      );
      await authorizeWorkspaceRun(
        tx,
        { kind: "user", userId: input.userId },
        { kind: "project", projectId: run.project_id },
        input.runId,
      );
      const episodes = await readTaskRunDecisionHistory(tx, input.runId);

      return (
        episodes
          .flatMap((episode) => episode.evidence)
          .find(({ identity }) => identity === input.evidenceId) ?? null
      );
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
