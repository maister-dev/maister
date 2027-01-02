import type { PoolClient } from "pg";

import { createHash, randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { insertAssignedTaskInTransaction } from "../../test-support/assigned-task";
import { seedBoundPrimaryAgentRun } from "../../test-support/primary-task-launch";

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
      `SELECT id FROM users WHERE role = 'admin' AND account_status = 'active' AND must_change_password = false ORDER BY created_at ASC LIMIT 1`,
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

    await seedBoundPrimaryAgentRun(client, {
      intentId,
      userId,
      requestKey: `rk-${runId}`,
      taskRevision: 2,
      digest,
      inputSnapshot,
      settingsSnapshot,
      witness,
      preparationIdentity: prepIdentity,
      packageName: `team-dad10-${suffix}`,
      contract,
      deliveryPolicySnapshot: deliverySnapshot,
      ageMinutes: { launch: 0, start: 5, end: 1 },
    });
    await client.query(`UPDATE runs SET status = 'Done' WHERE id = $1`, [
      runId,
    ]);

    const reportValue = {
      schemaVersion: 1,
      outcome: "complete",
      summary: reportSummary,
      work: { summary: reportWork, changedPaths: [] },
      verification: {
        reportedChecks: [{ name: "Reader review", status: "passed" }],
      },
      evidenceReferences: [{ kind: "artifact", artifactId, sha256 }],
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
