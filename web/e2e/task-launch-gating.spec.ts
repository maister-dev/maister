import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { Locator } from "@playwright/test";

import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { withE2EDb } from "./_seed/db";
import { readFakeGhState } from "./_seed/fake-gh";
import {
  bindManualLaunchProvider,
  holdBusyManualLaunch,
  holdManualTaskLaunchRepository,
  MANUAL_QUALIFICATION_MARKER,
  MANUAL_REVIEW_MARKER,
  seedManualTaskLaunchFixture,
  type ManualTaskLaunchFixture,
} from "./_seed/manual-task-launch";
import { chooseSelectOption } from "./_seed/select-field";
import { readStubSessionRecords } from "./_seed/session-records";
import { STUB_SESSIONS_DIR } from "./_seed/stub-supervisor";
import {
  cleanupManualTaskLaunchFixture,
  createTaskLaunchGatingHelpers,
  type Task,
} from "./_helpers/task-launch-gating-helpers";

import { git } from "@/test-support/git-fixture";
import { submitInstalledRun } from "@/test-support/submit-installed-run";
import { qualificationFixture } from "@/test-support/task-qualification";

let fixture: ManualTaskLaunchFixture;
const {
  chooseLaunchOption,
  completeQualifier,
  createTask,
  editPrompt,
  enableAutomaticPlacement,
  launchControl,
  launchRows,
  openLaunch,
  schedulerJob,
  selectManualPrWithAutomaticPromotion,
  startQualifier,
  tickScheduler,
} = createTaskLaunchGatingHelpers(() => fixture);

test.describe("Manual task admission through the real browser and controlled provider boundaries", () => {
  test.describe.configure({ mode: "default", timeout: 120_000 });
  test.beforeEach(async () => {
    fixture = await seedManualTaskLaunchFixture();
  });
  test.afterEach(async ({ request, baseURL }) => {
    await cleanupManualTaskLaunchFixture(fixture, request, baseURL!);
  });

  test("rediscovers and replaces an Auto source-pending launch after a lost reply", async ({
    page,
    baseURL,
    browser,
  }) => {
    const selected = await createTask(
      page,
      baseURL!,
      "Wait for a supervisor",
      "Verify the repository before placing this Run",
    );

    await enableAutomaticPlacement(page);

    // Task admission remains usable when the optional configuration banner cannot load.
    const workflow = (url: URL): boolean =>
      url.pathname.endsWith("/persist-config") &&
      url.searchParams.get("view") === "workflow";
    let failedBannerReads = 0;

    await page.route(workflow, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      failedBannerReads++;
      await route.abort();
    });
    const receipt = await submitInstalledRun(
      page,
      fixture.slug,
      selected.title,
    );

    expect(failedBannerReads).toBeGreaterThan(0);
    const dialog = page.getByTestId("task-launch-dialog");

    expect(receipt).toMatchObject({
      kind: "pendingSource",
      placement: { kind: "anyEligible" },
      stateVersion: 1,
    });
    await expect(
      dialog.getByText("Queued · waiting for repository verification"),
    ).toBeVisible();
    expect(await launchRows(selected.taskId)).toEqual([]);
    const secondContext = await browser.newContext({
      storageState: await page.context().storageState(),
      baseURL: new URL(page.url()).origin,
    });

    try {
      const second = await secondContext.newPage();

      await second.goto(`/projects/${fixture.slug}`);
      const reopened = await openLaunch(second, selected.title);

      await expect(
        reopened.getByText("Queued · waiting for repository verification"),
      ).toBeVisible();
      await expect(reopened.getByText(/verification deadline/u)).toBeVisible();
      const replacementPath = `/api/task-launch-intents/${receipt.requestId}/replace`;
      let replacementId: string | undefined;

      await second.route(
        `**${replacementPath}`,
        async (route) => {
          const committed = await route.fetch();

          expect(committed.status(), await committed.text()).toBe(202);
          replacementId = (await committed.json()).requestId;
          await route.abort();
        },
        { times: 1 },
      );
      await reopened
        .getByRole("button", { name: "Replace launch", exact: true })
        .click();
      await reopened
        .getByRole("button", { name: "Launch", exact: true })
        .click();
      const retry = reopened.getByRole("button", {
        name: "Retry the same request",
      });

      await expect(retry).toBeVisible();
      const replayed = second.waitForResponse(
        (result) => new URL(result.url()).pathname === replacementPath,
      );

      await retry.click();
      expect(await (await replayed).json()).toMatchObject({
        requestId: replacementId,
        kind: "pendingSource",
      });
      expect(replacementId).toBeDefined();
      expect(replacementId).not.toBe(receipt.requestId);
      const cancellation = second.waitForResponse(
        (result) =>
          new URL(result.url()).pathname ===
          `/api/task-launch-intents/${replacementId}/cancel`,
      );

      await reopened.getByRole("button", { name: "Cancel launch" }).click();
      expect((await cancellation).status()).toBe(200);
      await expect(
        reopened.getByText("Launch cancelled", { exact: true }),
      ).toBeVisible();
    } finally {
      await secondContext.close();
    }
  });

  test("C21 replaces qualification evidence in place and guards a pending Older request", async ({
    page,
    baseURL,
  }) => {
    const path = `/api/projects/${fixture.slug}/tasks`;
    const created = await page.request.post(path, {
      headers: { Origin: new URL(baseURL!).origin },
      data: {
        title: "Paged qualification evidence",
        prompt: "Review retained evidence",
      },
    });

    expect(created.status(), await created.text()).toBe(201);
    const task = (await created.json()) as Task;
    const value = qualificationFixture();

    for (let revision = 1; revision <= 26; revision++) {
      const assessed = await page.request.post(
        `${path}/${task.taskId}/qualification`,
        {
          headers: { Origin: new URL(baseURL!).origin },
          data: {
            requestKey: randomUUID(),
            expectedInputRevision: 1,
            expectedQualificationRevision: revision === 1 ? null : revision - 1,
            enqueue: false,
            qualification: value,
          },
        },
      );

      expect(assessed.status(), await assessed.text()).toBe(200);
    }
    const requested = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    let continued = 0;

    await page.route("**/qualifications?cursor=*", async (route) => {
      continued++;
      const response = await route.fetch();

      requested.resolve();
      await unblock.promise;
      await route.fulfill({ response });
    });

    try {
      const detail = `/projects/${fixture.slug}/tasks/${task.number}`;

      await page.goto(detail);
      const section = page
        .getByRole("main")
        .getByTestId("task-qualification-section");

      await section.locator("summary").click();
      const panel = section.getByTestId("task-qualification");
      const older = panel.getByRole("button", { name: "Older assessments" });
      const rows = panel.locator(":scope > ul.space-y-3 > li");

      await panel
        .getByRole("button", { name: "View assessment evidence" })
        .click();
      await expect(rows).toHaveCount(25);
      await older.click();
      await requested.promise;
      await expect(older).toBeDisabled();
      await older.evaluate((button) => (button as HTMLButtonElement).click());
      unblock.resolve();
      await expect(rows).toHaveCount(1);
      await expect(older).toHaveCount(0);
      await expect(page).toHaveURL(detail);
      expect(continued).toBe(1);
    } finally {
      unblock.resolve();
    }
  });

  for (const [decision, label] of [
    ["needs_review", "Evidence review needed"],
    ["needs_information", "Requester information needed"],
  ] as const) {
    test(`manually admits ${decision} and launches its first Flow from task detail`, async ({
      page,
      baseURL,
    }) => {
      const title = "Manually accept unresolved bug evidence";
      const created = await page.request.post(
        `/api/projects/${fixture.slug}/tasks`,
        {
          headers: { Origin: new URL(baseURL!).origin },
          data: {
            title,
            prompt:
              "Verify the reported behavior against the current implementation.",
          },
        },
      );

      expect(created.status()).toBe(201);
      const task = (await created.json()) as Omit<Task, "title">;

      const value = qualificationFixture();
      const held = await page.request.post(
        `/api/projects/${fixture.slug}/tasks/${task.taskId}/qualification`,
        {
          headers: { Origin: new URL(baseURL!).origin },
          data: {
            requestKey: randomUUID(),
            expectedInputRevision: 1,
            expectedQualificationRevision: null,
            enqueue: false,
            qualification: {
              ...value,
              decision,
              checks: value.checks.map((check) =>
                check.dimension === "acceptance"
                  ? {
                      ...check,
                      state: "unknown",
                      rationale: "Runtime evidence is missing.",
                    }
                  : check,
              ),
              reasonCodes: ["acceptance_unclear"],
              nextActions: ["Reproduce the reported behavior."],
            },
          },
        },
      );

      expect(held.status(), await held.text()).toBe(200);
      await page.goto(
        `/projects/${fixture.slug}/tasks/${task.number}#task-qualification`,
      );
      const actions = page
        .getByTestId("task-primary-action")
        .filter({ visible: true });

      await expect(
        page.getByRole("main").getByTestId("task-qualification"),
      ).toContainText(label);
      await actions.getByRole("button", { name: "Add to backlog" }).click();
      await expect(actions).toContainText("Added to backlog");
      expect(await launchRows(task.taskId)).toEqual([]);
      const assessment = await withE2EDb(
        async (pool) =>
          (
            await pool.query(
              "SELECT q.value->>'decision' AS decision,t.flow_id,t.launch_mode FROM tasks t JOIN task_qualifications q ON q.id=t.current_qualification_id WHERE t.id=$1",
              [task.taskId],
            )
          ).rows,
      );

      expect(assessment).toEqual([
        { decision, flow_id: null, launch_mode: null },
      ]);
      await page.reload();
      await actions.getByRole("button", { name: "Launch Flow" }).click();
      const dialog = page.getByTestId("task-launch-dialog");

      await chooseLaunchOption(
        page,
        dialog,
        /Flow/,
        new RegExp(fixture.flowRef),
      );
      const accepted = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().endsWith("/api/task-launch-intents"),
      );

      await dialog.getByRole("button", { name: "Launch", exact: true }).click();
      expect((await accepted).status()).toBe(202);
      await expect
        .poll(
          async () =>
            withE2EDb(
              async (pool) =>
                (
                  await pool.query(
                    "SELECT r.flow_id,i.basis->>'kind' AS basis FROM runs r JOIN task_launch_intents i ON i.run_id=r.id JOIN hitl_requests h ON h.run_id=r.id WHERE r.task_id=$1 AND h.step_id='review' AND h.responded_at IS NULL",
                    [task.taskId],
                  )
                ).rows,
            ),
          { timeout: 30000 },
        )
        .toEqual([{ flow_id: fixture.flowId, basis: "manual" }]);
    });
  }

  test("E2E-UIB-14 L1 keeps one-run drafts independent of project Save and Clear", async ({
    page,
    baseURL,
  }) => {
    const task = await createTask(
      page,
      baseURL!,
      "One-run runner draft",
      "Keep the configured runner on this task",
    );

    await page.goto(`/projects/${fixture.slug}`);
    const dialog = await openLaunch(page, task.title);
    const preview = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/runs/launch-options" &&
        response.request().method() === "POST",
    );

    await chooseLaunchOption(
      page,
      dialog,
      /Runner \/ Model/,
      new RegExp(fixture.failedRunnerId),
    );
    expect((await preview).status()).toBe(200);
    await expect(
      dialog.getByRole("button", { name: "Use configured runners" }),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Schedule run" }),
    ).toBeDisabled();
    await dialog
      .getByRole("button", { name: "Use configured runners" })
      .focus();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    const closeDialog = await openLaunch(page, task.title);

    await expect(
      closeDialog.getByRole("button", { name: "Use configured runners" }),
    ).toHaveCount(0);
    await chooseLaunchOption(
      page,
      closeDialog,
      /Runner \/ Model/,
      new RegExp(fixture.failedRunnerId),
    );
    await closeDialog
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(closeDialog).toHaveCount(0);

    const backdropDialog = await openLaunch(page, task.title);

    await expect(
      backdropDialog.getByRole("button", { name: "Use configured runners" }),
    ).toHaveCount(0);
    await chooseLaunchOption(
      page,
      backdropDialog,
      /Runner \/ Model/,
      new RegExp(fixture.failedRunnerId),
    );
    await page.mouse.click(4, 4);
    await expect(backdropDialog).toHaveCount(0);

    const reopened = await openLaunch(page, task.title);

    await expect(
      reopened.getByRole("button", { name: "Use configured runners" }),
    ).toHaveCount(0);
    await reopened.getByRole("button", { name: "Schedule run" }).click();
    await expect(
      reopened.getByRole("textbox", { name: "Date", exact: true }),
    ).toBeVisible();
    await expect(
      reopened.getByRole("textbox", { name: "Time", exact: true }),
    ).toBeVisible();
    expect(await launchRows(task.taskId)).toEqual([]);
    expect(
      await withE2EDb(
        async (pool) =>
          (
            await pool.query("SELECT runner_id FROM tasks WHERE id=$1", [
              task.taskId,
            ])
          ).rows[0]?.runner_id,
      ),
    ).toBe(fixture.runnerId);
    expect(
      await withE2EDb(
        async (pool) =>
          (
            await pool.query(
              "SELECT id FROM flow_runner_remaps WHERE project_id=$1",
              [fixture.projectId],
            )
          ).rows,
      ),
    ).toEqual([]);

    await chooseLaunchOption(
      page,
      reopened,
      /Runner \/ Model/,
      new RegExp(fixture.failedRunnerId),
    );
    await expect(
      reopened.getByRole("button", { name: "Use configured runners" }),
    ).toBeVisible();
    const mappingButton = reopened.getByRole("button", {
      name: /^Save project runner mapping/,
    });
    const mapping = () =>
      withE2EDb(
        async (pool) =>
          (
            await pool.query(
              "SELECT flow_revision_id,slot_key,mapped_runner_id,status FROM flow_runner_remaps WHERE project_id=$1",
              [fixture.projectId],
            )
          ).rows,
      );

    const mappingPicker = reopened.getByRole("button", {
      name: /Runner for default$/,
    });
    const mappingOptions = page.getByRole("listbox", {
      name: /Runner for default/,
    });

    await mappingPicker.click();
    await mappingOptions
      .getByRole("option", { name: new RegExp(fixture.runnerId) })
      .click();
    expect(await mapping()).toEqual([]);
    await mappingButton.click();
    await expect.poll(mapping).toEqual([
      {
        flow_revision_id: fixture.revisionId,
        slot_key: "session:default",
        mapped_runner_id: fixture.runnerId,
        status: "Mapped",
      },
    ]);
    await expect(
      reopened.getByRole("button", { name: "Use configured runners" }),
    ).toBeVisible();
    await mappingPicker.click();
    await mappingOptions
      .getByRole("option", { name: /^Clear mapping/ })
      .click();
    await mappingButton.click();
    await expect.poll(mapping).toEqual([
      {
        flow_revision_id: fixture.revisionId,
        slot_key: "session:default",
        mapped_runner_id: null,
        status: "Pending",
      },
    ]);
    await expect(
      reopened.getByRole("button", { name: "Use configured runners" }),
    ).toBeVisible();
    expect(await launchRows(task.taskId)).toEqual([]);
    await withE2EDb((pool) =>
      pool.query("DELETE FROM flow_runner_remaps WHERE project_id=$1", [
        fixture.projectId,
      ]),
    );
  });

  test("LA01/02/10/12: configured manual Launch without qualification survives a lost receipt and delivers a checked, human-reviewed PR (controlled provider)", async ({
    page,
    context,
    baseURL,
  }) => {
    await context.addCookies([
      { name: "NEXT_LOCALE", value: "en", url: baseURL! },
    ]);
    await bindManualLaunchProvider(fixture);
    await tickScheduler(page, "auto_promote");
    const settings = await page.request.patch(
      `/api/projects/${fixture.slug}/settings`,
      {
        headers: { Origin: new URL(baseURL!).origin },
        data: {
          autoPromotion: {
            enabled: true,
            lanes: [
              {
                class: "docs",
                enabled: true,
                mode: "pull_request",
                delayMinutes: 0,
              },
            ],
          },
        },
      },
    );

    expect(settings.status(), await settings.text()).toBe(200);
    const title = `Controlled manual PR ${fixture.taskKey}`;

    await page.goto(`/projects/${fixture.slug}`);
    await page.getByRole("button", { name: "New task", exact: true }).click();
    await page
      .locator('input[placeholder="Short summary of the task"]')
      .fill(title);
    await page
      .locator('textarea[placeholder="What should the agent do?"]')
      .fill(
        "Add the controlled documentation proof, verify it with the blocking check, and obtain human review before PR delivery.",
      );
    await chooseSelectOption(
      page.getByRole("dialog"),
      /Flow$/u,
      fixture.flowRef,
    );
    const createdResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/projects/${fixture.slug}/tasks`) &&
        response.request().method() === "POST",
    );

    await page
      .getByRole("button", { name: "Create task", exact: true })
      .click();
    const created = await createdResponse;

    expect(created.status()).toBe(201);
    const task = (await created.json()) as Pick<Task, "taskId" | "number">;
    const previewResponse = page.waitForResponse(
      (response) =>
        response.url().includes("/api/runs/launch-options?") &&
        new URL(response.url()).searchParams.get("taskId") === task.taskId,
    );
    const dialog = await openLaunch(page, title);
    const preview = await previewResponse;

    expect(preview.status(), await preview.text()).toBe(200);
    await expect(dialog).toContainText(
      "No current assessment. Automatic execution requires accepted triage; you can launch this revision manually.",
    );
    await expect(page.getByTestId("task-qualification-dialog")).toHaveCount(0);
    await chooseLaunchOption(
      page,
      dialog,
      /Runner \/ Model/,
      new RegExp(fixture.runnerId),
    );
    await selectManualPrWithAutomaticPromotion(dialog);
    await expect(dialog.getByRole("button", { name: /^.*Push$/ })).toHaveCount(0);
    await expect(dialog).toContainText("Lifting the hold lets the execution policy automatically push the source branch");
    await chooseSelectOption(dialog, /Trigger/, { value: "auto_on_ready" });
    await expect(dialog).toContainText(
      "Automatically pushes the source branch when ready, then opens or updates the pull request.",
    );
    const before = await launchRows(task.taskId);

    expect(before).toEqual([]);
    const requests: Array<{ key: string | null; body: string | null }> = [];
    let originalReceipt: TaskLaunchReceipt | null = null;

    await page.route("**/api/task-launch-intents", async (route) => {
      requests.push({
        key: await route.request().headerValue("idempotency-key"),
        body: route.request().postData(),
      });
      const response = await route.fetch();

      expect(response.status()).toBe(202);
      if (requests.length === 1) {
        originalReceipt = (await response.json()) as TaskLaunchReceipt;
        await route.abort("failed");
      } else {
        await route.fulfill({ response });
      }
    });
    await dialog.getByRole("button", { name: "Launch", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText(
      "The response was lost.",
    );
    await page.route("**/api/attention/stream**", (route) =>
      route.abort("failed"),
    );
    await page.reload();
    const recovered = await openLaunch(page, title);

    await recovered
      .getByRole("button", { name: "Retry the same request", exact: true })
      .click();
    await expect(
      recovered.getByTestId("task-launch-intent-status"),
    ).toContainText("One manual launch is authorized for this revision.");
    await expect(recovered).toContainText(fixture.flowRef);
    await expect(recovered).toContainText(`${fixture.runnerId} · gpt-6.1-sol`);
    await expect(recovered).toContainText("Pull request");
    await expect(recovered).toContainText("Auto when ready");
    await expect(recovered.getByTestId("run-stream-liveness")).toHaveText(
      "Status disconnected",
      { timeout: 15_000 },
    );
    await page.unroute("**/api/attention/stream**");
    const reconnected = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/attention/stream" &&
        response.ok() &&
        response.headers()["content-type"]?.includes("text/event-stream") ===
          true,
    );

    await recovered
      .getByRole("button", { name: "Reconnect", exact: true })
      .click();
    await reconnected;
    await expect(recovered.getByTestId("run-stream-liveness")).toHaveCount(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(originalReceipt).not.toBeNull();
    const rows = await launchRows(task.taskId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: originalReceipt!.intentId,
      basis: "manual",
    });
    await page.unroute("**/api/task-launch-intents");
    await expect
      .poll(async () => (await launchRows(task.taskId))[0]?.run_id, {
        timeout: 20_000,
      })
      .toEqual(expect.any(String));
    const runId = (await launchRows(task.taskId))[0].run_id!;

    await expect
      .poll(
        () =>
          withE2EDb(
            async (pool) =>
              (
                await pool.query(
                  "SELECT n.status,(SELECT status FROM gate_results g WHERE g.run_id=n.run_id AND g.gate_id='manual-launch-proof-check' ORDER BY g.created_at DESC LIMIT 1) AS check_status,(SELECT count(*)::int FROM hitl_requests h WHERE h.run_id=n.run_id AND h.responded_at IS NULL) AS open_reviews FROM node_attempts n WHERE n.run_id=$1 AND n.node_id='implement'",
                  [runId],
                )
              ).rows[0],
          ),
        { timeout: 20_000 },
      )
      .toMatchObject({
        status: "Succeeded",
        check_status: "passed",
        open_reviews: 1,
      });
    const sessions = await withE2EDb(
      async (pool) =>
        (
          await pool.query(
            "SELECT runner_id,runner_snapshot->>'model' AS model,runner_snapshot->>'adapter' AS adapter FROM run_sessions WHERE run_id=$1",
            [runId],
          )
        ).rows,
    );

    expect(sessions).toEqual([
      { runner_id: fixture.runnerId, model: "gpt-6.1-sol", adapter: "codex" },
    ]);
    const records = readStubSessionRecords(STUB_SESSIONS_DIR);

    expect(
      records.find((record) => record.request.runId === runId)?.request.runner,
    ).toMatchObject({
      runnerId: fixture.runnerId,
      model: "gpt-6.1-sol",
      adapter: "codex",
    });
    expect(
      readFakeGhState().prs.filter((pr) => pr.repoPath === fixture.repo),
    ).toEqual([]);
    await page.goto(`/runs/${runId}?wb=review&scope=review`);
    const reviewWorkspace = page
      .getByTestId("review-workspace")
      .filter({ visible: true });

    await expect(reviewWorkspace).toBeVisible();
    await expect(reviewWorkspace.getByTestId("run-diff")).toContainText(
      "manual-launch-proof.md",
    );
    const approval = page.waitForResponse(
      (response) =>
        response.url().includes(`/api/runs/${runId}/hitl/`) &&
        response.url().endsWith("/respond") &&
        response.request().method() === "POST",
    );

    await page.getByRole("button", { name: "Approve", exact: true }).click();
    expect((await approval).status()).toBe(200);
    const reviewed = await withE2EDb(
      async (pool) =>
        (
          await pool.query(
            "SELECT response->>'decision' AS decision,responded_at IS NOT NULL AS responded FROM hitl_requests WHERE run_id=$1 AND step_id='review' AND kind='human'",
            [runId],
          )
        ).rows,
    );

    expect(reviewed).toEqual([{ decision: "approve", responded: true }]);
    await schedulerJob(page, "auto_promote");
    await expect
      .poll(
        () =>
          withE2EDb(
            async (pool) =>
              (
                await pool.query(
                  "SELECT r.status,w.pr_url,w.pr_number,w.published_branch,w.worktree_path,r.promoted_head_sha FROM runs r JOIN workspaces w ON w.run_id=r.id WHERE r.id=$1",
                  [runId],
                )
              ).rows[0],
          ),
        { timeout: 20_000 },
      )
      .toMatchObject({
        status: "Done",
        pr_url: expect.stringMatching(
          new RegExp(`^https://workbench\\.invalid/maister-e2e/${fixture.slug}/pull/\\d+$`),
        ),
        published_branch: expect.any(String),
      });
    const delivered = await withE2EDb(
      async (pool) =>
        (
          await pool.query<{
            pr_url: string;
            pr_number: number;
            published_branch: string;
            worktree_path: string;
            promoted_head_sha: string;
            branch: string;
          }>(
            "SELECT w.pr_url,w.pr_number,w.published_branch,w.worktree_path,w.branch,r.promoted_head_sha FROM workspaces w JOIN runs r ON r.id=w.run_id WHERE w.run_id=$1",
            [runId],
          )
        ).rows[0],
    );
    const ownPr = readFakeGhState().prs.filter(
      (pr) => pr.repoPath === fixture.repo,
    );

    expect(ownPr).toEqual([
      expect.objectContaining({
        repository: `workbench.invalid/maister-e2e/${fixture.slug}`,
        head: delivered.published_branch,
        base: "main",
        title: `MAIster: promote ${delivered.branch} → main`,
        draft: false,
        url: delivered.pr_url,
      }),
    ]);
    expect(
      await git(
        fixture.remote,
        "rev-parse",
        `refs/heads/${delivered.published_branch}`,
      ),
    ).toBe(delivered.promoted_head_sha);
    expect(
      await git(
        delivered.worktree_path,
        "show",
        "HEAD:docs/manual-launch-proof.md",
      ),
    ).toContain("Controlled provider output");
    await schedulerJob(page, "auto_promote");
    expect(
      readFakeGhState().creates.filter(
        (create) => create.head === delivered.published_branch,
      ),
    ).toHaveLength(1);
    expect(
      await withE2EDb(
        async (pool) =>
          (
            await pool.query(
              "SELECT id FROM task_qualifications WHERE task_id=$1",
              [task.taskId],
            )
          ).rows,
      ),
    ).toEqual([]);
  });

  test("LA03/05/08/10: RU manual launch after failed, negative and stale Triager preserves findings, holds edits, replaces and cancels queued intent", async ({
    page,
    context,
    baseURL,
  }) => {
    await context.addCookies([
      { name: "NEXT_LOCALE", value: "ru", url: baseURL! },
    ]);
    const failed = await createTask(
      page,
      baseURL!,
      "Failed Triager manual decision",
      MANUAL_QUALIFICATION_MARKER,
    );
    const negative = await createTask(
      page,
      baseURL!,
      "Negative Triager manual decision",
      `${MANUAL_QUALIFICATION_MARKER} ${MANUAL_REVIEW_MARKER}: acceptance criteria are explicitly unresolved.`,
    );
    const stale = await createTask(
      page,
      baseURL!,
      "Stale Triager manual decision",
      `${MANUAL_QUALIFICATION_MARKER}: exact current behavior and acceptance are specified.`,
    );

    const failedSource = await startQualifier(
      page,
      failed,
      baseURL!,
      fixture.failedRunnerId,
    );

    await expect
      .poll(
        () =>
          withE2EDb(
            async (pool) =>
              (
                await pool.query("SELECT status FROM runs WHERE id=$1", [
                  failedSource,
                ])
              ).rows[0].status,
          ),
        { timeout: 20_000 },
      )
      .toBe("Failed");
    await completeQualifier(page, negative, baseURL!);
    await completeQualifier(page, stale, baseURL!);
    await editPrompt(
      page,
      baseURL!,
      stale,
      `${MANUAL_QUALIFICATION_MARKER}: change the accepted input; the previous assessment must remain stale.`,
    );
    await page.goto(`/projects/${fixture.slug}/tasks/${failed.number}`);
    const failedAssessment = page
      .getByRole("main")
      .getByTestId("task-qualification");

    await expect(failedAssessment).toContainText(
      "Triager завершился ошибкой до публикации оценки.",
    );
    await expect(
      failedAssessment.getByRole("link", {
        name: "Открыть неудачный запуск Триажера",
        exact: true,
      }),
    ).toHaveAttribute("href", `/runs/${failedSource}`);
    const findings = await withE2EDb(
      async (pool) =>
        (
          await pool.query(
            "SELECT id,publication_state,value FROM task_qualifications WHERE task_id=ANY($1::text[]) ORDER BY id",
            [[failed.taskId, negative.taskId, stale.taskId]],
          )
        ).rows,
    );
    let fence: Awaited<
      ReturnType<typeof holdManualTaskLaunchRepository>
    > | null = null;

    await expect(async () => {
      fence = await holdManualTaskLaunchRepository(fixture.repo);
    }).toPass({ timeout: 10_000, intervals: [50, 100, 250] });
    if (!fence) throw new Error("The owned repository fence was not acquired");
    const ownedFence = fence as Awaited<
      ReturnType<typeof holdManualTaskLaunchRepository>
    >;
    let releaseObservation: () => void = () => {};
    const observationReleased = new Promise<void>((resolve) => {
      releaseObservation = resolve;
    });
    let holdFirstObservation = true;

    try {
      await page.route("**/api/task-launch-intents/*", async (route) => {
        if (holdFirstObservation && route.request().method() === "GET") {
          const actual = await route.fetch();
          const observed = (await actual.json()) as TaskLaunchReceipt;

          if (observed.taskId === failed.taskId) await observationReleased;
          await route.fulfill({ response: actual });

          return;
        }
        await route.continue();
      });
      for (const [task, copy] of [
        [failed, "Triager завершился ошибкой до публикации оценки."],
        [negative, "Триаж не рекомендует автоматическое выполнение."],
        [stale, "Оценка устарела. Автоматическое выполнение заблокировано;"],
      ] as const) {
        await page.goto(`/projects/${fixture.slug}`);
        const opener = launchControl(page, task.title);
        let dialog: Locator;

        if (task === failed) {
          await expect(opener).toBeEnabled();
          await opener.focus();
          await expect(opener).toBeFocused();
          await page.keyboard.press("Enter");
          dialog = page.getByTestId("task-launch-dialog");
          await expect(dialog).toBeVisible();
          await expect(
            dialog.getByRole("button", { name: "Закрыть", exact: true }),
          ).toBeFocused();
        } else dialog = await openLaunch(page, task.title);

        await expect(dialog).toContainText(copy);
        if (task === negative) {
          await selectManualPrWithAutomaticPromotion(dialog);
          await expect(dialog).toContainText("После снятия паузы политика выполнения разрешает автоматически отправить исходную ветку");
        }
        await expect(page.getByTestId("task-qualification-dialog")).toHaveCount(
          0,
        );
        const accepted = page.waitForResponse(
          (response) =>
            response.url().endsWith("/api/task-launch-intents") &&
            response.request().method() === "POST",
        );

        const launch = dialog.getByRole("button", {
          name: "Запустить",
          exact: true,
        });

        await expect(launch).toBeEnabled();
        if (task === failed) {
          await page.keyboard.press("Shift+Tab");
          await expect(launch).toBeFocused();
          await page.keyboard.press("Enter");
        } else await launch.click();
        const response = await accepted;

        expect(response.status()).toBe(202);
        const receipt = (await response.json()) as TaskLaunchReceipt;
        let cancellationIntentId = receipt.intentId;

        await expect(dialog).toContainText(
          "Разрешён один ручной запуск этой редакции.",
        );
        expect(receipt.basis).toBe("manual");
        if (task === negative) {
          expect(receipt.snapshot).toMatchObject({
            autoPromote: false,
            deliveryPolicy: { strategy: "pull_request", push: "never", trigger: "manual" },
          });
          expect(response.request().postDataJSON()).toMatchObject({
            executionPolicy: { overrides: { promotion: "auto_on_ready" } },
          });
        }
        await expect(
          dialog.getByRole("status").filter({
            hasText:
              /Запуск принят — в очереди на подготовку|Подготовка выполнения/,
          }),
        ).toBeVisible();
        if (task === stale) {
          await editPrompt(
            page,
            baseURL!,
            task,
            `${MANUAL_QUALIFICATION_MARKER}: this edit happened while the manual request was queued.`,
          );
          await dialog
            .getByRole("button", { name: "Обновить статус", exact: true })
            .click();
          await expect(dialog).toContainText(
            "Запуск приостановлен — проверьте изменённый запрос",
          );
          await expect(dialog).toContainText(
            "Задача изменилась во время ожидания.",
          );
          await dialog
            .getByRole("button", { name: "Проверить и заменить", exact: true })
            .click();
          await expect(dialog).toContainText("Предыдущее разрешение: редакция");
          const replaced = page.waitForResponse(
            (result) =>
              result
                .url()
                .endsWith(
                  `/api/task-launch-intents/${receipt.intentId}/replace`,
                ) && result.request().method() === "POST",
          );

          await dialog
            .getByRole("button", { name: "Запустить", exact: true })
            .click();
          const replacementResponse = await replaced;

          expect(replacementResponse.status()).toBe(202);
          cancellationIntentId = (
            (await replacementResponse.json()) as TaskLaunchReceipt
          ).intentId;
          await expect(dialog).toContainText(
            "Разрешён один ручной запуск этой редакции.",
          );
          const lineage = await launchRows(task.taskId);

          expect(lineage).toHaveLength(2);
          expect(
            lineage.find((row) => row.id === receipt.intentId)?.state,
          ).toBe("cancelled");
        }
        const queuedVersion = await holdBusyManualLaunch(
          task.taskId,
          cancellationIntentId,
          test.info().timeout,
        );
        let staleCancellationKey: string | null = null;

        if (task === failed) {
          const staleCancellation = page.waitForResponse(
            (result) =>
              result
                .url()
                .endsWith(
                  `/api/task-launch-intents/${cancellationIntentId}/cancel`,
                ) && result.request().method() === "POST",
          );

          await dialog
            .getByRole("button", {
              name: "Отменить запуск в очереди",
              exact: true,
            })
            .click();
          const staleResponse = await staleCancellation;

          expect(staleResponse.status(), await staleResponse.text()).toBe(409);
          expect(await staleResponse.json()).toMatchObject({
            code: "CONFLICT",
            details: { reason: "launch_state_changed" },
          });
          expect(staleResponse.request().postDataJSON()).toEqual({
            expectedStateVersion: receipt.stateVersion,
          });
          staleCancellationKey = staleResponse.request().headers()[
            "idempotency-key"
          ];
          expect(staleCancellationKey).toEqual(expect.any(String));
          expect(staleCancellationKey).not.toBe("");
          await expect(dialog.getByRole("alert")).toContainText(
            "Состояние запуска изменилось. Обновите статус перед новым решением.",
          );
          holdFirstObservation = false;
          releaseObservation();
        }
        const intentPath = `/api/task-launch-intents/${cancellationIntentId}`;
        const refreshed = page.waitForRequest(
          (request) =>
            request.method() === "GET" && request.url().endsWith(intentPath),
        );

        await dialog
          .getByRole("button", { name: "Обновить статус", exact: true })
          .click();
        const refreshResponse = await (await refreshed).response();

        expect(refreshResponse?.status()).toBe(200);
        expect(await refreshResponse!.json()).toMatchObject({
          intentId: cancellationIntentId,
          taskId: task.taskId,
          state: "queued",
          stateVersion: queuedVersion,
          reason: "operation_busy",
          runId: null,
        });
        await expect(dialog).toContainText(
          "Техническая проверка препятствует выполнению.",
        );
        const cancelled = page.waitForResponse(
          (response) =>
            response.url().endsWith(`${intentPath}/cancel`) &&
            response.request().method() === "POST",
        );

        await dialog
          .getByRole("button", {
            name: "Отменить запуск в очереди",
            exact: true,
          })
          .click();
        const cancellationResponse = await cancelled;

        expect(
          cancellationResponse.status(),
          await cancellationResponse.text(),
        ).toBe(200);
        expect(cancellationResponse.request().postDataJSON()).toEqual({
          expectedStateVersion: queuedVersion,
        });
        expect(await cancellationResponse.json()).toMatchObject({
          intentId: cancellationIntentId,
          state: "cancelled",
          stateVersion: queuedVersion + 1,
          runId: null,
        });
        if (task === failed) {
          expect(
            cancellationResponse.request().headers()["idempotency-key"],
          ).not.toBe(staleCancellationKey);
          expect(queuedVersion).toBeGreaterThan(receipt.stateVersion);
        }
        await expect(dialog).toContainText("Запуск отменён");
        expect(
          (await launchRows(task.taskId)).every(
            (row) =>
              row.state === "cancelled" &&
              row.basis === "manual" &&
              row.run_id === null,
          ),
        ).toBe(true);
        if (task === failed) {
          await page.keyboard.press("Escape");
          await expect(dialog).not.toBeVisible();
          await expect(opener).toBeFocused();
        }
      }
    } finally {
      holdFirstObservation = false;
      releaseObservation();
      try {
        await page.unroute("**/api/task-launch-intents/*");
      } finally {
        await ownedFence.release();
      }
    }
    expect(
      await withE2EDb(
        async (pool) =>
          (
            await pool.query(
              "SELECT id,publication_state,value FROM task_qualifications WHERE task_id=ANY($1::text[]) ORDER BY id",
              [[failed.taskId, negative.taskId, stale.taskId]],
            )
          ).rows,
      ),
    ).toEqual(findings);
  });
});
