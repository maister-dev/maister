// E2E-ATN-10 (ADR-169) — the read cursor and the two badges, end to end.
//
// Both cases run as a DEDICATED member, never as the shared admin: the admin
// sees every seeded project, so neither of its counters is a knowable number.
// This reader owns one project, one decision and four activity rows straddling
// a cursor.
//
// The second case is the only end-to-end proof that `decisions` and `updates`
// are separate populations rather than one number rendered twice: a mutation
// that empties one of them leaves the other exactly where it was.

import type { Browser, Page } from "@playwright/test";

import { randomUUID } from "node:crypto";

import { test, expect } from "@playwright/test";

import { withE2EDb } from "./_seed/db";
import { chooseSelectOption, expectSelectedOption } from "./_seed/select-field";
import { loadActivityFeed, type E2EUserFixture } from "./_seed/fixtures";

test("C2 can continue past the latest hundred rows and C11 applies visible log filters", async ({
  page,
}) => {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const projectSlug = `e2e-activity-paging-${projectId.slice(0, 8)}`;
  const projectKey = `ACT${projectId.slice(0, 8).toUpperCase()}`;

  await withE2EDb(async (db) => {
    await db.query(
      "INSERT INTO projects(id, slug, name, task_key, repo_path) VALUES ($1,$2,'Activity paging',$3,$2)",
      [projectId, projectSlug, projectKey],
    );
    await db.query(
      "INSERT INTO tasks(id, project_id, number, title, prompt) VALUES ($1,$2,1,'Activity fixture','Activity fixture')",
      [taskId, projectId],
    );
    await db.query(
      `INSERT INTO task_activity (id, project_id, task_id, actor_type, event_kind, created_at)
       SELECT gen_random_uuid()::text, $1, $2, 'system', 'task_created',
              now() - interval '1 minute' - n * interval '1 microsecond'
       FROM generate_series(1, 101) n`,
      [projectId, taskId],
    );
  });
  try {
    await page.goto(`/activity?project=${projectSlug}&actor=system`);
    await feed(page).getByRole("link", { name: "Next", exact: true }).click();
    await expect(page).toHaveURL(
      (url) =>
        Boolean(url.searchParams.get("cursor")) &&
        url.searchParams.get("project") === projectSlug &&
        url.searchParams.get("actor") === "system",
    );
    await expect(page.getByTestId("activity-mark-read")).toHaveCount(0);
    await feed(page).getByRole("link", { name: "First page" }).click();
    await expect(page.getByTestId("activity-mark-read")).toBeVisible();
    await page.goto(
      `/projects/${projectSlug}?tab=activity&actor_type=system&page=999`,
    );
    await expect(page.getByRole("link", { name: "Page 3", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    const activity = page.getByRole("region", { name: "Task log" });

    await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
    await chooseSelectOption(activity, /Actor$/u, { value: "user" });
    await expect(page).toHaveURL(
      (url) =>
        !url.searchParams.has("page") &&
        url.searchParams.get("actor_type") === "user",
    );
    await activity.getByRole("button", { name: "Clear filters" }).click();
    await expect(page).toHaveURL(`/projects/${projectSlug}?tab=activity`);

    await withE2EDb(async (db) => {
      await db.query(
        `INSERT INTO task_activity (id, project_id, task_id, actor_type, event_kind)
         VALUES ($1, $2, $3, 'system', 'statement_accepted')`,
        [randomUUID(), projectId, taskId],
      );
    });
    await page.goto(
      `/projects/${projectSlug}?tab=activity&actor_type=unknown&event_kind=statement_accepted&task=${projectKey}-1`,
    );
    await expectSelectedOption(activity, /Event$/u, "statement_accepted");
    await expectSelectedOption(activity, /Actor$/u, "");
    const log = page.getByRole("table").filter({
      has: page.getByRole("columnheader", { name: "Event", exact: true }),
    });

    await expect(log.getByRole("row")).toHaveCount(2);
    await expect(
      log.getByText("statement accepted", { exact: true }),
    ).toBeVisible();
    await expect(log.getByText("task created", { exact: true })).toHaveCount(0);

    const task = activity.getByRole("searchbox", { name: "Task" });

    await task.fill("2147483648");
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get("task") === "2147483648" &&
        url.searchParams.get("event_kind") === "statement_accepted" &&
        !url.searchParams.has("actor_type"),
    );
    await expect(
      feed(page).getByText("Enter a task number or task key for this project."),
    ).toBeVisible();
    await expect(task).toHaveValue("2147483648");
  } finally {
    await withE2EDb(async (db) => {
      await db.query("DELETE FROM projects WHERE id = $1", [projectId]);
    });
  }
});

// The project runs authenticated as the seeded admin, so `/login` redirects
// away for it. A member view needs its OWN context, started from empty storage.
const EMPTY_STORAGE = { cookies: [], origins: [] };

// Page content is read inside <main>: for a moment after a load the page can be
// in the document twice (web/CLAUDE.md, "A freshly loaded page can be in the
// DOM twice"). The rail's badges are the layout's and stay page-level.
function feed(page: Page) {
  return page.getByRole("main");
}

async function pageAs(browser: Browser, user: E2EUserFixture): Promise<Page> {
  const context = await browser.newContext({ storageState: EMPTY_STORAGE });
  const page = await context.newPage();

  await page.goto("/login");
  await page.locator('input[name="email"]').fill(user.email);
  await page.locator('input[name="password"]').fill(user.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"), {
    timeout: 60_000,
  });

  return page;
}

test("the rail entry lands on /activity and marks itself active", async ({
  page,
}) => {
  await page.goto("/activity");

  const railLink = page.getByTestId("rail-nav-activity");

  await expect(railLink).toHaveAttribute("href", "/activity");
  await expect(railLink).toHaveAttribute("aria-current", "page");
});

// One test, not two: the cursor write is irreversible and the seeded reader is
// shared, so a second test asserting the pre-click state would depend on
// running first. Both halves of `E2E-ATN-10` are asserted around the SAME click.
test("E2E-UIB-11 E2E-ATN-10 the divider marks the last visit, and clearing it leaves the decision badge untouched", async ({
  browser,
}) => {
  const fx = loadActivityFeed();
  const page = await pageAs(browser, fx.member);

  try {
    await page.goto("/activity");

    const rows = feed(page).getByTestId("activity-row");
    const unreadRows = feed(page).locator(
      '[data-testid="activity-row"][data-activity-unread="true"]',
    );
    const divider = feed(page).getByTestId("activity-divider");
    const decisionsBadge = page.getByTestId("inbox-nav-badge");
    const updatesBadge = page.getByTestId("activity-nav-badge");

    await expect(rows).toHaveCount(4);
    await expect(divider).toBeVisible();
    await expect(unreadRows).toHaveCount(fx.unread);
    await expect(feed(page).getByTestId("activity-caught-up")).toHaveCount(0);

    // Distinct numbers in ONE render is already half the proof: a single value
    // rendered twice could not disagree with itself. The leading digit is the
    // visible badge; what follows it is the screen-reader name.
    expect(fx.decisions).not.toBe(fx.unread);
    await expect(decisionsBadge).toHaveText(String(fx.decisions));
    await expect(updatesBadge).toHaveText(String(fx.unread));

    // ADR-169 D7: only the attention badge wears the attention tone.
    await expect(decisionsBadge).toHaveClass(/bg-amber/);
    await expect(updatesBadge).not.toHaveClass(/amber/);

    await feed(page).getByTestId("activity-mark-read").click();

    // The cursor POST moved `seen_through` past the newest rendered row, so the
    // divider has nothing left to separate and the neutral population is empty.
    await expect(feed(page).getByTestId("activity-caught-up")).toBeVisible({
      timeout: 30_000,
    });
    await expect(divider).toHaveCount(0);
    await expect(unreadRows).toHaveCount(0);
    await expect(rows).toHaveCount(4);
    await expect(updatesBadge).toHaveCount(0);

    // The amber badge is untouched: nothing about a decision queue reads a read
    // cursor. This is the end-to-end proof that the two are separate
    // populations rather than one number rendered twice.
    await expect(decisionsBadge).toHaveText(String(fx.decisions));

    // Monotonic: a reload does not resurrect the divider.
    await page.reload();
    await expect(feed(page).getByTestId("activity-divider")).toHaveCount(0);
    await expect(page.getByTestId("activity-nav-badge")).toHaveCount(0);

    // And the decision is still there to be made.
    await page.goto("/inbox");
    await expect(page.getByTestId("inbox-nav-badge")).toHaveText(
      String(fx.decisions),
    );
  } finally {
    await page.context().close();
  }
});
