import type { PlanReviewDecisionRequestSchema } from "@/lib/flows/graph/plan-review-decisions";
import type { PoolClient } from "pg";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { expect, test as base } from "@playwright/test";

import { withE2EDb, withE2ETransaction } from "./db";
import { provisionWorktree } from "./git-worktree";
import { insertProjectRecord } from "./project-record";
import { insertUnpinnedFlowRun } from "./flow-run-record";
import { M17_MANIFEST } from "./hitl-manifest";
import {
  e2eClaudeRunnerSnapshot,
  PLATFORM_DEFAULT_RUNNER_ID,
  insertDefaultRunSession,
} from "./run-session";
import { scenarioNamespace } from "./scenario-namespace";

import { planReviewContractSchema } from "@/lib/flows/plan-review-contract";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import { resolveTestWorktreesRoot } from "@/test-support/worktree-test-root";

const branch = "maister/e2e-plan-review";

type PlanReview = Readonly<{
  projectName: string;
  runId: string;
  taskTitle: string;
  databaseRequestId: string;
  resumeRequestId: string;
}>;

async function seedPlanReviewFixture(
  pool: PoolClient,
  projectId: string,
  namespace: string,
): Promise<PlanReview> {
  const ids = {
    artifact: randomUUID(),
    flow: randomUUID(),
    parentHitl: randomUUID(),
    project: projectId,
    run: randomUUID(),
    task: randomUUID(),
    workspace: randomUUID(),
    decisionA: randomUUID(),
    decisionB: randomUUID(),
  };
  const projectName = `MAIster E2E Plan Review ${namespace}`;
  const taskTitle = "Plan review decisions";
  const root = path.join(
    resolveTestWorktreesRoot("e2e", process.env),
    "fixtures",
  );
  const repoPath = await insertProjectRecord(pool, {
    id: ids.project,
    slug: `e2e-plan-review-${namespace}`,
    name: projectName,
    taskKey: "PR" + namespace.slice(0, 8).toUpperCase(),
    nextTaskNumber: 2,
  });
  const worktreePath = `${repoPath}/.worktrees/e2e-plan-review`;

  await provisionWorktree(repoPath, worktreePath, branch);
  const contract = planReviewContractSchema.parse({
    schemaVersion: 1,
    plan: { title: taskTitle, documentArtifact: "plan-document" },
    assumptions: [],
    decisions: [
      {
        id: "database",
        question: "Choose a database",
        blocking: true,
        options: [
          { id: "postgres", label: "Postgres", consequences: "Transactional" },
          { id: "files", label: "Files", consequences: "Separate protocol" },
        ],
      },
      {
        id: "resume",
        question: "Choose a resume mode",
        blocking: true,
        options: [
          { id: "graph", label: "Graph", consequences: "Cap-safe" },
          {
            id: "checkpoint",
            label: "Checkpoint",
            consequences: "Requires a later resume",
          },
        ],
      },
    ],
  });
  const parentSchema = {
    review: true,
    allowedDecisions: ["approve", "rework"],
    transitions: { approve: "done", rework: "implement" },
    reworkTargets: ["implement"],
    workspacePolicies: ["keep"],
    commentsVar: "review_comments",
    planReview: {
      sourceArtifactId: ids.artifact,
      answersVar: "plan_answers",
      schemaVersion: 1,
      assumptions: contract.assumptions,
      decisions: contract.decisions,
    },
  };

  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'plan-review', 'github.com/maister/plan-review', 'v0.0.1', $3, $4, 1)`,
    [
      ids.flow,
      ids.project,
      `${root}/flows/plan-review@v0.0.1`,
      JSON.stringify(M17_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, 1, $3, 'Review this plan', $4, 'InFlight', 'InFlight')`,
    [ids.task, ids.project, taskTitle, ids.flow],
  );
  await insertUnpinnedFlowRun(pool, {
    id: ids.run,
    taskId: ids.task,
    projectId: ids.project,
    flowId: ids.flow,
    status: "NeedsInput",
    currentStepId: "review",
    flowVersion: "v0.0.1",
  });
  await insertDefaultRunSession(pool, randomUUID(), {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: PLATFORM_DEFAULT_RUNNER_ID,
    runnerSnapshot: e2eClaudeRunnerSnapshot(PLATFORM_DEFAULT_RUNNER_ID),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [ids.workspace, ids.run, ids.project, branch, worktreePath, repoPath],
  );
  await pool.query(
    `INSERT INTO artifact_instances (
      id, run_id, artifact_def_id, node_id, attempt, kind, producer, locator, validity
    ) VALUES ($1, $2, 'plan-review', 'implement', 1, 'plan', 'runner', $3, 'current')`,
    [
      ids.artifact,
      ids.run,
      JSON.stringify({ kind: "file", path: "artifacts/plan-review.json" }),
    ],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, 'Review the plan')`,
    [ids.parentHitl, ids.run, JSON.stringify(parentSchema)],
  );
  // Insert in reverse order so the UI has to honour the parent contract.
  const requestIds = new Map([
    ["database", ids.decisionA],
    ["resume", ids.decisionB],
  ]);

  for (const decision of contract.decisions.toReversed()) {
    const requestId = requestIds.get(decision.id);

    if (!requestId)
      throw new Error("Missing plan-review request ID for " + decision.id);
    const schema: PlanReviewDecisionRequestSchema = {
      version: 1,
      sourceArtifactId: ids.artifact,
      decisionId: decision.id,
      question: decision.question,
      options: decision.options,
    };

    await pool.query(
      `INSERT INTO hitl_requests (
        id, run_id, step_id, kind, schema, prompt, parent_hitl_request_id, source_artifact_id, decision_id
      ) VALUES ($1, $2, 'review', 'decision_request', $3, $4, $5, $6, $7)`,
      [
        requestId,
        ids.run,
        JSON.stringify(schema),
        decision.question,
        ids.parentHitl,
        ids.artifact,
        decision.id,
      ],
    );
  }

  return {
    projectName,
    databaseRequestId: ids.decisionA,
    resumeRequestId: ids.decisionB,
    runId: ids.run,
    taskTitle,
  };
}

export const test = base.extend<{ review: PlanReview }>({
  review: async ({ request }, provide, info) => {
    const fixture = await withE2ETransaction((client) =>
      seedPlanReviewFixture(client, randomUUID(), scenarioNamespace(info)),
    );

    // Rework may already own protected execution commands. End the Run via
    // its lifecycle owner and leave its evidence to the invocation database.
    try {
      await provide(fixture);
    } finally {
      const response = await request.post(
        `/api/runs/${fixture.runId}/abandon`,
        { data: {} },
      );

      expect([200, 409], await response.text()).toContain(response.status());
      const status = await withE2EDb(async (pool) => {
        const result = await pool.query<{ status: string }>(
          "SELECT status FROM runs WHERE id=$1",
          [fixture.runId],
        );

        const run = result.rows[0];

        if (!run) throw new Error("Plan review Run disappeared during cleanup");

        return run.status;
      });

      if (response.ok()) expect(status).toBe("Abandoned");
      else expect(isLiveRunStatus(status), status).toBe(false);
    }
  },
});
