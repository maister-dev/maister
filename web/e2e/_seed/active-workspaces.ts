import type { TestInfo } from "@playwright/test";

import { randomUUID } from "node:crypto";

import { test as base } from "@playwright/test";

import {
  e2eClaudeRunnerSnapshot,
  seedDefaultRunSession,
  withE2EDb,
} from "./db";
import { loadBrowserBase } from "./fixtures";
import { scenarioNamespace } from "./scenario-namespace";

type RailProject = Readonly<{
  project: string;
  runner: string;
  slug: string;
  taskKey: string;
}>;

function railProject(info: TestInfo): RailProject {
  const namespace = scenarioNamespace(info);

  return {
    project: randomUUID(),
    runner: randomUUID(),
    slug: `e2e-active-${namespace}`,
    taskKey: `AW${namespace.slice(0, 8).toUpperCase()}`,
  };
}

async function provisionProject(ids: RailProject): Promise<void> {
  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO projects (id, slug, name, repo_path, main_branch, maister_yaml_path, task_key)
       VALUES ($1, $2, 'E2E Active Workspaces', $3, 'main', $4, $5)`,
      [
        ids.project,
        ids.slug,
        `/tmp/maister-e2e/${ids.project}`,
        `/tmp/maister-e2e/${ids.project}/maister.yaml`,
        ids.taskKey,
      ],
    );
    await pool.query(
      `INSERT INTO platform_acp_runners
         (id, adapter, capability_agent, model, provider, permission_policy,
          readiness_status, readiness_reasons, enabled)
       VALUES ($1, 'claude', 'claude', 'claude-sonnet-4-6',
          '{"kind":"anthropic"}'::jsonb, 'default', 'Ready', '[]'::jsonb, true)`,
      [ids.runner],
    );
  });
}

async function seedRailFlow(project: RailProject): Promise<void> {
  const ids = {
    ...project,
    flow: randomUUID(),
    task: randomUUID(),
    flowRun: randomUUID(),
    flowWorkspace: randomUUID(),
  };

  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
       VALUES ($1, $2, 'aif', 'github.com/maister/maister-flow-aif', 'v1.0.0', $3, $4, 1)`,
      [
        ids.flow,
        ids.project,
        `/tmp/maister-e2e/${ids.project}/flows/aif@v1.0.0`,
        JSON.stringify({
          schemaVersion: 1,
          name: "AIF",
          nodes: [
            {
              id: "run",
              type: "cli",
              action: { command: "true" },
              transitions: { success: "done" },
            },
          ],
        }),
      ],
    );
    await pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage)
       VALUES ($1, $2, 1, 'Rail redesign task', 'do the thing', $3, 'InFlight', 'Backlog')`,
      [ids.task, ids.project, ids.flow],
    );

    // Flow run linked to the task → a ticket-derived name + KEY-N issue chip.
    await pool.query(
      `INSERT INTO runs (id, task_id, project_id, flow_id, run_kind, status, current_step_id, flow_version, started_at)
       VALUES ($1, $2, $3, $4, 'flow', 'Running', 'implement', 'v1.0.0', now())`,
      [ids.flowRun, ids.task, ids.project, ids.flow],
    );
    await seedDefaultRunSession(pool, {
      runId: ids.flowRun,
      runnerId: ids.runner,
      capabilityAgent: "claude",
      runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
    });
    await pool.query(
      `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path, base_branch, base_commit, target_branch)
       VALUES ($1, $2, $3, 'maister/rail-flow', $4, $5, 'main', '0000000', 'main')`,
      [
        ids.flowWorkspace,
        ids.flowRun,
        ids.project,
        `/tmp/maister-e2e/${ids.project}/.worktrees/flow`,
        `/tmp/maister-e2e/${ids.project}`,
      ],
    );
  });
}

type RailScratch = Readonly<{ runId: string; name: string; renamed: string }>;

async function seedRailScratch(project: RailProject): Promise<RailScratch> {
  const ids = {
    ...project,
    scratchRun: randomUUID(),
    scratchWorkspace: randomUUID(),
  };
  const adminId = loadBrowserBase().users.admin.id;
  const name = `Scratch to rename ${ids.taskKey}`;

  await withE2EDb(async (pool) => {
    // Scratch run owned by admin → renamable rail row.
    await pool.query(
      `INSERT INTO runs (id, project_id, run_kind, status, flow_version, flow_revision, created_by_user_id, started_at)
       VALUES ($1, $2, 'scratch', 'Running', 'scratch', 'manual', $3, now())`,
      [ids.scratchRun, ids.project, adminId],
    );
    await seedDefaultRunSession(pool, {
      runId: ids.scratchRun,
      runnerId: ids.runner,
      capabilityAgent: "claude",
      runnerSnapshot: e2eClaudeRunnerSnapshot(ids.runner),
    });
    await pool.query(
      `INSERT INTO workspaces (id, run_id, project_id, branch, worktree_path, parent_repo_path, base_branch, base_commit, target_branch)
       VALUES ($1, $2, $3, 'maister/rail-scratch', $4, $5, 'main', '0000000', 'main')`,
      [
        ids.scratchWorkspace,
        ids.scratchRun,
        ids.project,
        `/tmp/maister-e2e/${ids.project}/.worktrees/scratch`,
        `/tmp/maister-e2e/${ids.project}`,
      ],
    );
    await pool.query(
      `INSERT INTO scratch_runs (run_id, project_id, name, initial_prompt, base_branch, base_commit, dialog_status, created_by_user_id)
       VALUES ($1, $2, $4, 'investigate', 'main', '0000000', 'Running', $3)`,
      [ids.scratchRun, ids.project, adminId, name],
    );
  });

  return {
    runId: ids.scratchRun,
    name,
    renamed: `Renamed by e2e ${ids.taskKey}`,
  };
}

export const test = base.extend<{
  rail: RailProject;
  scratch: RailScratch;
  ticket: RailProject;
}>({
  rail: async ({}, provide, info) => {
    const ids = railProject(info);

    await using resources = new AsyncDisposableStack();

    resources.defer(() =>
      withE2EDb(async (pool) => {
        await pool.query("DELETE FROM platform_acp_runners WHERE id = $1", [
          ids.runner,
        ]);
      }),
    );
    resources.defer(() =>
      withE2EDb(async (pool) => {
        await pool.query("DELETE FROM projects WHERE id = $1", [ids.project]);
      }),
    );
    await provisionProject(ids);
    await provide(ids);
  },
  scratch: async ({ rail }, provide) => {
    await provide(await seedRailScratch(rail));
  },
  ticket: async ({ rail }, provide) => {
    await seedRailFlow(rail);
    await provide(rail);
  },
});
