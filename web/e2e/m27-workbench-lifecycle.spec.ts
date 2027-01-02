import { test, expect, type Locator, type Page } from "@playwright/test";

import { loadRunFixture } from "./_seed/run-fixtures";

function lifecycleActions(scope: Locator): Locator {
  return scope
    .getByTestId("workbench-lifecycle-actions")
    .filter({ visible: true });
}

// ADR-181 D16: a card keeps Archive/Drop and deep-links the git actions into
// the run's git panel; the run and scratch detail host the panel itself (Commit
// and the handoff branch live there now — the Export dialog is gone).
async function expectLifecycleActions(
  scope: Locator,
  surface: "card" | "detail",
): Promise<void> {
  const actions = lifecycleActions(scope);

  await expect(actions).toBeVisible();
  await expect(actions.getByRole("button", { name: "Archive" })).toBeVisible();
  await expect(actions.getByRole("button", { name: "Drop" })).toBeVisible();
  if (surface === "card") {
    await expect(actions.getByTestId("card-git-snapshotCommit")).toBeVisible();
    await expect(actions.getByTestId("card-git-exportBranch")).toBeVisible();
  } else {
    await expect(actions.getByTestId("workbench-git-open")).toBeVisible();
  }
}

async function openCleanupDialog(
  page: Page,
  scope: Locator,
  runId: string,
  action: "Archive" | "Drop",
): Promise<Locator> {
  const path = `/api/runs/${runId}/git-state`;
  const release = Promise.withResolvers<void>();
  const dialog = page.getByRole("dialog", { name: `${action} workbench` });
  const confirm = dialog.getByRole("button", { name: "Confirm" });

  // Only the first read is interrupted. Retry and removal use the real checkout.
  await page.route(`**${path}`, async (route) => {
    await release.promise;
    await route.fulfill({ status: 503, json: { code: "EXECUTOR_UNAVAILABLE" } });
  }, { times: 1 });

  try {
    await lifecycleActions(scope).getByRole("button", { name: action, exact: true }).click();
    await expect(dialog.getByText("Checking for unpublished work…")).toBeVisible();
    await expect(confirm).toBeDisabled();
  } finally {
    release.resolve();
  }

  await expect(dialog.getByTestId("lifecycle-unpushed")).toContainText("Could not verify");
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /unpublished changes/ }).check();
  await expect(confirm).toBeEnabled();
  const retried = page.waitForResponse((response) => response.url().endsWith(path));

  await dialog.getByRole("button", { name: "Check again" }).click();
  expect((await retried).status()).toBe(200);
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await expect(confirm).toBeEnabled();

  return dialog;
}

// Five surfaces plus commit, handoff and archive through the run git panel:
// the run-detail route's cold `next dev` compile alone can take most of the
// 30s default (as in run-sync.spec.ts).
test.describe.configure({ mode: "serial", timeout: 120_000 });

test("workbench lifecycle actions render across surfaces and execute handoff flow", async ({
  page,
}, testInfo) => {
  const fx = loadRunFixture("m27");

  // The project card this asserts on is the portfolio's, and the portfolio is
  // `/projects` since ADR-172 D2.
  await page.goto("/projects");
  await expect(
    page.getByRole("link", { name: "MAIster E2E M27 Lifecycle" }),
  ).toBeVisible();
  await expectLifecycleActions(
    page
      .locator("article li")
      .filter({ has: page.locator(`a[href="/runs/${fx.flowRunId}"]`) }),
    "card",
  );

  await page.goto(`/projects/${fx.projectSlug}`);
  await expect(
    page.getByRole("heading", { name: /M27 Lifecycle/i }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Runs and working copies" }).click();
  const workspaces = page
    .getByTestId("project-workspaces")
    .filter({ visible: true });

  await workspaces.getByRole("link", { name: /E2E M27 lifecycle/i }).click();
  await expectLifecycleActions(workspaces, "card");

  await page.goto(`/scratch-runs/${fx.scratchRunId}`);
  await expect(page).toHaveURL(new RegExp(`/scratch-runs/${fx.scratchRunId}$`));
  await page.getByRole("button", { name: "Open inspector" }).click();
  await expectLifecycleActions(
    page.getByTestId("scratch-inspector-actions"),
    "detail",
  );

  await page.goto(`/runs/${fx.flowRunId}`);
  await expectLifecycleActions(page.getByTestId("run-shell-main"), "detail");
  await testInfo.attach("m27-run-detail-desktop", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await expectLifecycleActions(page.getByTestId("run-shell-main"), "detail");
  await testInfo.attach("m27-run-detail-mobile", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await page.setViewportSize({ width: 1280, height: 900 });

  // Commit and the handoff branch go through the run's git panel.
  await lifecycleActions(page.getByTestId("run-shell-main"))
    .getByTestId("workbench-git-open")
    .click();
  await expect(page.getByTestId("git-panel")).toBeVisible();
  await page.getByTestId("git-panel-action-snapshotCommit").click();
  await page
    .getByTestId("git-panel-commit-message")
    .fill("snapshot before handoff");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/runs/${fx.flowRunId}/snapshot-commit`) &&
        response.status() === 200,
    ),
    page.getByTestId("git-panel-commit-submit").click(),
  ]);

  await page.getByTestId("git-panel-handoff-open").click();

  const handoff = page.getByTestId("git-panel-handoff");

  await expect(handoff).toBeVisible();
  await expect(handoff.locator("select")).toHaveValue("origin");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/runs/${fx.flowRunId}/handoff-branch`) &&
        response.status() === 200,
    ),
    handoff.getByRole("button", { name: "Create branch" }).click(),
  ]);
  await expect(handoff).toContainText("git -C");

  const main = page.getByTestId("run-shell-main");

  await lifecycleActions(main).getByTestId("workbench-git-open").click();
  await expect(page.getByTestId("git-panel")).toHaveCount(0);
  const archiveDialog = await openCleanupDialog(page, main, fx.flowRunId, "Archive");

  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/runs/${fx.flowRunId}/archive`) &&
        response.status() === 200,
    ),
    archiveDialog.getByRole("button", { name: "Confirm" }).click(),
  ]);

  await page.goto(`/scratch-runs/${fx.scratchRunId}`);
  await page.getByRole("button", { name: "Open inspector" }).click();
  const scratchActions = page.getByTestId("scratch-inspector-actions");

  await expectLifecycleActions(scratchActions, "detail");
  const dialog = await openCleanupDialog(page, scratchActions, fx.scratchRunId, "Drop");
  const dropResponsePromise = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/runs/${fx.scratchRunId}/drop`) &&
      response.status() === 200,
  );

  await dialog.getByRole("button", { name: "Confirm" }).click();

  const dropResponse = await dropResponsePromise;
  const dropBody = (await dropResponse.json()) as {
    workspaceRemoved: boolean;
    runStatus: string;
  };

  expect(dropBody).toMatchObject({
    workspaceRemoved: true,
    runStatus: "Abandoned",
  });
});
