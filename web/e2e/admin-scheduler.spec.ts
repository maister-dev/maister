import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { chooseSelectOption } from "./_seed/select-field";
import { withE2EDb } from "./_seed/db";

test("admin scheduler exposes its recovery clock before scheduler queues", async ({
  page,
}) => {
  await page.goto("/admin/scheduler");

  await expect(
    page.getByRole("heading", { name: "Scheduler", level: 1 }),
  ).toBeVisible();

  const clock = page.getByRole("heading", { name: "Scheduler clock" });
  const brain = page.getByRole("heading", { name: "Brain index queue" });

  await expect(clock).toBeVisible();
  await expect(
    page.getByRole("cell", { name: "system_sweep.default", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("cell", {
      name: "domain_event_dispatch.default",
      exact: true,
    }),
  ).toBeVisible();
  await expect(brain).toBeVisible();

  const clockBox = await clock.boundingBox();
  const brainBox = await brain.boundingBox();

  expect(clockBox?.y).toBeLessThan(brainBox?.y ?? Number.POSITIVE_INFINITY);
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
    const filters = page.getByRole("region", { name: "Engine jobs" });
    const next = page.getByTestId("pagination-page-2");

    await next.click();
    await expect(
      page.getByRole("cell", { name: `${prefix}-051`, exact: true }),
    ).toBeVisible();
    await expect(next).toHaveAttribute("aria-current", "page");
    await chooseSelectOption(filters, /All states$/u, { value: "active" });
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
