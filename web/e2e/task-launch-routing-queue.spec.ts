import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";

import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { withE2EDb } from "./_seed/db";
import {
  seedManualTaskLaunchFixture,
  type ManualTaskLaunchFixture,
} from "./_seed/manual-task-launch";
import { chooseSelectOption } from "./_seed/select-field";
import {
  cleanupManualTaskLaunchFixture,
  createTaskLaunchGatingHelpers,
} from "./_helpers/task-launch-gating-helpers";

let fixture: ManualTaskLaunchFixture;
const {
  armAssignment,
  assignedSurfaces,
  configureAssignment,
  launchRows,
  openLaunch,
  qualifyAssignment,
  seedAssignedTask,
  selectPullRequestStrategy,
} = createTaskLaunchGatingHelpers(() => fixture);

test.describe("Manual task admission: direct assignment routing and queue gating", () => {
  test.describe.configure({ mode: "default", timeout: 120_000 });
  test.beforeEach(async () => {
    fixture = await seedManualTaskLaunchFixture();
  });
  test.afterEach(async ({ request, baseURL }) => {
    await cleanupManualTaskLaunchFixture(fixture, request, baseURL!);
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
