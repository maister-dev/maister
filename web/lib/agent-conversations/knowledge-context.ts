import "server-only";

import type { ContextManifest, ConversationEnvelope } from "./inputs";
import type { EvidencePacket } from "./packet";
import type { ConversationProfileActor } from "./profile";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

import { concealUnavailable } from "./access";
import { conversationRefusal } from "./http-errors";
import { packEvidence } from "./packet";

import {
  canReadProjectExecutionRevision,
  canReadRetainedVaultSource,
  prepareConversationVault,
  readExistingProjectVault,
} from "@/lib/agent-memory-vault/project-access";
import { searchMemory } from "@/lib/agent-memory-vault/search";
import {
  readVaultPayload,
  readVaultRevision,
} from "@/lib/agent-memory-vault/store";
import { resolveAmbientMemoryEnabled } from "@/lib/brain/ambient-config";
import {
  buildFtsMatchPredicateSql,
  buildMultilingualTsQuerySql,
} from "@/lib/brain/hybrid-search";
import {
  authorizeKnowledgeRevisionRead,
  restrictionsForKnowledgeAccess,
} from "@/lib/brain/knowledge-restrictions";
import { isMaisterError } from "@/lib/errors";

type Reference = Extract<
  ConversationEnvelope["references"][number],
  { kind: "knowledge" | "memory" }
>;
const unanchored = { taskId: null, runId: null };
function hidden(): never {
  throw conversationRefusal("conversation_resource_not_found");
}

async function vaultItem(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  ref: Extract<Reference, { kind: "memory" }>,
) {
  const vaultId = await readExistingProjectVault(tx, actor);
  if (!vaultId) return hidden();
  const revision = await readVaultRevision(
    tx,
    vaultId,
    ref.noteId,
    ref.revisionId,
  );
  if (
    !revision.contentSha256 ||
    !(await canReadProjectExecutionRevision(
      tx,
      actor.projectId,
      revision,
      null,
    ))
  )
    return hidden();
  const restriction = {
    kind: "agent_vault_revision_v1" as const,
    vaultId,
    noteId: ref.noteId,
    revisionId: ref.revisionId,
    contentSha256: revision.contentSha256,
  };
  if (!(await canReadRetainedVaultSource(tx, actor.userId, restriction)))
    return hidden();
  const excerpt = await readVaultPayload(tx, revision);
  return packEvidence(
    unanchored,
    [
      {
        kind: "memory",
        label: "memory_revision",
        provenance: "agent_vault_revision",
        sourceId: ref.noteId,
        revision: ref.revisionId,
        recordedAt: revision.createdAt.toISOString(),
        excerpt,
        memoryEvidence: ["available"],
      },
    ],
    [restriction],
  );
}

async function brainItem(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  ref: Extract<Reference, { kind: "knowledge" }>,
) {
  const revision = Number(ref.revisionId);
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    String(revision) !== ref.revisionId ||
    revision > 2147483647
  )
    return hidden();
  const {
    rows: [item],
  } = await tx.execute<{ assertion: string; recordedAt: string }>(sql`
  SELECT rev.assertion,to_char(rev.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
  FROM brain_items i JOIN brain_record_revisions rev ON rev.record_id=i.id AND rev.revision=${revision}
  JOIN agent_project_links l ON l.id=${actor.agentLinkId} AND l.project_id=i.project_id AND l.agent_id=${actor.agentId}
  WHERE i.id=${ref.itemId} AND i.project_id=${actor.projectId} AND i.company_id IS NULL
   AND i.status<>'withdrawn' AND l.can_read_brain AND i.visibility='owner_grants' FOR SHARE OF i,l`);
  if (!item) return hidden();
  const access = await authorizeKnowledgeRevisionRead(
    tx,
    { kind: "user", userId: actor.userId },
    ref.itemId,
    revision,
  );
  const restrictions = restrictionsForKnowledgeAccess(access);
  // Without an execution identity a preview cannot attest cross-project, restricted or delegated source grants.
  if (
    !restrictions.every((r) =>
      r.kind === "record"
        ? r.recordId === ref.itemId
        : (r.kind === "project" ||
            r.kind === "project_context" ||
            r.kind === "project_visibility") &&
          r.projectId === actor.projectId,
    )
  )
    return hidden();
  return packEvidence(
    unanchored,
    [
      {
        kind: "knowledge",
        sourceId: ref.itemId,
        revision: ref.revisionId,
        recordedAt: item.recordedAt,
        excerpt: item.assertion,
        label: "knowledge_revision",
        provenance: "brain_record_revision",
        memoryEvidence: ["available"],
      },
    ],
    restrictions,
  );
}

export async function selectedKnowledge(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  ref: Reference,
): Promise<EvidencePacket> {
  try {
    return await (ref.kind === "memory"
      ? vaultItem(tx, actor, ref)
      : brainItem(tx, actor, ref));
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "agent_memory_unavailable"
    )
      return hidden();
    return concealUnavailable(error);
  }
}

/** Replay reads by retained identity only. A later high-ranking note cannot replace a cited revision. */
export async function knowledgeReferences(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  envelope: ConversationEnvelope,
  explicitCount: number,
  retained?: ContextManifest,
  ambientDefault?: boolean | null,
): Promise<EvidencePacket[]> {
  if (envelope.scope.kind !== "general") return [];
  const refs: Reference[] = [];
  if (retained) {
    // Inherited citations follow explicit and ambient sources. Hoisting a
    // later memory across an inherited task would change both local handles.
    for (const s of retained.sources.slice(explicitCount)) {
      if (
        s.runId !== null ||
        s.taskId !== null ||
        s.revision === null ||
        (s.kind !== "memory" && s.kind !== "knowledge")
      )
        break;
      if (s.kind === "memory")
        refs.push({
          kind: "memory",
          noteId: s.sourceId,
          revisionId: s.revision,
        });
      if (s.kind === "knowledge")
        refs.push({
          kind: "knowledge",
          itemId: s.sourceId,
          revisionId: s.revision,
        });
    }
  } else {
    const {
      rows: [link],
    } = await tx.execute<{
      brain: boolean;
      memory: boolean;
    }>(sql`SELECT can_read_brain AND EXISTS(SELECT 1 FROM projects WHERE id=${actor.projectId} AND brain_enabled) AS brain,memory_enabled AS memory FROM agent_project_links
     WHERE id=${actor.agentLinkId} AND project_id=${actor.projectId} AND agent_id=${actor.agentId} AND enabled`);
    if (!link) return hidden();
    if (link.memory && (await readExistingProjectVault(tx, actor))) {
      const { hits } = await searchMemory(
        tx,
        { q: envelope.question, mode: "lexical", limit: 3 },
        prepareConversationVault(actor),
      );
      for (const { noteId, revisionId } of hits)
        refs.push({ kind: "memory", noteId, revisionId });
    }
    const query = buildMultilingualTsQuerySql(envelope.question);
    if (
      link.brain &&
      query &&
      (
        await resolveAmbientMemoryEnabled(tx, {
          projectId: actor.projectId,
          flowOrAgentDefault: ambientDefault,
        })
      ).effective
    ) {
      const { rows } = await tx.execute<{
        id: string;
        revision: string;
      }>(sql`SELECT i.id,i.current_revision::text AS revision FROM brain_items i
      WHERE project_id=${actor.projectId} AND company_id IS NULL AND status='active' AND visibility='owner_grants'
        AND (expires_at IS NULL OR expires_at>clock_timestamp()) AND ${buildFtsMatchPredicateSql(sql`i.tsv_multi`, query)}
      ORDER BY ts_rank_cd(i.tsv_multi,${query.broadTsQuery}) DESC,i.id LIMIT 3`);
      for (const item of rows)
        refs.push({
          kind: "knowledge",
          itemId: item.id,
          revisionId: item.revision,
        });
    }
  }
  const packets: EvidencePacket[] = [];
  for (const ref of refs) {
    try {
      packets.push(await selectedKnowledge(tx, actor, ref));
    } catch (error) {
      if (
        retained ||
        !isMaisterError(error) ||
        error.details?.reason !== "conversation_resource_not_found"
      )
        throw error;
    }
  }
  return packets;
}
