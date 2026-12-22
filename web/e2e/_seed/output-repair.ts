import type { Pool } from "pg";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { provisionWorktree } from "./git-worktree";
import { e2eClaudeRunnerSnapshot, seedDefaultRunSession } from "./run-session";

import { resolveTestWorktreesRoot } from "@/test-support/worktree-test-root";

const execFileAsync = promisify(execFile);

const OUTPUT_REPAIR_REWORK_BRANCH = "maister/e2e-output-repair-rework";

const OUTPUT_REPAIR_REWORK_REVIEW_SCHEMA = {
  review: true,
  allowedDecisions: ["approve", "rework"],
  transitions: { approve: "done", rework: "implement" },
  reworkTargets: ["implement"],
  workspacePolicies: ["keep", "rewind-to-node-checkpoint", "fresh-attempt"],
  commentsVar: "review_comments",
};

const OUTPUT_REPAIR_REWORK_MANIFEST = {
  schemaVersion: 1,
  name: "Output Repair Rework (e2e)",
  compat: { engine_min: "3.18.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: {
        prompt: "implement {{ task.prompt }}\n\n{{ review_comments }}",
      },
      output: {
        changes: { required: true },
        repair: { enabled: true, max_turns: 2 },
      },
      transitions: { success: "review" },
    },
    {
      id: "review",
      type: "human",
      finish: {
        human: {
          decisions: ["approve", "rework"],
          commentsVar: "review_comments",
        },
      },
      transitions: { approve: "done", rework: "implement" },
      rework: {
        allowedTargets: ["implement"],
        workspacePolicies: [
          "keep",
          "rewind-to-node-checkpoint",
          "fresh-attempt",
        ],
        allow_session_override: true,
        maxLoops: 3,
        commentsVar: "review_comments",
      },
    },
  ],
};

export type FixtureRecord = {
  runId: string;
  hitlRequestId: string;
  projectSlug: string;
  branch: string;
  worktreePath: string;
};

// ADR-252 (E2E-RWS-06): Human Gate rework session selection, full rework
// (fresh-attempt), and Run UI output-repair history visibility.
export async function seedOutputRepairReworkFixture(
  pool: Pool,
  userId: string,
  caseId: string,
): Promise<FixtureRecord> {
  const root = path.join(
    resolveTestWorktreesRoot("e2e", process.env),
    "fixtures",
  );
  const slug = "e2e-repair-" + caseId;
  const ids = {
    project: randomUUID(),
    runner: randomUUID(),
    flow: randomUUID(),
    task: randomUUID(),
    run: randomUUID(),
    workspace: randomUUID(),
    hitl: randomUUID(),
    member: randomUUID(),
    implAttempt: randomUUID(),
    reviewAttempt: randomUUID(),
  };
  const repoPath = `${root}/${ids.project}`;
  const worktreePath = `${repoPath}/.worktrees/e2e-output-repair-rework`;

  await provisionWorktree(repoPath, worktreePath, OUTPUT_REPAIR_REWORK_BRANCH);
  const { stdout: baseShaRaw } = await execFileAsync("git", [
    "-C",
    worktreePath,
    "rev-parse",
    "HEAD",
  ]);
  const baseSha = baseShaRaw.trim();

  writeFileSync(
    path.join(worktreePath, "implementation.ts"),
    "export const repaired = true;\n",
  );
  await execFileAsync("git", ["-C", worktreePath, "add", "."]);
  await execFileAsync("git", [
    "-C",
    worktreePath,
    "commit",
    "-m",
    "implement with repaired output",
  ]);

  await pool.query(
    `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key, next_task_number)
     VALUES ($1, $2, $3, $4, $5, 'E' || upper(substr(md5($1::text), 1, 8)), 2)`,
    [
      ids.project,
      slug,
      "MAIster E2E Output Repair",
      repoPath,
      `${repoPath}/maister.yaml`,
    ],
  );
  await pool.query(
    `INSERT INTO platform_acp_runners
       (id, adapter, capability_agent, model, provider, permission_policy,
        readiness_status, readiness_reasons, enabled)
     VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
        '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)
     ON CONFLICT (id) DO NOTHING`,
    [ids.runner],
  );
  await pool.query(
    `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
     VALUES ($1, $2, 'output-repair-rework', $3, 'v0.0.1', $4, $5, 1)`,
    [
      ids.flow,
      ids.project,
      "github.com/maister/e2e-output-repair-rework",
      `${root}/flows/output-repair-rework@v0.0.1`,
      JSON.stringify(OUTPUT_REPAIR_REWORK_MANIFEST),
    ],
  );
  await pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
     VALUES ($1, $2, (SELECT COALESCE(MAX(number), 0) + 1 FROM tasks WHERE project_id = $2), $3, $4, $5, 'InFlight', 'Backlog')`,
    [
      ids.task,
      ids.project,
      "E2E output repair and rework session selection",
      "Implement feature and verify declared outputs.",
      ids.flow,
    ],
  );
  await pool.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version)
     VALUES ($1, $2, $3, $4, 'NeedsInput', 'review', 'v0.0.1')`,
    [ids.run, ids.task, ids.project, ids.flow],
  );
  await seedDefaultRunSession(pool, {
    capabilityAgent: "claude",
    runId: ids.run,
    runnerId: ids.runner,
    runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
  });
  await pool.query(
    `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      ids.workspace,
      ids.run,
      ids.project,
      OUTPUT_REPAIR_REWORK_BRANCH,
      worktreePath,
      repoPath,
    ],
  );

  const nowIso = new Date().toISOString();
  const outputRepairLedger = {
    schemaVersion: 1,
    status: "repaired",
    maxTurns: 2,
    usedTurns: 1,
    originalFailure: {
      deficiencies: [
        {
          code: "structured_field_missing",
          recoverable: true,
          fieldPath: "/summary",
          summary: "missing required property summary",
        },
      ],
      summary: "missing required property summary",
      detectedAt: nowIso,
    },
    rounds: [
      {
        round: 1,
        promptOrdinal: 1,
        commandId: randomUUID(),
        sessionMode: "live_reuse",
        promptSha256: "a".repeat(64),
        promptBytes: 420,
        startedAt: nowIso,
        endedAt: nowIso,
        deficienciesRequested: [
          {
            code: "structured_field_missing",
            recoverable: true,
            fieldPath: "/summary",
            summary: "missing required property summary",
          },
        ],
        outcome: "repaired",
        durationMs: 1200,
      },
    ],
    disposition: "repaired",
  };
  const privateSnapshot = {
    schemaVersion: 1,
    pendingPrompt: {
      round: 1,
      deltaText: "PRIVATE_SNAPSHOT_DO_NOT_LEAK",
      deltaSha256: "a".repeat(64),
    },
  };

  await pool.query(
    `INSERT INTO node_attempts
       (id, run_id, node_id, node_type, attempt, status, acp_session_id, checkpoint_ref,
        action_prompt_ordinal, output_repair, output_repair_snapshot, started_at, ended_at)
     VALUES ($1, $2, 'implement', 'ai_coding', 1, 'Succeeded', $3, $4, 1, $5::jsonb, $6::jsonb,
       now() - interval '2 minutes', now() - interval '1 minute')`,
    [
      ids.implAttempt,
      ids.run,
      "sess-e2e-impl-secret-token",
      baseSha,
      JSON.stringify(outputRepairLedger),
      JSON.stringify(privateSnapshot),
    ],
  );
  await pool.query(
    `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at)
     VALUES ($1, $2, 'review', 'human', 1, 'NeedsInput', now() - interval '30 seconds')`,
    [ids.reviewAttempt, ids.run],
  );
  await pool.query(
    `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
     VALUES ($1, $2, 'review', 'human', $3, $4)`,
    [
      ids.hitl,
      ids.run,
      JSON.stringify(OUTPUT_REPAIR_REWORK_REVIEW_SCHEMA),
      "Review repaired output. Approve, or request rework with workspace and session controls.",
    ],
  );
  await pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'owner')`,
    [ids.member, ids.project, userId],
  );

  return {
    runId: ids.run,
    hitlRequestId: ids.hitl,
    projectSlug: slug,
    branch: OUTPUT_REPAIR_REWORK_BRANCH,
    worktreePath,
  };
}
