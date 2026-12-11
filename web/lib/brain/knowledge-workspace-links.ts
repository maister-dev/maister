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
import { knowledgeLookupKey } from "@/lib/knowledge-markdown/codec";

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

export type WorkspaceLinkPage = Readonly<{
  id: string;
  pathKey: string | null;
  title: string;
  aliases: readonly string[];
}>;

function workspaceLinkHint(token: BoundToken, sourcePath: string | null) {
  // Exported properties can hold external permalinks, which are not note paths.
  if (/^https?:\/\//i.test(token.target)) return null;
  const key = resolveKnowledgePathHint(token, sourcePath);

  return key
    ? { key, shortName: token.syntax === "wikilink" && !key.includes("/") }
    : null;
}

export function workspaceLinkResolver<T extends WorkspaceLinkPage>(
  pages: readonly T[],
  preferredPaths: ReadonlyMap<string, T> = new Map(),
) {
  const paths = new Map<string, Map<string, T>>();
  const names = new Map<string, Map<string, T>>();

  for (const page of pages) {
    if (page.pathKey !== null) addPage(paths, page.pathKey, page);
    for (const name of [page.title, ...page.aliases])
      addPage(names, knowledgeLookupKey(name), page);
  }

  return (token: BoundToken, sourcePath: string | null) => {
    const hint = workspaceLinkHint(token, sourcePath);

    if (!hint) return { status: "external" } as const;
    const preferred = preferredPaths.get(hint.key);

    if (preferred) return { status: "matched", page: preferred } as const;
    const matches =
      paths.get(hint.key) ?? (hint.shortName ? names.get(hint.key) : undefined);
    const first = matches?.values().next().value;

    if (!matches || !first) return { status: "missing" } as const;
    if (matches.size > 1) return { status: "ambiguous" } as const;

    return { status: "matched", page: first } as const;
  };
}

function addPage<T extends WorkspaceLinkPage>(
  index: Map<string, Map<string, T>>,
  key: string,
  page: T,
): void {
  const matches = index.get(key) ?? new Map<string, T>();

  matches.set(page.id, page);
  index.set(key, matches);
}

const workspaceLinkPageSchema = z.object({
  id: z.string(),
  pathKey: z.string().nullable(),
  title: z.string(),
  aliases: z.array(z.string()),
});

async function findLinkTarget(
  tx: KnowledgeTransaction,
  identity: KnowledgePrincipalIdentity,
  owner: Owner,
  token: BoundToken,
  sourcePath: string | null,
): Promise<string | undefined> {
  const hint = workspaceLinkHint(token, sourcePath);

  if (!hint) return undefined;
  const { key, shortName } = hint;
  const selectedOwner =
    owner.kind === "project"
      ? sql`i.project_id=${owner.projectId}`
      : sql`i.company_id=${owner.companyId}`;
  const matches = shortName
    ? sql`i.path_key=${key} OR normalize(lower(btrim(i.title)), NFC)=${key}
      OR EXISTS (
        SELECT FROM brain_record_revisions r JOIN LATERAL jsonb_array_elements_text(r.aliases) a(value) ON true
        WHERE r.record_id=i.id AND r.revision=i.current_revision AND normalize(lower(btrim(a.value)), NFC)=${key}
      )`
    : sql`i.path_key=${key}`;
  const policy = knowledgeReadPolicyCte(
    identity,
    sql`${selectedOwner} AND (${matches}) AND i.status='active'
      AND (i.expires_at IS NULL OR i.expires_at > now())`,
  );
  const result = await tx.execute(sql`
    ${policy} SELECT i.id,i.path_key AS "pathKey",i.title,COALESCE(r.aliases,'[]'::jsonb) AS aliases
    FROM knowledge_readable_records i
    JOIN brain_record_revisions r ON r.record_id=i.id AND r.revision=i.current_revision
    ORDER BY i.path_key IS NOT DISTINCT FROM ${key} DESC,i.id LIMIT 2
  `);
  const resolved = workspaceLinkResolver(
    z.array(workspaceLinkPageSchema).parse(result.rows),
  )(token, sourcePath);

  return resolved.status === "matched" ? resolved.page.id : undefined;
}

export type WorkspaceLinkBinding = Readonly<{
  id: string;
  revision: number | null;
}>;

export async function readWorkspaceLinkBindings(
  tx: KnowledgeTransaction,
  recordId: string,
  revision: number | null,
) {
  const { rows } = await tx.execute(sql`
    SELECT kind,token,target_id,target_revision,property
    FROM brain_workspace_link_occurrences
    WHERE record_id=${recordId} AND revision=${revision} AND target_kind='knowledge'
      AND kind IN ('mention','relation')
    ORDER BY occurrence
  `);

  return z.array(storedBindingSchema).parse(rows);
}

export function matchWorkspaceLinkBindings(
  tokens: readonly BoundToken[],
  prior: readonly z.infer<typeof storedBindingSchema>[],
): (WorkspaceLinkBinding | null)[] {
  const byToken = new Map<string, WorkspaceLinkBinding[]>();

  for (const binding of prior) {
    const key = JSON.stringify([binding.kind, binding.token, binding.property]);
    const matches = byToken.get(key) ?? [];

    matches.push({ id: binding.target_id, revision: binding.target_revision });
    byToken.set(key, matches);
  }

  return tokens.map(
    ({ kind, target, property }) =>
      byToken.get(JSON.stringify([kind, target, property]))?.shift() ?? null,
  );
}

async function insertWorkspaceLinkBindings(
  tx: KnowledgeTransaction,
  recordId: string,
  revision: number,
  tokens: readonly BoundToken[],
  bindings: readonly (WorkspaceLinkBinding | null)[],
): Promise<void> {
  let count = 0;

  for (const [occurrence, token] of tokens.entries()) {
    const binding = bindings[occurrence];

    if (!binding) continue;
    await tx.execute(sql`
      INSERT INTO brain_workspace_link_occurrences(record_id,revision,occurrence,kind,target_kind,target_id,target_revision,token,start_offset,end_offset,property)
      VALUES(${recordId},${revision},${occurrence},${token.kind},'knowledge',${binding.id},${binding.revision},${token.target},${token.start},${token.end},${token.property})
    `);
    count++;
  }

  log.debug(
    { recordId, revision, candidates: tokens.length, count },
    "knowledge link bindings retained",
  );
}

/** The archive plan already selected and authorized these targets before writing. */
export async function replaceWorkspaceLinkBindings(
  tx: KnowledgeTransaction,
  recordId: string,
  revision: number,
  tokens: readonly BoundToken[],
  bindings: readonly (WorkspaceLinkBinding | null)[],
): Promise<void> {
  await tx.execute(sql`
    DELETE FROM brain_workspace_link_occurrences
    WHERE record_id=${recordId} AND revision=${revision} AND kind<>'source'
  `);
  await insertWorkspaceLinkBindings(tx, recordId, revision, tokens, bindings);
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
  const prior = matchWorkspaceLinkBindings(
    tokens,
    await readWorkspaceLinkBindings(tx, input.recordId, input.priorRevision),
  );
  const identity = await resolveKnowledgePrincipal(
    tx,
    input.principal,
    "knowledge:read",
  );
  const bindings: (WorkspaceLinkBinding | null)[] = [];

  for (const [occurrence, token] of tokens.entries()) {
    const existing = prior[occurrence];

    if (existing) {
      bindings.push(existing);
      continue;
    }
    const id = await findLinkTarget(
      tx,
      identity,
      input.owner,
      token,
      parsedSnapshot.data.path,
    );

    bindings.push(id ? { id, revision: null } : null);
  }

  await insertWorkspaceLinkBindings(
    tx,
    input.recordId,
    input.revision,
    tokens,
    bindings,
  );
}
