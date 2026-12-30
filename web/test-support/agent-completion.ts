import type { ProjectAgentProfileSnapshot } from "@/lib/agents/project-instance-profile";
import type { AgentTaskRunResultContract } from "@/lib/run-results/types";
import type { DeliveryPolicy } from "@/lib/runs/delivery-policy";
import type {
  TaskLaunchInputV2Snapshot,
  TaskLaunchReturnContext,
} from "@/lib/tasks/launch-types";
import type { StartedPostgresTestDb } from "./pg-container";

import { createHash, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { retryDigest } from "@/lib/agents/retry-digest";
import * as schema from "@/lib/db/schema";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import { completeTask } from "@/lib/services/task-completion";

import { insertAssignedTask } from "./assigned-task";

type HistoricalWorkspace = Readonly<{
  repoPath: string;
  worktreePath: string;
  baseCommit: string;
}>;

/** Preserve the actual launch, result and human acceptance relationships in the caller's database. */
export function agentCompletionFixture(
  testDatabase: Pick<StartedPostgresTestDb, "pool" | "db">,
) {
  const { db } = testDatabase;

  async function insertDirectPrimaryAgentRun(args: {
    projectId: string;
    slug: string;
    taskId: string;
    taskNumber: number;
    targetRevision: number;
    linkId: string;
    agentId: string;
    runnerId: string;
    userId: string;
    workspace: "worktree" | "repo_read" | "none";
    deliveryPolicySnapshot: DeliveryPolicy;
    contract: AgentTaskRunResultContract;
    contractSha256: string;
    runId?: string;
    originalWorkspace?: HistoricalWorkspace;
    projectAgentProfile?: ProjectAgentProfileSnapshot;
    correction?: {
      predecessorRunId: string;
      resultSha256: string;
      branchContinuation?: TaskLaunchReturnContext["branchContinuation"];
      feedbackReferences?: TaskLaunchReturnContext["feedbackReferences"];
      formattedFeedback?: string;
      inspectQueued: (intentId: string) => Promise<void>;
    };
  }): Promise<string> {
    const runId = args.runId ?? randomUUID();
    const intentId = randomUUID();
    const baseCommit = args.originalWorkspace?.baseCommit ?? "a".repeat(40);
    const defSha = "b".repeat(64);
    const digest = createHash("sha256").update(runId).digest("hex");
    const correction = args.correction;
    const attempt = correction ? 2 : 1;
    const witness = {
      version: 1,
      role: "primary",
      targetKind: "agent",
      flowId: null,
      attachmentId: args.linkId,
      targetRevision: args.targetRevision,
      inputRevision: 1,
      attachmentDigest: digest,
      resultContractSha256: args.contractSha256,
      predecessorRunId: correction?.predecessorRunId ?? null,
      predecessorHandoff: correction && {
        version: 1,
        kind: "return_for_corrections",
        predecessorRunId: correction.predecessorRunId,
        hitlRequestId: null,
        acceptedAnswerId: null,
        verifiedSeedSha:
          correction.branchContinuation?.preparation.commitSha ?? null,
        preservedSnapshotRef: null,
        reopenedCompletedTask: true,
      },
    };
    const effectiveBaseCommit = args.workspace === "none" ? null : baseCommit;
    const settingsSnapshot = {
      version: 2,
      kind: "agent",
      flowId: null,
      flowRefId: null,
      flowRevisionId: null,
      packageInstallId: "pkg-1",
      agentId: args.agentId,
      definitionSha256: defSha,
      workspace: args.workspace,
      baseBranch: "main",
      baseCommit: effectiveBaseCommit,
      targetBranch: "main",
      promotionMode: "local_merge",
      capabilityResolutionDigest: digest,
      resolvedCapabilitySet: null,
      taskSettingsDigest: digest,
      resolutionToken: digest,
      sessions: [
        {
          sessionName: "default",
          runnerId: args.runnerId,
          runnerSnapshot: {
            id: args.runnerId,
            adapter: "claude",
            capabilityAgent: "claude",
            model: "sonnet",
          },
          runnerConfigDigest: digest,
        },
      ],
      autoPromote: false,
      executionPolicy: { preset: "supervised" },
      deliveryPolicy: args.deliveryPolicySnapshot,
      returnContext: correction && {
        version: 1,
        predecessorRunId: correction.predecessorRunId,
        seedKind: correction.branchContinuation
          ? "verified_head"
          : "retained_result",
        verifiedSeedSha:
          correction.branchContinuation?.preparation.commitSha ?? null,
        preservedSnapshotRef: null,
        priorResultRevision: 1,
        priorResultSha256: correction.resultSha256,
        feedbackReferences: correction.feedbackReferences ?? [],
        formattedFeedback: correction.formattedFeedback ?? "",
        branchContinuation: correction.branchContinuation,
        instructions: "Cover the missing case",
        previewDigest: digest,
        reopenedCompletedTask: true,
      },
    };
    const [taskMeta] = await db
      .select({
        title: schema.tasks.title,
        prompt: schema.tasks.prompt,
        revision: schema.tasks.revision,
      })
      .from(schema.tasks)
      .where(eq(schema.tasks.id, args.taskId));
    const inputSnapshot: TaskLaunchInputV2Snapshot = {
      version: 2,
      projectId: args.projectId,
      taskId: args.taskId,
      number: args.taskNumber,
      title: taskMeta.title,
      prompt: taskMeta.prompt,
      statementRevision: null,
      sourceVersion: null,
      target: "main",
      deliveryTarget: "main",
      clarifications: [],
    };
    const inputDigest = retryDigest(inputSnapshot);
    const prepIdentity = {
      version: 2,
      kind: "agent",
      runId,
      taskAttemptNumber: attempt,
      workspace: args.workspace,
      branch: args.workspace === "worktree" ? `maister/${runId}` : null,
      parentRepoPath:
        args.workspace === "none"
          ? null
          : (args.originalWorkspace?.repoPath ?? `/tmp/${args.slug}`),
      worktreePath:
        args.originalWorkspace?.worktreePath ?? `/tmp/${args.slug}/${runId}`,
      runtimePath: `/tmp/${args.slug}/rt-${runId}`,
      resourceId: digest,
      incarnationId: randomUUID(),
      baseCommit: effectiveBaseCommit,
      inputDigest,
      settingsDigest: digest,
    };

    const client = await testDatabase.pool.connect();

    try {
      await client.query("BEGIN");
      await client.query(
        `SELECT set_config('maister.task_launch_writer', 'v3', true)`,
      );
      await client.query(
        `SELECT set_config('maister.direct_task_assignment_writer', 'v1', true)`,
      );
      await client.query(
        `INSERT INTO "task_launch_intents" (
           "id", "schema_version", "project_id", "task_id", "task_revision", "input_revision",
           "principal_kind", "principal_id", "actor_user_id", "launch_source", "operation",
           "request_key", "payload_digest", "input_digest", "settings_digest",
           "input_snapshot", "settings_snapshot", "basis", "execution_witness",
           "reservation_lane", "state", "due_at", "agent_link_id"
         ) VALUES (
           $1, 1, $2, $3, $11, 1,
           'session_user', $4, $4, 'web', 'launch',
           $5, $6, $12, $6,
           $7::jsonb, $8::jsonb, $9::jsonb, $10::jsonb,
           'ordinary', 'queued', clock_timestamp(), $13
         )`,
        [
          intentId,
          args.projectId,
          args.taskId,
          args.userId,
          `rk-${runId}`,
          digest,
          JSON.stringify(inputSnapshot),
          JSON.stringify(settingsSnapshot),
          JSON.stringify({ kind: "manual", userId: args.userId }),
          JSON.stringify(witness),
          taskMeta.revision,
          inputDigest,
          args.linkId,
        ],
      );
      if (correction) {
        await client.query("COMMIT");
        await correction.inspectQueued(intentId);
        await client.query("BEGIN");
      }
      await client.query(
        `UPDATE "task_launch_intents"
           SET "state" = 'preparing',
               "state_version" = 2,
               "lease_token" = 'lease-1',
               "lease_expires_at" = clock_timestamp() + interval '50 seconds',
               "preparation_identity" = $2::jsonb,
               "preparation_phase" = 'reserved'
         WHERE "id" = $1`,
        [intentId, JSON.stringify(prepIdentity)],
      );
      await client.query(
        `INSERT INTO "runs" (
           "id", "run_kind", "agent_kind", "project_id", "task_id", "agent_id", "source_agent_id",
           "status", "flow_version", "flow_revision", "agent_workspace",
           "task_launch_intent_id", "task_admission_snapshot",
           "execution_role", "primary_attempt_number", "execution_witness",
           "execution_policy", "delivery_policy_snapshot", "result_contract",
           "launched_at", "activity_sort_at", "activity_timestamp_provenance",
           "agent_activity_snapshot", "agent_link_id", "project_agent_profile"
         ) VALUES (
           $1, 'agent', 'code_delivery', $2, $3, $4, $4,
           'Pending', 'agent', 'manual', $5,
           $6, $7::jsonb,
           'primary', $12, $8::jsonb,
           '{"preset":"supervised"}'::jsonb, $9::jsonb, $10::jsonb,
           now(), now(), 'launch',
           $11::jsonb, $13, $14::jsonb
         )`,
        [
          runId,
          args.projectId,
          args.taskId,
          args.agentId,
          args.workspace,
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
            evidenceSha: effectiveBaseCommit,
            parent: null,
          }),
          JSON.stringify(witness),
          JSON.stringify(args.deliveryPolicySnapshot),
          JSON.stringify(args.contract),
          JSON.stringify({
            version: 1,
            agentId: args.agentId,
            definitionSha256: defSha,
            packageInstallId: "pkg-1",
            packageName: args.agentId.split(":")[0],
            versionLabel: "v1.0.0",
          }),
          attempt,
          args.linkId,
          args.projectAgentProfile ?? null,
        ],
      );
      await client.query(
        `UPDATE "task_launch_intents"
           SET "state" = 'run_bound',
               "state_version" = 3,
               "run_id" = $2,
               "original_run_id" = $2,
               "lease_token" = NULL,
               "lease_expires_at" = NULL,
               "preparation_phase" = 'run_bound'
         WHERE "id" = $1`,
        [intentId, runId],
      );
      await client.query(
        `UPDATE "runs" SET "status" = $2, "ended_at" = now() WHERE "id" = $1`,
        [runId, correction ? "Failed" : "Done"],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    return runId;
  }

  async function insertAgentRunResultRow(args: {
    runId: string;
    revision: number;
    contract: Pick<AgentTaskRunResultContract, "schemaRef">;
    schemaSha256: string;
    producerRef: string;
    value: Record<string, unknown>;
  }): Promise<void> {
    if (args.revision > 1) {
      await testDatabase.pool.query(
        `UPDATE "run_results" SET "validity" = 'superseded' WHERE "run_id" = $1 AND "validity" = 'valid'`,
        [args.runId],
      );
    }
    await testDatabase.pool.query(
      `INSERT INTO "run_results" (
         "id", "run_id", "revision", "validity", "schema_ref", "schema_sha256",
         "schema_version", "producer_kind", "producer_ref", "value", "value_bytes",
         "engine_version"
       ) VALUES (
         $1, $2, $3, 'valid', $4, $5, 1, 'agent_session', $6, $7::jsonb, $8, '3.19.0'
       )`,
      [
        randomUUID(),
        args.runId,
        args.revision,
        args.contract.schemaRef,
        args.schemaSha256,
        args.producerRef,
        JSON.stringify(args.value),
        Buffer.byteLength(JSON.stringify(args.value), "utf8"),
      ],
    );
  }

  async function seedAgentCompletionProject(
    originalWorkspace?: HistoricalWorkspace,
  ) {
    const projectId = randomUUID();
    const slug = `dad09-${projectId.slice(0, 8)}`;
    const memberId = randomUUID();
    const runnerId = randomUUID();
    const worktreeAgentId = `team-${projectId.slice(0, 8)}:dev`;
    const reportAgentId = `team-${projectId.slice(0, 8)}:designer`;
    const worktreeLinkId = randomUUID();
    const reportLinkId = randomUUID();
    const contract = buildAgentTaskContract();

    const repoPath = originalWorkspace?.repoPath ?? `/tmp/${slug}`;

    await db.insert(schema.projects).values({
      id: projectId,
      slug,
      name: slug,
      repoPath,
      maisterYamlPath: `${repoPath}/maister.yaml`,
      taskKey: `RPT${projectId.slice(0, 5)}`.toUpperCase(),
      mainBranch: "main",
    });
    await testDatabase.pool.query(
      `INSERT INTO "users" ("id", "email", "role", "account_status") VALUES ($1, $2, 'member', 'active')`,
      [memberId, `${slug}-member@test.local`],
    );
    await db.insert(schema.projectMembers).values({
      projectId,
      userId: memberId,
      role: "member",
    });
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));

    await testDatabase.pool.query(
      `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "kind", "mode", "triggers", "risk_tier", "source_path", "enabled")
       VALUES
         ($1, $3, 'v1.0.0', 'git', 'Developer', 'Code delivery', 'worktree', 'code_delivery', 'session', '["manual"]'::jsonb, 'workspace_write', '/tmp/dev.md', true),
         ($2, $3, 'v1.0.0', 'git', 'Designer', 'Spec report', 'repo_read', 'code_delivery', 'session', '["manual"]'::jsonb, 'read_only', '/tmp/designer.md', true)`,
      [worktreeAgentId, reportAgentId, `team-${projectId.slice(0, 8)}`],
    );
    await testDatabase.pool.query(
      `INSERT INTO "agent_project_links" ("id", "project_id", "agent_id", "enabled", "task_participation", "link_revision")
       VALUES
         ($1, $3, $4, true, 'manual', 1),
         ($2, $3, $5, true, 'manual', 1)`,
      [worktreeLinkId, reportLinkId, projectId, worktreeAgentId, reportAgentId],
    );

    return {
      projectId,
      slug,
      memberId,
      runnerId,
      originalWorkspace,
      worktreeAgentId,
      reportAgentId,
      worktreeLinkId,
      reportLinkId,
      contract,
    };
  }

  return {
    insertDirectPrimaryAgentRun,
    insertAgentRunResultRow,
    seedAgentCompletionProject,
  };
}

/** Stop after the first report is accepted, while its original attachment still owns the task. */
export async function seedCompletedAgentAttempt(
  testDatabase: Pick<StartedPostgresTestDb, "pool" | "db">,
  originalWorkspace?: HistoricalWorkspace,
) {
  const project =
    await agentCompletionFixture(testDatabase).seedAgentCompletionProject(
      originalWorkspace,
    );

  return {
    ...(await seedAcceptedReport(testDatabase, project, 1)),
    worktreeAgentId: project.worktreeAgentId,
    worktreeLinkId: project.worktreeLinkId,
  };
}

export async function seedAcceptedReport(
  testDatabase: Pick<StartedPostgresTestDb, "pool" | "db">,
  project: {
    projectId: string;
    slug: string;
    memberId: string;
    runnerId: string;
    reportAgentId: string;
    reportLinkId: string;
    originalWorkspace?: HistoricalWorkspace;
  },
  taskNumber: number,
  workSummary = "Retained findings",
) {
  const { insertDirectPrimaryAgentRun, insertAgentRunResultRow } =
    agentCompletionFixture(testDatabase);
  const prompt = "Original persona";
  const { projectId, slug, memberId, runnerId, reportAgentId, reportLinkId } =
    project;
  const contract = buildAgentTaskContract();
  const taskId = randomUUID();
  const primary = {
    originalWorkspace: project.originalWorkspace,
    projectId,
    slug,
    taskId,
    taskNumber,
    targetRevision: 1,
    linkId: reportLinkId,
    agentId: reportAgentId,
    runnerId,
    userId: memberId,
    workspace: "repo_read" as const,
    projectAgentProfile: {
      version: 1,
      projectId,
      agentId: reportAgentId,
      packageInstallId: "pkg-1",
      prompt,
      promptSha256: createHash("sha256").update(prompt).digest("hex"),
      promptOrigin: "project",
      packageMcpRefs: [],
      mcpTargets: [],
      additionalMcpRefs: [],
      sharedMcps: [],
      linkRevision: 1,
      attachmentLinkRevision: 1,
    } satisfies ProjectAgentProfileSnapshot,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "non_code_report",
    } satisfies DeliveryPolicy,
    contract,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  };

  await insertAssignedTask(testDatabase.db, {
    id: taskId,
    projectId,
    number: taskNumber,
    title: "Investigate",
    prompt: "Write findings",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: reportLinkId,
    targetRevision: 1,
    targetSource: "explicit",
  });
  const runId = await insertDirectPrimaryAgentRun(primary);
  const value = {
    schemaVersion: 1,
    outcome: "complete",
    summary: "Report",
    work: { summary: workSummary, changedPaths: [] },
    verification: { reportedChecks: [] },
    limitations: [],
  };
  const resultSha256 = computeRetainedResultDigest({
    runId,
    revision: 1,
    schemaSha256: AGENT_TASK_CONTRACT_SHA256,
    value,
  });

  await insertAgentRunResultRow({
    runId,
    revision: 1,
    contract,
    schemaSha256: AGENT_TASK_CONTRACT_SHA256,
    producerRef: reportAgentId,
    value,
  });
  await completeTask(
    taskId,
    projectId,
    {
      expectedRevision: 1,
      actor: { type: "user", id: memberId },
      nonCodeAcceptance: {
        runId,
        targetRevision: 1,
        resultRevision: 1,
        resultSha256,
      },
    },
    testDatabase.db,
  );

  return {
    projectId,
    agentId: reportAgentId,
    agentLinkId: reportLinkId,
    taskId,
    userId: memberId,
    runId,
    runnerId,
    primary,
    resultSha256,
  };
}
