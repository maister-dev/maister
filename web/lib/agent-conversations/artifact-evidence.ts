import "server-only";

import type { EvidenceWitness } from "./inputs";
import type { EvidenceAnchor, EvidenceItem } from "./source";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";

import { authorizeProjectObjectRead } from "@/lib/execution-host/runtime-object-access";
import { utcTimestamp } from "@/lib/agents/activity-queries";
import { getRuntimeObjectForRun } from "@/lib/execution-host/runtime-objects";

type RetainedArtifact = {
  id: string;
  kind: "diff" | "commit_set" | "generic_file";
  createdAt: string;
  hash: string | null;
  text: string | null;
  objectId: string | null;
  locator: string;
  base: string | null;
  head: string | null;
};

/** Never follow a workspace path, untrusted URL or a user-specified host. */
export async function artifactEvidence(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
  selected?: readonly EvidenceWitness[],
): Promise<EvidenceItem[]> {
  const ids = selected
    ?.filter(
      (s) => s.kind === "artifact" || s.kind === "diff" || s.kind === "commit",
    )
    .map((s) => s.sourceId);
  if (ids?.length === 0) return [];
  const { rows } = await tx.execute<RetainedArtifact>(sql`
    SELECT a.id,a.kind,${utcTimestamp(sql`a.created_at`)} AS "createdAt",a.locator->>'kind' AS locator,
      CASE WHEN a.hash ~ '^[a-f0-9]{64}$' THEN a.hash END AS hash,
      CASE WHEN a.locator->>'kind'='inline' AND a.kind='diff' AND octet_length(a.locator->>'text')<=65536
        AND coalesce(a.locator->>'truncated','false')='false' THEN a.locator->>'text' END AS text,
      CASE WHEN a.locator->>'kind'='execution-object' THEN a.locator->>'objectId' END AS "objectId",
      coalesce(a.locator->>'baseCommit',a.locator->>'baseRef') AS base,a.locator->>'headRef' AS head
    FROM artifact_instances a WHERE a.run_id=${anchor.runId} AND a.kind IN ('diff','commit_set','generic_file')
      AND a.validity='current' AND a.retention='run' AND length(a.id) BETWEEN 1 AND 256
      AND (a.node_attempt_id IS NULL OR EXISTS(
        SELECT 1 FROM node_attempts n WHERE n.id=a.node_attempt_id AND n.run_id=a.run_id))
      ${ids ? sql`AND a.id IN ${ids}` : sql.empty()}
    ORDER BY a.created_at DESC,a.id DESC LIMIT 3`);
  const items: EvidenceItem[] = [];
  for (const row of rows) {
    const common = {
      sourceId: row.id,
      recordedAt: row.createdAt,
      href: `/runs/${encodeURIComponent(anchor.runId)}`,
      revision: row.hash,
    };
    const kind =
      row.kind === "diff"
        ? "diff"
        : row.kind === "commit_set"
          ? "commit"
          : "artifact";
    if (row.objectId) {
      const loaded = await getRuntimeObjectForRun({
        db: tx,
        runId: anchor.runId,
        objectId: row.objectId,
      });
      if (
        !loaded ||
        loaded.projectId !== anchor.projectId ||
        loaded.privateAgentRun ||
        !["evidence", "generated_artifact"].includes(loaded.object.kind)
      )
        continue;
      await authorizeProjectObjectRead(loaded, anchor.userId)(tx);
      const { generation, sha256, state } = loaded.object;
      if (!sha256 || row.hash !== sha256) continue;
      items.push({
        ...common,
        kind,
        label: kind,
        provenance: "retained_object",
        excerpt: JSON.stringify({ generation, sha256 }),
        limitation:
          state === "available" ? "metadata_only" : "bytes_unavailable",
      });
      continue;
    }
    if (
      row.text &&
      createHash("sha256").update(row.text).digest("hex") === row.hash
    ) {
      items.push({
        ...common,
        kind,
        label: kind,
        provenance: "retained_diff",
        excerpt: row.text,
      });
      continue;
    }
    const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
    const range =
      ["git-log", "git-range"].includes(row.locator) &&
      row.base &&
      row.head &&
      commit.test(row.base) &&
      commit.test(row.head);
    items.push({
      ...common,
      kind,
      label: kind,
      provenance: "artifact_record",
      limitation: "bytes_unavailable",
      excerpt: range
        ? JSON.stringify({ base: row.base, head: row.head })
        : null,
    });
  }

  return items;
}
