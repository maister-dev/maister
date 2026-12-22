import { randomUUID } from "node:crypto";

import { test, expect } from "@playwright/test";

import { connectCompiledMcp } from "../../mcp/test-support/compiled-client";

import { withE2EDb } from "./_seed/db";
import { loadScheduleBoard } from "./_seed/fixtures";
import { chooseSelectOption } from "./_seed/select-field";

// Member-level manage flows run as the seeded admin (global admin ≥ member —
// the same manageSchedules affordances). The canManage=false read-only
// rendering is covered by the component unit test
// (components/automations/__tests__/automations-panel.dom.test.ts).
test("E2E-UIB-05 schedules tab: create via modal, pause/resume, trigger-now outcome", async ({
  page,
}) => {
  const pageErrors: Error[] = [];

  page.on("pageerror", (err) => pageErrors.push(err));

  const fx = loadScheduleBoard();
  const scheduleName = `e2e nightly ${Date.now()}`;

  // A dedicated task whose latest run is ACTIVE: trigger-now then takes the
  // deterministic skipped_task_busy path — full dispatch pipeline, zero git
  // side effects on the shared fixture repo.
  const busyTaskId = randomUUID();
  const busyTaskTitle = `e2e schedule target ${Date.now()}`;

  await withE2EDb(async (pool) => {
    await pool.query(
      `WITH alloc AS (
         UPDATE projects SET next_task_number = next_task_number + 1
         WHERE id = $2 RETURNING next_task_number - 1 AS n
       )
       INSERT INTO tasks (id, project_id, number, title, prompt, flow_id, status)
       SELECT $1, $2, alloc.n, $3, 'e2e', $4, 'Backlog' FROM alloc`,
      [busyTaskId, fx.projectId, busyTaskTitle, fx.flowId],
    );
    await pool.query(
      `INSERT INTO runs (id, project_id, task_id, flow_id, status, flow_version, started_at)
       VALUES ($1, $2, $3, $4, 'Running', 'v1.0.0', now())`,
      [randomUUID(), fx.projectId, busyTaskId, fx.flowId],
    );
  });

  const createdIds: string[] = [];

  try {
    await page.goto(`/projects/${fx.projectSlug}?tab=automations`);

    const panel = page.getByRole("region", {
      name: "Automations",
      exact: true,
    });

    await expect(panel).toBeVisible();
    // Single unified Automations list — zero legacy duplicate Schedules table
    await expect(panel.getByRole("table")).toHaveCount(0);

    // 1) Create recurring schedule via visual builder with BLANK optional Name
    await panel.getByTestId("automations-create-cta").click();
    const dialog = page.getByRole("dialog");

    await expect(dialog).toBeVisible();
    await chooseSelectOption(dialog, /\bTask$/, { value: busyTaskId });

    // Verify visual rhythm controls interactively (toggle Saturday on & back off)
    await dialog.getByTestId("cron-day-6").click();
    await expect(dialog.getByTestId("cron-summary")).toContainText("Sat");
    await dialog.getByTestId("cron-day-6").click();
    await expect(dialog.getByTestId("cron-summary")).toContainText(
      "Weekdays (Mon–Fri) at 09:00",
    );

    const createBlankResponse = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/projects/${fx.projectSlug}/schedules`) &&
        response.request().method() === "POST",
    );

    await dialog.getByTestId("automation-submit").click();
    const blankRes = await createBlankResponse;

    expect(blankRes.status()).toBe(201);
    const blankBody = (await blankRes.json()) as {
      schedule?: { id: string; name: string };
    };

    if (blankBody.schedule?.id) createdIds.push(blankBody.schedule.id);
    expect(blankBody.schedule?.name).toBe(busyTaskTitle);

    const derivedRow = panel
      .getByRole("listitem")
      .filter({ hasText: busyTaskTitle })
      .filter({ hasText: "0 9 * * 1-5" });

    await expect(derivedRow).toBeVisible();
    await expect(derivedRow).toContainText("Weekdays (Mon–Fri) at 09:00");

    // 2) Create recurring schedule via Cron tab + searchable TimezoneCombobox
    await panel.getByTestId("automations-create-cta").click();
    await expect(dialog).toBeVisible();
    await dialog
      .locator('[data-testid="automation-name-input"] input')
      .fill(scheduleName);
    await chooseSelectOption(dialog, /\bTask$/, { value: busyTaskId });
    await dialog.getByTestId("cron-mode-cron").click();
    await dialog
      .locator('[data-testid="cron-raw-input"] input')
      .fill("0 3 * * *");

    const tzInput = dialog.locator('[data-testid="timezone-combobox"] input');

    await tzInput.click();
    await tzInput.fill("Europe/Moscow");
    await page
      .getByRole("option", { name: /Europe\/Moscow/ })
      .first()
      .click();

    const createResponse = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/projects/${fx.projectSlug}/schedules`) &&
        response.request().method() === "POST",
    );

    await dialog.getByTestId("automation-submit").click();
    const namedRes = await createResponse;

    expect(namedRes.status()).toBe(201);
    const namedBody = (await namedRes.json()) as { schedule?: { id: string } };

    if (namedBody.schedule?.id) createdIds.push(namedBody.schedule.id);

    const row = panel.getByRole("listitem").filter({ hasText: scheduleName });

    await expect(row).toBeVisible();
    await expect(row).toContainText("Every day at 03:00");
    await expect(row).toContainText("0 3 * * *");
    await expect(row).toContainText("Europe/Moscow");
    await expect(row).toContainText("Enabled");

    // Pause → PATCH {enabled:false} → badge flips; resume flips back.
    const patchPaused = page.waitForResponse(
      (response) =>
        response.url().includes("/schedules/") &&
        response.request().method() === "PATCH",
    );

    await row.getByRole("button", { name: /Pause/ }).click();
    expect((await patchPaused).status()).toBe(200);
    await expect(row).toContainText("Disabled");

    const patchResumed = page.waitForResponse(
      (response) =>
        response.url().includes("/schedules/") &&
        response.request().method() === "PATCH",
    );

    await row.getByRole("button", { name: /Resume/ }).click();
    expect((await patchResumed).status()).toBe(200);
    await expect(row).toContainText("Enabled");

    // Trigger-now: the schedule targets a task with an active run, so the
    // dispatch reports skipped_task_busy through the UI outcome surface.
    const triggerResponse = page.waitForResponse(
      (response) =>
        response.url().includes("/trigger") &&
        response.request().method() === "POST",
    );

    await row.getByRole("button", { name: /Trigger now/ }).click();

    const triggerBody = await (await triggerResponse).json();

    expect(triggerBody.outcome).toBe("skipped_task_busy");
    await expect(
      panel
        .getByRole("status")
        .getByText("Skipped: task already has an active run"),
    ).toBeVisible();

    // Edit via unified modal → save PATCH edit → reopen and Delete via ConfirmDeleteDialog
    await row.getByRole("button", { name: /Edit/ }).click();
    await expect(dialog).toBeVisible();
    const updatedName = `${scheduleName} updated`;

    await dialog
      .locator('[data-testid="automation-name-input"] input')
      .fill(updatedName);
    const editPatch = page.waitForResponse(
      (response) =>
        response.url().includes("/schedules/") &&
        response.request().method() === "PATCH",
    );

    await dialog.getByTestId("automation-submit").click();
    expect((await editPatch).status()).toBe(200);

    const editedRow = panel
      .getByRole("listitem")
      .filter({ hasText: updatedName });

    await expect(editedRow).toBeVisible();

    await editedRow.getByRole("button", { name: /Edit/ }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByTestId("automation-delete-trigger").click();
    const deleteConfirm = page.getByTestId("run-schedule-delete-confirm");

    await expect(deleteConfirm).toBeVisible();

    const deleteResponse = page.waitForResponse(
      (response) =>
        response.url().includes("/schedules/") &&
        response.request().method() === "DELETE",
    );

    await deleteConfirm.getByRole("button", { name: "Delete" }).click();
    expect((await deleteResponse).status()).toBe(200);
    await expect(
      panel.getByRole("listitem").filter({ hasText: updatedName }),
    ).toHaveCount(0);

    expect(pageErrors).toEqual([]);
  } finally {
    await withE2EDb(async (pool) => {
      if (createdIds.length > 0) {
        await pool.query(
          "DELETE FROM run_schedules WHERE id = ANY($1::text[])",
          [createdIds],
        );
      }
      await pool.query("DELETE FROM runs WHERE task_id = $1", [busyTaskId]);
      await pool.query("DELETE FROM tasks WHERE id = $1", [busyTaskId]);
    });
  }
});

test("E2E-EXAS-08 compares clock changes in the browser, REST and packaged MCP", async ({
  page,
  request,
  baseURL,
}) => {
  const fx = loadScheduleBoard();
  const slug = fx.projectSlug;
  const url = "/api/projects/" + slug + "/tokens";
  const issued = await request.post(url, {
    data: {
      kind: "user",
      name: "schedule-preview-" + randomUUID(),
      scopes: ["schedules:manage", "schedules:read"],
    },
  });

  expect(issued.status()).toBe(201);
  const { id, token } = await issued.json();
  const { client, close } = await connectCompiledMcp({
    baseUrl: new URL(baseURL!).origin,
    token,
    toolset: "project-integration",
  });

  try {
    const task = await withE2EDb(
      async (pool) =>
        (
          await pool.query<{ id: string; revision: number }>(
            "SELECT id,revision FROM tasks WHERE project_id=$1 AND id=$2 AND flow_id=$3",
            [fx.projectId, fx.taskId, fx.flowId],
          )
        ).rows[0],
    );

    if (!task) throw new Error("Seeded board task and Flow did not match");
    const timezone = "America/New_York";

    await page.goto("/projects/" + slug + "?tab=automations");
    await page.getByTestId("automations-create-cta").click();
    const dialog = page.getByRole("dialog");

    await dialog.getByTestId("cron-mode-cron").click();
    const tz = dialog.locator('[data-testid="timezone-combobox"] input');

    await tz.click();
    await tz.fill(timezone);
    await page
      .getByRole("option", { name: /America\/New_York/ })
      .first()
      .click();
    for (const [from, cron, expected] of [
      ["2026-03-08T05:00:00Z", "30 2 * * *", "2026-03-08T07:30:00.000Z"],
      ["2026-11-01T04:00:00Z", "30 1 * * *", "2026-11-01T05:30:00.000Z"],
    ]) {
      await page.clock.setFixedTime(new Date(from));
      await dialog.locator('[data-testid="cron-raw-input"] input').fill(cron);
      const preview = dialog.getByTestId("cron-preview-run");

      await expect(preview.first()).toHaveAttribute("data-instant", expected);
      const browser = await preview.evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("data-instant")),
      );
      const schedule = {
        name: "Clock change",
        cron,
        timezone,
        enabled: true,
        overlapPolicy: "skip",
        taskId: task.id,
        targetRevision: String(task.revision),
      };
      const response = await request.post(
        "/api/v1/ext/projects/" +
          slug +
          "/automations/preview?from=" +
          encodeURIComponent(from),
        { data: { schedule }, headers: { authorization: "Bearer " + token } },
      );

      expect(response.status(), await response.text()).toBe(200);
      const api = await response.json();

      expect(api.occurrences.slice(0, 3)).toEqual(browser);
      const result = await client.callTool({
        name: "schedule_preview",
        arguments: { slug, from, schedule },
      });

      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const content = result.content as { text: string }[];

      expect(JSON.parse(content[0].text)).toEqual(api);
    }
  } finally {
    await close();
    expect((await request.delete(url + "/" + id)).ok()).toBe(true);
  }
});
