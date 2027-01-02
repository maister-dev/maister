import type { StartedPostgresTestDb } from "./pg-container";

import { randomUUID } from "node:crypto";

import { vi } from "vitest";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { resolveConversationProfile } from "@/lib/agent-conversations/profile";
import { platformAcpRunners } from "@/lib/db/schema";

import { seedOfflineAgentProject } from "./offline-agent-admission";
import { declareCurrentTestDatabaseWriter } from "./pg-container";
import { seedConversationHost } from "./project-agent-conversation-host";
import { conversationDiagnostics } from "./controlled-conversation-host";
export { conversationDiagnostics };

export async function seedConversationAdmission(
  database: StartedPostgresTestDb,
  root: string,
) {
  vi.stubEnv("AUTH_SECRET", randomUUID());
  await declareCurrentTestDatabaseWriter(database);
  const { projectId, taskId, agentId, userId } = await seedOfflineAgentProject(
    database,
    root,
  );

  return activateConversationAdmission(database, {
    projectId,
    taskId,
    agentId,
    userId,
  });
}

export async function prepareConversationAdmission(
  database: StartedPostgresTestDb,
  {
    projectId,
    taskId,
    agentId,
    userId,
  }: { projectId: string; taskId: string; agentId: string; userId: string },
) {
  const { db, pool } = database;

  await pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, userId],
  );
  const runnerId = randomUUID();

  await db
    .insert(platformAcpRunners)
    .values(testPlatformRunnerRow(runnerId, "claude"));
  const policy = { network: "allowlist", destinationIds: ["anthropic-api"] };

  await pool.query(
    "UPDATE platform_runtime_settings SET isolation_admission_state='active',isolation_policy=$1,isolation_revision=1 WHERE id='singleton'",
    [policy],
  );
  await pool.query(
    "UPDATE projects SET default_runner_id=$1,isolation_policy=$2,isolation_revision=1 WHERE id=$3",
    [runnerId, policy, projectId],
  );
  const {
    rows: [link],
  } = await pool.query<{ id: string }>(
    "SELECT id FROM agent_project_links WHERE project_id=$1 AND agent_id=$2",
    [projectId, agentId],
  );
  const actor = { projectId, userId, agentId, agentLinkId: link.id };

  return { actor, runnerId, projectId, taskId, agentId, userId };
}

export async function activateConversationAdmission(
  database: StartedPostgresTestDb,
  fixture: Parameters<typeof prepareConversationAdmission>[1],
) {
  const { db } = database;
  const prepared = await prepareConversationAdmission(database, fixture);
  const { actor, runnerId } = prepared;
  const { host, fake, hosts } = await seedConversationHost(database, runnerId);

  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:49998");
  const profile = await resolveConversationProfile(db, actor);

  fake.setDiagnostics(conversationDiagnostics(host.hostKey, profile));

  return {
    ...prepared,
    host,
    fake,
    hosts,
    profile,
  };
}
