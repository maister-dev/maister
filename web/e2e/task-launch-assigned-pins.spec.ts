import type { Locator } from "@playwright/test";

import { expect, test } from "@playwright/test";

import { withE2EDb } from "./_seed/db";
import {
  seedManualTaskLaunchFixture,
  type ManualTaskLaunchFixture,
} from "./_seed/manual-task-launch";
import { PLATFORM_DEFAULT_RUNNER_ID } from "./_seed/run-session";
import { chooseSelectOption } from "./_seed/select-field";
import {
  cleanupManualTaskLaunchFixture,
  createTaskLaunchGatingHelpers,
} from "./_helpers/task-launch-gating-helpers";

import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { git } from "@/test-support/git-fixture";
import { submitInstalledRun } from "@/test-support/submit-installed-run";

let fixture: ManualTaskLaunchFixture;
const {
  awaitHeld,
  cancelObserved,
  createTask,
  helperRegion,
  holdLaunch,
  openHelper,
  openLaunch,
  pendingAssignedHelper,
  pendingFlowTaskHelper,
  replaceHeldHelper,
  seedAssignedTask,
  seedPendingSupervisor,
  seedProjectDeveloper,
  submitHelper,
} = createTaskLaunchGatingHelpers(() => fixture);

test.describe("Manual task admission: assigned pins, holds, and helper isolation", () => {
  test.describe.configure({ mode: "default", timeout: 120_000 });
  test.beforeEach(async () => {
    fixture = await seedManualTaskLaunchFixture();
  });
  test.afterEach(async ({ request, baseURL }) => {
    await cleanupManualTaskLaunchFixture(fixture, request, baseURL!);
  });

  for (const flow of [false, true]) {
    test(`uses the pinned agent definition in both editors for a ${flow ? "Flow" : "standalone"} pin`, async ({ page, baseURL }) => {
      const { devAgentId } = await seedProjectDeveloper(flow ? fixture.flowRef : null);
      const route = `/projects/${fixture.slug}/agents/${encodeURIComponent(devAgentId)}`;
      const save = async (button: Locator) => {
        const patch = page.waitForResponse((response) =>
          response.request().method() === "PATCH" &&
          decodeURIComponent(new URL(response.url()).pathname) === `/api/projects/${fixture.slug}/agents/${devAgentId}`,
        );

        await button.click();
        const result = await patch;

        expect(result.status(), await result.text()).toBe(200);

        return result.request().postDataJSON() as Record<string, unknown>;
      };

      await withE2EDb((pool) => pool.query(
        "UPDATE agents SET version_label='v2', flow_ref=$1 WHERE id=$2",
        [flow ? null : "newer-flow", devAgentId],
      ));
      const task = await createTask(page, baseURL!, "Pinned helper preview", "Run the project version");

      await page.goto(`/projects/${fixture.slug}/tasks/${task.number}`);
      const helper = await openHelper(page, devAgentId);

      expect(helper.status(), await helper.text()).toBe(200);
      expect((await helper.json()).target.kind).toBe(flow ? "flow" : "agent");
      await expect(helperRegion(page).getByRole("button", { name: "Launch", exact: true })).toBeEnabled();
      await page.goto(`${route}?tab=settings`);
      await page.getByRole("button", { name: "Edit", exact: true }).click();
      const dialog = page.getByRole("dialog");

      await expect(dialog.getByTestId("agent-max-concurrent-runs-control")).toHaveCount(flow ? 0 : 1);
      await expect(dialog.getByTestId("agent-selected-skills-control")).toBeVisible();
      await expect(dialog.getByTestId("agent-tool-authority-control")).toHaveCount(flow ? 0 : 1);
      await expect(dialog.getByTestId("agent-native-subagent-policy-control")).toHaveCount(flow ? 0 : 1);
      if (!flow) await dialog.getByText("Deny all external MCP servers", { exact: true }).click();
      const attachment = await save(dialog.getByRole("button", { name: "Save", exact: true }));

      if (flow) {
        expect(attachment).not.toHaveProperty("maxConcurrentRuns");
        expect(attachment).not.toHaveProperty("toolAuthorityOverride");
      }
      else expect(attachment.toolAuthorityOverride).toEqual({ allowedMcpServers: [] });
      await page.goto(`${route}?tab=definition`);
      await page.getByRole("button", { name: "Edit instance" }).click();
      const prompt = page.getByRole("textbox", { name: "Agent prompt" });

      await expect(prompt).toBeVisible();
      const controls = page.getByRole("group", { name: "Native runner subagent policy" });

      await expect(controls).toHaveCount(flow ? 0 : 1);
      if (!flow) await controls.getByRole("button", { name: "Allowed", exact: true }).click();
      await prompt.fill("Project-specific instructions for this attachment.");
      const definition = await save(page.getByRole("button", { name: "Save changes" }));

      if (flow) expect(definition).not.toHaveProperty("nativeSubagentPolicy");
      else expect(definition.nativeSubagentPolicy).toBe("allowed");
    });
  }

  for (const workspace of ["worktree", "none"] as const) {
    test(`uses the eligible pinned supervisor's defaults for ${workspace} without inventing overrides`, async ({
      page, baseURL,
    }) => {
      const { origin, devLinkId } = await seedAssignedTask(page, baseURL!, workspace);
      const policy = workspace === "none"
        ? { strategy: "merge", trigger: "manual", push: "never" }
        : { strategy: "pull_request", trigger: "manual", push: "on_success" };

      if (workspace === "none") {
        const settings = await page.request.patch(`/api/projects/${fixture.slug}/settings`, {
          headers: { Origin: origin },
          data: { deliveryPolicyDefault: { ...policy, trigger: "auto_on_ready", targetBranch: "main" } },
        });

        expect(settings.status(), await settings.text()).toBe(200);
      } else {
        await withE2EDb((pool) => pool.query(
          "UPDATE agent_project_links SET delivery_policy_override=$1::jsonb WHERE id=$2",
          [JSON.stringify(policy), devLinkId],
        ));
      }
      const { hostId, label } = await seedPendingSupervisor(page);
      const preview = page.waitForResponse((res) => {
        const url = new URL(res.url());

        return url.pathname === "/api/runs/launch-options" && url.searchParams.get("executionHostId") === hostId;
      });
      const submitted = page.waitForRequest((req) =>
        req.method() === "POST" && new URL(req.url()).pathname === "/api/task-launch-intents",
      );
      const receipt = await submitInstalledRun(page, fixture.slug, "DAR-09 direct agent status", label);
      const options = await (await preview).json();
      const body = (await submitted).postDataJSON();

      expect(options.deliveryPolicyDefault).toMatchObject(policy);
      expect(body).toMatchObject({ workspace, autoPromote: false, expectedSettingsToken: options.settingsToken });
      for (const field of ["deliveryPolicy", "executionPolicy", "baseBranch", "targetBranch"])
        expect(body).not.toHaveProperty(field);
      const expected = { kind: "pendingSource", placement: { kind: "pinned", executionHostId: hostId } };

      expect(receipt).toMatchObject(expected);
      // A fresh tab must restore the same placement and defaults when replacing.
      const tab = await page.context().newPage();

      await tab.goto(`/projects/${fixture.slug}`);
      const dialog = await openLaunch(tab, "DAR-09 direct agent status");

      await dialog.getByRole("button", { name: "Replace launch", exact: true }).click();
      const replaced = tab.waitForResponse((res) =>
        new URL(res.url()).pathname === `/api/task-launch-intents/${receipt.requestId}/replace`,
      );

      await dialog.getByRole("button", { name: "Launch", exact: true }).click();
      const response = await replaced;

      expect(response.status(), await response.text()).toBe(202);
      const replacement = await response.json();

      expect(replacement).toMatchObject(expected);
      expect(replacement.requestId).not.toBe(receipt.requestId);
      expect(response.request().postDataJSON()).toEqual({ ...body, expectedStateVersion: 1 });
      await cancelObserved(tab, dialog, replacement.requestId, 1);
    });
  }

  test("keeps an assigned launch visible and cancellable after the delivery policy changes", async ({
    page,
    baseURL,
    browser,
  }) => {
    const { origin, created, devAgentId } = await seedAssignedTask(page, baseURL!);

    const { hostId, label } = await seedPendingSupervisor(page);
    const receipt = await submitInstalledRun(page, fixture.slug, "DAR-09 direct agent status", label);

    expect(receipt).toMatchObject({ kind: "pendingSource", placement: { kind: "pinned", executionHostId: hostId } });
    const clean = await browser.newContext({
      storageState: await page.context().storageState(),
      baseURL: origin,
    });

    try {
      const viewer = await clean.newPage();

      await viewer.goto("/work");
      const row = viewer.getByRole("row").filter({
        has: viewer.locator(`a[href="/projects/${fixture.slug}/tasks/${created.number}"]`),
      });

      await expect(row.getByTestId("work-row-launch-status")).toHaveText("Launch requested");
      await expect(row).toContainText("Track launch");
      await viewer.goto(`/projects/${fixture.slug}/tasks/${created.number}`);
      const helper = await openHelper(viewer, devAgentId);

      expect(await helper.json()).toMatchObject({ competingLaunch: true, activeLaunch: null });
      await expect(helperRegion(viewer)).toContainText("Another launch already owns this task");
      await expect(helperRegion(viewer).getByRole("button", { name: "Cancel launch" })).toHaveCount(0);
      await viewer.goto(`/projects/${fixture.slug}`);
      const dialog = await openLaunch(viewer, "DAR-09 direct agent status");

      await expect(dialog.getByText("Queued · waiting for repository verification")).toBeVisible();
      const cancelPath = `/api/task-launch-intents/${receipt.requestId}/cancel`;
      const gate = Promise.withResolvers<void>();

      // Let the source worker win after the browser has committed to v1.
      await viewer.route(cancelPath, async (route) => {
        await gate.promise;
        await route.continue();
      }, { times: 1 });
      const first = viewer.waitForResponse((res) => new URL(res.url()).pathname === cancelPath);
      const sent = viewer.waitForRequest((req) => new URL(req.url()).pathname === cancelPath);

      await dialog.getByRole("button", { name: "Cancel launch" }).click();
      try {
        expect((await sent).postDataJSON()).toEqual({ expectedStateVersion: 1 });
        const restrictions = await page.request.patch(`/api/projects/${fixture.slug}/settings`, {
          headers: { Origin: origin },
          data: { deliveryPolicyRestrictions: { allowedStrategies: ["pull_request"] } },
        });

        expect(restrictions.status(), await restrictions.text()).toBe(200);
        await awaitHeld(page, receipt.requestId, "delivery_policy_restricted");
      } finally {
        gate.resolve();
      }
      expect((await first).status()).toBe(409);
      await expect(dialog.getByText("Launch needs review", { exact: true })).toBeVisible();
      await expect(dialog.getByText(/Replacement unavailable.*delivery policy/u)).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Replace launch" })).toBeDisabled();
      const fresh = await clean.newPage();

      await fresh.goto(`/projects/${fixture.slug}`);
      const held = await openLaunch(fresh, "DAR-09 direct agent status");

      await expect(held.getByText(/Replacement unavailable.*delivery policy/u)).toBeVisible();
      await expect(held.getByRole("button", { name: "Replace launch" })).toBeDisabled();
      await cancelObserved(fresh, held, receipt.requestId, 2);
      await expect(dialog.getByText("Launch cancelled", { exact: true })).toBeVisible();
    } finally {
      await clean.close();
    }
  });

  for (const view of ["Board", "Task Detail"]) {
    test(`tracks and cancels a superseding hold from a stale ${view} tab`, async ({ page, baseURL }) => {
      const { origin, created } = await seedAssignedTask(page, baseURL!);
      const { label } = await seedPendingSupervisor(page);
      const title = "DAR-09 direct agent status";
      const prior = await submitInstalledRun(page, fixture.slug, title, label);

      await cancelObserved(page, page.getByTestId("task-launch-dialog"), prior.requestId, 1);
      const owner = await page.context().newPage();
      const receipt = await submitInstalledRun(owner, fixture.slug, title, label);

      expect(receipt.requestId).not.toBe(prior.requestId);
      // Each open tab holds two event streams. Retire the producer before
      // loading the clean control so HTTP/1.1 has room for launch options.
      await owner.close();
      const path = `/projects/${fixture.slug}/tasks/${created.number}`;
      const pause = await page.request.patch(`/api${path}`, {
        headers: { Origin: origin }, data: { queuePaused: true },
      });

      expect(pause.status(), await pause.text()).toBe(200);
      await awaitHeld(page, receipt.requestId, "queue_paused");
      const url = view === "Board" ? `/projects/${fixture.slug}` : path;
      const viewer = await page.context().newPage();

      // The new tab has no retained request. The originating tab still holds A.
      for (const tab of [viewer, page]) {
        await tab.goto(url);
        await tab.getByRole("button", { name: "Review existing launch status" }).click();
        const dialog = tab.getByTestId("task-launch-dialog");

        await expect(dialog.getByText("Launch needs review", { exact: true })).toBeVisible();
        await expect(dialog.getByRole("button", { name: "Replace launch" })).toBeDisabled();
        await expect(dialog.getByRole("button", { name: "Launch", exact: true })).toHaveCount(0);
        await expect(dialog.getByRole("button", { name: "Cancel launch" })).toBeEnabled();
        if (tab === viewer) await viewer.close();
      }
      const staleDialog = page.getByTestId("task-launch-dialog");

      await cancelObserved(page, staleDialog, receipt.requestId, 2);
      await expect(staleDialog.getByRole("button", { name: "New launch", exact: true })).toHaveCount(0);
    });
  }

  for (const target of ["agent", "flow"] as const) {
    test(`resolves the draft ${target} target through task save, launch preview and admission`, async ({ page, baseURL }) => {
      const title = "DAR-09 direct agent status";
      const toAgent = target === "agent";
      const { created, devLinkId } = toAgent
        ? { ...await seedProjectDeveloper(null), created: await createTask(page, baseURL!, title, "Check the selected base") }
        : await seedAssignedTask(page, baseURL!, "worktree", "develop");
      const inheritedBase = toAgent ? "develop" : "release";
      const runner = toAgent ? fixture.runnerId : PLATFORM_DEFAULT_RUNNER_ID;
      const strategy = toAgent ? "pull_request" : "merge";
      const nextTarget = toAgent ? `agent:${devLinkId}` : `flow:${fixture.flowId}`;

      for (const branch of ["develop", "release"]) {
        await git(fixture.repo, "branch", branch, "main");
        await git(fixture.repo, "push", "-q", "origin", branch);
      }
      await withE2EDb(async (pool) => {
        await pool.query("UPDATE tasks SET base_branch='release' WHERE id=$1", [created.taskId]);
        await pool.query(
          "UPDATE agent_project_links SET branch_base=$1, delivery_policy_override=$2::jsonb WHERE id=$3",
          [toAgent ? "develop" : null, { strategy: "pull_request", trigger: "manual", push: "on_success" }, devLinkId],
        );
      });
      await page.goto(`/projects/${fixture.slug}`);
      const card = page.getByRole("region", { name: "Task board", exact: true })
        .getByText(title, { exact: true }).locator("xpath=ancestor::article");
      await card.getByRole("button", { name: "Edit task", exact: true }).click();
      const editor = page.locator('section[role="dialog"][aria-modal="true"]');
      const summary = editor.getByTestId("task-edit-agent-settings");
      if (!toAgent) {
        await expect(summary).toContainText("develop");
        await expect(summary).toContainText("recommended branch");
        await expect(summary).toContainText("Pull request");
      }
      const preview = page.waitForResponse((response) => new URL(response.url()).searchParams.get("editorTarget") === nextTarget);

      await chooseSelectOption(editor, { testId: "task-execution-target" }, { value: nextTarget });
      const draft = await preview;
      expect(draft.status(), await draft.text()).toBe(200);
      expect(await draft.json()).toMatchObject({
        settingsToken: null, launchability: { launchable: false, reason: "editor_preview" },
        selectedRunnerId: runner, deliveryPolicyDefault: { strategy },
        defaultBaseBranch: toAgent ? "develop" : "main",
      });
      if (toAgent) {
        await expect(summary).toContainText("develop");
        await expect(summary).toContainText("project’s agent settings");
        await expect(editor.locator('input[value="release"]')).toHaveCount(0);
      } else {
        await expect(editor.locator('input[value="release"]')).toBeVisible();
        await expect(editor).toContainText(`Default: ${runner}`);
        await expect(editor).toContainText("Default: Merge");
      }
      const saving = page.waitForResponse((response) =>
        response.request().method() === (toAgent ? "PATCH" : "PUT") &&
        new URL(response.url()).pathname === `/api/projects/${fixture.slug}/tasks/${created.number}`,
      );
      await editor.getByRole("button", { name: "Save", exact: true }).click();
      const saved = await saving;
      expect(saved.status(), await saved.text()).toBe(200);
      if (toAgent) expect(saved.request().postDataJSON()).not.toHaveProperty("baseBranch");
      else expect(saved.request().postDataJSON()).toMatchObject({
        baseBranch: "release", runnerId: null, promotionMode: null, executionPolicy: null,
      });
      await expect(editor).toHaveCount(0);
      await page.reload();
      const resolved = page.waitForResponse((response) =>
        new URL(response.url()).pathname === "/api/runs/launch-options" &&
        new URL(response.url()).searchParams.get("taskId") === created.taskId,
      );
      const dialog = await openLaunch(page, title);
      expect(await (await resolved).json()).toMatchObject({
        settingsToken: expect.any(String), defaultBaseBranch: inheritedBase,
        selectedRunnerId: runner, deliveryPolicyDefault: { strategy },
      });
      const accepted = page.waitForResponse((response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === "/api/task-launch-intents",
      );
      await dialog.getByRole("button", { name: "Launch", exact: true }).click();
      const response = await accepted;
      expect(response.status(), await response.text()).toBe(202);
      const rows = await withE2EDb(async (pool) => (await pool.query<{ settings_snapshot: unknown }>(
        "SELECT settings_snapshot FROM task_launch_intents WHERE task_id=$1", [created.taskId],
      )).rows);
      expect(rows).toHaveLength(1);
      expect(rows[0].settings_snapshot).toMatchObject({
        kind: target, baseBranch: inheritedBase, deliveryPolicy: { strategy }, sessions: [{ runnerId: runner }],
      });
    });
  }

  for (const target of ["inherited", "explicit"] as const) {
    test(`preserves the ${target} PR target when changing the assigned agent base`, async ({ page, baseURL }) => {
      const { created, devLinkId } = await seedAssignedTask(page, baseURL!);
      const base = "review-release";
      const expected = target === "inherited" ? base : "main";

      await git(fixture.repo, "branch", base, "main");
      await git(fixture.repo, "push", "-q", "origin", base);
      await withE2EDb((pool) => pool.query(
        "UPDATE agent_project_links SET delivery_policy_override=$1::jsonb WHERE id=$2",
        [JSON.stringify({ strategy: "pull_request", trigger: "manual", push: "on_success" }), devLinkId],
      ));
      await page.goto(`/projects/${fixture.slug}`);
      const dialog = await openLaunch(page, "DAR-09 direct agent status");

      await dialog.getByTestId("launch-advanced-options").locator("> summary").click();
      await chooseSelectOption(dialog, /Base branch/u, { value: base });
      await expect(dialog).toContainText(`Creates a run for ${base} from ${base}.`);
      if (target === "explicit") await chooseSelectOption(dialog, /Target branch/u, { value: expected });
      await expect(dialog).toContainText(`Creates a run for ${expected} from ${base}.`);
      const posted = page.waitForResponse((response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === "/api/task-launch-intents",
      );

      await dialog.getByRole("button", { name: "Launch", exact: true }).click();
      const response = await posted;

      expect(response.status(), await response.text()).toBe(202);
      expect(response.request().postDataJSON().targetBranch).toBe(target === "explicit" ? expected : undefined);
      const policies = await withE2EDb(async (pool) =>
        (await pool.query<{ policy: unknown }>(
          "SELECT settings_snapshot->'deliveryPolicy' AS policy FROM task_launch_intents WHERE task_id=$1",
          [created.taskId],
        )).rows,
      );

      expect(policies).toEqual([{ policy: expect.objectContaining({
        strategy: "pull_request", targetBranch: expected,
        targetBranchOrigin: target === "explicit" ? "launch_override" : "base_derived",
      }) }]);
    });
  }

  test("refreshes a stale primary replacement before accepting another decision", async ({ page, baseURL }) => {
    const { origin, created } = await seedAssignedTask(page, baseURL!);
    const { label } = await seedPendingSupervisor(page);
    const title = "DAR-09 direct agent status";
    const receipt = await submitInstalledRun(page, fixture.slug, title, label);
    const tab = await page.context().newPage();

    await tab.goto(`/projects/${fixture.slug}`);
    const dialog = await openLaunch(tab, title);
    const replace = dialog.getByRole("button", { name: "Replace launch", exact: true });
    const launch = dialog.getByRole("button", { name: "Launch", exact: true });

    // Use the browser's own HTTP/1.1 pool. Playwright's API client would
    // bypass the connection limit shared by the two visible launch dialogs.
    const tabs = [page, tab];
    for (const current of tabs)
      await expect(current.getByTestId("task-launch-dialog").getByText("Live", { exact: true })).toBeVisible();
    const versions = await Promise.all(tabs.map((current) =>
      current.evaluate(async ({ requestId, mediaType }) => {
        const response = await fetch(`/api/task-launch-intents/${requestId}`, {
          headers: { Accept: mediaType }, cache: "no-store", signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw new Error(`Launch lifecycle read failed (${response.status})`);
        const status: { receipt: { stateVersion: number } } = await response.json();

        return status.receipt.stateVersion;
      }, { requestId: receipt.requestId, mediaType: TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE }),
    ));
    expect(versions).toEqual([1, 1]);
    const resumed = tab.waitForRequest(
      (request) => new URL(request.url()).pathname === "/api/librarian/stream",
      { timeout: 5_000 },
    );
    await replace.click();
    await resumed;
    await expect(launch).toBeEnabled();
    await holdLaunch(page, { origin, path: `/projects/${fixture.slug}/tasks/${created.number}`, requestId: receipt.requestId });
    for (const version of [1, 2]) {
      const posted = tab.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/task-launch-intents/${receipt.requestId}/replace`,
      );

      await launch.click();
      const response = await posted;

      expect(response.request().postDataJSON().expectedStateVersion).toBe(version);
      if (version === 1) {
        expect(response.status()).toBe(409);
        expect(await response.json()).toMatchObject({ details: { reason: "launch_input_changed" } });
        await expect(dialog.getByText("Launch needs review", { exact: true })).toBeVisible();
        await replace.click();
        await expect(launch).toBeEnabled();
      } else {
        expect(response.status(), await response.text()).toBe(202);
        const successor = taskLaunchV2ReceiptSchema.parse(await response.json());

        expect(successor.requestId).not.toBe(receipt.requestId);
        await cancelObserved(tab, dialog, successor.requestId, 1);
      }
    }
  });

  test("keeps a pinned helper reservation out of the primary dialog in a new tab", async ({ page, baseURL }) => {
    const { created, devAgentId, path, receipt, region } = await pendingAssignedHelper(page, baseURL!);

    // The previous release stored acknowledged helper receipts in the ordinary lane.
    await expect(region.getByRole("button", { name: "Cancel launch" })).toBeVisible();
    await page.evaluate((taskId) => {
      const key = "maister.task-launch:" + taskId;
      const raw = sessionStorage.getItem(key + ":auxiliary");

      if (!raw || JSON.parse(raw).attempt) throw new Error("Missing acknowledged helper receipt");
      sessionStorage.setItem(key + ":ordinary", raw);
      sessionStorage.removeItem(key + ":auxiliary");
    }, created.taskId);
    await page.goto(`/projects/${fixture.slug}`);
    const restored = await openLaunch(page, "DAR-09 direct agent status");

    await expect(restored).toContainText("Another launch already owns this task");
    await expect(restored.getByRole("button", { name: "Cancel launch" })).toHaveCount(0);
    const tab = await page.context().newPage();

    await tab.goto(`/projects/${fixture.slug}`);
    const primary = await openLaunch(tab, "DAR-09 direct agent status");

    await expect(primary).toContainText("Another launch already owns this task");
    await expect(primary.getByRole("button", { name: "Cancel launch" })).toHaveCount(0);
    await tab.goto(path);
    const rediscovered = await openHelper(tab, devAgentId);

    expect((await rediscovered.json()).activeVersionedLaunch.receipt.requestId).toBe(receipt.requestId);
    await cancelObserved(tab, helperRegion(tab), receipt.requestId, 1);
  });

  test("only the helper can retry its interrupted cancellation after a storage upgrade", async ({ page, baseURL }) => {
    const { created, devAgentId, path, receipt, region } = await pendingAssignedHelper(page, baseURL!);
    const endpoint = `/api/task-launch-intents/${receipt.requestId}/cancel`;
    const retryName = "Retry the same request";

    await page.route(endpoint, (route) => route.abort(), { times: 1 });
    await region.getByRole("button", { name: "Cancel launch" }).click();
    await expect(region.getByRole("button", { name: retryName })).toBeVisible();
    const attempt = await page.evaluate((taskId) => {
      const key = `maister.task-launch:${taskId}`;
      const raw = sessionStorage.getItem(key + ":auxiliary");

      if (!raw) throw new Error("Missing interrupted cancellation");
      const saved: { attempt: { key: string; body: string } } = JSON.parse(raw);

      sessionStorage.setItem(key + ":ordinary", raw);
      sessionStorage.removeItem(key + ":auxiliary");

      return saved.attempt;
    }, created.taskId);

    await page.goto(`/projects/${fixture.slug}`);
    const primary = await openLaunch(page, "DAR-09 direct agent status");

    await expect(primary).toContainText("Another launch already owns this task");
    await expect(primary.getByRole("button", { name: retryName })).toHaveCount(0);
    await expect(primary.getByRole("button", { name: "Cancel launch" })).toHaveCount(0);
    await page.goto(path);
    await page.getByRole("main").getByTestId("task-more-actions").locator("> summary").click();
    await chooseSelectOption(page, /Agent to run/u, { value: devAgentId });
    await page.getByRole("button", { name: "Run agent", exact: true }).click();
    const replay = page.waitForResponse((response) => new URL(response.url()).pathname === endpoint);

    await helperRegion(page).getByRole("button", { name: retryName }).click();
    const response = await replay;

    expect(response.status(), await response.text()).toBe(200);
    expect(response.request().headers()["idempotency-key"]).toBe(attempt.key);
    expect(response.request().postData()).toBe(attempt.body);
    expect(await response.json()).toMatchObject({ requestId: receipt.requestId, kind: "cancelled" });
  });

  test("tracks a held helper after its attachment disappears from the picker", async ({ page, baseURL }) => {
    const helper = await pendingFlowTaskHelper(page, baseURL!);

    await holdLaunch(page, helper);
    const agentsUrl = `/api/projects/${fixture.slug}/agents`;
    const list = await page.request.get(agentsUrl);
    const agents = await list.json() as { attached: { linkId: string; review: unknown }[] };
    const review = agents.attached.find((row) => row.linkId === helper.devLinkId)?.review;
    const disabled = await page.request.patch(`${agentsUrl}/${encodeURIComponent(helper.devAgentId)}`, {
      headers: { Origin: helper.origin },
      data: { enabled: false, review },
    });

    expect(disabled.status(), await disabled.text()).toBe(200);
    const viewer = await page.context().newPage();

    await viewer.goto(helper.path);
    const retained = await viewer.request.get(helper.previewUrl, {
      headers: { Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json` },
    });

    expect(retained.status(), await retained.text()).toBe(200);
    expect(await retained.json()).toMatchObject({
      trackingOnly: true,
      activeVersionedLaunch: { receipt: { kind: "held", requestId: helper.requestId } },
    });
    await viewer.getByRole("button", { name: "Review helper launch" }).click();
    const status = viewer.getByTestId("helper-launch-tracking");

    await expect(status.getByText("Launch needs review", { exact: true })).toBeVisible();
    await expect(status.getByRole("button", { name: "Replace launch" })).toHaveCount(0);
    await cancelObserved(viewer, status, helper.requestId, 2);
    const next = await submitInstalledRun(viewer, fixture.slug, helper.title, helper.hostLabel);

    expect(next.requestId).not.toBe(helper.requestId);
    await cancelObserved(viewer, viewer.getByTestId("task-launch-dialog"), next.requestId, 1);
  });

  test("retains a held helper pin when replacing it in a new tab", async ({ page, baseURL }) => {
    const helper = await pendingFlowTaskHelper(page, baseURL!);

    await holdLaunch(page, helper);
    const tab = await page.context().newPage();

    await tab.goto(helper.path);
    await expect(tab.getByRole("button", { name: "Review helper launch" })).toBeVisible();
    const response = await openHelper(tab, helper.devAgentId);

    expect(await response.json()).toMatchObject({ activeLaunchPlacement: helper.placement });
    await replaceHeldHelper(tab, helper);
  });

  test("requires a new decision after a stale helper replacement loses to a hold", async ({ page, baseURL }) => {
    const helper = await pendingFlowTaskHelper(page, baseURL!);
    const tab = await page.context().newPage();

    await tab.goto(helper.path);
    await openHelper(tab, helper.devAgentId);
    const region = helperRegion(tab);

    await region.getByRole("button", { name: "Replace launch", exact: true }).click();
    await expect(region.getByRole("button", { name: "Launch", exact: true })).toBeEnabled();
    await chooseSelectOption(region, /Supervisor/u, { value: "anyEligible" });
    await expect(region.getByRole("button", { name: "Launch", exact: true })).toBeEnabled();
    await holdLaunch(page, helper);
    const stale = await submitHelper(tab);

    expect(stale.request().postDataJSON().placement).toEqual({ kind: "anyEligible" });

    expect(stale.status()).toBe(409);
    expect(stale.request().postDataJSON().replacement).toEqual({ requestId: helper.requestId, expectedStateVersion: 1 });
    await expect(region.getByText("Launch needs review", { exact: true })).toBeVisible();
    await tab.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
    await expect(region).toBeHidden();
    await tab.getByRole("button", { name: "Run agent", exact: true }).click();
    await region.getByRole("button", { name: "Replace launch", exact: true }).click();
    await expect(region.getByRole("button", { name: /Supervisor/u })).toContainText("Any eligible supervisor");
    const replacement = await submitHelper(tab);

    expect(replacement.status(), await replacement.text()).toBe(202);
    expect(replacement.request().postDataJSON()).toMatchObject({
      replacement: { requestId: helper.requestId, expectedStateVersion: 2 },
      placement: { kind: "anyEligible" },
    });
    const successor = taskLaunchV2ReceiptSchema.parse(await replacement.json());

    expect(successor.requestId).not.toBe(helper.requestId);
    expect(successor).toMatchObject({ placement: { kind: "anyEligible" } });
  });
});
