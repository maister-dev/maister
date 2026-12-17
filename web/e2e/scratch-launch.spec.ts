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
    await expect(form.getByRole("alert")).toContainText(
      "The selected machine is no longer eligible for this project. Selection was reset to the project default.",
    );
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

test("E2E-SID-17 verifies real-server requestId dedup, ready-host pinned and Auto launch payloads, and machine selector focus", async ({
  baseURL,
  page,
  request,
}) => {
  const fx = loadFixtures().byKey.scratch;
  const origin = new URL(baseURL!).origin;
  const requestId = randomUUID();
  const launchData = {
    projectId: fx.projectId,
    runnerId: fx.runnerId,
    requestId,
    baseBranch: "main",
    prompt: "Verify real-server requestId deduplication on scratch launch.",
  };
  const extractRunId = (body: string): string | undefined =>
    body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5)) as { type?: string; result?: { runId?: string } })
      .find((frame) => frame.type === "scratch.launch_result")?.result?.runId;

  let createdRunId: string | undefined;

  try {
    // 1. Real-server requestId dedup & payload-mismatch conflict
    const first = await request.post("/api/scratch-runs", {
      headers: { origin },
      data: launchData,
    });

    expect(first.status(), await first.text()).toBe(200);
    createdRunId = extractRunId(await first.text());
    expect(createdRunId).toBeTruthy();

    const replay = await request.post("/api/scratch-runs", {
      headers: { origin },
      data: launchData,
    });

    expect(replay.status()).toBe(200);
    expect(extractRunId(await replay.text())).toBe(createdRunId);
    expect(
      await countRows("scratch_runs", "launch_request_id = $1", [requestId]),
    ).toBe(1);

    const conflict = await request.post("/api/scratch-runs", {
      headers: { origin },
      data: { ...launchData, prompt: "Changed prompt under same requestId." },
    });

    expect(conflict.status()).toBe(409);
    expect(await conflict.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "request_id_conflict" },
    });

    // 2. Ready-host pinned & Auto launch payload checks + selector focus
    const readyHostId = randomUUID();

    await page.route("**/api/scratch-runs/launch-options*", async (route) => {
      const url = new URL(route.request().url());
      const cleanUrl = new URL(url.toString());

      cleanUrl.searchParams.delete("placementKind");
      cleanUrl.searchParams.delete("executionHostId");
      const upstream = await route.fetch({ url: cleanUrl.toString() });
      const json = (await upstream.json()) as Record<string, unknown>;
      const placementKind = url.searchParams.get("placementKind");
      const existingPlacement =
        (json.placement as Record<string, unknown> | undefined) ?? {};

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...json,
          placement: {
            ...existingPlacement,
            autoPlacementEnabled: false,
            defaultExecutionHostId: null,
            inherited: !placementKind,
            policy:
              placementKind === "pinned"
                ? { kind: "pinned", executionHostId: readyHostId }
                : placementKind === "anyEligible"
                  ? { kind: "anyEligible" }
                  : null,
            choices: [
              {
                id: readyHostId,
                displayName: "Ready E2E Host",
                kind: "outbound",
                ready: true,
              },
            ],
          },
        }),
      });
    });

    const submittedPayloads: Array<Record<string, unknown>> = [];

    await page.route("**/api/scratch-runs", async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();

        return;
      }
      submittedPayloads.push(
        route.request().postDataJSON() as Record<string, unknown>,
      );
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          code: "PRECONDITION",
          message: "intercepted payload check",
        }),
      });
    });

    await page.goto(`/scratch-runs/new?projectId=${fx.projectId}`);
    const form = page.locator("main:visible");

    await expect(form.getByTestId("scratch-machine-selector")).toBeVisible();
    const selector = form.locator('button[aria-label="Machine"]');
    const prompt = form.getByLabel("What do you want to do?");
    const launch = form.getByRole("button", { name: "Launch scratch run" });

    await selector.focus();
    await expect(selector).toBeFocused();
    await prompt.fill("Verify pinned and Auto placement payloads.");

    await chooseSelectOption(form, selector, { value: `pinned:${readyHostId}` });
    await expect(selector).toContainText("Ready E2E Host");
    await expect(launch).toBeEnabled();
    await launch.click();
    await expect.poll(() => submittedPayloads.length).toBe(1);
    expect(submittedPayloads[0]).toMatchObject({
      projectId: fx.projectId,
      placement: { kind: "pinned", executionHostId: readyHostId },
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    });
    expect(submittedPayloads[0]).not.toHaveProperty("launchKey");

    await chooseSelectOption(form, selector, { value: "anyEligible" });
    await expect(launch).toBeEnabled();
    await launch.click();
    await expect.poll(() => submittedPayloads.length).toBe(2);
    expect(submittedPayloads[1]).toMatchObject({
      projectId: fx.projectId,
      placement: { kind: "anyEligible" },
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    });
    expect(submittedPayloads[1]?.requestId).not.toBe(
      submittedPayloads[0]?.requestId,
    );
  } finally {
    if (createdRunId) {
      await withE2EDb((pool) =>
        pool.query("DELETE FROM runs WHERE id = $1", [createdRunId]),
      );
    }
  }
});
