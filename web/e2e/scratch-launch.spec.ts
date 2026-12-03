import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";

import { test, expect } from "@playwright/test";

import { chooseSelectOption, expectSelectedOption } from "./_seed/select-field";
import { countRows } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";

const execFileAsync = promisify(execFile);

// The launch precondition that refuses BEFORE any worktree or row exists: the
// requested branch already exists in the project repo (`branchExists` →
// PRECONDITION, checked right after the capacity guard). The capacity guard
// itself cannot be used here — the e2e lane raises MAISTER_MAX_CONCURRENT_RUNS
// to 64 so admitted launches actually run, and saturating it from this spec
// would queue every concurrent worker's launch as Pending.
test("E2E-UIB-17 scratch launch controls render, while a launch precondition (existing branch) refuses without durable side effects", async ({
  page,
}, testInfo) => {
  const fixtures = loadFixtures().byKey;
  const fx = fixtures.scratch;
  const branchName = `${fx.projectSlug}/scratch/existing-branch-${Date.now()}`;
  const uploadPath = testInfo.outputPath("scratch-upload.txt");

  writeFileSync(uploadPath, "hello from playwright");
  await execFileAsync("git", ["-C", fx.repoPath, "branch", branchName]);

  try {
    const viewport = page.viewportSize();

    await page.setViewportSize({ width: 780, height: 360 });
    await page.goto("/");
    await page
      .getByRole("button", {
        name: "Start scratch workspace in E2E Acceptance Board",
      })
      .click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(
      page.getByRole("heading", {
        name: "Start scratch workspace in E2E Acceptance Board",
      }),
    ).toBeVisible();

    const launcher = page.getByRole("dialog", {
      name: "Start scratch workspace in E2E Acceptance Board",
    });

    await launcher
      .getByLabel("What do you want to do?")
      .fill("Verify the action fits a short viewport.");
    const action = launcher.getByRole("button", { name: "Launch scratch run" });

    await action.scrollIntoViewIfNeeded();
    await expect(action).toBeInViewport({ ratio: 1 });
    await action.click({ trial: true });
    if (viewport) await page.setViewportSize(viewport);
    await page.goto(`/scratch-runs/new?projectId=${fx.projectId}`);

    await expect(
      page.getByRole("heading", { name: "Start a scratch run." }),
    ).toBeVisible();

    // Scope to the composer: the left rail's per-project "Start scratch
    // workspace in …" buttons substring-match getByLabel("Project"). The first
    // assertion also rides out the async "Loading launch options…" phase.
    const form = page.locator("main");

    await expectSelectedOption(
      form,
      form.locator('button[aria-label="Project"]'),
      fx.projectId,
    );
    await expectSelectedOption(form, "Base branch", "main");
    await expect(form.getByLabel("Branch name")).toHaveValue("");
    await expect(form.getByLabel("Branch name")).toBeDisabled();

    await expectSelectedOption(form, "Runner", fx.runnerId);

    await chooseSelectOption(form, /Work mode/u, { value: "plan_first" });
    await chooseSelectOption(form, /Reasoning effort/u, { value: "extra" });

    await form.getByLabel("Workspace name").fill("Existing branch");
    await form.getByRole("button", { name: "Project team" }).click();
    await form.getByLabel("Branch name").fill(branchName);
    await form
      .getByLabel("What do you want to do?")
      .fill(
        "Try a deterministic scratch launch onto a branch that already exists.",
      );

    await form.getByLabel("Files").setInputFiles(uploadPath);

    const beforeRuns = await countRows("runs", "project_id = $1", [
      fx.projectId,
    ]);
    const beforeScratchRuns = await countRows(
      "scratch_runs",
      "project_id = $1",
      [fx.projectId],
    );
    const beforeWorkspaces = await countRows("workspaces", "project_id = $1", [
      fx.projectId,
    ]);
    const launchResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/scratch-runs") &&
        response.request().method() === "POST",
    );

    await page.getByRole("button", { name: "Launch scratch run" }).click();

    const refusal = await launchResponse;

    expect(refusal.status()).toBe(409);
    expect(await refusal.json()).toMatchObject({ code: "PRECONDITION" });
    await expect(
      form.getByText("Precondition failed", { exact: true }),
    ).toBeVisible();

    const afterRuns = await countRows("runs", "project_id = $1", [
      fx.projectId,
    ]);
    const afterScratchRuns = await countRows(
      "scratch_runs",
      "project_id = $1",
      [fx.projectId],
    );
    const afterWorkspaces = await countRows("workspaces", "project_id = $1", [
      fx.projectId,
    ]);

    expect(afterRuns).toBe(beforeRuns);
    expect(afterScratchRuns).toBe(beforeScratchRuns);
    expect(afterWorkspaces).toBe(beforeWorkspaces);
  } finally {
    await execFileAsync("git", ["-C", fx.repoPath, "branch", "-D", branchName]);
  }
});

// WI-5: the global Cmd/Ctrl+K shortcut opens the primary launch dialog.
test("Cmd/Ctrl+K opens the primary launch dialog", async ({ page }) => {
  const mod = process.platform === "darwin" ? "Meta" : "Control";

  await page.goto("/");

  // Open + close via the button first: a successful click proves the primary
  // launcher is hydrated, so its global keydown listener is attached before we
  // exercise the shortcut (otherwise the key press can race hydration).
  const launchButton = page.getByRole("button", { name: "Launch run" });

  await launchButton.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.keyboard.press(`${mod}+KeyK`);
  await expect(page.getByRole("dialog")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
