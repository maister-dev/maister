import "server-only";

import type { SQL } from "drizzle-orm";
import type { RunResultContract } from "@/lib/run-results/types";
import type {
  KnowledgeDatabase,
  KnowledgeTransaction,
} from "./knowledge-access";
import type { KnowledgePrincipal } from "./knowledge-types";
import type { KnowledgeWitnessDto } from "./knowledge-read-types";
import type { TraceRef } from "./knowledge-navigation-receipts";
import type { SpaceKnowledgeRead } from "@/lib/spaces/knowledge-disclosure";
import type { KnowledgeAccessRestriction, Owner } from "@/lib/company/types";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  retainKnowledgeNavigation,
  retainSpaceKnowledgeNavigation,
} from "./knowledge-navigation-receipts";
import { projectVisibilityReadPolicy } from "./knowledge-context-policy";
import { knowledgeOwner, resolveKnowledgePrincipal } from "./knowledge-access";
import {
  additionalKnowledgeRestrictions,
  canonicalKnowledgeRestrictions,
  configureKnowledgeReadExecution,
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

import {
  assertCompanyRunReadAccessInTransaction,
  companyRunOwnershipReadPolicy,
} from "@/lib/agents/company-run-read-access";
import {
  lockProjectReadGrant,
  lockProjectRepositoryReadGrant,
} from "@/lib/project-action-authority";
import { redactQueryError } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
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
const snapshotDigest = z.string().regex(/^[a-f0-9]{64}$/);

export function repositorySectionSnapshotDigest(
  input: Readonly<{
    sourceVersion: SQL;
    content: SQL;
    path: SQL;
    range: SQL;
  }>,
): SQL {
  return sql`encode(sha256(convert_to(jsonb_build_array(${input.sourceVersion},${input.content},${input.path},${input.range})::text,'UTF8')),'hex')`;
}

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
    .object({
      kind: z.literal("repository_section"),
      id: identity,
      label,
      snapshotDigest,
    })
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
): Promise<
  Readonly<{
    contract: RunResultContract | null;
    restrictions: readonly KnowledgeAccessRestriction[];
  }>
> {
  if (
    workspace &&
    (owner.kind === "project"
      ? !workspace.projects.includes(owner.projectId)
      : !workspace.company)
  )
    throw unavailableKnowledgeReference();
  const [run] = (
    await tx.execute(sql`
    SELECT r.project_id,r.company_id,r.run_kind,r.result_contract,s.visibility,s.personal_memory_protected_at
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

  if (owner.kind === "project") {
    const isAgentTaskContract =
      (run.result_contract as { kind?: unknown } | null)?.kind === "agent_task";

    if (identity.kind === "user") {
      const hasGrant = isAgentTaskContract
        ? await lockProjectRepositoryReadGrant(
            tx,
            owner.projectId,
            identity.user.id,
          )
        : await lockProjectReadGrant(tx, owner.projectId, identity.user.id);

      if (
        (identity.boundProjectId !== null &&
          identity.boundProjectId !== owner.projectId) ||
        !hasGrant
      ) {
        if (isAgentTaskContract && !hasGrant) {
          log.warn(
            { runId, projectId: owner.projectId, reason: "viewer_lacks_repo_read" },
            "refused workspace run reference for agent_task without readRepoFiles",
          );
        }
        throw unavailableKnowledgeReference();
      }
    } else {
      const { rows } = await tx.execute(
        sql`SELECT 1 WHERE ${projectVisibilityReadPolicy(identity, sql`${owner.projectId}::text`)}`,
      );

      if (rows.length === 0) throw unavailableKnowledgeReference();
    }
  } else if (identity.kind === "user" && identity.boundProjectId === null) {
    try {
      await assertCompanyRunReadAccessInTransaction(
        tx,
        identity.user.id,
        runId,
      );
    } catch (error) {
      if (isMaisterError(error) && error.details?.reason === "run_unavailable")
        throw unavailableKnowledgeReference();
      throw error;
    }
  } else {
    const companyId =
      identity.kind === "company_agent"
        ? identity.companyId
        : identity.kind === "installation_agent"
          ? identity.installation.companyId
          : undefined;

    if (companyId !== owner.companyId) throw unavailableKnowledgeReference();
    const { rows } = await tx.execute(sql`
      SELECT 1 FROM runs WHERE id=${runId} AND ${companyRunOwnershipReadPolicy()}
    `);

    if (rows.length === 0) throw unavailableKnowledgeReference();
  }
  const restrictions = await authorizeRunKnowledgeDisclosure(
    tx,
    principal,
    runId,
    workspace &&
      (async (sources) => {
        if (
          !(await knowledgeSourcesWithinScope(
            tx,
            new Set(workspace.projects),
            sources,
            { allowCompanyKnowledge: workspace.company },
          ))
        )
          throw unavailableKnowledgeReference();
      }),
  );

  return {
    contract: run.result_contract as RunResultContract | null,
    restrictions,
  };
}

type RepositoryCapture = Omit<
  Parameters<typeof captureChunkEvidence>[1],
  "recordId"
>;

async function prepareRepositorySection(
  tx: KnowledgeTransaction,
  input: Readonly<{ owner: Owner; principal: KnowledgePrincipal }>,
  selection: Extract<KnowledgeSourceSelection, { kind: "repository_section" }>,
): Promise<RepositoryCapture> {
  if (input.owner.kind !== "project") throw unavailableKnowledgeReference();
  const projectId = input.owner.projectId;
  const chunkId = selection.id;
  const [chunkRow] = (
    await tx.execute(sql`
    SELECT c.source_id,c.content,c.stable_id,c.path,c.source_range,s.source_hash AS source_version,s.source_restrictions,
      ${repositorySectionSnapshotDigest({ sourceVersion: sql`s.source_hash`, content: sql`c.content`, path: sql`c.path`, range: sql`c.source_range` })} AS snapshot_digest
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
      snapshot_digest: snapshotDigest,
    })
    .safeParse(chunkRow);

  if (!chunk.success) throw unavailableKnowledgeReference();
  const recipient = await resolveKnowledgePrincipal(
    tx,
    input.principal,
    "knowledge:read",
  );

  if (
    recipient.kind === "user" &&
    !(await lockProjectRepositoryReadGrant(tx, projectId, recipient.user.id))
  )
    throw unavailableKnowledgeReference();
  const restrictions: KnowledgeAccessRestriction[] = [
    { kind: "project_context", projectId },
    ...(parseKnowledgeRestrictions(chunk.data.source_restrictions) ?? []),
  ];

  const access = await authorizeSourceRestrictions(
    tx,
    input.principal,
    restrictions,
  );

  if (chunk.data.snapshot_digest !== selection.snapshotDigest) {
    log.debug(
      { projectId, chunkId },
      "[FIX] reviewed repository section changed before attachment",
    );
    throw new MaisterError(
      "CONFLICT",
      "The indexed section changed. Review it before attaching.",
      {
        details: { reason: "knowledge_source_changed" },
      },
    );
  }

  return {
    projectId,
    chunkId,
    sourceId: chunk.data.source_id,
    sourceVersion: chunk.data.source_version,
    content: chunk.data.content,
    sourceRestrictions: restrictionsForKnowledgeAccess(access),
    anchor: {
      stableId: chunk.data.stable_id,
      path: chunk.data.path,
      range: chunk.data.source_range,
    },
  };
}

type SourceBinding = Readonly<{
  selection: KnowledgeSourceSelection;
  capture?: RepositoryCapture;
}>;

export async function prepareWorkspaceSourceSelections(
  tx: KnowledgeTransaction,
  input: Readonly<{
    owner: Owner;
    principal: KnowledgePrincipal;
    selections: readonly KnowledgeSourceSelection[];
    recordId?: string;
  }>,
): Promise<
  Readonly<{
    bindings: readonly SourceBinding[];
    restrictions: readonly KnowledgeAccessRestriction[];
  }>
> {
  const seen = new Set<string>();
  const bindings: SourceBinding[] = [];
  const restrictions: KnowledgeAccessRestriction[] = [];

  for (const selection of input.selections) {
    const revision = "revision" in selection ? selection.revision : null;
    const key = JSON.stringify([
      selection.kind,
      selection.id,
      revision,
      selection.kind === "repository_section" ? selection.snapshotDigest : null,
    ]);

    if (seen.has(key)) continue;
    seen.add(key);
    if (selection.kind === "knowledge") {
      const { record, access } = await readKnowledgeRecord(
        tx,
        input.principal,
        {
          recordId: selection.id,
          revision: selection.revision,
        },
      );

      if (!sameOwner(input.owner, record.owner))
        throw unavailableKnowledgeReference();
      const inherited = restrictionsForKnowledgeAccess(access);

      if (
        input.recordId &&
        inherited.some(
          (restriction) =>
            restriction.kind === "record" &&
            restriction.recordId === input.recordId,
        )
      )
        throw new MaisterError(
          "CONFIG",
          "A page cannot attach a source that depends on itself",
        );
      restrictions.push(...inherited);
    } else if (selection.kind === "repository_section") {
      const capture = await prepareRepositorySection(tx, input, selection);

      restrictions.push(...(capture.sourceRestrictions ?? []));
      bindings.push({ selection, capture });
      continue;
    } else {
      const run = await authorizeWorkspaceRun(
        tx,
        input.principal,
        input.owner,
        selection.id,
      );

      if (selection.kind === "run_result") {
        const result = await inspectAuthorizedRetainedRunResult(
          tx,
          { runId: selection.id, revision: selection.revision },
          run.contract,
        );

        if (!result || result.validity === "invalid")
          throw unavailableKnowledgeReference();
      }
      restrictions.push(...run.restrictions);
    }
    bindings.push({ selection });
  }

  return {
    bindings,
    restrictions: additionalKnowledgeRestrictions(input.owner, restrictions),
  };
}

/** A repeated selection can still name a new version of an indexed section. */
export async function hasNewWorkspaceSources(
  tx: KnowledgeTransaction,
  recordId: string,
  revision: number,
  selections: readonly KnowledgeSourceSelection[],
): Promise<boolean> {
  if (!selections.length) return false;
  const { rows } = await tx.execute(sql`
    SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(selections)}::jsonb)
      AS requested(kind text,id text,revision int,"snapshotDigest" text)
    WHERE NOT EXISTS (
      SELECT FROM brain_workspace_link_occurrences l
      WHERE l.record_id=${recordId} AND l.revision=${revision} AND l.kind='source'
        AND l.target_kind=requested.kind AND l.target_id=requested.id AND l.target_revision IS NOT DISTINCT FROM requested.revision
        AND (requested.kind<>'repository_section' OR EXISTS (
          SELECT FROM brain_revision_evidence e JOIN brain_evidence_witnesses w ON w.id=e.witness_id
          WHERE e.record_id=l.record_id AND e.revision=l.revision AND w.selector='chunk:' || l.target_id
            AND ${repositorySectionSnapshotDigest({ sourceVersion: sql`w.source_version`, content: sql`w.capture_locator->>'content'`, path: sql`w.capture_locator->'indexedSection'->>'path'`, range: sql`w.capture_locator->'indexedSection'->'range'` })}=requested."snapshotDigest"
        ))
    ) LIMIT 1
  `);

  return rows.length > 0;
}

export async function bindWorkspaceSourceSelections(
  tx: KnowledgeTransaction,
  input: Readonly<{
    recordId: string;
    revision: number;
    bindings: readonly SourceBinding[];
  }>,
): Promise<void> {
  const { rows } = await tx.execute(sql`
    SELECT occurrence,target_kind,target_id,target_revision FROM brain_workspace_link_occurrences
    WHERE record_id=${input.recordId} AND revision=${input.revision} AND kind='source'
    ORDER BY occurrence
  `);
  const existing = z
    .array(
      z.object({
        occurrence: z.number().int(),
        target_kind: z.string(),
        target_id: z.string(),
        target_revision: knowledgeRevisionSchema.nullable(),
      }),
    )
    .parse(rows);
  const retained = new Set(
    existing.map((row) =>
      JSON.stringify([row.target_kind, row.target_id, row.target_revision]),
    ),
  );
  let occurrence = (existing.at(-1)?.occurrence ?? 1023) + 1;

  for (const { selection, capture } of input.bindings) {
    if (capture)
      await captureChunkEvidence(tx, { ...capture, recordId: input.recordId });
    const revision = "revision" in selection ? selection.revision : null;
    const key = JSON.stringify([selection.kind, selection.id, revision]);

    if (retained.has(key)) continue;
    if (retained.size >= 64)
      throw new MaisterError(
        "PRECONDITION",
        "The page exceeds the source attachment limit",
        {
          details: { reason: "knowledge_capture_limit" },
        },
      );

    await tx.execute(sql`
      INSERT INTO brain_workspace_link_occurrences(record_id,revision,occurrence,kind,target_kind,target_id,target_revision)
      VALUES(${input.recordId},${input.revision},${occurrence},'source',${selection.kind},${selection.id},${revision})
    `);
    retained.add(key);
    occurrence++;
  }
  log.debug(
    {
      recordId: input.recordId,
      revision: input.revision,
      sources: input.bindings.length,
    },
    "[FIX] exact knowledge source bindings retained",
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
): Promise<
  Readonly<{
    references: readonly WorkspaceRunReference[];
    restrictions: readonly KnowledgeAccessRestriction[];
  }>
> {
  const { rows } = await tx.execute(sql`
    SELECT e.target_kind,e.target_id,e.target_revision,
      coalesce(t.title, 'Run result') AS label
    FROM brain_workspace_link_occurrences e JOIN runs r ON r.id=e.target_id
    LEFT JOIN tasks t ON t.id=r.task_id
    WHERE e.record_id=${record.id} AND e.revision=${record.revision} AND e.kind='source'
      AND e.target_kind IN ('run','run_result')
    ORDER BY e.occurrence LIMIT 64
  `);
  const references: WorkspaceRunReference[] = [];
  const restrictions: KnowledgeAccessRestriction[] = [];

  for (const row of rows) {
    const id = row.target_id;
    const kind = row.target_kind;

    if (typeof id !== "string" || (kind !== "run" && kind !== "run_result"))
      continue;
    try {
      const run = await authorizeWorkspaceRun(
        tx,
        principal,
        record.owner,
        id,
        scope.projects
          ? { projects: scope.projects, company: scope.company }
          : undefined,
      );

      restrictions.push(...run.restrictions);
    } catch (error) {
      if (
        isMaisterError(error) &&
        (error.code === "UNAUTHORIZED" ||
          error.details?.reason === "knowledge_reference_unavailable")
      )
        continue;
      throw error;
    }
    references.push({
      kind,
      id,
      label: typeof row.label === "string" ? row.label.slice(0, 256) : "Run",
      ...(typeof row.target_revision === "number" && {
        revision: row.target_revision,
      }),
    });
  }

  return { references, restrictions };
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
      const run = await authorizeWorkspaceRun(
        tx,
        principal,
        record.owner,
        selector.runId,
        selected ? { projects: selected, company: allowCompany } : undefined,
      );
      const result = await inspectAuthorizedRetainedRunResult(
        tx,
        selector,
        run.contract,
      );

      if (!result || result.validity === "invalid")
        throw unavailableKnowledgeReference();
      const restrictions = canonicalKnowledgeRestrictions([
        ...restrictionsForKnowledgeAccess(read.access),
        ...run.restrictions,
      ]);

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
        {
          kind: "knowledge",
          id: selector.recordId,
          revision: selector.recordRevision,
        },
        { kind: "run_result", id: selector.runId, revision: selector.revision },
      ]);

      return result;
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}

export async function readWorkspaceKnowledgeWitness(
  db: KnowledgeDatabase,
  principal: KnowledgePrincipal,
  selector: Readonly<{
    witnessId: string;
    recordId: string;
    recordRevision: number;
  }>,
  space?: SpaceKnowledgeRead,
): Promise<KnowledgeWitnessDto> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);
      await configureKnowledgeReadExecution(tx, principal.kind);
      const selected = space ? await lockSpaceKnowledgeRead(tx, space) : null;
      const consumer = await lockKnowledgeReadConsumer(tx, principal);
      const allowCompany = space
        ? await isSpaceCompanyKnowledgeEnabled(tx, space.turnId)
        : false;
      const { record, access, evidence } = await readKnowledgeRecord(
        tx,
        principal,
        {
          recordId: selector.recordId,
          revision: selector.recordRevision,
        },
      );
      const proof = evidence.find(
        (entry) =>
          "witness" in entry && entry.witness.id === selector.witnessId,
      );

      if (!proof || !("witness" in proof))
        throw unavailableKnowledgeReference();
      const { witness } = proof;
      const restrictions = restrictionsForKnowledgeAccess(access);
      const references: readonly TraceRef[] = [
        { kind: "knowledge", id: record.id, revision: record.revision },
        { kind: "witness", id: witness.id },
      ];

      await recordKnowledgeDisclosure(tx, consumer, restrictions);
      if (space && selected) {
        await recordSpaceKnowledgeRead(
          tx,
          space,
          selected,
          [{ ...record, restrictions }],
          {
            allowCompanyKnowledge: allowCompany,
          },
        );
        await retainSpaceKnowledgeNavigation(
          tx,
          space.turnId,
          "witness",
          selector,
          references,
        );
      }
      await retainKnowledgeNavigation(
        tx,
        consumer,
        "witness",
        selector,
        references,
      );

      return witness;
    });
  } catch (error) {
    throw redactQueryError(error);
  }
}
