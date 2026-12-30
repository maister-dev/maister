import type { PoolClient } from "pg";
import type { ProjectAgentProfileSnapshot } from "@/lib/agents/project-instance-profile";
import type {
  ContextManifest,
  ConversationEnvelope,
} from "@/lib/agent-conversations/inputs";
import type { StartedPostgresTestDb } from "./pg-container";

import { randomUUID } from "node:crypto";

import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { projectRunnerIsolation } from "@/lib/acp-runners/isolation-policy";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { declareWriterCapability } from "@/lib/db/writer-capability";

import { declareCurrentTestDatabaseWriter } from "./pg-container";
import { seedOfflineAgentProject } from "./offline-agent-admission";

export async function conversationFixture(
  database: StartedPostgresTestDb,
  root: string,
) {
  await declareCurrentTestDatabaseWriter(database);
  const { projectId, userId, runnerId, agentId } =
    await seedOfflineAgentProject(database, root);
  const effective = await resolveEffectiveAgentDefinition(
    { projectId, agentId },
    database.db,
  );
  const snapshot = buildAgentActivitySnapshot(agentId, effective);

  return privateSessionFixture(database, {
    projectId,
    userId,
    runnerId,
    agentId,
    snapshot,
  });
}

type HistoricalActor = {
  projectId: string;
  userId: string;
  runnerId: string;
  agentId: string;
  snapshot: ReturnType<typeof buildAgentActivitySnapshot>;
};

type SessionDatabase = Pick<StartedPostgresTestDb, "pool" | "db">;

export async function activatePrivateFixture(
  database: SessionDatabase,
  runnerId: string,
) {
  await declareCurrentTestDatabaseWriter(database);
  await database.pool.query(
    "INSERT INTO platform_runtime_settings(id,default_runner_id) VALUES('singleton',$1) ON CONFLICT (id) DO NOTHING",
    [runnerId],
  );
  await database.pool.query(
    "UPDATE platform_runtime_settings SET isolation_admission_state='active' WHERE id='singleton'",
  );
}

export async function privateSessionFixture(
  database: SessionDatabase,
  actor: HistoricalActor,
) {
  await activatePrivateFixture(database, actor.runnerId);
  await database.pool.query(
    `UPDATE projects SET isolation_revision=1,isolation_policy='{"required":true,"network":"none"}' WHERE id=$1`,
    [actor.projectId],
  );

  return retainedPrivateSession(database, actor);
}

/** A historical private turn requires its own isolation, independent of later ordinary task policy. */
export async function retainedPrivateSession(
  database: SessionDatabase,
  actor: HistoricalActor,
) {
  const { projectId, userId, runnerId, agentId, snapshot } = actor;
  const { db, pool } = database;
  const {
    rows: [link],
  } = await pool.query<{ id: string }>(
    "SELECT id FROM agent_project_links WHERE project_id=$1 AND agent_id=$2",
    [projectId, agentId],
  );
  const runner = testRunnerSnapshot(runnerId, "codex");
  const settings = await readRunnerIsolationSettings(
    { projectId, runnerIds: [runnerId] },
    db,
  );
  const { isolationDecision } = projectRunnerIsolation(
    runner,
    "default",
    {
      settings,
      authority: {
        kind: "project",
        ownerId: projectId,
        authorityDigest: snapshot.definitionSha256,
        grants: {},
      },
      workload: {
        demand: { required: true, workspace: "none", network: "none" },
      },
    },
    "none",
  );

  if (!isolationDecision?.required)
    throw new Error("Missing required isolation in conversation fixture");

  return {
    projectId,
    userId,
    agentId,
    linkId: link.id,
    runner,
    snapshot,
    capture: { slots: [isolationDecision], workspace: null },
    conversationId: randomUUID(),
    runId: randomUUID(),
    sessionId: randomUUID(),
  };
}

export type ConversationFixture = Awaited<
  ReturnType<typeof conversationFixture>
>;

/** SQL boundary for testing invalid pair transitions at a real COMMIT. */
export async function writePair(
  client: PoolClient,
  input: ConversationFixture,
  context?: {
    envelope: ConversationEnvelope;
    manifest: ContextManifest;
    queueDeadlineAt?: Date;
    profile?: ProjectAgentProfileSnapshot;
  },
): Promise<void> {
  const {
    projectId,
    userId,
    agentId,
    linkId,
    runner,
    conversationId,
    runId,
    sessionId,
    snapshot,
    capture,
  } = input;

  await client.query(
    `INSERT INTO project_agent_conversations
    (id,project_id,owner_user_id,source_agent_id,agent_link_id,creation_key,creation_digest)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [conversationId, projectId, userId, agentId, linkId, runId, "a".repeat(64)],
  );
  await client.query(
    `INSERT INTO runs
    (id,agent_conversation_id,project_id,created_by_user_id,run_kind,agent_kind,agent_id,source_agent_id,
     agent_link_id,agent_workspace,flow_version,flow_revision,trigger_source,activity_sort_at,
     activity_timestamp_provenance,launched_at,agent_activity_snapshot,isolation_capture_version,isolation_decisions,status,project_agent_profile)
    VALUES ($1,$2,$3,$4,'agent','code_delivery',$5,$5,$6,'none','agent','manual','manual',now(),
      'launch',now(),$7,1,$8,'Pending',$9)`,
    [
      runId,
      conversationId,
      projectId,
      userId,
      agentId,
      linkId,
      snapshot,
      capture,
      context?.profile ?? null,
    ],
  );
  await client.query(
    `INSERT INTO run_sessions
    (id,run_id,session_name,runner_id,runner_resolution_tier,capability_agent,runner_snapshot)
    VALUES ($1,$2,'default',$3,'platformDefault',$5,$4)`,
    [sessionId, runId, runner.id, runner, runner.capabilityAgent],
  );
  await client.query(
    `INSERT INTO project_agent_conversation_turns
    (run_id,conversation_id,ordinal,request_key,request_digest,request_envelope,context_manifest,disposition,queue_deadline_at)
    VALUES ($1,$2,1,$1,$3,
      $4,$5, 'queued',coalesce($6::timestamptz,now()+interval '15 minutes'))`,
    [
      runId,
      conversationId,
      "a".repeat(64),
      context?.envelope ?? {
        version: 1,
        kind: "new",
        question: "Which conventions apply?",
        scope: { kind: "general" },
        references: [],
      },
      context?.manifest ?? { version: 1, sources: [], restrictions: [] },
      context?.queueDeadlineAt ?? null,
    ],
  );
}

export async function commitConversationWrite(
  database: Pick<StartedPostgresTestDb, "pool">,
  action: (client: PoolClient) => Promise<unknown>,
): Promise<void> {
  const client = await database.pool.connect();

  try {
    await declareWriterCapability(client);
    await client.query("BEGIN");
    await action(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
