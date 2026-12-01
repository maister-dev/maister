import { randomUUID } from "node:crypto";

import { test, expect } from "@playwright/test";

import { withE2EDb } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";

const created = {
  runIds: [] as string[],
  scheduledLaunchIds: [] as string[],
  taskIds: [] as string[],
};

test.afterEach(async () => {
  await withE2EDb(async (pool) => {
    if (created.scheduledLaunchIds.length > 0) {
      await pool.query(
        "DELETE FROM scheduled_task_launches WHERE id = ANY($1::text[])",
        [created.scheduledLaunchIds],
      );
    }
    if (created.runIds.length > 0) {
      await pool.query("DELETE FROM runs WHERE id = ANY($1::text[])", [
        created.runIds,
      ]);
    }
    if (created.taskIds.length > 0) {
      await pool.query("DELETE FROM tasks WHERE id = ANY($1::text[])", [
        created.taskIds,
      ]);
    }
  });

  created.runIds.length = 0;
  created.scheduledLaunchIds.length = 0;
  created.taskIds.length = 0;
});

async function scheduleFromLaunchDialog(input: {
  page: import("@playwright/test").Page;
  projectSlug: string;
  taskTitle: string;
}): Promise<string> {
  const taskCard = input.page
    .getByRole("region", { name: "Task board", exact: true })
    .filter({ visible: true })
    .getByText(input.taskTitle)
    .locator("xpath=ancestor::article");

  await expect(taskCard).toBeVisible();
  await taskCard.getByRole("button", { name: /^(Launch|Run again)$/ }).click();

  const dialog = input.page.getByRole("dialog");

  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Schedule run" }).click();
  await dialog
    .getByRole("textbox", { name: "Local date and time" })
    .fill("2030-01-02T03:04");
  await dialog.getByRole("textbox", { name: "IANA timezone" }).fill("UTC");
  await expect(
    dialog.getByText("Resolves to 2030-01-02T03:04:00.000Z."),
  ).toBeVisible();

  const createdResponse = input.page.waitForResponse(
    (response) =>
      response
        .url()
        .includes(`/api/projects/${input.projectSlug}/scheduled-launches`) &&
      response.request().method() === "POST",
  );

  await dialog.getByRole("button", { name: "Confirm schedule" }).click();

  const response = await createdResponse;

  expect(response.status()).toBe(201);

  const body = (await response.json()) as { intent: { id: string } };

  return body.intent.id;
}

test("E2E-UIB-13 Automations: schedule, inspect overdue recovery, cancel, and show a safe terminal refusal", async ({
  page,
}) => {
  const fx = loadFixtures().byKey.board;
  const taskId = randomUUID();
  const taskTitle = `e2e automation target ${Date.now()}`;
  const task = await withE2EDb(async (pool) => {
    const result = await pool.query<{ number: number; taskKey: string }>(
      `WITH alloc AS (
         UPDATE projects SET next_task_number = next_task_number + 1
         WHERE id = $1 RETURNING next_task_number - 1 AS number, task_key
       ), inserted AS (
         INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status)
         SELECT $2, $1, alloc.number, $3, 'e2e automation target', $4, 'Backlog'
         FROM alloc
         RETURNING number
       )
       SELECT inserted.number, alloc.task_key AS "taskKey"
       FROM inserted CROSS JOIN alloc`,
      [fx.projectId, taskId, taskTitle, fx.flowId],
    );

    return result.rows[0]!;
  });

  created.taskIds.push(taskId);

  await page.goto(`/projects/${fx.projectSlug}`);
  const overdueIntentId = await scheduleFromLaunchDialog({
    page,
    projectSlug: fx.projectSlug,
    taskTitle,
  });

  created.scheduledLaunchIds.push(overdueIntentId);

  const overdueRunId = randomUUID();

  created.runIds.push(overdueRunId);
  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO runs
         (id, project_id, task_id, flow_id, status, flow_version, scheduled_launch_id)
       VALUES ($1, $2, $3, $4, 'Done', 'v1.0.0', $5)`,
      [overdueRunId, fx.projectId, taskId, fx.flowId, overdueIntentId],
    );
    await pool.query(
      `UPDATE scheduled_task_launches
       SET state = 'Launched', latest_outcome = 'launched',
           late_by_ms = 120000, next_attempt_at = NULL
       WHERE id = $1`,
      [overdueIntentId],
    );
  });

  await page.goto(`/projects/${fx.projectSlug}?tab=automations`);
  const groups = page.getByRole("navigation", {
    name: "Automations",
    exact: true,
  });
  const oneTime = groups.getByRole("link", { name: "One-time launches" });

  await groups.getByRole("link", { name: "Agent bindings" }).click();
  await expect(page).toHaveURL(
    (url) => url.searchParams.get("kind") === "agent",
  );
  await oneTime.click();
  await expect(oneTime).toHaveAttribute("aria-current", "page");
  await page.reload();
  await expect(oneTime).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect(
    groups.getByRole("link", { name: "Agent bindings" }),
  ).toHaveAttribute("aria-current", "page");
  await page.goForward();
  await expect(oneTime).toHaveAttribute("aria-current", "page");
  const scheduleName = `Schedule ${task.taskKey}-${task.number}`;
  const overdueRow = page
    .getByRole("listitem")
    .filter({ hasText: scheduleName });

  await expect(overdueRow).toContainText("Launched");
  await expect(overdueRow).toContainText("Started 2 minutes late");
  await expect(
    overdueRow.getByRole("link", { name: "View Run" }),
  ).toHaveAttribute("href", `/runs/${overdueRunId}`);

  await page.goto(`/projects/${fx.projectSlug}`);
  const cancellableIntentId = await scheduleFromLaunchDialog({
    page,
    projectSlug: fx.projectSlug,
    taskTitle,
  });

  created.scheduledLaunchIds.push(cancellableIntentId);

  await page.goto(`/projects/${fx.projectSlug}?tab=automations`);
  const cancellableRow = page
    .getByRole("listitem")
    .filter({ hasText: scheduleName })
    .filter({ hasText: "Scheduled" });
  const cancelResponse = page.waitForResponse(
    (response) =>
      response
        .url()
        .endsWith(`/scheduled-launches/${cancellableIntentId}/cancel`) &&
      response.request().method() === "POST",
  );

  // Cancelling is gated by an in-page `ConfirmDialog`, not `window.confirm`, so
  // the old `page.once("dialog", …)` handler never fired — the click merely
  // opened the dialog and the POST this waits for was never sent.
  await cancellableRow.getByRole("button", { name: "Cancel" }).click();
  await page.getByTestId("automation-cancel-confirm-submit").click();
  expect((await cancelResponse).status()).toBe(200);
  await expect(
    page
      .getByRole("listitem")
      .filter({ hasText: scheduleName })
      .filter({ hasText: "Cancelled" }),
  ).toHaveCount(1);

  await page.goto(`/projects/${fx.projectSlug}`);
  const refusedIntentId = await scheduleFromLaunchDialog({
    page,
    projectSlug: fx.projectSlug,
    taskTitle,
  });

  created.scheduledLaunchIds.push(refusedIntentId);

  const busyRunId = randomUUID();

  created.runIds.push(busyRunId);
  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO runs (id, project_id, task_id, flow_id, status, flow_version, started_at)
       VALUES ($1, $2, $3, $4, 'Running', 'v1.0.0', now())`,
      [busyRunId, fx.projectId, taskId, fx.flowId],
    );
  });

  await page.goto(`/projects/${fx.projectSlug}?tab=automations`);
  const refusedRow = page
    .getByRole("listitem")
    .filter({ hasText: scheduleName })
    .filter({ hasText: "Scheduled" });
  const runNowPath = `**/scheduled-launches/${refusedIntentId}/run-now`;
  const mutationStarted = Promise.withResolvers<void>();
  const releaseMutation = Promise.withResolvers<void>();

  await page.route(runNowPath, async (route) => {
    mutationStarted.resolve();
    await releaseMutation.promise;
    await route.continue();
  });
  const runNowResponse = page.waitForResponse(
    (response) =>
      response
        .url()
        .endsWith(`/scheduled-launches/${refusedIntentId}/run-now`) &&
      response.request().method() === "POST",
  );

  try {
    await refusedRow.getByRole("button", { name: "Run now" }).click();
    await mutationStarted.promise;
    await oneTime.click();
    await expect(oneTime).toHaveAttribute("aria-current", "page");
    await expect(refusedRow).toBeVisible();
  } finally {
    releaseMutation.resolve();
  }
  const refusedResponse = await runNowResponse;

  expect(refusedResponse.status()).toBe(200);
  expect(await refusedResponse.json()).toMatchObject({
    intent: { state: "Failed", errorCode: "CONFLICT", resultingRun: null },
  });
  const failedRow = page
    .getByRole("listitem")
    .filter({ hasText: scheduleName })
    .filter({ hasText: "Failed" });

  await expect(failedRow).toHaveCount(1);
  await expect(failedRow).toContainText(
    "Automation changed; refresh and try again",
  );
  await expect(oneTime).toHaveAttribute("aria-current", "page");
  await expect(refusedRow).toHaveCount(0);

  async function seedRecurring(first: number, last: number): Promise<void> {
    await withE2EDb((pool) =>
      pool.query(
        `INSERT INTO run_schedules (id, project_id, task_id, name, cron_expr, timezone, next_fire_at)
         SELECT $2 || '-' || n, $1, $2, 'Automation continuation ' || n, '0 * * * *', 'UTC',
                now() + interval '30 days' + n * interval '1 minute'
         FROM generate_series($3::integer, $4::integer) AS n`,
        [fx.projectId, taskId, first, last],
      ),
    );
  }
  const recurring = groups.getByRole("link", { name: "Recurring schedules" });
  const panel = page.getByRole("region", { name: "Automations", exact: true });
  const unavailable = panel
    .getByRole("alert")
    .getByText("Source access required");

  await seedRecurring(1, 1);
  await withE2EDb((pool) =>
    pool.query(`UPDATE runs SET knowledge_access = $2::jsonb WHERE id = $1`, [
      overdueRunId,
      JSON.stringify({
        schemaVersion: 1,
        state: "unknown",
        generation: 1,
        restrictions: [],
      }),
    ]),
  );
  await page.goto(`/projects/${fx.projectSlug}?tab=automations`);
  await expect(unavailable).toBeVisible();
  await expect(panel.getByRole("listitem")).toHaveCount(0);
  await recurring.click();
  await expect(recurring).toHaveAttribute("aria-current", "page");
  await expect(unavailable).toHaveCount(0);
  await expect(
    panel
      .getByRole("listitem")
      .filter({ hasText: "Automation continuation 1" }),
  ).toBeVisible();

  await withE2EDb((pool) =>
    pool.query("UPDATE runs SET knowledge_access = NULL WHERE id = $1", [
      overdueRunId,
    ]),
  );
  await seedRecurring(2, 51);
  await page.reload();

  const continuation = Promise.withResolvers<{ rows: { name: string }[] }>();
  const releaseContinuation = Promise.withResolvers<void>();
  const continuationFinished = Promise.withResolvers<void>();

  await page.route(
    `**/api/projects/${fx.projectSlug}/automations?*`,
    async (route) => {
      const query = new URL(route.request().url()).searchParams;

      if (
        query.get("kind") !== "recurring_task_schedule" ||
        !query.has("cursor")
      ) {
        await route.continue();

        return;
      }
      const response = await route.fetch();

      continuation.resolve(await response.json());
      await releaseContinuation.promise;
      await route.fulfill({ response });
      continuationFinished.resolve();
    },
  );

  try {
    await panel.getByRole("button", { name: "Load more" }).click();
    expect((await continuation.promise).rows).toEqual([
      expect.objectContaining({ name: "Automation continuation 51" }),
    ]);
    await oneTime.click();
    await expect(oneTime).toHaveAttribute("aria-current", "page");
    releaseContinuation.resolve();
    await continuationFinished.promise;
    await expect(failedRow).toBeVisible();
    await expect(
      panel
        .getByRole("listitem")
        .filter({ hasText: "Automation continuation 51" }),
    ).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Load more" })).toHaveCount(
      0,
    );
  } finally {
    releaseContinuation.resolve();
  }
});
