import "server-only";

import type { Owner } from "@/lib/company/types";
import type { KnowledgePrincipal } from "./knowledge-types";
import type {
  KnowledgePrincipalIdentity,
  KnowledgeTransaction,
} from "./knowledge-access";

import { sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { resolveKnowledgePrincipal } from "./knowledge-access";
import { knowledgeReadPolicyCte } from "./knowledge-query-policy";

import { MaisterError } from "@/lib/errors";
import {
  captureKnowledgeLinkTokens,
  resolveKnowledgePathHint,
  type BoundToken,
} from "@/lib/knowledge-markdown/bindings";

const log = pino({
  name: "brain:workspace-links",
  level: process.env.LOG_LEVEL ?? "info",
});

const storedBindingSchema = z.object({
  kind: z.string(),
  token: z.string().nullable(),
  target_id: z.string(),
  target_revision: z.number().int().positive().nullable(),
  property: z.string().nullable(),
});
const recordSnapshotSchema = z.object({
  path: z.string().nullable(),
  assertion: z.string(),
  frontmatter: z.string().nullable(),
});

async function findLinkTarget(
  tx: KnowledgeTransaction,
  identity: KnowledgePrincipalIdentity,
  owner: Owner,
  token: BoundToken,
  sourcePath: string | null,
): Promise<string | undefined> {
  const key = resolveKnowledgePathHint(token, sourcePath);

  if (!key) return undefined;
  const selectedOwner =
    owner.kind === "project"
      ? sql`i.project_id=${owner.projectId}`
      : sql`i.company_id=${owner.companyId}`;
  const shortName = token.syntax === "wikilink" && !key.includes("/");
  const matches = shortName
    ? sql`i.path_key=${key} OR normalize(lower(i.title), NFC)=${key}
      OR EXISTS (
        SELECT FROM brain_record_revisions r JOIN LATERAL jsonb_array_elements_text(r.aliases) a(value) ON true
        WHERE r.record_id=i.id AND r.revision=i.current_revision AND normalize(lower(a.value), NFC)=${key}
      )`
    : sql`i.path_key=${key}`;
  const policy = knowledgeReadPolicyCte(
    identity,
    sql`${selectedOwner} AND (${matches}) AND i.status='active'`,
  );
  const result = await tx.execute(sql`
    ${policy} SELECT id, path_key IS NOT DISTINCT FROM ${key} AS exact_path
    FROM knowledge_readable_records ORDER BY exact_path DESC,id LIMIT 2
  `);
  const [first, second] = result.rows;

  return first &&
    typeof first.id === "string" &&
    (!second || first.exact_path === true)
    ? first.id
    : undefined;
}

export async function bindWorkspaceLinks(
  tx: KnowledgeTransaction,
  input: Readonly<{
    principal: KnowledgePrincipal;
    owner: Owner;
    recordId: string;
    revision: number;
    priorRevision: number | null;
  }>,
): Promise<void> {
  const [snapshot] = (
    await tx.execute(sql`
    SELECT r.path,r.assertion,r.frontmatter,
      previous.revision IS NOT NULL AND previous.assertion=r.assertion
        AND previous.frontmatter IS NOT DISTINCT FROM r.frontmatter AS unchanged
    FROM brain_record_revisions r
    LEFT JOIN brain_record_revisions previous ON previous.record_id=r.record_id AND previous.revision=${input.priorRevision}
    WHERE r.record_id=${input.recordId} AND r.revision=${input.revision}
  `)
  ).rows;

  if (!snapshot)
    throw new MaisterError("CRASH", "Knowledge revision was not retained");
  const unchanged = snapshot.unchanged === true;

  if (input.priorRevision !== null) {
    await tx.execute(sql`
      INSERT INTO brain_workspace_link_occurrences(record_id,revision,occurrence,kind,target_kind,target_id,target_revision,token,start_offset,end_offset,property)
      SELECT record_id,${input.revision},occurrence,kind,target_kind,target_id,target_revision,token,start_offset,end_offset,property
      FROM brain_workspace_link_occurrences
      WHERE record_id=${input.recordId} AND revision=${input.priorRevision} AND (${unchanged} OR kind='source')
      ON CONFLICT DO NOTHING
    `);
  }
  if (unchanged) return;

  const parsedSnapshot = recordSnapshotSchema.safeParse(snapshot);

  if (!parsedSnapshot.success)
    throw new MaisterError("CONFIG", "The stored page cannot be indexed");
  const tokens = captureKnowledgeLinkTokens(parsedSnapshot.data);

  if (tokens.length === 0) return;
  const priorRows = (
    await tx.execute(sql`
    SELECT kind,token,target_id,target_revision,property
    FROM brain_workspace_link_occurrences
    WHERE record_id=${input.recordId} AND revision=${input.priorRevision} AND target_kind='knowledge'
    ORDER BY occurrence
  `)
  ).rows;
  const prior = z.array(storedBindingSchema).parse(priorRows);
  const identity = await resolveKnowledgePrincipal(
    tx,
    input.principal,
    "knowledge:read",
  );
  const reused = new Set<number>();

  let count = 0;

  for (const [occurrence, token] of tokens.entries()) {
    const priorIndex = prior.findIndex(
      (binding, index) =>
        !reused.has(index) &&
        binding.token === token.target &&
        binding.kind === token.kind &&
        binding.property === token.property,
    );
    const existing = priorIndex < 0 ? undefined : prior[priorIndex];

    if (existing) reused.add(priorIndex);
    const target =
      existing?.target_id ??
      (await findLinkTarget(
        tx,
        identity,
        input.owner,
        token,
        parsedSnapshot.data.path,
      ));

    if (!target) continue;
    await tx.execute(sql`
      INSERT INTO brain_workspace_link_occurrences(record_id,revision,occurrence,kind,target_kind,target_id,target_revision,token,start_offset,end_offset,property)
      VALUES(${input.recordId},${input.revision},${occurrence},${token.kind},'knowledge',${target},${existing?.target_revision ?? null},${token.target},${token.start},${token.end},${token.property})
    `);
    count++;
  }

  log.debug(
    {
      recordId: input.recordId,
      revision: input.revision,
      candidates: tokens.length,
      count,
    },
    "knowledge link bindings retained",
  );
}
