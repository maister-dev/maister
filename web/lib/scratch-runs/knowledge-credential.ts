import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type { BoundClient } from "@/lib/execution-host/client";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { stampRunHostGrant } from "@/lib/execution-host/project-run-credentials";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { readMemoryAuthoringSettings } from "@/lib/memory-authoring/settings";
import { generateToken } from "@/lib/tokens/secret";
import { MaisterError } from "@/lib/errors";

export const SCRATCH_KNOWLEDGE_SCOPE = "scratch:knowledge:read";
export const SCRATCH_PERSONAL_MEMORY_SCOPE = "scratch:personal-memory:read";
const scratchCredentialPrefix = "scratch-knowledge:";
const binding = z.object({
  run_id: z.string(),
  owner_id: z.string(),
  project_id: z.string().nullable(),
  assignment_id: z.string(),
  epoch: z.number().int(),
  visibility: z.enum(["private", "project"]),
  use_personal_memory: z.boolean(),
});

export type ScratchKnowledgeContext = z.infer<typeof binding>;

export async function lockScratchKnowledgeContext(
  tx: SqlTransaction,
  tokenId: string,
): Promise<ScratchKnowledgeContext> {
  const [locator] = (
    await tx.execute(sql`
    SELECT bound_run_id FROM project_tokens WHERE id=${tokenId} AND origin_kind IN ('scratch_knowledge','scratch_personal_memory')
  `)
  ).rows;

  if (typeof locator?.bound_run_id !== "string")
    throw new MaisterError(
      "UNAUTHORIZED",
      "A current Scratch knowledge turn is required",
    );
  await tx.execute(
    sql`SELECT id FROM runs WHERE id=${locator.bound_run_id} FOR NO KEY UPDATE`,
  );
  await tx.execute(
    sql`SELECT run_id FROM scratch_runs WHERE run_id=${locator.bound_run_id} FOR UPDATE`,
  );
  const result = await tx.execute(sql`
    SELECT r.id AS run_id,s.created_by_user_id AS owner_id,r.project_id,
      a.id AS assignment_id,a.epoch,s.visibility,coalesce(c.memory_enabled_next_segment,true) AS use_personal_memory
    FROM project_tokens t
    JOIN runs r ON r.id=t.bound_run_id AND r.project_id IS NOT DISTINCT FROM t.project_id AND r.run_kind='scratch'
    JOIN scratch_runs s ON s.run_id=r.id AND s.project_id IS NOT DISTINCT FROM r.project_id AND s.created_by_user_id=t.owner_user_id
    JOIN execution_assignments a ON a.id=r.execution_assignment_id AND a.run_id=r.id AND a.state='active'
    JOIN users u ON u.id=s.created_by_user_id AND u.account_status='active' AND NOT u.must_change_password
    LEFT JOIN librarian_conversations c ON c.user_id=u.id
    WHERE t.id=${tokenId} AND t.revoked_at IS NULL AND t.expires_at>clock_timestamp()
      AND t.name=concat(${scratchCredentialPrefix}::text,r.id,':',a.id,':',a.epoch)
      AND ((t.origin_kind='scratch_knowledge' AND r.project_id IS NOT NULL AND t.scopes ? ${SCRATCH_KNOWLEDGE_SCOPE})
        OR (t.origin_kind='scratch_personal_memory' AND r.project_id IS NULL
          AND r.local_package_id=s.local_package_id AND s.visibility='private' AND t.scopes ? ${SCRATCH_PERSONAL_MEMORY_SCOPE}))
      AND r.status='Running' AND s.dialog_status IN('Starting','Running')
      AND EXISTS(
        SELECT FROM execution_commands cmd WHERE cmd.run_id=r.id AND cmd.execution_assignment_id=a.id AND cmd.assignment_epoch=a.epoch
          AND cmd.kind='session.prompt' AND cmd.owner_kind='scratch_message' AND cmd.state IN('accepted','delivering')
          AND cmd.owner_ref->>'turnId'=s.active_prompt_intent->'owner'->'ref'->>'turnId'
          AND cmd.owner_ref->>'promptOrdinal'=s.active_prompt_intent->'owner'->'ref'->>'promptOrdinal'
      ) FOR SHARE OF t,u,a
  `);
  const parsed = binding.safeParse(result.rows[0]);

  if (!parsed.success)
    throw new MaisterError(
      "UNAUTHORIZED",
      "A current Scratch knowledge turn is required",
    );
  const current = parsed.data;

  if (
    current.project_id &&
    !(await lockProjectWriteGrant(tx, current.project_id, current.owner_id, [
      "operateScratchRun",
    ]))
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "The Scratch owner no longer has project access",
    );
  const [preference] = (
    await tx.execute(sql`
    SELECT memory_enabled_next_segment FROM librarian_conversations WHERE user_id=${current.owner_id} FOR SHARE
  `)
  ).rows;

  return {
    ...current,
    use_personal_memory: preference?.memory_enabled_next_segment !== false,
  };
}

export type PreparedScratchKnowledgeFacade = Readonly<{
  credential: ReturnType<typeof generateToken>;
  facade: AgentMcpServer;
}>;

export async function prepareScratchKnowledgeFacade(
  db: Db,
  client: BoundClient,
): Promise<PreparedScratchKnowledgeFacade | null> {
  const { runId } = client.assignment;
  const credential = generateToken();
  const { agentFacadeMcpServerForRun } = await import("@/lib/agents/launch");
  const facade = await agentFacadeMcpServerForRun(
    db,
    runId,
    credential.secret,
    "scratch-knowledge",
  );

  if (!facade) return null;

  // A live credential can enter prompt admission without taking a settings lock.
  await readMemoryAuthoringSettings(db);

  return { credential, facade };
}

export async function issueScratchKnowledgeFacadeInTx(
  tx: Db,
  client: BoundClient,
  prepared: PreparedScratchKnowledgeFacade,
  fence?: Readonly<{ leaseToken: string }>,
): Promise<AgentMcpServer | null> {
  const { runId, id: assignmentId, epoch } = client.assignment;
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId,
    assignmentId,
  });

  if (!assignment || assignment.epoch !== epoch) return null;
  const [scratch] = (
    await tx.execute(sql`
      SELECT s.project_id,s.created_by_user_id AS owner_id,s.local_package_id,s.visibility,
        s.pre_create_stage,s.pre_create_lease_token,
        (s.pre_create_lease_expires_at > clock_timestamp()) AS lease_valid,
        (s.pre_create_deadline_at IS NULL OR s.pre_create_deadline_at > clock_timestamp()) AS deadline_valid,
        c.memory_enabled_next_segment
      FROM scratch_runs s LEFT JOIN librarian_conversations c ON c.user_id=s.created_by_user_id
      WHERE s.run_id=${runId} FOR UPDATE OF s
    `)
  ).rows;

  if (typeof scratch?.owner_id !== "string") return null;
  if (
    fence &&
    (scratch.pre_create_stage !== "claimed_for_create" ||
      scratch.pre_create_lease_token !== fence.leaseToken ||
      scratch.lease_valid !== true ||
      scratch.deadline_valid !== true)
  ) {
    return null;
  }
  const projectId =
    typeof scratch.project_id === "string" ? scratch.project_id : null;
  const personal =
    scratch.visibility === "private" &&
    scratch.memory_enabled_next_segment !== false;

  if (
    projectId === null &&
    (!personal || typeof scratch.local_package_id !== "string")
  )
    return null;
  const origin =
    projectId === null ? "scratch_personal_memory" : "scratch_knowledge";
  const scope =
    projectId === null
      ? SCRATCH_PERSONAL_MEMORY_SCOPE
      : SCRATCH_KNOWLEDGE_SCOPE;
  const tokenKind = projectId === null ? "user" : "project";
  const tokenId = randomUUID();

  await tx.execute(sql`
    UPDATE project_tokens SET revoked_at=now(),revocation_reason='revoked'
    WHERE bound_run_id=${runId} AND origin_kind=${origin} AND revoked_at IS NULL
  `);
  await tx.execute(sql`
    INSERT INTO project_tokens(id,project_id,bound_run_id,origin_kind,owner_user_id,name,token_kind,prefix,token_hash,scopes,expires_at)
    VALUES(${tokenId},${projectId},${runId},${origin},${scratch.owner_id},
      ${scratchCredentialPrefix + runId + ":" + assignmentId + ":" + epoch},${tokenKind},
      ${prepared.credential.prefix},${prepared.credential.hash},jsonb_build_array(${scope}::text),now()+interval '8 hours')
  `);
  const profile =
    projectId === null
      ? "scratch-personal-memory"
      : (await stampRunHostGrant(tx, { tokenId, runId, projectId }),
        personal ? "scratch-private-knowledge" : "scratch-knowledge");

  return {
    ...prepared.facade,
    name: "maister-knowledge",
    env: { ...prepared.facade.env, MAISTER_MCP_TOOLSET: profile },
  };
}

export async function issueScratchKnowledgeFacade(
  db: Db,
  client: BoundClient,
): Promise<AgentMcpServer | null> {
  const prepared = await prepareScratchKnowledgeFacade(db, client);

  if (!prepared) return null;

  return db.transaction((tx) =>
    issueScratchKnowledgeFacadeInTx(tx, client, prepared),
  );
}
