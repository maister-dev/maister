import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { Locator, Page } from "@playwright/test";

import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

import { test, expect } from "@playwright/test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { attachFixtureFlowMember } from "../test-support/task-agent-flow-facade";
import { chooseSelectOption } from "./_seed/select-field";
import { PLATFORM_DEFAULT_RUNNER_ID } from "./_seed/run-session";
import { withE2EDb } from "./_seed/db";
import { loadBrowserBase } from "./_seed/fixtures";
import { readFakeGhState } from "./_seed/fake-gh";
import {
  bindManualLaunchProvider,
  seedManualTaskLaunchFixture,
  holdManualTaskLaunchRepository,
  holdBusyManualLaunch,
  MANUAL_QUALIFICATION_MARKER,
  MANUAL_REVIEW_MARKER,
  type ManualTaskLaunchFixture,
} from "./_seed/manual-task-launch";
import { STUB_SESSIONS_DIR } from "./_seed/stub-supervisor";
import { readStubSessionRecords } from "./_seed/session-records";

import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { qualificationFixture } from "@/test-support/task-qualification";
import { git } from "@/test-support/git-fixture";
import { submitInstalledRun } from "@/test-support/submit-installed-run";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE, taskLaunchV2ReceiptSchema } from "@/lib/tasks/launch-v2-receipt";

type Task = Readonly<{ taskId: string; number: number; title: string }>;
let fixture: ManualTaskLaunchFixture;

test.describe("Manual task admission through the real browser and controlled provider boundaries", () => {
  test.describe.configure({ mode: "default", timeout: 120_000 });
  test.beforeEach(async () => {
    fixture = await seedManualTaskLaunchFixture();
  });
  test.afterEach(async ({ request, baseURL }) => {
    const intents = await withE2EDb(
      async (pool) =>
        (
          await pool.query<{ id: string; state_version: number }>(
            "SELECT id,state_version FROM task_launch_intents WHERE project_id=$1 AND state IN ('queued','preparing','held','run_bound') AND dispatch_committed_at IS NULL",
            [fixture.projectId],
          )
        ).rows,
    );

    for (const intent of intents) {
      const cancelled = await request.post(
        `/api/task-launch-intents/${intent.id}/cancel`,
        {
          headers: {
            Origin: new URL(baseURL!).origin,
            "Idempotency-Key": randomUUID(),
          },
          data: { expectedStateVersion: intent.state_version },
        },
      );

      expect([200, 409], await cancelled.text()).toContain(cancelled.status());
    }
    const active = await withE2EDb(
      async (pool) =>
        (
          await pool.query<{ id: string }>(
            "SELECT id FROM runs WHERE project_id=$1 AND status IN ('Pending','Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren')",
            [fixture.projectId],
          )
        ).rows,
    );

    for (const run of active) {
      const response = await request.post(`/api/runs/${run.id}/abandon`, {
        data: {},
      });

      expect([200, 409], await response.text()).toContain(response.status());
    }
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

  test("E2E-DAR-09: shows manual and paused assignment across Board, Work, Task Detail and Launch in both locales", async ({ page, baseURL }) => {
    const { origin, created } = await seedAssignedTask(page, baseURL!);
    const { boardCard, workRow, taskHref, detailStatus, dialog } = assignedSurfaces(page, created);

    // 1. Assigned · manual start visible on Board, Work, Task Detail, and Launch Dialog
    await page.goto(`/projects/${fixture.slug}`);
    await expect(
      boardCard.getByTestId("task-card-launch-status"),
    ).toHaveText("Assigned · manual start");

    await page.goto("/work");
    await expect(workRow).toHaveCount(1);
    await expect(workRow).toBeVisible();
    await expect(workRow).toContainText("DAR-09 direct agent status");
    await expect(workRow.getByTestId("work-row-launch-status")).toHaveText(
      "Assigned · manual start",
    );

    await page.goto(taskHref);
    await expect(detailStatus).toHaveText("Assigned · manual start");

    // Open launch dialog from Task Detail and verify status badge
    await page
      .getByTestId("task-primary-action")
      .getByRole("button", { name: /^(Launch|Launch Flow)/ })
      .first()
      .click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId("launch-dialog-status-badge")).toHaveText(
      "Assigned · manual start",
    );
    await expect(dialog.getByRole("button", { name: "Schedule run" })).toHaveCount(0);
    await selectPullRequestStrategy(dialog);
    await expect(dialog.getByRole("button", { name: /Promotion/u })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: /Manual Trigger/u })).toBeVisible();
    await chooseSelectOption(dialog, /Trigger/u, { value: "auto_on_ready" });
    await expect(dialog).toContainText(
      "Automatically pushes the source branch when ready, then opens or updates the pull request.",
    );
    await chooseSelectOption(dialog, /Trigger/u, { value: "manual" });
    await expect(dialog).toContainText("Creating or updating the pull request manually also pushes the source branch.");
    await page.keyboard.press("Escape");

    // 2. The paused state survives a locale change on Task Detail.
    const pauseRes = await page.request.patch(
      `/api/projects/${fixture.slug}/tasks/${created.number}`,
      { headers: { Origin: origin }, data: { queuePaused: true } },
    );

    expect(pauseRes.status(), await pauseRes.text()).toBe(200);
    await page.reload();
    await expect(detailStatus).toHaveText("Paused in queue");
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "ru", url: origin }]);
    await page.reload();
    await expect(detailStatus).toHaveText("На паузе в очереди");
    await page.goto("/work");
    await expect(workRow).toContainText("Проверить очередь");
    await expect(workRow.getByTestId("work-row-launch-status")).toHaveText("На паузе в очереди");
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: "en", url: origin }]);
    await page.goto(taskHref);

    const unpauseRes = await page.request.patch(
      `/api/projects/${fixture.slug}/tasks/${created.number}`,
      { headers: { Origin: origin }, data: { queuePaused: false } },
    );

    expect(unpauseRes.status(), await unpauseRes.text()).toBe(200);
  });

  test("tracks stale qualification and deduplicates requalification activity after an automatic enqueue", async ({ page, baseURL }) => {
    const assigned = await seedAssignedTask(page, baseURL!);
    const { origin, created } = assigned;
    const { boardCard, workRow, taskHref, detailStatus } = assignedSurfaces(page, created);

    await qualifyAssignment(page, assigned);
    const editRes = await page.request.patch(
      `/api/projects/${fixture.slug}/tasks/${created.number}`,
      {
        headers: { Origin: origin },
        data: {
          prompt: "Updated prompt invalidating the prior qualification",
        },
      },
    );

    expect(editRes.status(), await editRes.text()).toBe(200);
    await page.goto(taskHref);
    await expect(detailStatus).toContainText("Qualification stale");

    const { submitQualification, qual2 } = await armAssignment(page, assigned, 2);
    const replay = await submitQualification();

    expect([200, 201], await replay.text()).toContain(replay.status());
    expect(await replay.json()).toEqual(await qual2.json());

    await page.goto(`/projects/${fixture.slug}`);
    await expect(
      boardCard.getByTestId("task-card-launch-status"),
    ).toHaveText("Automatic launch queued");
    await page.goto("/work");
    await expect(workRow.getByTestId("work-row-launch-status")).toHaveText("Automatic launch queued");
    await expect(workRow).toContainText("Track launch");
    await expect(workRow).not.toContainText("Launch a run");

    // Verify ZERO spurious comments were added by status transitions or settings edits
    const commentCount = await withE2EDb(
      async (pool) =>
        (
          await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM task_comments WHERE task_id=$1",
            [created.taskId],
          )
        ).rows[0].n,
    );

    expect(commentCount).toBe(0);
    const activity = await withE2EDb(async (pool) =>
      (await pool.query<{ total: number; assessments: number }>(
        `SELECT count(*)::int AS total, count(DISTINCT payload->>'qualificationId')::int AS assessments
         FROM task_activity WHERE task_id = $1 AND event_kind = 'triage_set' AND payload ? 'qualificationId'`,
        [created.taskId],
      )).rows[0],
    );

    expect(activity).toEqual({ total: 2, assessments: 2 });
  });

  test("requires same-origin consent before triage can replace an explicit assignment", async ({ page, baseURL }) => {
    const { origin, created } = await seedAssignedTask(page, baseURL!);
    // Only an explicit same-origin request may replace the protected target.
    const triageUrl = `/api/projects/${fixture.slug}/tasks/${created.number}/send-to-triage`;
    const consent = {
      allowReassignment: true,
      expectedInputRevision: 1,
      expectedTargetRevision: 1,
      idempotencyKey: randomUUID(),
    };
    const foreign = await page.request.post(triageUrl, {
      headers: { Origin: "https://foreign.example" },
      data: consent,
    });

    expect(foreign.status(), await foreign.text()).toBe(403);
    expect(await foreign.json()).toMatchObject({
      details: { reason: "launch_interactive_origin_required" },
    });
    const sameOrigin = await page.request.post(triageUrl, {
      headers: { Origin: origin },
      data: consent,
    });

    expect(sameOrigin.status(), await sameOrigin.text()).toBe(200);
  });

  test("shows a real queued launch waiting for an agent slot and binds the same request on release", async ({ page, baseURL }) => {
    const assigned = await seedAssignedTask(page, baseURL!);
    const { created, devLinkId, devAgentId } = assigned;
    const { boardCard, workRow, taskHref, detailStatus, dialog } = assignedSurfaces(page, created);

    await configureAssignment(page, assigned, { maxConcurrentRuns: 1 });
    await qualifyAssignment(page, assigned);
    const holdingRunId = randomUUID();

    await withE2EDb(async (pool) => {
      const client = await pool.connect();

      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL maister.task_launch_writer = 'v3'");
        await client.query(
          `INSERT INTO runs (
             id, project_id, run_kind, agent_kind, persistent,
             agent_id, source_agent_id, agent_link_id,
             agent_activity_snapshot, activity_sort_at, activity_timestamp_provenance,
             status, flow_version, agent_workspace, trigger_source
           ) VALUES (
             $1, $2, 'agent', 'code_delivery', false,
             $3, $3, $4,
             $5::jsonb, now(), 'verified_creation',
             'HumanWorking', 'agent', 'worktree', 'manual'
           )`,
          [
            holdingRunId,
            fixture.projectId,
            devAgentId,
            devLinkId,
            JSON.stringify({
              version: 1,
              agentId: devAgentId,
              definitionSha256: "c".repeat(64),
            }),
          ],
        );
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    });

    let requestId: string;

    try {
      await page.goto(`/projects/${fixture.slug}`);
      await openLaunch(page, "DAR-09 direct agent status");
      const posted = page.waitForResponse((response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === "/api/task-launch-intents",
      );

      await dialog.getByRole("button", { name: "Launch", exact: true }).click();
      const response = await posted;

      expect(response.status(), await response.text()).toBe(202);
      const receipt: TaskLaunchReceipt = await response.json();

      requestId = receipt.intentId;
      // V1 acceptance acknowledges the reservation. Its Location exposes the
      // live capacity reason, including when the scheduler filtered it before LIMIT.
      const location = response.headers().location;

      expect(location).toBe(`/api/task-launch-intents/${requestId}`);
      const status = await page.request.get(location);

      expect(status.status(), await status.text()).toBe(200);
      expect(await status.json()).toMatchObject({
        intentId: requestId, state: "queued", queueReason: "launch_attachment_capacity_wait",
      });
      await expect.poll(() => launchRows(created.taskId), { timeout: 30_000 }).toMatchObject([
        { id: requestId, state: "queued", run_id: null },
      ]);
      await page.goto(`/projects/${fixture.slug}`);
      await expect(
        boardCard.getByTestId("task-card-launch-status"),
      ).toHaveText("Waiting for agent concurrency slot");

      await page.goto("/work");
      await expect(workRow.getByTestId("work-row-launch-status")).toHaveText(
        "Waiting for agent slot",
      );
      await expect(workRow).toContainText("Track launch");

      await page.goto(taskHref);
      await expect(detailStatus).toHaveText(
        "Waiting for agent concurrency slot",
      );

      await page
        .getByTestId("task-primary-action")
        .getByRole("button", { name: /^(Launch|Launch Flow)/ })
        .first()
        .click();
      await expect(dialog).toBeVisible();
      await expect(
        dialog.getByTestId("task-launch-intent-status"),
      ).toContainText(
        "Waiting for a concurrency slot on the assigned project agent. This request will continue automatically.",
      );
      await page.keyboard.press("Escape");
    } finally {
      await withE2EDb(async (pool) => {
        await pool.query(
          "UPDATE runs SET status = 'Done', ended_at = now() WHERE id = $1",
          [holdingRunId],
        );
      });
    }

    await expect.poll(() => launchRows(created.taskId), { timeout: 45_000 }).toMatchObject([
      { id: requestId, run_id: expect.any(String) },
    ]);
    await page.goto(taskHref);
    await expect(detailStatus).not.toHaveText("Waiting for agent concurrency slot");
  });

  for (const initiallyEnabled of [false, true]) {
    test(`rejects a stale queue limit after another editor turns automatic launch ${initiallyEnabled ? "off" : "on"}`, async ({ page, baseURL }) => {
      const assigned = await seedAssignedTask(page, baseURL!);
      const { origin, created } = assigned;
      const endpoint = `/api/projects/${fixture.slug}/settings`;

      if (initiallyEnabled) await armAssignment(page, assigned, 1);
      await page.goto(`/projects/${fixture.slug}?tab=settings`);
      const editor = page.getByRole("region", { name: "Task queue", exact: true });
      const limit = editor.getByLabel("Max auto runs in flight");

      const save = editor.getByRole("button", { name: "Save", exact: true });
      const warning = editor.getByRole("alert").filter({ hasText: "The queue settings changed" });
      const original = initiallyEnabled
        ? { edgeDrain: false, allowAgentAutoLaunch: true, maxInFlightAuto: 2 }
        : null;

      await limit.fill("8");
      await expect(save).toBeEnabled();
      // Hold the browser's actual save in transit until the other editor
      // commits. Fresh server props can arrive while that draft is pending.
      const gate = Promise.withResolvers<void>();
      const started = page.waitForRequest((request) =>
        request.method() === "PATCH" && new URL(request.url()).pathname === endpoint,
      );

      await page.route(endpoint, async (route) => {
        await gate.promise;
        await route.continue();
      }, { times: 1 });
      await save.click();
      const attempt = await started;

      try {
        expect(attempt.postDataJSON()).toEqual({
          expectedTaskQueueSettings: original, taskQueueSettings: { ...original, maxInFlightAuto: 8 },
        });
        if (initiallyEnabled) {
          const result = await page.request.patch(endpoint, {
            headers: { Origin: origin }, data: { taskQueueSettings: null },
          });

          expect(result.status(), await result.text()).toBe(200);
        } else {
          await armAssignment(page, assigned, 1);
        }
      } finally {
        gate.resolve();
      }
      const stale = await attempt.response();

      expect(stale?.status(), await stale?.text()).toBe(409);
      expect(await stale?.json()).toMatchObject({ details: { reason: "task_queue_settings_changed" } });
      await expect(warning).toBeVisible();
      await expect(limit).toHaveValue("8");
      await expect(save).toBeDisabled();
      const state = await withE2EDb(async (pool) => (await pool.query(
        `SELECT p.task_queue_settings AS settings, t.launch_mode AS mode, t.launch_armed_at IS NOT NULL AS armed
         FROM tasks t JOIN projects p ON p.id=t.project_id WHERE t.id=$1`, [created.taskId],
      )).rows[0]);

      expect(state).toEqual({
        settings: initiallyEnabled ? null : { edgeDrain: false, allowAgentAutoLaunch: true, maxInFlightAuto: 2 },
        mode: initiallyEnabled ? null : "auto", armed: !initiallyEnabled,
      });
      await warning.getByRole("button", { name: "Load latest settings" }).click();
      await expect(limit).toHaveValue(initiallyEnabled ? "" : "2");
      await expect(warning).toBeHidden();
      await limit.fill("5");
      const saved = page.waitForResponse((response) => response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === endpoint);

      await save.click();
      const committed = await saved;

      expect(committed.request().postDataJSON().expectedTaskQueueSettings).toEqual(state.settings);
      expect(committed.status(), await committed.text()).toBe(200);
    });
  }
});

type AssignedTask = Awaited<ReturnType<typeof seedAssignedTask>>;

function assignedSurfaces(page: Page, created: AssignedTask["created"]) {
  const boardCard = page
    .getByRole("region", { name: "Task board", exact: true })
    .getByText("DAR-09 direct agent status", { exact: true })
    .locator("xpath=ancestor::article");

  const taskHref = `/projects/${fixture.slug}/tasks/${created.number}`;

  const workRow = page
    .getByRole("main")
    .getByRole("row")
    .filter({ has: page.locator(`a[href="${taskHref}"]`) });

  const detailStatus = page
    .getByRole("main")
    .getByTestId("task-detail-launch-status")
    .filter({ visible: true });

  const dialog = page.getByTestId("task-launch-dialog");

  return { boardCard, workRow, taskHref, detailStatus, dialog };
}

async function qualifyAssignment(page: Page, { origin, created }: AssignedTask): Promise<void> {
  const headSha = await git(fixture.repo, "rev-parse", "HEAD");
  const qual1 = await page.request.post(
    `/api/projects/${fixture.slug}/tasks/${created.taskId}/qualification`,
    {
      headers: { Origin: origin },
      data: {
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        requestKey: randomUUID(),
        qualification: {
          ...qualificationFixture(),
          evidenceRefs: [
            {
              id: "repo",
              kind: "repository",
              reference: `main@${headSha}:README.md`,
            },
          ],
        },
      },
    },
  );

  expect([200, 201], await qual1.text()).toContain(qual1.status());
}

async function configureAssignment(
  page: Page,
  { origin, devLinkId, devAgentId }: AssignedTask,
  settings: { taskParticipation: "automatic" } | { maxConcurrentRuns: number },
) {
  const agentsListRes = await page.request.get(
    `/api/projects/${fixture.slug}/agents`,
  );

  expect(agentsListRes.status(), await agentsListRes.text()).toBe(200);
  const agentsList = (await agentsListRes.json()) as {
    attached: Array<{ linkId: string; review: unknown }>;
  };
  const devAttached = agentsList.attached.find(
    (entry) => entry.linkId === devLinkId,
  );

  expect(devAttached?.review).toBeTruthy();

  const linkRes = await page.request.patch(
    `/api/projects/${fixture.slug}/agents/${encodeURIComponent(devAgentId)}`,
    {
      headers: { Origin: origin },
      data: {
        review: devAttached!.review,
        ...settings,
      },
    },
  );

  expect(linkRes.status(), await linkRes.text()).toBe(200);
  const linkRow = await withE2EDb(
    async (pool) =>
      (
        await pool.query<{ link_revision: number }>(
          "SELECT link_revision FROM agent_project_links WHERE id=$1",
          [devLinkId],
        )
      ).rows[0],
  );

  return linkRow;
}

async function armAssignment(page: Page, assigned: AssignedTask, expectedInputRevision: number) {
  const { origin, devLinkId, created } = assigned;
  const settingsRes = await page.request.patch(
    `/api/projects/${fixture.slug}/settings`,
    {
      headers: { Origin: origin },
      data: {
        taskQueueSettings: {
          edgeDrain: false,
          allowAgentAutoLaunch: true,
          maxInFlightAuto: 2,
        },
      },
    },
  );

  expect(settingsRes.status(), await settingsRes.text()).toBe(200);

  const linkRow = await configureAssignment(page, assigned, { taskParticipation: "automatic" });
  const headSha = await git(fixture.repo, "rev-parse", "HEAD");

  const automaticQualification = {
    expectedInputRevision,
    expectedQualificationRevision: null,
    requestKey: randomUUID(),
    qualification: {
      ...qualificationFixture(),
      evidenceRefs: [
        {
          id: "repo",
          kind: "repository",
          reference: `main@${headSha}:README.md`,
        },
      ],
    },
    routing: {
      targetKind: "agent",
      attachmentId: devLinkId,
      expectedLinkRevision: Number(linkRow.link_revision),
      enqueue: true,
    },
  };
  const submitQualification = () => page.request.post(
    `/api/projects/${fixture.slug}/tasks/${created.taskId}/qualification`,
    { headers: { Origin: origin }, data: automaticQualification },
  );
  const qual2 = await submitQualification();

  expect([200, 201], await qual2.text()).toContain(qual2.status());

  return { submitQualification, qual2 };
}

async function seedPendingSupervisor(page: Page) {
  await enableAutomaticPlacement(page);
  // A pinned, approved but disconnected host keeps source verification
  // pending without depending on the global supervisor inventory.
  const hostId = randomUUID();
  const label = `Pending source ${fixture.taskKey}`;

  await withE2EDb((pool) => drizzle(pool).transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.execute(sql`
      INSERT INTO execution_hosts (id,host_key,display_name,kind,transport)
      VALUES (${hostId},${`eh_${hostId.replaceAll("-", "")}`},${label},'outbound','{"kind":"outbound"}')
    `);
    await tx.execute(sql`
      INSERT INTO execution_host_enrollments (host_id,instance_id,store_id)
      VALUES (${hostId},${randomUUID()},${randomUUID()})
    `);
    await tx.execute(sql`
      INSERT INTO execution_host_project_grants
        (host_id,project_id,revision,approved_by_user_id,repository_id,source_revision,binding_digest)
      SELECT ${hostId},id,1,${loadBrowserBase().users.admin.id},id,execution_host_source_revision::text,repeat('a',64)
      FROM projects WHERE id = ${fixture.projectId}
    `);
  }));

  return { hostId, label };
}

async function awaitHeld(page: Page, requestId: string, reason: string): Promise<void> {
  await expect.poll(async () => {
    const response = await page.request.get(`/api/task-launch-intents/${requestId}`, {
      headers: { Accept: "application/vnd.maister.task-launch.lifecycle.v1+json" },
    });

    expect(response.status(), await response.text()).toBe(200);

    return (await response.json()).receipt;
  }, { timeout: 45_000 }).toMatchObject({ requestId, kind: "held", stateVersion: 2, reason });
}

async function cancelObserved(page: Page, region: Locator, requestId: string, stateVersion: number): Promise<void> {
  const response = page.waitForResponse(
    (result) => new URL(result.url()).pathname === `/api/task-launch-intents/${requestId}/cancel`,
  );

  await region.getByRole("button", { name: "Cancel launch" }).click();
  const result = await response;

  expect(result.request().postDataJSON()).toEqual({ expectedStateVersion: stateVersion });
  expect(result.status(), await result.text()).toBe(200);
  await expect(region.getByText("Launch cancelled", { exact: true })).toBeVisible();
}

function helperRegion(page: Page): Locator {
  return page.getByRole("region", { name: "Launch this agent for the task", exact: true });
}

async function submitHelper(page: Page) {
  const posted = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/launch"),
  );

  await helperRegion(page).getByRole("button", { name: "Launch", exact: true }).click();
  return posted;
}

async function pendingAssignedHelper(page: Page, baseURL: string) {
  const { created, devAgentId } = await seedAssignedTask(page, baseURL);
  const { hostId } = await seedPendingSupervisor(page);
  const path = `/projects/${fixture.slug}/tasks/${created.number}`;

  await page.goto(path);
  const response = await openHelper(page, devAgentId);

  expect(response.status(), await response.text()).toBe(200);
  const region = helperRegion(page);

  await chooseSelectOption(region, /Supervisor/u, { value: hostId });
  const accepted = page.waitForResponse((res) =>
    res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/launch"),
  );

  await region.getByRole("button", { name: "Launch", exact: true }).click();
  const result = await accepted;

  expect(result.status(), await result.text()).toBe(202);
  const receipt = taskLaunchV2ReceiptSchema.parse(await result.json());

  expect(receipt.kind).toBe("pendingSource");
  return { created, devAgentId, path, receipt, region };
}

async function pendingFlowTaskHelper(page: Page, baseURL: string) {
  const { devAgentId, devLinkId } = await seedProjectDeveloper(null);
  const created = await createTask(page, baseURL, "Helper on a Flow task", "Use a pinned helper");
  const { hostId, label } = await seedPendingSupervisor(page);
  const path = `/projects/${fixture.slug}/tasks/${created.number}`;

  await page.goto(path);
  const preview = await openHelper(page, devAgentId);

  expect(preview.status(), await preview.text()).toBe(200);
  await chooseSelectOption(helperRegion(page), /Supervisor/u, { value: hostId });
  const posted = await submitHelper(page);

  expect(posted.status(), await posted.text()).toBe(202);
  const receipt = taskLaunchV2ReceiptSchema.parse(await posted.json());
  const placement = { kind: "pinned", executionHostId: hostId } as const;

  expect(receipt).toMatchObject({ kind: "pendingSource", placement, stateVersion: 1 });
  return {
    devAgentId, devLinkId, path, title: created.title, previewUrl: preview.url(),
    placement, hostLabel: label, requestId: receipt.requestId, origin: new URL(baseURL).origin,
  };
}

type FlowTaskHelper = Awaited<ReturnType<typeof pendingFlowTaskHelper>>;

async function holdLaunch(page: Page, helper: Pick<FlowTaskHelper, "path" | "origin" | "requestId">): Promise<void> {
  for (const queuePaused of [true, false]) {
    const patch = await page.request.patch(`/api${helper.path}`, {
      headers: { Origin: helper.origin }, data: { queuePaused },
    });

    expect(patch.status(), await patch.text()).toBe(200);
    if (queuePaused) await awaitHeld(page, helper.requestId, "queue_paused");
  }
}

async function replaceHeldHelper(tab: Page, helper: FlowTaskHelper): Promise<void> {
  const region = helperRegion(tab);

  await region.getByRole("button", { name: "Replace launch", exact: true }).click();
  const replacement = await submitHelper(tab);

  expect(replacement.request().postDataJSON()).toMatchObject({
    replacement: { requestId: helper.requestId, expectedStateVersion: 2 },
    placement: helper.placement,
  });
  expect(replacement.status(), await replacement.text()).toBe(202);
  const receipt = taskLaunchV2ReceiptSchema.parse(await replacement.json());

  expect(receipt.requestId).not.toBe(helper.requestId);
  expect(receipt).toMatchObject({ kind: "pendingSource", placement: helper.placement });
  await cancelObserved(tab, region, receipt.requestId, 1);
}

async function openHelper(page: Page, agentId: string) {
  await page.getByRole("main").getByTestId("task-more-actions").locator("> summary").click();
  await chooseSelectOption(page, /Agent to run/u, { value: agentId });
  const response = page.waitForResponse((result) => {
    const url = new URL(result.url());

    return url.pathname === "/api/task-launch-intents/options" &&
      url.searchParams.get("helper") === "1" && url.searchParams.get("agentId") === agentId;
  });

  await page.getByRole("button", { name: "Run agent", exact: true }).click();

  return response;
}

async function enableAutomaticPlacement(page: Page): Promise<void> {
  await page.goto(`/projects/${fixture.slug}?tab=settings`);
  const settingsPath = `/api/projects/${fixture.slug}/settings/execution-host/v2`;
  const savePlacement = async () => {
    await page.getByRole("button", { name: "Default placement" }).click();
    await page
      .getByRole("option", { name: "Any eligible supervisor" })
      .click();
    const committed = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname === settingsPath,
    );

    await page.getByRole("button", { name: "Save placement" }).click();

    return committed;
  };
  let placement = await savePlacement();

  if (placement.status() === 409) {
    // The admin inventory suite can enroll an instance host between the GET and PATCH.
    expect(await placement.json()).toMatchObject({
      details: { reason: "settings_revision_mismatch" },
    });
    await page.reload();
    placement = await savePlacement();
  }
  expect(placement.status()).toBe(200);
}

async function seedProjectDeveloper(flow: string | null, workspace: "worktree" | "none" = "worktree", recommendedBase?: string) {
  const risk = workspace === "none" ? "read_only" : "standard";
  const devAgentId = `e2e-dar09-${fixture.slug.slice(-6)}:dev`;
  const devLinkId = randomUUID();
  const devPkgId = randomUUID();
  const devPkgName = `e2e-dar09-${fixture.slug.slice(-6)}`;
  const devPkgDir = path.join(fixture.root, "dar09-pkg");
  const devAgentsDir = path.join(devPkgDir, "maister-agents");
  const devAgentFile = path.join(devAgentsDir, "dev.md");
  const member = flow ? { id: flow, path: `flows/${flow}` } : null;

  await mkdir(devAgentsDir, { recursive: true });
  await writeFile(
    path.join(devPkgDir, "maister-package.yaml"),
    `schemaVersion: 1\nname: ${devPkgName}\ncompat:\n  engine_min: "3.19.0"\n`,
  );
  await writeFile(
    devAgentFile,
    [
      "---",
      "name: DAR09 Developer",
      "description: Direct task agent",
      `workspace: ${workspace}`,
      "mode: session",
      "triggers: [manual]",
      `risk_tier: ${risk}`,
      ...(workspace === "none" ? ["platform_mcp: false"] : []),
      "kind: code_delivery",
      ...(recommendedBase ? [`recommended: { branch_base: ${recommendedBase} }`] : []),
      ...(flow ? [`flow: ${flow}`] : []),
      "---",
      "Implement assigned task cleanly.",
    ].join("\n"),
  );

  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,$2,$3,'v1',$4,$5,'fixture',$2,'Installed','trusted')",
      [
        devPkgId,
        devPkgDir,
        devPkgName,
        member ? "a".repeat(40) : "c".repeat(40),
        JSON.stringify({
          spec: { schemaVersion: 1, name: devPkgName, flows: member ? [member] : [] },
          inventory: { skills: [], agents: [], platformAgents: ["dev"] },
        }),
      ],
    );
    await pool.query(
      "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
      [randomUUID(), fixture.projectId, devPkgId, devPkgName],
    );
    await pool.query(
      "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,kind) VALUES($1,$2,'v1','git','DAR09 Developer','Direct task agent',$4,'session','[\"manual\"]',$5,$3,'code_delivery')",
      [devAgentId, devPkgName, devAgentFile, workspace, risk],
    );
    await pool.query(
      "INSERT INTO agent_project_links(id,project_id,agent_id,runner_override_id,task_participation,enabled) VALUES($1,$2,$3,$4,$5,true)",
      [devLinkId, fixture.projectId, devAgentId, fixture.runnerId, flow ? "off" : "manual"],
    );
    if (member) {
      await attachFixtureFlowMember(drizzle(pool), {
        packageName: devPkgName, installedPath: devPkgDir, member, packageInstallId: devPkgId,
        revisionId: fixture.revisionId, flowId: fixture.flowId,
      });
    }
  });

  return { devLinkId, devAgentId };
}

async function seedAssignedTask(page: Page, baseURL: string, workspace: "worktree" | "none" = "worktree", recommendedBase?: string) {
  const { devLinkId, devAgentId } = await seedProjectDeveloper(null, workspace, recommendedBase);
  const origin = new URL(baseURL).origin;
  const createdRes = await page.request.post(
    `/api/projects/${fixture.slug}/tasks`,
    {
      headers: { Origin: origin },
      data: {
        title: "DAR-09 direct agent status",
        prompt: "Verify actionable manual/automatic/paused/stale states",
        executionTarget: { kind: "agent", attachmentId: devLinkId },
      },
    },
  );

  expect(createdRes.status(), await createdRes.text()).toBe(201);
  const created = (await createdRes.json()) as {
    taskId: string;
    number: number;
  };

  return { origin, devLinkId, devAgentId, created };
}

function launchControl(page: Page, title: string): Locator {
  const card = page
    .getByRole("region", { name: "Task board", exact: true })
    .getByText(title, { exact: true })
    .locator("xpath=ancestor::article");

  return card
    .getByRole("button", {
      name: /^(Launch|Run again|Запустить|Запустить снова)$/,
    })
    .first();
}

async function openLaunch(page: Page, title: string): Promise<Locator> {
  await launchControl(page, title).click();
  const dialog = page.getByTestId("task-launch-dialog");

  await expect(dialog).toBeVisible();

  return dialog;
}

async function selectPullRequestStrategy(dialog: Locator): Promise<void> {
  await dialog.getByTestId("launch-advanced-options").locator("> summary").click();
  await chooseSelectOption(dialog, /Strategy|Стратегия/u, { value: "pull_request" });
  await dialog.getByRole("button", { name: /^(Advanced|Подробнее) ▾$/u }).click();
}

async function selectManualPrWithAutomaticPromotion(dialog: Locator): Promise<void> {
  await selectPullRequestStrategy(dialog);
  await chooseSelectOption(dialog, /Promotion|Промоушен/u, { value: "auto_on_ready" });
}

async function chooseLaunchOption(
  page: Page,
  dialog: Locator,
  label: RegExp,
  option: RegExp,
): Promise<void> {
  await dialog.getByRole("button", { name: label }).first().click();
  await page.getByRole("option", { name: option }).click();
}

async function createTask(
  page: Page,
  baseURL: string,
  title: string,
  prompt: string,
): Promise<Task> {
  const response = await page.request.post(
    `/api/projects/${fixture.slug}/tasks`,
    {
      headers: { Origin: new URL(baseURL).origin },
      data: { title, prompt, flowId: fixture.flowId },
    },
  );

  expect(response.status()).toBe(201);
  const task = (await response.json()) as Omit<Task, "title">;
  const configured = await page.request.patch(
    `/api/projects/${fixture.slug}/tasks/${task.number}`,
    {
      headers: { Origin: new URL(baseURL).origin },
      data: { runnerId: fixture.runnerId, expectedRevision: 0 },
    },
  );

  expect(configured.status()).toBe(200);

  return { ...task, title };
}

async function editPrompt(
  page: Page,
  baseURL: string,
  task: Task,
  prompt: string,
): Promise<void> {
  const response = await page.request.get(
    `/api/runs/launch-options?taskId=${task.taskId}`,
  );

  expect(response.status()).toBe(200);
  const preview = (await response.json()) as { task: { revision: number } };
  const edited = await page.request.patch(
    `/api/projects/${fixture.slug}/tasks/${task.number}`,
    {
      headers: { Origin: new URL(baseURL).origin },
      data: { prompt, expectedRevision: preview.task.revision },
    },
  );

  expect(edited.status()).toBe(200);
}

async function startQualifier(
  page: Page,
  task: Task,
  baseURL: string,
  runnerId?: string,
): Promise<string> {
  const response = await page.request.post(
    `/api/projects/${fixture.slug}/agents/${encodeURIComponent(fixture.qualifierId)}/launch`,
    {
      // DB waits between launches can outlive an idle socket. Never replay a launch.
      headers: { Origin: new URL(baseURL).origin, Connection: "close" },
      data: { taskId: task.taskId, ...(runnerId ? { runnerId } : {}) },
    },
  );

  expect(response.status()).toBe(202);
  const { runId } = (await response.json()) as { runId: string };

  return runId;
}

async function completeQualifier(
  page: Page,
  task: Task,
  baseURL: string,
): Promise<void> {
  const runId = await startQualifier(page, task, baseURL);

  await expect
    .poll(
      () =>
        withE2EDb(
          async (pool) =>
            (
              await pool.query(
                "SELECT count(*)::int n FROM task_qualifications WHERE author_run_id=$1 AND publication_state='candidate'",
                [runId],
              )
            ).rows[0].n,
        ),
      { timeout: 20_000 },
    )
    .toBe(1);
  await writeFile(
    `${STUB_SESSIONS_DIR}/${runId}.qualification-release`,
    "release",
  );
  await expect
    .poll(
      () =>
        withE2EDb(
          async (pool) =>
            (await pool.query("SELECT status FROM runs WHERE id=$1", [runId]))
              .rows[0].status,
        ),
      { timeout: 20_000 },
    )
    .toBe("Done");
}

async function launchRows(taskId: string): Promise<
  Array<{
    id: string;
    basis: string;
    state: string;
    reason: string | null;
    run_id: string | null;
  }>
> {
  return withE2EDb(
    async (pool) =>
      (
        await pool.query<{
          id: string;
          basis: string;
          state: string;
          reason: string | null;
          run_id: string | null;
        }>(
          "SELECT id,basis->>'kind' AS basis,state,reason,run_id FROM task_launch_intents WHERE task_id=$1 ORDER BY accepted_at",
          [taskId],
        )
      ).rows,
  );
}

async function schedulerJob(page: Page, kind: "auto_promote"): Promise<void> {
  const due = await page.request.patch(
    `/api/admin/scheduler-jobs/${kind}.default`,
    { data: { nextRunAt: new Date(0).toISOString(), enabled: true } },
  );

  expect(due.status(), await due.text()).toBe(200);
  await tickScheduler(page, kind);
}

async function tickScheduler(page: Page, kind: "auto_promote"): Promise<void> {
  const tick = await page.request.post(`/api/cron/tick?jobKind=${kind}`, {
    headers: {
      Authorization: `Bearer ${process.env.MAISTER_CRON_TOKEN ?? "e2e-cron-token-change-me"}`,
    },
  });

  expect(tick.ok(), await tick.text()).toBe(true);
}
