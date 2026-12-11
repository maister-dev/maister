import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { personalMemoryDependenciesReadable } from "./dependencies";

import { isBrainSchemaApplied } from "@/lib/brain/guard";
import { resolveKnowledgePrincipal } from "@/lib/brain/knowledge-access";
import { knowledgeReadPolicyCte } from "@/lib/brain/knowledge-query-policy";
import { knowledgeLookupKey } from "@/lib/knowledge-markdown/paths";
import {
  captureKnowledgeLinkTokens,
  resolveKnowledgePathHint,
  type BoundToken,
} from "@/lib/knowledge-markdown/bindings";

type Snapshot = Readonly<{ content: string; frontmatter: string | null }>;
const priorBinding = z.object({
  occurrence: z.number(),
  target_id: z.string(),
  target_kind: z.enum(["personal", "knowledge"]),
});

function snapshotTokens(snapshot: Snapshot): BoundToken[] {
  return captureKnowledgeLinkTokens({
    assertion: snapshot.content,
    frontmatter: snapshot.frontmatter,
  });
}

export async function bindPersonalMemoryLinks(
  tx: Db,
  input: Readonly<{
    ownerId: string;
    itemId: string;
    revision: number;
    snapshot: Snapshot;
    previous?: Snapshot;
    path: string | null;
    projectIds: readonly string[];
  }>,
): Promise<void> {
  const tokens = snapshotTokens(input.snapshot);

  if (tokens.length === 0) return;

  const previousTokens = input.previous ? snapshotTokens(input.previous) : [];
  const prior = z.array(priorBinding).parse(
    (
      await tx.execute(sql`
    SELECT occurrence,target_id,target_kind FROM librarian_memory_links
    WHERE item_id=${input.itemId} AND revision=${input.revision - 1}
    ORDER BY occurrence
  `)
    ).rows,
  );
  const used = new Set<number>();
  const visible = sql`ARRAY[${sql.join(
    input.projectIds.map((id) => sql`${id}`),
    sql`,`,
  )}]::text[]`;

  for (const [occurrence, token] of tokens.entries()) {
    const binding = prior.find((row) => {
      const previous = previousTokens[row.occurrence];

      return (
        previous &&
        !used.has(row.occurrence) &&
        previous.kind === token.kind &&
        previous.property === token.property &&
        previous.target === token.target
      );
    });
    let targetId = binding?.target_id;
    let targetKind = binding?.target_kind ?? "personal";

    if (binding) used.add(binding.occurrence);
    const projectLink =
      token.syntax === "wikilink" ? /^([^:]+)::(.+)$/.exec(token.target) : null;

    if (!targetId && projectLink && (await isBrainSchemaApplied(tx))) {
      const principal = await resolveKnowledgePrincipal(
        tx,
        { kind: "user", userId: input.ownerId },
        "knowledge:read",
      );
      const path = knowledgeLookupKey(projectLink[2]!.split("#", 1)[0]!);
      const policy = knowledgeReadPolicyCte(
        principal,
        sql`
        i.status='active' AND i.path_key=${path} AND EXISTS (
          SELECT FROM projects p WHERE p.id=i.project_id AND p.slug=${projectLink[1]}
        )
      `,
      );
      const [match] = (
        await tx.execute(
          sql`${policy} SELECT id FROM knowledge_readable_records LIMIT 1`,
        )
      ).rows;

      if (typeof match?.id === "string") {
        targetId = match.id;
        targetKind = "knowledge";
      }
    }
    if (!targetId && !projectLink) {
      const key = resolveKnowledgePathHint(token, input.path);

      if (!key) continue;
      const matches =
        token.syntax === "wikilink" && !key.includes("/")
          ? sql`
        i.path_key=${key} OR normalize(lower(btrim(r.title)),NFC)=${key} OR EXISTS(
          SELECT FROM jsonb_array_elements_text(r.aliases) a(value) WHERE normalize(lower(btrim(a.value)),NFC)=${key}
        )`
          : sql`i.path_key=${key}`;
      const { rows } = await tx.execute(sql`
        SELECT i.id, i.path_key IS NOT DISTINCT FROM ${key} AS exact_path
        FROM librarian_memory_items i JOIN librarian_memory_item_revisions r ON r.item_id=i.id AND r.revision=i.revision
        WHERE i.user_id=${input.ownerId} AND i.forgotten_at IS NULL
          AND ${personalMemoryDependenciesReadable(sql`i.source_refs`, sql`i.user_id`)}
          AND (i.valid_until IS NULL OR i.valid_until>now())
          AND (i.project_id IS NULL OR i.project_id=ANY(${visible})) AND i.source_project_ids <@ ${visible}
          AND (${matches}) ORDER BY exact_path DESC,i.id LIMIT 2
      `);
      const [first, second] = rows;

      if (
        typeof first?.id === "string" &&
        (!second || first.exact_path === true)
      )
        targetId = first.id;
    }
    if (!targetId) continue;
    await tx.execute(sql`
      INSERT INTO librarian_memory_links(item_id,revision,occurrence,kind,target_kind,target_id,start_offset,end_offset,property)
      VALUES(${input.itemId},${input.revision},${occurrence},${token.kind},${targetKind},${targetId},${token.start},${token.end},${token.property})
    `);
  }
}
