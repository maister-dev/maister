import type { ProjectAgentProfileSnapshot } from "@/lib/agents/project-instance-profile";
import type { AgentTaskRunResultContract } from "@/lib/run-results/types";
import type { DeliveryPolicy } from "@/lib/runs/delivery-policy";
import type {
  HistoricalWorkspace,
  PrimaryAgentAttempt,
} from "./primary-agent-run";
import type { StartedPostgresTestDb } from "./pg-container";

import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import * as schema from "@/lib/db/schema";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import { completeTask } from "@/lib/services/task-completion";

import { insertAssignedTask } from "./assigned-task";
import { insertBoundPrimaryAgentRun } from "./primary-agent-run";

/** Only scenarios offering a new discussion require a current, readable project pin. */
export async function pinCompletionAgents(
  { pool }: Pick<StartedPostgresTestDb, "pool">,
  projectId: string,
): Promise<void> {
  const installId = randomUUID();
  const name = `team-${projectId.slice(0, 8)}`;
  const directory = fileURLToPath(new URL("./fixtures/project-team", import.meta.url));

  await pool.query(
    `INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status)
     VALUES($1,'local',$2,'v1.0.0','fixture-revision','{"spec":{"compat":{"engine_min":"3.19.0"}}}','fixture',$3,'Installed','trusted')`,
    [installId, name, directory],
  );
  await pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
    [randomUUID(), projectId, installId, name],
  );
}

/** Preserve the actual launch, result and human acceptance relationships in the caller's database. */
export function agentCompletionFixture(
  testDatabase: Pick<StartedPostgresTestDb, "pool" | "db">,
) {
  const { db } = testDatabase;

  async function insertDirectPrimaryAgentRun(
    args: PrimaryAgentAttempt,
  ): Promise<string> {
    return insertBoundPrimaryAgentRun(testDatabase.pool, {
      ...args,
      status: args.correction ? "Failed" : "Done",
    });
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
    const worktreeAgentId = `team-${projectId.slice(0, 8)}:developer`;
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
         ($1, $3, 'v1.0.0', 'git', 'Developer', 'Code delivery', 'worktree', 'code_delivery', 'session', '["manual"]'::jsonb, 'workspace_write', '/tmp/developer.md', true),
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
