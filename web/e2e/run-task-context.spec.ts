// Run & Task context visibility (this-branch feature). Seeds ONE isolated
// in-flight flow run that borrows the m22 fixture run's flow + revision (so the
// run page resolves a real manifest with a selectable `implement` node), with
// node_attempts carrying a captured `resolved_prompt`. Asserts the three new
// surfaces end-to-end:
//   1. board flight card — task identity (KEY-N -> task page) + flow, no branch;
//   2. run header — task title H1 + KEY-N chip + collapsible Task prompt block;
//   3. run timeline — the per-attempt resolved-prompt disclosure.
import { test as base, expect } from "@playwright/test";

import { scenarioNamespace } from "./_seed/scenario-namespace";
import { browserStatePath } from "./_seed/state";
import {
  seedDefaultRunSession,
  e2eClaudeRunnerSnapshot,
  retireFixtureRuns,
  withE2EDb,
  withE2ETransaction,
} from "./_seed/db";
import { loadWorkbench } from "./_seed/fixtures";

type Seeded = {
  projectSlug: string;
  flowRef: string;
  taskNumber: number;
  runId: string;
  title: string;
  branch: string;
  resolvedPrompt: string;
};

async function seedContextRun(suffix: string): Promise<Seeded> {
  const m22 = loadWorkbench();
  const taskId = `task-ctx-${suffix}`;
  const runId = `run-ctx-${suffix}`;
  const wsId = `ws-ctx-${suffix}`;
  const title = `Context visibility ${suffix}`;
  const taskPrompt = "Make the **timeout** configurable via env.";
  const resolvedPrompt = `Implement the configurable timeout for ctx-${suffix} and add a regression test.`;
  const branch = `maister/ctx-${suffix}`;

  const { flowRef, taskNumber } = await withE2ETransaction(async (pool) => {
    // Borrow the renderable flow + revision (+ runner/project/repo) from the
    // m22 fixture run so the run page resolves a real manifest.
    const {
      rows: [src],
    } = await pool.query<{
      project_id: string;
      flow_id: string;
      flow_revision: string;
      runner_id: string;
      repo_path: string;
      flow_ref_id: string;
    }>(
      `SELECT r.project_id, r.flow_id, r.flow_revision, rs.runner_id,
              p.repo_path, f.flow_ref_id
         FROM runs r
         JOIN projects p ON p.id = r.project_id
         JOIN flows f ON f.id = r.flow_id
         JOIN run_sessions rs ON rs.run_id=r.id AND rs.session_name='default'
        WHERE r.id=$1 AND r.project_id=$2 AND rs.runner_id IS NOT NULL`,
      [m22.runId, m22.projectId],
    );

    if (!src)
      throw new Error("Missing M22 Flow or default runner for Run context");

    const {
      rows: [task],
    } = await pool.query<{ number: number }>(
      `WITH alloc AS (
         UPDATE projects SET next_task_number = next_task_number + 1
         WHERE id = $2 RETURNING next_task_number - 1 AS n
       )
       INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status, stage, attempt_number, created_at, updated_at)
       SELECT $1,$2,alloc.n,$3,$4,$5,'InFlight','Backlog',1,now(),now() FROM alloc
       RETURNING number`,
      [taskId, src.project_id, title, taskPrompt, src.flow_id],
    );

    if (!task) throw new Error("Run context task allocation failed");

    await pool.query(
      `INSERT INTO runs (
         id, run_kind, task_id, project_id, flow_id,
         status, flow_version, flow_revision, current_step_id, started_at
       )
       VALUES ($1,'flow',$2,$3,$4,'Running','v1',$5,'implement', now())`,
      [runId, taskId, src.project_id, src.flow_id, src.flow_revision],
    );
    await seedDefaultRunSession(pool, {
      runId,
      runnerId: src.runner_id,
      runnerResolutionTier: "project",
      capabilityAgent: "claude",
      runnerSnapshot: e2eClaudeRunnerSnapshot(src.runner_id),
    });
    await pool.query(
      `INSERT INTO workspaces (id, project_id, run_id, branch, worktree_path, parent_repo_path, created_at)
       VALUES ($1,$2,$3,$4,$5,$6, now())`,
      [
        wsId,
        src.project_id,
        runId,
        branch,
        browserStatePath("runtime", `ctx-${suffix}`),
        src.repo_path,
      ],
    );
    await pool.query(
      `INSERT INTO node_attempts (id, run_id, node_id, node_type, attempt, status, started_at, ended_at, resolved_prompt)
       VALUES
         ($1, $3, 'plan', 'ai_coding', 1, 'Succeeded', now() - interval '5 minutes', now() - interval '4 minutes', NULL),
         ($2, $3, 'implement', 'ai_coding', 1, 'Running', now() - interval '3 minutes', NULL, $4)`,
      [`na-plan-${suffix}`, `na-impl-${suffix}`, runId, resolvedPrompt],
    );

    return { flowRef: src.flow_ref_id, taskNumber: task.number };
  });

  return {
    projectSlug: m22.projectSlug,
    flowRef,
    taskNumber,
    runId,
    title,
    branch,
    resolvedPrompt,
  };
}

const test = base.extend<{ contextRun: Seeded }>({
  contextRun: async ({}, provide, info) => {
    const suffix = scenarioNamespace(info);
    const fixture = await seedContextRun(suffix);

    await using resources = new AsyncDisposableStack();
    resources.defer(() =>
      withE2EDb(async (pool) => {
        await pool.query("DELETE FROM tasks WHERE id=$1", [
          `task-ctx-${suffix}`,
        ]);
      }),
    );
    resources.defer(() =>
      retireFixtureRuns([fixture.runId], (description) => {
        info.annotations.push({ type: "cleanup", description });
      }),
    );
    await provide(fixture);
  },
});

test.describe("run & task context visibility", () => {
  test("board flight card shows task identity (KEY-N -> task) + flow, not the branch", async ({
    page,
    contextRun: fx,
  }) => {
    await page.goto(`/projects/${fx.projectSlug}`);

    const card = page
      .getByRole("region", { name: "Task board" })
      .getByTestId("flight-card")
      .filter({ hasText: fx.title });

    await expect(card).toBeVisible();
    // KEY-N anchors to the task detail page.
    await expect(
      card.locator(
        `a[href="/projects/${fx.projectSlug}/tasks/${fx.taskNumber}"]`,
      ),
    ).toBeVisible();
    // The flow ref chip renders.
    await expect(card).toContainText(fx.flowRef);
    // Whole-card stretched link opens the run.
    await expect(
      card.locator(
        `a[data-testid="flight-card-open"][href="/runs/${fx.runId}"]`,
      ),
    ).toBeVisible();
    // The worktree branch is NOT shown on the compact card.
    await expect(card).not.toContainText(fx.branch);
  });

  test("run header is task-first: title H1 + KEY-N chip + collapsible Task prompt", async ({
    page,
    contextRun: fx,
  }) => {
    await page.goto(`/runs/${fx.runId}`);

    const header = page.getByTestId("run-header").filter({ visible: true });

    await expect(header).toBeVisible();
    await expect(header.locator("h1")).toContainText(fx.title);
    await expect(
      header.locator('[data-testid="run-header-keyref"]'),
    ).toBeVisible();

    const taskBlock = header.locator('[data-testid="run-header-task"]');

    await expect(taskBlock.locator("summary")).toContainText("Task");
    await taskBlock.locator("summary").click();
    // The task prompt is rendered as markdown (bold -> <strong>).
    await expect(taskBlock.locator("strong")).toContainText("timeout");
  });

  test("R1/R2 keeps the outcome first and preserves inspector and Librarian navigation", async ({
    page,
    contextRun: fx,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto(`/runs/${fx.runId}`);
    const title = page.getByRole("heading", { name: fx.title, exact: true });

    await expect(title).toBeInViewport();
    await expect(
      page.getByTestId("run-outcome").filter({ visible: true }),
    ).toBeInViewport();
    await page.setViewportSize({ width: 1440, height: 1000 });
    const librarian = page.getByTestId("librarian-trigger");

    await librarian.click();
    await expect(page.getByTestId("librarian-composer")).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(librarian).toBeFocused();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/runs/${fx.runId}?wb=timeline&node=implement#run-outcome`);
    const toggle = page
      .getByTestId("run-header-inspector-toggle")
      .filter({ visible: true });
    const outcome = page.getByRole("region", {
      name: "Outcome and next action",
    });

    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(outcome).toBeInViewport();
    await toggle.click();
    await expect(page).toHaveURL(/inspector=open#run-outcome$/);
    const inspector = page.getByRole("dialog", { name: "Close inspector" });

    await expect(inspector).toBeInViewport();
    await expect(
      inspector.getByRole("button", { name: "Close inspector" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(inspector).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await expect(page).toHaveURL(
      /wb=timeline&node=implement&inspector=closed#run-outcome$/,
    );
    await page.goBack();
    await expect(inspector).toBeVisible();
  });

  test("R1 gives viewers a first-screen recovery link without recovery actions", async ({
    browser,
    contextRun: fx,
  }) => {
    const { viewerEmail, viewerPassword } = loadWorkbench();

    await withE2EDb((pool) =>
      pool.query(
        "UPDATE runs SET status='Crashed', ended_at=now() WHERE id=$1",
        [fx.runId],
      ),
    );
    const context = await browser.newContext({
      storageState: { cookies: [], origins: [] },
      viewport: { width: 1366, height: 768 },
    });

    try {
      const page = await context.newPage();

      await page.goto("/login");
      await page.locator('input[name="email"]').fill(viewerEmail);
      await page.locator('input[name="password"]').fill(viewerPassword);
      await page.locator('form button[type="submit"]').click();
      await page.waitForURL((url) => !url.pathname.startsWith("/login"));
      await page.goto(`/runs/${fx.runId}`);

      const outcome = page.getByRole("region", {
        name: "Outcome and next action",
      });

      await expect(outcome).toBeInViewport();
      await expect(outcome).toContainText(
        "You have read-only access to this Run.",
      );
      await outcome.getByRole("link", { name: "This run crashed" }).click();
      const recovery = page
        .getByTestId("run-crashed-section")
        .filter({ visible: true });

      await expect(recovery).toBeInViewport();
      await expect(recovery.getByRole("button")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("run timeline exposes the per-attempt resolved-prompt disclosure", async ({
    page,
    contextRun: fx,
  }) => {
    await page.goto(`/runs/${fx.runId}`);

    const disclosure = page
      .locator('[data-testid="flow-run-attempt-prompt"]')
      .first();

    await expect(disclosure).toBeVisible();
    await disclosure.locator("summary").click();
    await expect(disclosure).toContainText(fx.resolvedPrompt);
  });
});
