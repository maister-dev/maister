import type { ConversationProfile } from "@/lib/agent-conversations/profile";
import type { SupervisorDiagnosticsStatus } from "@/lib/supervisor-client";
import type { StartedPostgresTestDb } from "./pg-container";

import { randomUUID } from "node:crypto";

import { vi } from "vitest";

import { seedOfflineAgentProject } from "./offline-agent-admission";
import { declareCurrentTestDatabaseWriter } from "./pg-container";
import { seedConversationHost } from "./project-agent-conversation-host";

import { conversationPolicyDigest } from "../../runtime/conversation-smoke";
import { runnerSmokeProfileDigest } from "../../runtime/runner-smoke-profile";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { resolveConversationProfile } from "@/lib/agent-conversations/profile";
import { platformAcpRunners } from "@/lib/db/schema";

/** Script only the supervisor wire evidence. The real admission gates still verify all bindings. */
export function conversationDiagnostics(
  hostKey: string,
  profile: ConversationProfile,
): SupervisorDiagnosticsStatus {
  const checkedAt = new Date().toISOString();
  const version = "0.109.1";
  const ok = {
    status: "ok",
    checkedAt,
    protocolVersion: 1,
    reason: null,
  } as const;
  const { runnerSnapshot, isolationDecision } = profile.resolution;
  return {
    kind: "ready",
    diagnostics: {
      status: "ready",
      version: "test",
      checkedAt,
      envRefs: [],
      adapters: [
        {
          id: "claude",
          binary: "claude",
          path: null,
          source: "path",
          available: true,
          version,
          error: null,
          smoke: {
            ...ok,
            readOnlySession: { ...ok, probeVersion: 1, staleReason: null },
            capabilityEnforcement: ok,
            conversationV1: {
              purpose: "project_agent_conversation",
              hostKey,
              runnerProfileDigest: runnerSmokeProfileDigest(
                runnerSupervisorInput({ snapshot: runnerSnapshot }),
              ),
              policyDigest: conversationPolicyDigest(
                isolationDecision.policyDigest,
              ),
              status: "ok",
              adapter: "claude",
              adapterVersion: version,
              mode: "isolated",
              permissionMode: "default",
              os: "linux",
              homePolicy: "ephemeral",
              environmentPolicy: "provider_only",
              toolsDenied: true,
              mcpDenied: true,
              nativeSubagentsDenied: true,
              probeVersion: 1,
              checkedAt,
            },
          },
        },
      ],
    },
  };
}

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

export async function activateConversationAdmission(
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
  const { host, fake, hosts } = await seedConversationHost(database, runnerId);
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:49998");
  const profile = await resolveConversationProfile(db, actor);
  fake.setDiagnostics(conversationDiagnostics(host.hostKey, profile));
  return {
    actor,
    host,
    fake,
    hosts,
    projectId,
    taskId,
    agentId,
    userId,
    runnerId,
    profile,
  };
}
