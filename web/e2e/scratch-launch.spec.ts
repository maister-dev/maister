import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";

import { test, expect } from "@playwright/test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { chooseSelectOption, expectSelectedOption } from "./_seed/select-field";
import { countRows, withE2EDb } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";

import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";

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
    const submitRefusedLaunch = async () => {
      const launchResponse = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/scratch-runs") &&
          response.request().method() === "POST",
      );

      await form.getByRole("button", { name: "Launch scratch run" }).click();
      const refusal = await launchResponse;

      expect(refusal.status()).toBe(409);
      expect(await refusal.json()).toMatchObject({ code: "PRECONDITION" });
      await expect(
        form.getByText("Precondition failed", { exact: true }),
      ).toBeVisible();

      return refusal.request();
    };

    const payload = (await submitRefusedLaunch()).postDataJSON();

    expect(payload).toMatchObject({
      projectId: fx.projectId,
      runnerId: fx.runnerId,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    });
    expect(payload).not.toHaveProperty("launchKey");
    expect(payload).not.toHaveProperty("placement");
    expect((await submitRefusedLaunch()).postDataJSON()).toEqual(payload);

    // Chromium omits file-backed request bytes from its network events.
    await form.getByLabel("Files").setInputFiles(uploadPath);
    await expect(
      form.getByText("scratch-upload.txt", { exact: true }),
    ).toBeVisible();
    const upload = await submitRefusedLaunch();

    expect(upload.headers()["content-type"]).toMatch(/^multipart\/form-data;/);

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

test("E2E-SID-12 Scratch keeps the draft but blocks submission for an offline or revoked machine", async ({
  page,
}) => {
  const fixtures = loadFixtures();
  const projectId = fixtures.byKey.scratch.projectId;
  const hostId = randomUUID();
  const adminId = fixtures.users.admin.id;
  const machine = `Offline scratch ${hostId}`;

  // An authorized but disconnected supervisor has no live branch or runner evidence.
  await withE2EDb((pool) =>
    drizzle(pool).transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(sql`
      INSERT INTO execution_hosts (id,host_key,display_name,kind,transport)
      VALUES (${hostId},${`eh_${hostId.replaceAll("-", "")}`},${machine},'outbound','{"kind":"outbound"}')
    `);
      await tx.execute(sql`
      INSERT INTO execution_host_enrollments (host_id,instance_id,store_id)
      VALUES (${hostId},${randomUUID()},${randomUUID()})
    `);
      await tx.execute(sql`
      INSERT INTO execution_host_project_grants
        (host_id,project_id,revision,approved_by_user_id,repository_id,source_revision,binding_digest)
      SELECT ${hostId},id,1,${adminId},id,execution_host_source_revision::text,repeat('a',64)
      FROM projects WHERE id = ${projectId}
    `);
    }),
  );

  try {
    await page.goto(`/scratch-runs/new?projectId=${projectId}`);
    const form = page.locator("main:visible");
    const selector = form.locator('button[aria-label="Machine"]');
    const prompt = form.getByLabel("What do you want to do?");
    const launch = form.getByRole("button", { name: "Launch scratch run" });

    await prompt.fill("Keep this draft when the machine changes.");
    await expect(launch).toBeEnabled();
    await chooseSelectOption(form, selector, { value: "anyEligible" });
    await expect(
      form.getByText(/The default runner is unavailable/),
    ).toBeVisible();
    await expect(launch).toBeDisabled();

    const pin = page.waitForResponse((response) => {
      const url = new URL(response.url());

      return (
        url.pathname === "/api/scratch-runs/launch-options" &&
        url.searchParams.get("placementKind") === "pinned" &&
        url.searchParams.get("executionHostId") === hostId
      );
    });

    await chooseSelectOption(form, selector, { value: `pinned:${hostId}` });
    expect((await pin).status()).toBe(200);
    await expect(selector).toContainText(machine);
    await expect(launch).toBeDisabled();
    await withE2EDb((pool) =>
      drizzle(pool).transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.execute(
          sql`UPDATE execution_host_project_grants SET revoked_at = now() WHERE host_id = ${hostId}`,
        );
      }),
    );
    await form.getByRole("button", { name: "Refresh launch options" }).click();
    await expect(form.getByText(/Couldn’t load launch options/)).toBeVisible();
    await expect(launch).toBeDisabled();
    await chooseSelectOption(form, selector, { value: "inherit" });
    await expect(launch).toBeEnabled();
    await expect(prompt).toHaveText(
      "Keep this draft when the machine changes.",
    );
  } finally {
    await withE2EDb((pool) =>
      drizzle(pool).transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx.execute(
          sql`DELETE FROM execution_host_project_grants WHERE host_id = ${hostId}`,
        );
        await tx.execute(
          sql`DELETE FROM execution_host_enrollments WHERE host_id = ${hostId}`,
        );
        await tx.execute(sql`DELETE FROM execution_hosts WHERE id = ${hostId}`);
      }),
    );
  }
});
