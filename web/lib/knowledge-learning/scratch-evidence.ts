import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { PersonalMemoryReference } from "@/lib/personal-memory/scratch-read-sources";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { authorizeWorkspaceRun } from "@/lib/brain/knowledge-workspace-sources";
import {
  authorizeRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { knowledgeAccessCaptureSchema } from "@/lib/company/types";
import { MaisterError } from "@/lib/errors";
import { contentDigest, sha256 } from "@/lib/evaluations/digest";
import { lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";
import { unavailableScratchRun } from "@/lib/scratch-runs/visibility";
import { branchAncestorsVisibleSql } from "@/lib/scratch-runs/visibility-sql";
import { truncateUtf16 } from "@/lib/utf8";

const id = z.string().min(1).max(128);
const log = pino({
  name: "knowledge-learning.scratch-evidence",
  level: process.env.LOG_LEVEL ?? "info",
});
const revision = z.number().int().positive().max(2147483647);

export const scratchSelectedEvidenceSchema = z.union([
  z.strictObject({ messageId: id }),
  z.strictObject({ resultRevision: revision }),
]);
export const scratchEvidenceSelectionSchema = z.union([
  scratchSelectedEvidenceSchema,
  z.strictObject({ selection: z.literal("completed_run") }),
]);
export type ScratchEvidenceSelection = z.infer<
  typeof scratchEvidenceSelectionSchema
>;
export type ScratchLessonActor = Readonly<{
  runId: string;
  userId: string;
  generation?: string;
}>;

const scratchRun = z.object({
  project_id: id.nullable(),
  visibility: z.enum(["private", "project"]),
  creator: id,
  dialog_status: z.string(),
  knowledge_access: knowledgeAccessCaptureSchema.nullable(),
  personal_lesson_generation: z.string().nullable(),
  personal_memory_protected: z.boolean(),
  lesson_sources_from_launch: z.boolean(),
  workspace_mode: z.string().nullable(),
});
const source = z.object({
  id,
  kind: z.enum(["message", "result"]),
  text: z.string(),
  digest: z.string(),
  role: z.enum(["user", "assistant", "result"]),
  sent_by: z.string().nullable(),
});
const terminal = new Set(["Review", "Abandoned", "Done", "Crashed"]);

function unavailable(): MaisterError {
  return new MaisterError(
    "UNAUTHORIZED",
    "Scratch lesson evidence is unavailable",
  );
}

export async function lockScratchEvidence(
  tx: SqlTransaction,
  actor: ScratchLessonActor,
  audience: "personal" | "project",
) {
  const first = await tx.execute(sql`
    SELECT r.id FROM runs r JOIN users u ON u.id=${actor.userId}
    WHERE r.id=${actor.runId} AND r.run_kind='scratch' AND u.account_status='active'
      AND NOT u.must_change_password FOR SHARE OF r,u
  `);
  const [row] = (
    await tx.execute(sql`
    SELECT s.project_id,s.visibility,s.created_by_user_id AS creator,s.dialog_status,
      r.knowledge_access,s.personal_lesson_generation,
      s.personal_memory_protected_at IS NOT NULL AS personal_memory_protected,
      s.lesson_sources_from_launch,r.workspace_mode
    FROM scratch_runs s JOIN runs r ON r.id=s.run_id
    WHERE s.run_id=${actor.runId}
      AND ${branchAncestorsVisibleSql(sql`s.branch_source_run_id`, sql`s.project_id`, audience === "personal" ? actor.userId : null)}
    FOR UPDATE OF s
  `)
  ).rows;

  if (!first.rows.length || !row) throw unavailableScratchRun();

  const run = scratchRun.parse(row);

  if (
    (run.visibility === "private" || run.personal_memory_protected) &&
    run.creator !== actor.userId
  )
    throw unavailableScratchRun();

  const principal = { kind: "user" as const, userId: actor.userId };

  if (audience === "personal") {
    if (
      run.visibility !== "private" ||
      (actor.generation && run.personal_lesson_generation !== actor.generation)
    )
      throw unavailable();
    if (
      run.project_id &&
      !(await lockProjectRepositoryReadGrant(tx, run.project_id, actor.userId))
    )
      throw unavailableScratchRun();

    return {
      ...run,
      sourceRestrictions: [] as readonly KnowledgeAccessRestriction[],
    };
  }
  if (
    run.visibility !== "project" ||
    run.personal_memory_protected ||
    !run.project_id ||
    !(await lockProjectRepositoryReadGrant(tx, run.project_id, actor.userId))
  )
    throw unavailable();
  const { restrictions } = await authorizeWorkspaceRun(
    tx,
    principal,
    { kind: "project", projectId: run.project_id },
    actor.runId,
  );

  return { ...run, sourceRestrictions: restrictions };
}

export async function readScratchEvidence(
  tx: SqlTransaction,
  actor: ScratchLessonActor,
  audience: "personal" | "project",
  selector: ScratchEvidenceSelection,
) {
  const run = await lockScratchEvidence(tx, actor, audience);

  if ("selection" in selector && !terminal.has(run.dialog_status))
    throw unavailable();

  const messageId = "messageId" in selector ? selector.messageId : null;
  const resultRevision =
    "resultRevision" in selector ? selector.resultRevision : null;
  const scope = run.visibility;
  const { rows } = await tx.execute(sql`
    WITH sources AS (
      SELECT m.id,'message' AS kind,m.content AS text,m.role,m.sender_user_id AS sent_by,m.created_at
      FROM run_messages m WHERE m.run_id=${actor.runId} AND m.role IN ('user','assistant')
        AND (m.role='assistant' OR m.delivery IS DISTINCT FROM 'queued')
        AND (${messageId}::text IS NULL OR m.id=${messageId})
        AND ${resultRevision}::integer IS NULL
      UNION ALL
      SELECT r.revision::text,'result',r.value::text,'result',NULL,r.created_at
      FROM run_results r WHERE r.run_id=${actor.runId} AND r.validity='valid'
        AND ${messageId}::text IS NULL AND (${resultRevision}::integer IS NULL OR r.revision=${resultRevision})
    )
    SELECT src.id,src.kind,src.text,src.role,src.sent_by,w.digest
    FROM sources src JOIN scratch_lesson_source_audiences w
      ON w.run_id=${actor.runId} AND w.source_kind=src.kind AND w.source_id=src.id AND w.visibility=${scope}
    WHERE w.digest=encode(sha256(convert_to(src.text,'UTF8')),'hex') AND length(btrim(src.text))>0
    ORDER BY created_at DESC, kind,id LIMIT 12
  `);
  const entries = z.array(source).parse(rows);
  // Historical captures may have started at the first tool call, after the selected
  // passage was written. Only a launch-time witness covers the whole conversation.
  let allowDerived =
    run.lesson_sources_from_launch &&
    run.workspace_mode !== "shared" &&
    (!run.knowledge_access || run.knowledge_access.state === "complete");
  let personalSources: readonly PersonalMemoryReference[] = [];
  const sourceProjectIds: string[] = [];
  const sourceMemberProjectIds: string[] = [];
  const sourceBrainProjectIds: string[] = [];

  if (
    audience === "personal" &&
    allowDerived &&
    entries.some((e) => e.role !== "user")
  ) {
    let restrictions: readonly KnowledgeAccessRestriction[] = [];

    try {
      restrictions = await authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: actor.userId },
        actor.runId,
        async (_restrictions, personal) => {
          personalSources = personal;
        },
      );
    } catch (error) {
      // A completed conversation can still contribute an independent owner message.
      if (!("selection" in selector) || !isRunKnowledgeUnavailable(error))
        throw error;
      allowDerived = false;
    }

    for (const restriction of restrictions) {
      if (restriction.kind === "project_visibility")
        sourceProjectIds.push(restriction.projectId);
      else if (
        restriction.kind === "project_context" &&
        restriction.projectId === run.project_id
      )
        sourceMemberProjectIds.push(restriction.projectId);
      else if (
        restriction.kind === "project" &&
        restriction.projectId === run.project_id
      )
        sourceBrainProjectIds.push(restriction.projectId);
      else {
        // A personal lesson cannot stand in for an indexed chunk, protected record,
        // or vault entry when the destination cannot replay its source policy.
        allowDerived = false;
        log.debug(
          { runId: actor.runId, restrictionKind: restriction.kind },
          "[FIX:scratch-lesson-source] resolved restriction cannot be retained in personal memory",
        );
        break;
      }
    }
  }

  const available = entries.flatMap((item) => {
    if (
      item.role === "user" &&
      audience === "personal" &&
      item.sent_by !== actor.userId
    )
      return [];
    if (item.role !== "user" && !allowDerived) return [];
    const identity = item.kind + ":" + item.id;
    const key = contentDigest({ runId: actor.runId, identity });
    const href = `/work/scratch-runs/${encodeURIComponent(actor.runId)}/lesson-sources/${encodeURIComponent(identity)}`;

    return [
      {
        key,
        kind: item.kind,
        id: item.id,
        identity,
        href,
        digest: item.digest,
        excerpt: truncateUtf16(item.text, 8000),
        contentDigest: sha256(item.text),
        projectId: run.project_id,
        ...(item.role !== "user" &&
          audience === "personal" && {
            personalSources,
            sourceProjectIds,
            sourceMemberProjectIds,
            sourceBrainProjectIds,
          }),
      },
    ];
  });

  return available;
}
