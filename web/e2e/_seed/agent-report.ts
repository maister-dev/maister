import type { PoolClient } from "pg";

import { createHash, randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { insertAssignedTaskInTransaction } from "../../test-support/assigned-task";

import { withE2ETransaction } from "./db";

import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";

export async function seedAssignedReportTask(
  client: PoolClient,
  task: {
    id: string;
    projectId: string;
    title: string;
    prompt: string;
    status: "InFlight" | "Done";
    revision: number;
    assignedAgentLinkId: string;
    targetRevision: number;
  },
): Promise<number> {
  const tx = drizzle(client);

  const { rows } = await tx.execute<{ number: number }>(sql`
    UPDATE projects SET next_task_number = next_task_number + 1
    WHERE id = ${task.projectId} RETURNING next_task_number - 1 AS number
  `);
  const number = rows[0]?.number;

  if (!number) throw new Error(`Failed to allocate task ${task.id}`);
  const inserted = await insertAssignedTaskInTransaction(tx, {
    ...task,
    number,
    stage: "Backlog",
    attemptNumber: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });

  return inserted.number;
}

type RetainedAgentReport = {
  number: number;
  title: string;
  taskId: string;
  runId: string;
  agentId: string;
  linkId: string;
  artifactVersion: string;
  reportSummary: string;
  reportWork: string;
};

/** Frozen primary agent Run with a valid result and no remaining workspace. */
export async function seedRetainedAgentReport(fx: {
  projectId: string;
  runnerId: string;
}): Promise<RetainedAgentReport> {
  const suffix = randomUUID().slice(0, 8);
  const taskId = `task-dad10-${suffix}`;
  const runId = `run-dad10-${suffix}`;
  const intentId = `intent-dad10-${suffix}`;
  const agentId = `team-dad10-${suffix}:designer`;
  const linkId = `link-dad10-${suffix}`;
  const artifactId = `artifact-dad10-${suffix}`;
  const text = "# Spec";
  const sha256 = createHash("sha256").update(text).digest("hex");
  const reportSummary = `Architecture specification ready (${suffix})`;
  const reportWork = `Documented API contracts and rollout checklist (${suffix})`;

  const contract = buildAgentTaskContract();
  const baseCommit = "a".repeat(40);
  const defSha = "b".repeat(64);
  const digest = createHash("sha256").update(runId).digest("hex");

  const title = `DAD10 Non-code spec ${suffix}`;

  return withE2ETransaction(async (client) => {
    const userRes = await client.query<{ id: string }>(
      `SELECT id FROM users ORDER BY created_at ASC LIMIT 1`,
    );
    const userId = userRes.rows[0]?.id;

    if (!userId)
      throw new Error("No seeded actor found for retained agent report");

    await client.query(
      `INSERT INTO agents (id, package_name, version_label, origin, name, description, workspace, kind, mode, triggers, risk_tier, source_path, enabled)
       VALUES ($1, $2, 'v1.0.0', 'git', 'Spec Designer', 'Produces specifications', 'repo_read', 'code_delivery', 'session', '["manual"]'::jsonb, 'read_only', '/tmp/designer.md', true)`,
      [agentId, `team-dad10-${suffix}`],
    );
    await client.query(
      `INSERT INTO agent_project_links (id, project_id, agent_id, enabled, task_participation, link_revision)
       VALUES ($1, $2, $3, true, 'manual', 1)`,
      [linkId, fx.projectId, agentId],
    );

    const number = await seedAssignedReportTask(client, {
      id: taskId,
      projectId: fx.projectId,
      title,
      prompt: "Write a bounded specification report",
      status: "InFlight",
      revision: 2,
      assignedAgentLinkId: linkId,
      targetRevision: 3,
    });

    const witness = {
      version: 1,
      role: "primary",
      targetKind: "agent",
      flowId: null,
      attachmentId: linkId,
      targetRevision: 3,
      inputRevision: 1,
      attachmentDigest: digest,
      resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
      predecessorRunId: null,
    };
    const deliverySnapshot = {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "non_code_report",
    };
    const inputSnapshot = {
      version: 2,
      projectId: fx.projectId,
      taskId,
      number,
      title,
      prompt: "Write a bounded specification report",
      statementRevision: null,
      sourceVersion: null,
      target: "main",
      deliveryTarget: "main",
      clarifications: [],
    };
    const settingsSnapshot = {
      version: 2,
      kind: "agent",
      flowId: null,
      flowRefId: null,
      flowRevisionId: null,
      packageInstallId: "pkg-1",
      agentId,
      definitionSha256: defSha,
      workspace: "repo_read",
      baseBranch: "main",
      baseCommit,
      targetBranch: "main",
      promotionMode: "local_merge",
      capabilityResolutionDigest: digest,
      resolvedCapabilitySet: null,
      taskSettingsDigest: digest,
      resolutionToken: digest,
      sessions: [
        {
          sessionName: "default",
          runnerId: fx.runnerId,
          runnerSnapshot: {
            id: fx.runnerId,
            adapter: "claude",
            capabilityAgent: "claude",
            model: "sonnet",
          },
          runnerConfigDigest: digest,
        },
      ],
      autoPromote: false,
      executionPolicy: { preset: "supervised" },
      deliveryPolicy: deliverySnapshot,
    };
    const prepIdentity = {
      version: 2,
      kind: "agent",
      runId,
      taskAttemptNumber: 1,
      workspace: "repo_read",
      branch: null,
      parentRepoPath: `/tmp/dad10-${suffix}`,
      worktreePath: `/tmp/dad10-${suffix}/${runId}`,
      runtimePath: `/tmp/dad10-${suffix}/rt-${runId}`,
      resourceId: digest,
      incarnationId: randomUUID(),
      baseCommit,
      inputDigest: digest,
      settingsDigest: digest,
    };

    await client.query(
      `INSERT INTO task_launch_intents (
         id, schema_version, project_id, task_id, task_revision, input_revision,
         principal_kind, principal_id, actor_user_id, launch_source, operation,
         request_key, payload_digest, input_digest, settings_digest,
         input_snapshot, settings_snapshot, basis, execution_witness,
         reservation_lane, state, due_at
       ) VALUES (
         $1, 1, $2, $3, 2, 1,
         'session_user', $4, $4, 'web', 'launch',
         $5, $6, $6, $6,
         $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
         'ordinary', 'queued', clock_timestamp()
       )`,
      [
        intentId,
        fx.projectId,
        taskId,
        userId,
        `rk-${runId}`,
        digest,
        JSON.stringify(inputSnapshot),
        JSON.stringify(settingsSnapshot),
        JSON.stringify({ kind: "manual", userId }),
        JSON.stringify(witness),
      ],
    );
    await client.query(
      `UPDATE task_launch_intents
         SET state = 'preparing',
             state_version = 2,
             lease_token = 'lease-1',
             lease_expires_at = clock_timestamp() + interval '50 seconds',
             preparation_identity = $2::jsonb,
             preparation_phase = 'reserved'
       WHERE id = $1`,
      [intentId, JSON.stringify(prepIdentity)],
    );
    await client.query(
      `INSERT INTO runs (
         id, run_kind, agent_kind, project_id, task_id, agent_id, source_agent_id,
         status, flow_version, flow_revision, agent_workspace,
         task_launch_intent_id, task_admission_snapshot,
         execution_role, primary_attempt_number, execution_witness,
         execution_policy, delivery_policy_snapshot, result_contract,
         launched_at, activity_sort_at, activity_timestamp_provenance,
         agent_activity_snapshot, started_at, ended_at
       ) VALUES (
         $1, 'agent', 'code_delivery', $2, $3, $4, $4,
         'Pending', 'agent', 'manual', 'repo_read',
         $5, $6::jsonb,
         'primary', 1, $7::jsonb,
         '{"preset":"supervised"}'::jsonb, $8::jsonb, $9::jsonb,
         now(), now(), 'launch',
         $10::jsonb, now() - interval '5 minutes', now() - interval '1 minute'
       )`,
      [
        runId,
        fx.projectId,
        taskId,
        agentId,
        intentId,
        JSON.stringify({
          version: 2,
          policyVersion: 2,
          mode: "manual",
          basis: "manual",
          intentId,
          inputRevision: 1,
          qualificationId: null,
          qualificationRevision: null,
          evidenceTarget: "main",
          evidenceSha: baseCommit,
          parent: null,
        }),
        JSON.stringify(witness),
        JSON.stringify(deliverySnapshot),
        JSON.stringify(contract),
        JSON.stringify({
          version: 1,
          agentId,
          definitionSha256: defSha,
          packageInstallId: "pkg-1",
          packageName: `team-dad10-${suffix}`,
          versionLabel: "v1.0.0",
        }),
      ],
    );
    await client.query(
      `UPDATE task_launch_intents
         SET state = 'run_bound',
             state_version = 3,
             run_id = $2,
             original_run_id = $2,
             lease_token = NULL,
             lease_expires_at = NULL,
             preparation_phase = 'run_bound'
       WHERE id = $1`,
      [intentId, runId],
    );
    await client.query(`UPDATE runs SET status = 'Done' WHERE id = $1`, [
      runId,
    ]);

    const reportValue = {
      schemaVersion: 1,
      outcome: "complete",
      summary: reportSummary,
      work: { summary: reportWork, changedPaths: [] },
      verification: { reportedChecks: [] },
      limitations: [],
    };

    await client.query(
      `INSERT INTO run_results (
         id, run_id, revision, validity, schema_ref, schema_sha256,
         schema_version, producer_kind, producer_ref, value, value_bytes,
         engine_version
       ) VALUES (
         $1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0'
       )`,
      [
        randomUUID(),
        runId,
        contract.schemaRef,
        AGENT_TASK_CONTRACT_SHA256,
        agentId,
        JSON.stringify(reportValue),
        Buffer.byteLength(JSON.stringify(reportValue), "utf8"),
      ],
    );
    await client.query(
      `INSERT INTO artifact_instances (
         id, run_id, artifact_def_id, kind, producer, locator, hash, required_for, validity
       ) VALUES (
         $1, $2, 'spec-report', 'report', 'agent', $3::jsonb, $4, '{}', 'current'
       )`,
      [artifactId, runId, JSON.stringify({ kind: "inline", text, sha256 }), sha256],
    );

    return {
      number,
      title,
      taskId,
      runId,
      agentId,
      linkId,
      artifactVersion: `${artifactId}:${sha256}`,
      reportSummary,
      reportWork,
    };
  });
}
