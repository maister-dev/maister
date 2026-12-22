import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { chooseSelectOption } from "./_seed/select-field";
import { withE2EDb } from "./_seed/db";

test("admin scheduler exposes clock with editable singletons before unified table and diagnostics", async ({
  page,
}) => {
  // Ensure system_sweep.default exists so its Clock Card Edit action is exercised.
  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO scheduler_jobs(id,job_kind,target,cadence_interval_seconds,next_run_at)
       VALUES ('system_sweep.default','system_sweep','{}'::jsonb,60,now())
       ON CONFLICT (id) DO NOTHING`,
    );
  });

  await page.goto("/admin/scheduler");

  await expect(
    page.getByRole("heading", { name: "Scheduler", level: 1 }),
  ).toBeVisible();

  const clock = page.getByRole("heading", { name: "Scheduler clock" });
  const unified = page.getByRole("heading", {
    name: "Schedules & engine jobs",
  });
  const brain = page.getByRole("heading", { name: "Brain index queue" });

  await expect(clock).toBeVisible();
  await expect(unified).toBeVisible();
  await expect(brain).toBeVisible();

  await expect(
    page.getByRole("cell", { name: "system_sweep.default", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("cell", {
      name: "domain_event_dispatch.default",
      exact: true,
    }),
  ).toBeVisible();
  // Seeded singleton lives in Clock Card only — NOT duplicated in unified table
  await expect(
    page.getByTestId("unified-job-row-system_sweep.default"),
  ).toHaveCount(0);
  const editSingletonBtn = page.getByRole("button", {
    name: "Edit · system_sweep.default",
  });

  await expect(editSingletonBtn).toBeVisible();

  // Exercise interval-only Clock Card singleton edit modal & always restore cadence
  await editSingletonBtn.click();
  const singletonDialog = page.getByRole("dialog");

  await expect(singletonDialog).toBeVisible();
  await expect(singletonDialog.getByTestId("cron-builder-full")).toHaveCount(0);
  await expect(
    singletonDialog.getByRole("button", { name: "Delete" }),
  ).toHaveCount(0);
  const cadenceInput = singletonDialog.getByRole("spinbutton", {
    name: "Cadence",
  });
  const originalCadence = (await cadenceInput.inputValue()) || "60";

  try {
    await cadenceInput.fill("75");
    await singletonDialog.getByRole("button", { name: "Save" }).click();
    await expect(singletonDialog).toBeHidden();
    await expect(
      page.locator("tr", { hasText: "system_sweep.default" }),
    ).toContainText("75s");
  } finally {
    await withE2EDb(async (pool) => {
      await pool.query(
        "UPDATE scheduler_jobs SET cadence_interval_seconds = $1 WHERE id = 'system_sweep.default'",
        [Number(originalCadence)],
      );
    });
  }

  const clockBox = await clock.boundingBox();
  const unifiedBox = await unified.boundingBox();
  const brainBox = await brain.boundingBox();

  expect(clockBox?.y).toBeLessThan(unifiedBox?.y ?? Number.POSITIVE_INFINITY);
  expect(unifiedBox?.y).toBeLessThan(brainBox?.y ?? Number.POSITIVE_INFINITY);
});

test("C17 pages the filtered engine jobs and clears to the first page", async ({
  page,
}) => {
  const prefix = `e2e-c17-${randomUUID()}`;

  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO scheduler_jobs(id,job_kind,cadence_interval_seconds,next_run_at,disabled_at)
       SELECT $1 || '-' || lpad(n::text,3,'0'),'system_sweep',60,
              '2099-01-01'::timestamptz,'2099-01-01'::timestamptz
       FROM generate_series(1,51) n`,
      [prefix],
    );
  });
  try {
    await page.goto("/admin/scheduler?jobKind=system_sweep&state=disabled");
    const filters = page.getByRole("region", {
      name: "Schedules & engine jobs",
    });
    const next = page.getByRole("link", { name: "Page 2", exact: true });

    await next.click();
    await expect(
      page.locator(`[data-testid^="unified-job-row-${prefix}-"]`).first(),
    ).toBeVisible();
    await expect(next).toHaveAttribute("aria-current", "page");
    await chooseSelectOption(
      filters,
      { testId: "scheduler-filter-state" },
      { value: "active" },
    );
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get("jobKind") === "system_sweep" &&
        url.searchParams.get("state") === "active" &&
        !url.searchParams.has("page"),
    );
    await filters.getByRole("button", { name: "Clear filters" }).click();
    await expect(page).toHaveURL("/admin/scheduler");
    await expect(
      filters.getByRole("button", { name: "Clear filters" }),
    ).toHaveCount(0);
  } finally {
    await withE2EDb(async (pool) => {
      await pool.query("DELETE FROM scheduler_jobs WHERE id LIKE $1", [
        `${prefix}%`,
      ]);
    });
  }
});

test("ADR-241 creates a cron+tz engine job and manages a project task schedule directly from /admin/scheduler", async ({
  page,
}) => {
  const short = randomUUID().replace(/-/g, "").slice(0, 8);
  const jobId = `e2e-cron-job-${short}`;
  const scheduleName = `E2E Admin Schedule ${short}`;
  const seededProjectId = randomUUID();
  const seededProjectSlug = `e2e-sched-${short}`;
  const seededProjectName = `E2E Sched ${short}`;
  const seededTaskKey = `S${short.slice(0, 5).toUpperCase()}`;
  const seededTaskId = randomUUID();

  // Seed an isolated project + active task owned by this test so parallel E2E
  // workers cannot mutate, archive, or complete our target task.
  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO projects (id, slug, name, repo_path, maister_yaml_path, task_key)
       VALUES ($1, $2, $3, $4, '/tmp/maister.yaml', $5)`,
      [
        seededProjectId,
        seededProjectSlug,
        seededProjectName,
        `/tmp/${seededProjectSlug}`,
        seededTaskKey,
      ],
    );
    await pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, status)
       VALUES ($1, $2, 1, 'E2E Scheduled Task', 'Run check', 'Backlog')`,
      [seededTaskId, seededProjectId],
    );
  });

  try {
    await page.goto("/admin/scheduler");
    const main = page.locator("main");

    await expect(main).toBeVisible();

    // 1. Create a cron + timezone engine job (verifying TimezoneCombobox is visible)
    await main.getByTestId("admin-new-job-button").click();
    const jobDialog = page.getByRole("dialog");

    await expect(jobDialog).toBeVisible();
    await expect(jobDialog.getByTestId("cron-builder-full")).toBeVisible();
    await expect(
      jobDialog.getByRole("combobox", { name: "Timezone" }),
    ).toBeVisible();
    await jobDialog
      .getByRole("textbox", { name: "ID", exact: true })
      .fill(jobId);
    await jobDialog.getByRole("button", { name: "Save" }).click();

    await expect(jobDialog).toBeHidden();
    await expect(main.getByTestId(`unified-job-row-${jobId}`)).toBeVisible();
    await expect(main.getByTestId(`unified-job-row-${jobId}`)).toContainText(
      "0 9 * * 1-5",
    );

    // 2. Create a project task schedule directly from /admin/scheduler
    await main.getByTestId("admin-new-schedule-button").click();
    const schedDialog = page.getByRole("dialog");

    await expect(schedDialog).toBeVisible();
    await chooseSelectOption(
      schedDialog,
      { testId: "admin-schedule-project-select" },
      { value: seededProjectId },
    );
    await expect(
      schedDialog.getByRole("button", { name: /Task$/u }),
    ).toBeVisible();
    await chooseSelectOption(schedDialog, /\bTask$/u, {
      value: seededTaskId,
    });
    await schedDialog
      .locator('[data-testid="automation-name-input"] input')
      .fill(scheduleName);
    await schedDialog.getByTestId("automation-submit").click();

    const unifiedSection = main.getByTestId("scheduler-unified-section");

    await expect(schedDialog).toBeHidden();
    await expect(unifiedSection.getByText(scheduleName)).toBeVisible();

    // 3. Filter by Kind=system_sweep then switch Type -> run_schedule (verifying stale jobKind clears instead of wiping rows)
    const filters = main.getByRole("region", {
      name: "Schedules & engine jobs",
    });

    await chooseSelectOption(
      filters,
      { testId: "scheduler-filter-kind" },
      { value: "system_sweep" },
    );
    await expect(page).toHaveURL(
      (url) => url.searchParams.get("jobKind") === "system_sweep",
    );
    await chooseSelectOption(
      filters,
      { testId: "scheduler-filter-type" },
      { value: "run_schedule" },
    );
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get("type") === "run_schedule" &&
        !url.searchParams.has("jobKind"),
    );
    await expect(unifiedSection.getByText(scheduleName)).toBeVisible();

    // 4. Filter unified table by project, then edit + rename + delete the schedule
    await chooseSelectOption(
      filters,
      { testId: "scheduler-filter-project" },
      { value: seededProjectId },
    );
    await expect(page).toHaveURL(
      (url) => url.searchParams.get("projectId") === seededProjectId,
    );
    await expect(unifiedSection.getByText(scheduleName)).toBeVisible();
    await expect(main.getByTestId(`unified-job-row-${jobId}`)).toHaveCount(0);

    const renamedSchedule = `${scheduleName} Updated`;

    await main.getByRole("button", { name: `Edit · ${scheduleName}` }).click();
    const editDialog = page.getByRole("dialog", {
      name: "Edit recurring schedule",
      exact: true,
    });

    await expect(editDialog).toBeVisible();
    await editDialog
      .locator('[data-testid="automation-name-input"] input')
      .fill(renamedSchedule);
    await editDialog.getByTestId("automation-submit").click();
    await expect(editDialog).toBeHidden();
    await expect(unifiedSection.getByText(renamedSchedule)).toBeVisible();

    await main
      .getByRole("button", { name: `Edit · ${renamedSchedule}` })
      .click();
    await expect(editDialog).toBeVisible();
    await editDialog.getByRole("button", { name: "Delete" }).click();
    const confirm = page.getByTestId("run-schedule-delete-confirm");

    await confirm.getByRole("button", { name: "Delete" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(unifiedSection.getByText(renamedSchedule)).toHaveCount(0);
  } finally {
    await withE2EDb(async (pool) => {
      await pool.query("DELETE FROM scheduler_jobs WHERE id = $1", [jobId]);
      await pool.query("DELETE FROM projects WHERE id = $1", [seededProjectId]);
    });
  }
});
