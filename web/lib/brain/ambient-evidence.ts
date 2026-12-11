import "server-only";

import type {
  AmbientContextDb,
  AmbientReturnedItem,
  AssembleAmbientContextInput,
} from "./ambient-context";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type {
  PrepareVaultAccess,
  VaultAccess,
} from "@/lib/agent-memory-vault/store";
import type { KnowledgePrincipal } from "./knowledge-types";

import { sql } from "drizzle-orm";

import { isProjectBrainEnabled } from "./guard";
import { authorizeKnowledge } from "./knowledge-access";
import { assertScratchLessonRecordSources } from "./lesson-source-authority";
import { BRAIN_POLICY } from "./policy";
import {
  authorizeKnowledgeRevisionRead,
  restrictionsForKnowledgeAccess,
} from "./knowledge-restrictions";
import { usesNativeKnowledgeTransport } from "./knowledge-execution-access";

import { requireVaultActive } from "@/lib/agent-memory-vault/cutover";
import {
  canReadProjectExecutionRevision,
  prepareHumanProjectVault,
  requireEnabledAttachment,
} from "@/lib/agent-memory-vault/project-access";
import { readVaultRevision } from "@/lib/agent-memory-vault/store";
import { MaisterError } from "@/lib/errors";

export function resolveCompanyPrincipal(
  input: AssembleAmbientContextInput,
): Extract<KnowledgePrincipal, { kind: "user" | "execution" }> | null {
  if (
    input.anchor.surface === "company_agent" ||
    input.anchor.surface === "company_flow"
  ) {
    if (input.actor.type === "agent") {
      if (
        input.anchor.surface === "company_flow" &&
        input.anchor.nodeAttemptId === null
      ) {
        return null;
      }

      return {
        kind: "execution",
        runId: input.anchor.runId,
        nodeAttemptId:
          input.anchor.surface === "company_flow"
            ? input.anchor.nodeAttemptId
            : null,
      };
    }
  }

  const userId =
    input.actor.userId ?? (input.actor.type === "user" ? input.actor.id : null);

  if (typeof userId === "string" && userId.length > 0) {
    return { kind: "user", userId };
  }

  return null;
}

export async function canAgentReadProjectBrain(
  db: AmbientContextDb,
  agentId: string,
  projectId: string,
): Promise<boolean> {
  const { rows } = await db.execute(sql`
    SELECT enabled AND can_read_brain AS can_read_brain
    FROM agent_project_links
    WHERE agent_id = ${agentId} AND project_id = ${projectId}
    LIMIT 1
  `);

  return Boolean(rows[0]?.can_read_brain);
}

export async function resolveVaultAccessForAmbient(
  input: AssembleAmbientContextInput,
  vaultId: string,
): Promise<{
  prepare: PrepareVaultAccess;
  sourceLabel: string;
} | null> {
  const { rows } = await input.db.execute(sql`
    SELECT id, project_id, company_id, agent_id
    FROM agent_memory_vaults
    WHERE id = ${vaultId}
    LIMIT 1
  `);
  const vault = rows[0];

  if (!vault) return null;

  const vaultProjectId =
    typeof vault.project_id === "string" ? vault.project_id : null;
  const vaultAgentId = String(vault.agent_id);

  if (
    vaultProjectId === null ||
    (input.vaultScope?.projectId &&
      vaultProjectId !== input.vaultScope.projectId)
  )
    return null;

  const userId =
    input.actor.userId ?? (input.actor.type === "user" ? input.actor.id : null);

  if (input.actor.type === "user" && userId) {
    const projectRows = await input.db.execute(
      sql`SELECT slug FROM projects WHERE id = ${vaultProjectId} LIMIT 1`,
    );
    const slug = projectRows.rows[0]?.slug;

    if (typeof slug !== "string") return null;

    return {
      prepare: prepareHumanProjectVault({
        userId,
        slug,
        agentId: vaultAgentId,
        action: "readRepoFiles",
      }),
      sourceLabel: `${slug}:${vaultAgentId}`,
    };
  }

  if (input.actor.type === "agent") {
    const runId = "runId" in input.anchor ? input.anchor.runId : null;
    const nodeAttemptId =
      "nodeAttemptId" in input.anchor ? input.anchor.nodeAttemptId : null;

    if (!runId || input.actor.agentId !== vaultAgentId) return null;

    const prepare: PrepareVaultAccess = async (tx) => {
      await requireVaultActive(tx);
      await requireEnabledAttachment(tx, vaultProjectId, vaultAgentId);
      if (!(await canAgentReadProjectBrain(tx, vaultAgentId, vaultProjectId))) {
        throw new MaisterError(
          "PRECONDITION",
          "Agent Brain access is disabled",
        );
      }
      const principal: KnowledgePrincipal | null =
        (await usesNativeKnowledgeTransport(tx, runId))
          ? { kind: "execution", runId, nodeAttemptId }
          : null;

      const access: VaultAccess = {
        vaultId,
        principalKey: `${input.actor.type}:${input.actor.id}`,
        actor: {
          kind: "agent_session",
          agentId: vaultAgentId,
          runId: runId ?? input.actor.id,
          sessionKey: "ambient",
          nodeAttemptId,
        },
        sourceProjectIds: [vaultProjectId],
        sourceRestrictions: [],
        writeAdmission: "apply",
        canRead: (readTx, revision) =>
          canReadProjectExecutionRevision(
            readTx,
            vaultProjectId,
            revision,
            principal,
          ),
        capture: async () => {},
      };

      return access;
    };

    return {
      prepare,
      sourceLabel: vaultAgentId,
    };
  }

  return null;
}

export function replayConflict(): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "The original ambient selection cannot be safely replayed",
    {
      details: { reason: "ambient_snapshot_replay_conflict" },
    },
  );
}

export async function retainedRestrictions(
  input: AssembleAmbientContextInput,
  item: AmbientReturnedItem,
): Promise<readonly KnowledgeAccessRestriction[]> {
  const { db, actor } = input;

  if (item.tier === "personal") {
    const live = input.personalFacts?.find(
      (fact) =>
        fact.itemKey === item.itemKey &&
        fact.scope === "personal" &&
        fact.ownerId === item.ownerId &&
        fact.recordId === item.recordId &&
        fact.revision === item.revision,
    );

    if (!live || actor.type !== "user" || item.ownerId !== actor.id)
      throw replayConflict();

    return live.restrictions;
  }
  if (item.tier === "vault") {
    if (
      input.vaultScope?.vaultId !== item.vaultId ||
      item.revision !== item.revisionId ||
      item.recordId !== item.noteId
    )
      throw replayConflict();
    const auth = await resolveVaultAccessForAmbient(input, item.vaultId);

    if (!auth) throw replayConflict();
    const tx = db as unknown as Parameters<PrepareVaultAccess>[0];
    const access = await auth.prepare(tx);
    const revision = await readVaultRevision(
      tx,
      item.vaultId,
      item.noteId,
      item.revisionId,
    );
    const {
      rows: [note],
    } = await tx.execute(sql`
      SELECT n.head_revision_id FROM agent_memory_notes n
      JOIN agent_memory_revision_payloads p ON p.vault_id=n.vault_id AND p.note_id=n.id AND p.revision_id=${item.revisionId}
      WHERE n.vault_id=${item.vaultId} AND n.id=${item.noteId} AND n.deleted_at IS NULL
      FOR SHARE OF n,p
    `);

    if (
      !note ||
      !revision.contentSha256 ||
      !(await access.canRead(tx, revision))
    )
      throw replayConflict();
    if (note.head_revision_id !== item.revisionId) {
      const head = await readVaultRevision(
        tx,
        item.vaultId,
        item.noteId,
        String(note.head_revision_id),
      );

      if (!(await access.canRead(tx, head))) throw replayConflict();
    }

    return input.vaultScope.includeRefs === false
      ? []
      : [
          {
            kind: "agent_vault_revision_v1",
            vaultId: item.vaultId,
            noteId: item.noteId,
            revisionId: item.revisionId,
            contentSha256: revision.contentSha256,
          },
        ];
  }

  let principal: KnowledgePrincipal | null = null;

  if (item.scope === "project") {
    const projectId = item.ownerId;

    if (
      !projectId ||
      !input.projectScopes?.some((scope) => scope.projectId === projectId) ||
      !(await isProjectBrainEnabled(db, projectId))
    )
      throw replayConflict();
    if (actor.type === "user") {
      principal = { kind: "user", userId: actor.id };
      await authorizeKnowledge(
        db,
        principal,
        { kind: "project", projectId },
        "knowledge:read",
      );
    }
    if (actor.type === "agent") {
      if (
        !actor.agentId ||
        !(await canAgentReadProjectBrain(db, actor.agentId, projectId))
      )
        throw replayConflict();
      if (
        "runId" in input.anchor &&
        (await usesNativeKnowledgeTransport(db, input.anchor.runId))
      ) {
        principal = {
          kind: "execution",
          runId: input.anchor.runId,
          nodeAttemptId:
            "nodeAttemptId" in input.anchor ? input.anchor.nodeAttemptId : null,
        };
      }
    }
    if (item.tier === "indexed") {
      const eligible =
        await db.execute(sql`SELECT 1 FROM brain_chunks c JOIN brain_sources s ON s.id=c.source_id
        WHERE c.id=${item.chunkId} AND c.project_id=${projectId} AND s.enabled AND s.chunker_id <> 'native_submission'
          AND coalesce(s.source_restrictions,'[]'::jsonb)='[]'::jsonb FOR SHARE OF c,s`);

      if (!eligible.rows.length) throw replayConflict();

      return [{ kind: "project", projectId }];
    }
  } else if (
    item.scope === "company" &&
    item.ownerId === input.companyScope?.companyId &&
    input.companyScope?.spaceEnabled !== false
  ) {
    principal = resolveCompanyPrincipal(input);
    if (!principal) throw replayConflict();
  } else throw replayConflict();

  if (
    item.tier !== "owned" ||
    !item.recordId ||
    typeof item.revision !== "number"
  )
    throw replayConflict();
  const owner =
    item.scope === "project"
      ? sql`i.project_id=${item.ownerId} AND i.visibility='owner_grants'
      AND coalesce(i.source_restrictions,'[]'::jsonb)='[]'::jsonb
      AND i.confidence>=${BRAIN_POLICY.ambientMinConfidence}`
      : sql`i.company_id=${item.ownerId}`;
  const eligible =
    await db.execute(sql`SELECT i.current_revision FROM brain_items i
    JOIN brain_record_revisions rev ON rev.record_id=i.id AND rev.revision=${item.revision}
    WHERE i.id=${item.recordId} AND ${owner} AND i.status='active' AND (i.expires_at IS NULL OR i.expires_at>now())
    ${
      principal
        ? sql.empty()
        : sql`AND coalesce(rev.source_restrictions,'[]'::jsonb)='[]'::jsonb
       AND NOT EXISTS (SELECT 1 FROM brain_revision_evidence e WHERE e.record_id=i.id AND e.revision IN (rev.revision,i.current_revision)
         AND coalesce(e.witness_snapshot->'restrictions','[]'::jsonb)<>'[]'::jsonb)`
    }
    FOR SHARE OF i,rev`);

  if (!eligible.rows.length) throw replayConflict();
  if (!principal) {
    await assertScratchLessonRecordSources(
      db,
      item.recordId,
      Number(eligible.rows[0]!.current_revision),
    );

    return [{ kind: "record", recordId: item.recordId }];
  }
  const access = await authorizeKnowledgeRevisionRead(
    db,
    principal,
    item.recordId,
    item.revision,
  );

  return restrictionsForKnowledgeAccess(access);
}
