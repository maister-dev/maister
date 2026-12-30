import "server-only";

import type { VaultRevisionRestriction } from "@/lib/company/types";
import type { Db } from "@/lib/execution-host/db";
import type { EvidenceWitness } from "./inputs";
import type { EvidenceAnchor, EvidenceItem } from "./source";

import { sql } from "drizzle-orm";

import { MEMORY_INDEX } from "@/lib/agent-memory-vault/paths";
import {
  canReadProjectExecutionRevision,
  canReadRetainedVaultSource,
  readExistingProjectVault,
} from "@/lib/agent-memory-vault/project-access";
import {
  escapeMemoryProtocolMarkers,
  MEMORY_PROTOCOL_HASH,
  MEMORY_PROTOCOL_VERSION,
} from "@/lib/agent-memory-vault/protocol";
import {
  readVaultPayload,
  readVaultRevision,
} from "@/lib/agent-memory-vault/store";
import { vaultRevisionRestrictionSchema } from "@/lib/company/types";

type ManifestEntry = {
  source: VaultRevisionRestriction;
  is_index: boolean;
  message_id: string;
  recorded_at: string;
};

async function readEntry(
  db: Db,
  anchor: EvidenceAnchor,
  entry: ManifestEntry,
): Promise<EvidenceItem | null> {
  const parsed = vaultRevisionRestrictionSchema.safeParse(entry.source);

  if (!parsed.success) return null;
  const source = parsed.data;

  // The human's stronger grants cannot substitute for the selected agent's authority.
  const revision = await readVaultRevision(
    db,
    source.vaultId,
    source.noteId,
    source.revisionId,
  );

  if (
    !(await canReadProjectExecutionRevision(
      db,
      anchor.projectId,
      revision,
      null,
    ))
  )
    return null;
  if (!(await canReadRetainedVaultSource(db, anchor.userId, source)))
    return null;
  const index = entry.is_index;
  const excerpt = escapeMemoryProtocolMarkers(
    index ? await readVaultPayload(db, revision) : revision.path,
  );
  // Check the exact dispatched fragment in PostgreSQL, never load the surrounding private prompt.
  const fragment = index
    ? `\n${MEMORY_INDEX}\n${excerpt}\n\nVisible paths\n`
    : `\n- ${excerpt}\n`;
  const { rows } = await db.execute(sql`SELECT 1 FROM run_messages
    WHERE id=${entry.message_id} AND run_id=${anchor.runId} AND strpos(content,${fragment}) > 0`);

  if (!rows.length) return null;

  return {
    kind: "memory",
    sourceId: source.noteId,
    revision: source.revisionId,
    recordedAt: entry.recorded_at,
    label: index ? "memory_index" : "memory_path",
    excerpt,
    provenance: "vault_manifest",
    memoryEvidence: index ? ["available", "injected"] : ["available"],
    limitation: index ? "consultation_unknown" : "path_only",
    restrictions: [source],
  };
}

/** Resolve a retained primary's dispatched manifest. Paths never imply the note body was read. */
export async function memoryEvidence(
  db: Db,
  anchor: EvidenceAnchor,
  selected?: readonly EvidenceWitness[],
): Promise<EvidenceItem[]> {
  const requested = selected?.filter(
    (item) =>
      item.kind === "memory" &&
      item.runId === anchor.runId &&
      item.taskId === anchor.taskId &&
      item.revision !== null,
  );

  if (requested?.length === 0) return [];

  return db.transaction(async (tx) => {
    const vaultId = await readExistingProjectVault(tx, anchor);

    if (!vaultId) return [];
    const exact = requested
      ? sql`AND (r.note_id,r.id) IN (${sql.join(
          requested.map((item) => sql`(${item.sourceId},${item.revision})`),
          sql`,`,
        )})`
      : sql``;
    const { rows } = await tx.execute<ManifestEntry>(sql`
      SELECT ref AS source, m.id AS message_id,
        to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at,
        (i.index_note_id=r.note_id AND i.index_revision_id=r.id AND r.path=${MEMORY_INDEX}) IS TRUE AS is_index
      FROM agent_memory_injections i
      JOIN runs a ON a.id=i.run_id AND a.project_id=${anchor.projectId} AND a.task_id=${anchor.taskId}
        AND a.agent_link_id=${anchor.agentLinkId} AND a.source_agent_id=${anchor.agentId}
        AND a.execution_role='primary' AND a.agent_conversation_id IS NULL
      JOIN execution_commands c ON c.id=i.application_receipt_id AND c.run_id=i.run_id
        AND c.execution_assignment_id=i.session_key AND c.kind='session.prompt' AND c.owner_kind='agent_turn'
        AND c.state='succeeded' AND c.application_state='applied'
      JOIN agent_turns t ON t.command_id=c.id AND t.run_id=c.run_id AND t.state='applied'
      JOIN run_messages m ON m.run_id=t.run_id AND m.role='user' AND m.node_attempt_id IS NULL
        AND m.delivery='prompted' AND m.prompt_dispatch_key='agent_turn:'||t.variant||':'||t.id||':'||t.ordinal
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(i.tree->'references')='array'
        THEN i.tree->'references' ELSE '[]'::jsonb END) AS refs(ref)
      JOIN agent_memory_revisions r ON r.vault_id=i.vault_id AND r.vault_id=ref->>'vaultId'
        AND r.id=ref->>'revisionId' AND r.note_id=ref->>'noteId' AND r.content_sha256=ref->>'contentSha256'
      JOIN agent_memory_notes n ON n.id=r.note_id AND n.vault_id=r.vault_id AND n.deleted_at IS NULL
      WHERE i.run_id=${anchor.runId} AND i.vault_id=${vaultId} AND i.application_state='applied'
        AND i.node_attempt_id IS NULL AND i.protocol_version=${MEMORY_PROTOCOL_VERSION}
        AND i.protocol_sha256=${MEMORY_PROTOCOL_HASH}
        AND ((i.index_note_id=r.note_id AND i.index_revision_id=r.id) OR i.tree->'paths' ? r.path)
        ${exact}
      ORDER BY is_index DESC, m.created_at, m.id, r.id
      LIMIT ${requested?.length ?? 4}
      FOR SHARE OF i,m,n`);
    const sources: EvidenceItem[] = [];

    for (const row of rows) {
      const item = await readEntry(tx, anchor, row);

      if (item) sources.push(item);
    }

    return sources;
  });
}
