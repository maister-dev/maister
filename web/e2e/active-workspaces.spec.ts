import { expect, type Page, type Locator } from "@playwright/test";

import { test } from "./_seed/active-workspaces";
import { singleValue } from "./_seed/db";

function scratchRow(page: Page, name: string): Locator {
  return page.getByTestId("active-workspace-row").filter({ hasText: name });
}

test("a running rail row renders the colour-coded state dot", async ({
  page,
  scratch,
}) => {
  await page.goto("/");

  const row = scratchRow(page, scratch.name);

  await expect(row).toBeVisible();
  await expect(row.locator('[data-status-tone="running"]')).toBeVisible();
});

test("hovering a live row reveals the ⋯ overflow and hides the timestamp", async ({
  page,
  scratch,
}) => {
  await page.goto("/");

  const row = scratchRow(page, scratch.name);

  await expect(row).toBeVisible();
  // Idle: timestamp shown, action cluster collapsed.
  await expect(row.getByTestId("row-time")).toBeVisible();

  await row.hover();

  // Hover: the ⋯ overflow surfaces and the time hides. NOTHING is inline any
  // more — `eb3712ae` dropped the inline Stop the same way the rename pencil
  // went before it ("Stop now lives in the ⋯ action-sheet", which also gave
  // agent runs a working Stop they never had inline). The rail variant renders
  // the trigger and nothing else; the next test opens the sheet and drives
  // Stop from there.
  await expect(row.getByTestId("rail-menu-trigger")).toBeVisible();
  await expect(row.getByTestId("rail-stop")).toHaveCount(0);
  await expect(row.getByTestId("rename-pencil")).toHaveCount(0);
  await expect(row.getByTestId("row-time")).toBeHidden();
});

test("the ⋯ overflow opens the live action-sheet", async ({
  page,
  scratch,
}) => {
  await page.goto("/");

  const row = scratchRow(page, scratch.name);

  await expect(row).toBeVisible();
  await row.hover();
  await row.getByTestId("rail-menu-trigger").click();

  // The action-sheet is a modal overlay; resolve its items at page level.
  await expect(page.getByTestId("rail-action-sheet")).toBeVisible();
  await expect(page.getByTestId("menu-open")).toBeVisible();
  await expect(page.getByTestId("menu-rename")).toBeVisible();
  await expect(page.getByTestId("menu-stopArchive")).toBeVisible();
  await expect(page.getByTestId("menu-stopDrop")).toBeVisible();
});

test("a row keeps a stable height between rest and hover (no jump)", async ({
  page,
  scratch,
}) => {
  await page.goto("/");

  const row = scratchRow(page, scratch.name);

  await expect(row).toBeVisible();

  const rest = await row.boundingBox();

  await row.hover();
  await expect(row.getByTestId("rail-menu-trigger")).toBeVisible();

  const hovered = await row.boundingBox();

  expect(rest).not.toBeNull();
  expect(hovered).not.toBeNull();
  expect(Math.round(hovered!.height)).toBe(Math.round(rest!.height));
});

test("the run name link stays reachable while the row is hovered", async ({
  page,
  scratch,
}) => {
  await page.goto("/");

  const row = scratchRow(page, scratch.name);

  await expect(row).toBeVisible();

  const nameLink = row.getByRole("link", { name: scratch.name });

  await expect(nameLink).toBeVisible();

  await row.hover();

  // The reserved right slot never covers the name link.
  await expect(nameLink).toBeVisible();
  await expect(nameLink).toHaveAttribute("href", /\/(runs|scratch-runs)\//);
});

test("the KEY-N issue chip navigates to the task detail", async ({
  page,
  ticket,
}) => {
  await page.goto("/");

  const flowRow = page
    .getByTestId("active-workspace-row")
    .filter({ hasText: `${ticket.taskKey}-1` });

  await expect(flowRow).toBeVisible();
  await flowRow.getByTestId("issue-chip").click();

  // The chip is a link to the task-detail route, so the destination URL is the
  // navigation contract under test. (The detail page's run/diff panels need a
  // real worktree, which this synthetic rail-only seed deliberately omits.)
  await expect(page).toHaveURL(new RegExp(`/projects/${ticket.slug}/tasks/1$`));
});

test("renaming a scratch run through the ⋯ modal round-trips and persists", async ({
  page,
  scratch,
}) => {
  await page.goto("/");

  const row = scratchRow(page, scratch.name);

  await expect(row).toBeVisible();
  await row.hover();
  await row.getByTestId("rail-menu-trigger").click();
  await page.getByTestId("menu-rename").click();

  // The rename modal is a page-level overlay; the name is now an input VALUE.
  const input = page.getByTestId("rename-input");

  await expect(input).toBeVisible();
  await input.fill(scratch.renamed);

  const patch = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/scratch-runs/${scratch.runId}`) &&
      res.request().method() === "PATCH",
  );

  await page.getByTestId("rename-save").click();
  expect((await patch).status()).toBe(200);

  // Persisted in the DB…
  const stored = await singleValue<string>(
    "SELECT name AS value FROM scratch_runs WHERE run_id = $1",
    [scratch.runId],
  );

  expect(stored).toBe(scratch.renamed);

  // …and reflected in the rail after the row refreshes.
  await expect(
    page
      .getByTestId("active-workspace-row")
      .filter({ hasText: scratch.renamed }),
  ).toBeVisible();
});
