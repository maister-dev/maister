import "server-only";

import type { RunResultContract } from "@/lib/run-results/types";
import type {
  KnowledgeDatabase,
  KnowledgeTransaction,
} from "./knowledge-access";
import type { KnowledgePrincipal } from "./knowledge-types";
import type { SpaceKnowledgeRead } from "@/lib/spaces/knowledge-disclosure";
import type { Owner } from "@/lib/company/types";

import { retainKnowledgeNavigation } from "./knowledge-navigation-receipts";
import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { knowledgeOwner, resolveKnowledgePrincipal } from "./knowledge-access";
import {
  lockKnowledgeReadConsumer,
  recordKnowledgeDisclosure,
} from "./knowledge-disclosure";
import { readKnowledgeRecord } from "./knowledge-records";
import {
  authorizeSourceRestrictions,
  parseKnowledgeRestrictions,
  restrictionsForKnowledgeAccess,
  unavailableKnowledgeReference,
} from "./knowledge-restrictions";
import { authorizeRunKnowledgeDisclosure } from "./knowledge-run-disclosure";
import { knowledgeRevisionSchema } from "./knowledge-types";
import { captureChunkEvidence } from "./evidence";

import { requireProjectActionForUser } from "@/lib/authz";
import { redactQueryError } from "@/lib/db/pg-error";
import { isMaisterError } from "@/lib/errors";
import { knowledgeAccessCaptureSchema } from "@/lib/company/types";
import { inspectAuthorizedRetainedRunResult } from "@/lib/run-results/retained-result";
import {
  isSpaceCompanyKnowledgeEnabled,
  lockSpaceKnowledgeRead,
  knowledgeSourcesWithinScope,
  recordSpaceKnowledgeRead,
} from "@/lib/spaces/knowledge-disclosure";
import { postgresTextSchema } from "@/lib/text-schema";

const log = pino({
  name: "brain:workspace-sources",
  level: process.env.LOG_LEVEL ?? "info",
});

const identity = postgresTextSchema.min(1).max(128);
const label = postgresTextSchema.min(1).max(256).optional();

export const knowledgeSourceSelectionSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("knowledge"),
      id: identity,
      revision: knowledgeRevisionSchema,
      label,
    })
    .strict(),
  z
    .object({
      kind: z.literal("run_result"),
      id: identity,
      revision: knowledgeRevisionSchema,
      label,
    })
    .strict(),
  z.object({ kind: z.literal("run"), id: identity, label }).strict(),
  z
    .object({ kind: z.literal("repository_section"), id: identity, label })
    .strict(),
]);

export type KnowledgeSourceSelection = z.infer<
  typeof knowledgeSourceSelectionSchema
>;

function sameOwner(left: Owner, right: Owner): boolean {
  return left.kind === "project"
    ? right.kind === "project" && left.projectId === right.projectId
    : right.kind === "company" && left.companyId === right.companyId;
}

export async function authorizeWorkspaceRun(
  tx: KnowledgeTransaction,
  principal: KnowledgePrincipal,
  owner: Owner,
  runId: string,
  workspace?: Readonly<{ projects: readonly string[]; company: boolean }>,
): Promise<RunResultContract | null> {
  const [run] = (
    await tx.execute(sql`
    SELECT r.project_id,r.company_id,r.run_kind,r.result_contract,r.knowledge_access,s.visibility,s.personal_memory_protected_at
    FROM runs r LEFT JOIN scratch_runs s ON r.id=s.run_id WHERE r.id=${runId} FOR SHARE OF r
  `)
  ).rows;

  if (
    !run ||
    (!run.project_id && !run.company_id) ||
    !sameOwner(owner, knowledgeOwner(run)) ||
    run.run_kind === "librarian" ||
    (run.run_kind === "scratch" &&
      (run.visibility !== "project" ||
        run.personal_memory_protected_at != null))
  )
    throw unavailableKnowledgeReference();

  if (run.run_kind === "scratch") {
    const [current] = (
      await tx.execute(sql`
        SELECT visibility,personal_memory_protected_at FROM scratch_runs WHERE run_id=${runId} FOR SHARE
      `)
    ).rows;

    if (
      current?.visibility !== "project" ||
      current.personal_memory_protected_at != null
    )
      throw unavailableKnowledgeReference();
  }

  const identity = await resolveKnowledgePrincipal(
    tx,
    principal,
    "knowledge:read",
  );

  if (identity.kind === "user" && typeof run.project_id === "string")
    await requireProjectActionForUser(
      identity.user.id,
      run.project_id,
      "readBoard",
    );
  if (workspace && run.knowledge_access !== null) {
    const capture = knowledgeAccessCaptureSchema.safeParse(
      run.knowledge_access,
    );

    if (
      !capture.success ||
      capture.data.state !== "complete" ||
      !(await knowledgeSourcesWithinScope(
        tx,
        new Set(workspace.projects),
        capture.data.restrictions,
        { allowCompanyKnowledge: workspace.company },
      ))
    )
      throw unavailableKnowledgeReference();
  }
  // Result disclosure also checks governed run sources and current visibility.
  await authorizeRunKnowledgeDisclosure(tx, principal, runId);

  return run.result_contract as RunResultContract | null;
}

async function bindRepositorySection(
  tx: KnowledgeTransaction,
  input: Readonly<{
    owner: Owner;
    principal: KnowledgePrincipal;
    recordId: string;
  }>,
  chunkId: string,
): Promise<void> {
  if (input.owner.kind !== "project") throw unavailableKnowledgeReference();
  const projectId = input.owner.projectId;
  const [chunkRow] = (
    await tx.execute(sql`
    SELECT c.source_id,c.content,c.stable_id,c.path,c.source_range,s.source_hash AS source_version,s.source_restrictions
    FROM brain_chunks c JOIN brain_sources s ON s.id=c.source_id
      AND s.project_id=c.project_id AND s.enabled
    WHERE c.id=${chunkId} AND c.project_id=${projectId} FOR SHARE OF c,s
  `)
  ).rows;
  const chunk = z
    .object({
      source_id: z.string(),
      source_version: z.string().nullable(),
      content: z.string(),
      stable_id: z.string(),
      path: z.string(),
      source_range: z.unknown(),
      source_restrictions: z.unknown(),
    })
    .safeParse(chunkRow);

  if (!chunk.success) throw unavailableKnowledgeReference();
  const recipient = await resolveKnowledgePrincipal(
    tx,
    input.principal,
    "knowledge:read",
  );

  if (recipient.kind === "user")
    await requireProjectActionForUser(
      recipient.user.id,
      projectId,
      "readRepoFiles",
    );
  const restrictions =
    parseKnowledgeRestrictions(chunk.data.source_restrictions) ?? [];

  await authorizeSourceRestrictions(tx, input.principal, restrictions);
  await captureChunkEvidence(tx, {
    projectId,
    recordId: input.recordId,
    chunkId,
    sourceId: chunk.data.source_id,
    sourceVersion: chunk.data.source_version,
    content: chunk.data.content,
    sourceRestrictions: restrictions,
    anchor: {
      stableId: chunk.data.stable_id,
      path: chunk.data.path,
      range: chunk.data.source_range,
    },
  });
}

export async function bindWorkspaceSourceSelections(
  tx: KnowledgeTransaction,
  input: Readonly<{
    owner: Owner;
    principal: KnowledgePrincipal;
    recordId: string;
    revision: number;
    selections: readonly KnowledgeSourceSelection[];
  }>,
): Promise<void> {
  const seen = new Set<string>();

  for (const selection of input.selections) {
    const revision = "revision" in selection ? selection.revision : null;
    const key = selection.kind + "/" + selection.id + "/" + revision;

    if (seen.has(key)) continue;
    if (selection.kind === "knowledge") {
      const { record } = await readKnowledgeRecord(tx, input.principal, {
        recordId: selection.id,
        revision: selection.revision,
      });

      if (!sameOwner(input.owner, record.owner))
        throw unavailableKnowledgeReference();
    } else if (selection.kind === "repository_section") {
      await bindRepositorySection(tx, input, selection.id);
    } else {
      const contract = await authorizeWorkspaceRun(
        tx,
        input.principal,
        input.owner,
        selection.id,
      );

      if (selection.kind === "run_result") {
        const result = await inspectAuthorizedRetainedRunResult(
          tx,
          {
            runId: selection.id,
            revision: selection.revision,
          },
          contract,
        );

        if (!result || result.validity === "invalid")
          throw unavailableKnowledgeReference();
      }
    }
    await tx.execute(sql`
      INSERT INTO brain_workspace_link_occurrences(record_id,revision,occurrence,kind,target_kind,target_id,target_revision)
      VALUES(${input.recordId},${input.revision},${1024 + seen.size},'source',${selection.kind},${selection.id},${revision})
    `);
    seen.add(key);
  }
  log.debug(
    { recordId: input.recordId, revision: input.revision, sources: seen.size },
    "exact knowledge source bindings retained",
  );
}

export type WorkspaceRunReference = Readonly<{
  kind: "run" | "run_result";
  id: string;
  revision?: number;
  label: string;
}>;

export async function readableWorkspaceRunReferences(
  tx: KnowledgeTransaction,
  principal: KnowledgePrincipal,
  record: { id: string; revision: number; owner: Owner },
  scope: Readonly<{ projects: readonly string[] | null; company: boolean }>,
): Promise<WorkspaceRunReference[]> {
  const { rows } = await tx.execute(sql`
    SELECT e.target_kind,e.target_id,e.target_revision,
      coalesce(t.title, 'Run result') AS label
    FROM brain_workspace_link_occurrences e JOIN runs r ON r.id=e.target_id
    LEFT JOIN tasks t ON t.id=r.task_id
    WHERE e.record_id=${record.id} AND e.revision=${record.revision} AND e.kind='source'
      AND e.target_kind IN ('run','run_result')
    ORDER BY e.occurrence LIMIT 64
  `);
  const results: WorkspaceRunReference[] = [];

  for (const row of rows) {
    const id = row.target_id;
    const kind = row.target_kind;

    if (typeof id !== "string" || (kind !== "run" && kind !== "run_result"))
      continue;
    try {
      await authorizeWorkspaceRun(
        tx,
        principal,
        record.owner,
        id,
        scope.projects
          ? { projects: scope.projects, company: scope.company }
          : undefined,
      );
    } catch (error) {
      if (
        isMaisterError(error) &&
        (error.code === "UNAUTHORIZED" ||
          error.details?.reason === "knowledge_reference_unavailable")
      )
        continue;
      throw error;
    }
    results.push({
      kind,
      id,
      label: typeof row.label === "string" ? row.label.slice(0, 256) : "Run",
      ...(typeof row.target_revision === "number" && {
        revision: row.target_revision,
      }),
    });
  }

  return results;
}

export async function readWorkspaceRunResult(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  selector: Readonly<{
    recordId: string;
    recordRevision: number;
    runId: string;
    revision: number;
  }>,
  space?: SpaceKnowledgeRead,
) {
  try {
    return await db.transaction(async (tx) => {
      const selected = space ? await lockSpaceKnowledgeRead(tx, space) : null;
      const consumer = await lockKnowledgeReadConsumer(tx, principal);
      const read = await readKnowledgeRecord(tx, principal, {
        recordId: selector.recordId,
        revision: selector.recordRevision,
      });
      const { record } = read;
      const allowCompany = space
        ? await isSpaceCompanyKnowledgeEnabled(tx, space.turnId)
        : false;
      const included =
        record.owner.kind === "project"
          ? selected?.includes(record.owner.projectId)
          : allowCompany;

      if (space && !included) throw unavailableKnowledgeReference();
      const { rows } = await tx.execute(sql`
        SELECT 1 FROM brain_workspace_link_occurrences
        WHERE record_id=${record.id} AND revision=${record.revision} AND kind='source'
          AND target_kind='run_result' AND target_id=${selector.runId} AND target_revision=${selector.revision}
      `);

      if (rows.length === 0) throw unavailableKnowledgeReference();
      const contract = await authorizeWorkspaceRun(
        tx,
        principal,
        record.owner,
        selector.runId,
        selected ? { projects: selected, company: allowCompany } : undefined,
      );
      const result = await inspectAuthorizedRetainedRunResult(
        tx,
        selector,
        contract,
      );

      if (!result || result.validity === "invalid")
        throw unavailableKnowledgeReference();
      const restrictions = restrictionsForKnowledgeAccess(read.access);

      await recordKnowledgeDisclosure(tx, consumer, restrictions);
      if (space && selected)
        await recordSpaceKnowledgeRead(
          tx,
          space,
          selected,
          [{ ...record, restrictions }],
          { allowCompanyKnowledge: allowCompany },
        );

      log.debug(
        {
          recordId: record.id,
          recordRevision: record.revision,
          runId: result.runId,
          resultRevision: result.revision,
        },
        "authorized exact run result read",
      );

      await retainKnowledgeNavigation(tx, consumer, "result", selector, [
        { kind: "knowledge", id: selector.recordId, revision: selector.recordRevision },
        { kind: "run_result", id: selector.runId, revision: selector.revision },
      ]);
      return result;
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}
