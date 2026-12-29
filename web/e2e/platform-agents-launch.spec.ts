// M34 (ADR-089) e2e (a): manual catalog launch from the task detail page.
// "Run agent" POSTs /api/projects/{slug}/agents/{id}/launch → an agent-kind
// run spins up against the stub supervisor (a real /sessions round-trip:
// createSession → prompt → SSE), the project page shows the run in the active
// project workspace panel, and after the spec releases the held prompt
// the run finalizes Done at the terminal choke point.

import { writeFileSync } from "node:fs";
import path from "node:path";

import { test, expect } from "@playwright/test";

import { withE2EDb, singleValue } from "./_seed/db";
import { activeMemberForCase } from "./_seed/account";
import { loadPlatformAgents } from "./_seed/fixtures";
import { holdRunnerCatalog } from "./_seed/runner-catalog";
import { chooseSelectOption } from "./_seed/select-field";
import {
  E2E_HOLD_TURN_MARKER,
  STUB_SESSIONS_DIR,
} from "./_seed/stub-supervisor";
import { launchTaskAgent, waitForSession } from "./_seed/task-agent-launch";
import { readTaskLaunchReceipt, waitForTaskLaunchRun } from "./_seed/task-launch";

test.describe.configure({ mode: "serial" });

function releaseSession(sessionId: string): void {
  for (const marker of ["turn-release", "release"]) {
    writeFileSync(
      path.join(STUB_SESSIONS_DIR, `${sessionId}.${marker}`),
      "go",
      "utf8",
    );
  }
}

test("manual agent launch: run visible with the agent chip, then finalizes Done", async ({
  page,
}) => {
  const fx = loadPlatformAgents();

  await page.goto(`/projects/${fx.projectSlug}/tasks/${fx.manualTaskNumber}`);
  const session = await launchTaskAgent(page, fx.helperAgentId);
  const runId = session.request.runId;

  try {
    expect(session.request.readOnlySession).toBe(true);
    expect(session.prompts[0].prompt).toContain(fx.agentBodyMarker);

    await page.goto(`/projects/${fx.projectSlug}?workspaces=open`);
    const panel = page.getByRole("main").getByTestId("project-workspaces");
    const activeRun = panel.locator(`[data-agent-run-id="${runId}"]`);

    await expect(activeRun.getByRole("link")).toHaveAttribute(
      "href",
      `/runs/${runId}`,
    );
  } finally {
    releaseSession(session.sessionId);
  }

  await expect
    .poll(
      () =>
        singleValue<string>(`SELECT status AS value FROM runs WHERE id = $1`, [
          runId,
        ]),
      { timeout: 30_000 },
    )
    .toBe("Done");
});

test("E2E-SR-01 create, edit, clear and execute independent scheduled requests (EN/RU)", async ({
  page,
  context,
  baseURL,
  browser,
}) => {
  test.setTimeout(180_000);
  const { scheduled, helperAgentId } = loadPlatformAgents();
  const fx = { ...scheduled, helperAgentId };
  const endpoint = `/api/projects/${fx.projectSlug}/agents/${fx.helperAgentId}`;
  const detailUrl = `/projects/${fx.projectSlug}/agents/${encodeURIComponent(fx.helperAgentId)}`;
  const requestPrefix = `Scheduled browser request A\nПроверить {{ literal }} 😀\n${E2E_HOLD_TURN_MARKER}\n`;
  const requestA = requestPrefix + "x".repeat(8000 - [...requestPrefix].length);
  const requestB = "Independent browser request B";
  let heldSessionId: string | undefined;
  const open = async (): Promise<void> => {
    await page.goto(`${detailUrl}?tab=settings`);
    await page
      .getByRole("button", { name: /^(Edit|Изменить|Редактировать)$/ })
      .click();
    await expect(page.getByRole("dialog")).toBeVisible();
  };
  const save = async (): Promise<void> => {
    const response = page.waitForResponse(
      (value) =>
        value.url().endsWith(endpoint) && value.request().method() === "PATCH",
    );

    await page
      .getByRole("dialog")
      .getByRole("button", { name: /^(Save|Сохранить)$/ })
      .click();
    const saved = await response;

    expect(saved.status(), await saved.text()).toBe(200);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  };

  try {
    await context.addCookies([
      { name: "NEXT_LOCALE", value: "en", url: baseURL! },
    ]);
    await open();
    await page.getByRole("button", { name: "+ cron", exact: true }).click();
    await page.getByRole("button", { name: "+ cron", exact: true }).click();
    await page
      .getByRole("dialog")
      .getByRole("button", {
        name: "Every day at 09:00",
        exact: true,
      })
      .nth(1)
      .click();
    const fieldA = page
      .locator("article")
      .filter({ has: page.getByText("*/30 * * * *", { exact: true }) })
      .getByRole("textbox", {
        name: /^(Request at launch|Запрос при запуске)$/,
      });
    const fieldB = page
      .locator("article")
      .filter({ has: page.getByText("0 9 * * *", { exact: true }) })
      .getByRole("textbox", {
        name: /^(Request at launch|Запрос при запуске)$/,
      });
    const fields = page.getByRole("textbox", {
      name: "Request at launch",
      exact: true,
    });

    await expect(fields).toHaveCount(2);
    await fieldA.fill("😀".repeat(8001));
    await expect(fieldA).toHaveAttribute("aria-invalid", "true");
    await expect(
      page
        .getByRole("dialog")
        .getByRole("button", { name: "Save", exact: true }),
    ).toBeDisabled();
    await fieldA.fill(requestA);
    await fieldB.fill(requestB);
    await save();
    await open();
    await expect(fieldA).toHaveValue(requestA);
    await expect(fieldB).toHaveValue(requestB);
    await fieldA.fill(" \n\t");
    await save();
    const state = await (
      await page.request.get(`/api/projects/${fx.projectSlug}/agents`)
    ).json();
    const cleared = state.attached.find(
      (row: { agent: { id: string } }) => row.agent.id === fx.helperAgentId,
    ).schedules;

    expect(
      cleared.map(
        (row: { requestAtLaunch: string | null }) => row.requestAtLaunch,
      ),
    ).toEqual(expect.arrayContaining([null, requestB]));
    await open();
    await fieldA.fill(requestA);
    await save();
    const scheduleId = cleared.find(
      (row: { cronExpr: string }) => row.cronExpr === "*/30 * * * *",
    ).id;

    await withE2EDb(async (pool) => {
      await pool.query(
        "UPDATE agent_schedules SET next_fire_at=now()-interval '1 minute' WHERE id=$1",
        [scheduleId],
      );
      await pool.query(
        "UPDATE scheduler_jobs SET next_run_at=now()-interval '1 minute',disabled_at=NULL WHERE id='agent_tick.dispatcher'",
      );
    });
    const tick = await page.request.post("/api/cron/tick?jobKind=agent_tick", {
      headers: {
        Authorization: `Bearer ${process.env.MAISTER_CRON_TOKEN ?? "e2e-cron-token-change-me"}`,
      },
    });

    expect(tick.ok()).toBe(true);
    const runId = await singleValue<string>(
      "SELECT last_run_id AS value FROM agent_schedules WHERE id=$1",
      [scheduleId],
    );

    if (!runId) throw new Error("The cron invocation has no launch receipt");
    const session = await waitForSession(
      (record) =>
        record.request.runId === runId &&
        record.prompts.some((prompt) => prompt.prompt.includes(requestA)),
    );

    heldSessionId = session.sessionId;

    expect(session.prompts[0].prompt.split(requestA)).toHaveLength(2);
    await open();
    await fieldA.fill("Changed after claim");
    await save();
    for (const locale of ["en", "ru"] as const) {
      await context.addCookies([
        { name: "NEXT_LOCALE", value: locale, url: baseURL! },
      ]);
      await page.goto(`${detailUrl}?tab=history`);
      const row = page.locator(`[data-agent-history-run-id="${runId}"]`);

      await row
        .locator("summary")
        .filter({
          hasText:
            locale === "en" ? "Scheduled request" : "Запрос по расписанию",
        })
        .click();
      await expect(row).toContainText(requestA);
      await expect(row).not.toContainText("Changed after claim");
      const layout = await row.locator("pre").evaluate((element) => {
        const container = element.closest("table")?.parentElement;

        if (!container) throw new Error("Missing history table container");

        return {
          width: container.clientWidth,
          scrollWidth: container.scrollWidth,
          requestHeight: element.getBoundingClientRect().height,
        };
      });

      expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width + 1);
      expect(layout.requestHeight).toBeGreaterThan(40);
      await open();
      await expect(fieldA).toHaveValue("Changed after claim");
    }
    releaseSession(session.sessionId);
    heldSessionId = undefined;
    await expect
      .poll(
        () =>
          singleValue<string>("SELECT status AS value FROM runs WHERE id=$1", [
            runId,
          ]),
        { timeout: 30_000 },
      )
      .toBe("Done");
    const viewer = await activeMemberForCase(test.info());

    await withE2EDb((pool) =>
      pool.query(
        "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'viewer')",
        [crypto.randomUUID(), fx.projectId, viewer.id],
      ),
    );
    const viewerContext = await browser.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
    });

    try {
      const viewerPage = await viewerContext.newPage();

      await viewerPage.goto("/login");
      await viewerPage.locator('input[name="email"]').fill(viewer.email);
      await viewerPage.locator('input[name="password"]').fill(viewer.password);
      await viewerPage.locator('form button[type="submit"]').click();
      await viewerPage.waitForURL((url) => !url.pathname.startsWith("/login"));
      const hidden = await viewerPage.request.get(`${detailUrl}?tab=history`);

      expect(await hidden.text()).not.toContain("Scheduled browser request A");
      const settingsUrl = `/projects/${fx.projectSlug}?tab=agents`;
      const hiddenSettings = await viewerPage.request.get(settingsUrl);

      expect(hiddenSettings.status()).toBe(200);
      expect(await hiddenSettings.text()).not.toContain(requestB);
      expect(
        await (await viewerPage.request.get(`/runs/${runId}`)).text(),
      ).not.toContain("Scheduled browser request A");
      const streamText = await viewerPage.evaluate(async (id) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2_000);
        let text = "";

        try {
          const response = await fetch(`/api/runs/${id}/stream?replay=true`, {
            signal: controller.signal,
          });

          if (!response.ok || !response.body)
            throw new Error(`Stream refused: ${response.status}`);
          const reader = response.body.getReader();
          const decoder = new TextDecoder();

          for (;;) {
            const chunk = await reader.read();

            if (chunk.done) break;
            text += decoder.decode(chunk.value, { stream: true });
          }
        } catch (error) {
          if (!(error instanceof DOMException && error.name === "AbortError"))
            throw error;
        } finally {
          clearTimeout(timer);
        }

        return text;
      }, runId);

      expect(streamText).not.toContain("Scheduled browser request A");
      await withE2EDb((pool) =>
        pool.query(
          "UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2",
          [fx.projectId, viewer.id],
        ),
      );
      expect(
        await (await viewerPage.request.get(`${detailUrl}?tab=history`)).text(),
      ).toContain("Scheduled browser request A");
      expect(
        await (await viewerPage.request.get(settingsUrl)).text(),
      ).toContain(requestB);
      await withE2EDb((pool) =>
        pool.query(
          "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
          [fx.projectId, viewer.id],
        ),
      );
      expect(
        await (await viewerPage.request.get(`${detailUrl}?tab=history`)).text(),
      ).not.toContain("Scheduled browser request A");
      expect(
        await (await viewerPage.request.get(settingsUrl)).text(),
      ).not.toContain(requestB);
    } finally {
      await viewerContext.close();
      await withE2EDb((pool) =>
        pool.query(
          "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
          [fx.projectId, viewer.id],
        ),
      );
    }
  } finally {
    if (heldSessionId) releaseSession(heldSessionId);
    await withE2EDb((pool) =>
      pool.query(
        "DELETE FROM agent_schedules WHERE agent_id=$1 AND project_id=$2",
        [fx.helperAgentId, fx.projectId],
      ),
    );
  }
});

test("E2E-DTA-08 enable task participation, assign agent, launch primary attempt and isolate helpers", async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const fx = loadPlatformAgents();
  const taskTitle = `Direct assigned task ${Date.now()}`;
  const heldSessions: string[] = [];

  await context.addCookies([
    { name: "NEXT_LOCALE", value: "en", url: baseURL! },
  ]);

  try {
    // 1. Enable taskParticipation = "manual" on the eligible worktree coder attachment.
    const coderDetailUrl = `/projects/${fx.projectSlug}/agents/${encodeURIComponent(fx.coderAgentId)}`;

    await page.goto(`${coderDetailUrl}?tab=settings`);
    await page
      .getByRole("button", { name: /^(Edit|Изменить|Редактировать)$/ })
      .click();
    const editDialog = page.getByRole("dialog");

    await expect(editDialog).toBeVisible();
    await chooseSelectOption(editDialog, /Direct task assignment/u, {
      value: "manual",
    });

    const patchDone = page.waitForResponse(
      (res) =>
        res
          .url()
          .endsWith(
            `/api/projects/${fx.projectSlug}/agents/${fx.coderAgentId}`,
          ) && res.request().method() === "PATCH",
    );

    await editDialog.getByRole("button", { name: "Save", exact: true }).click();
    const patchRes = await patchDone;

    expect(patchRes.status(), await patchRes.text()).toBe(200);
    await expect(editDialog).toHaveCount(0);

    await page.goto(`/projects/${fx.projectSlug}?tab=agents`);
    await expect(
      page
        .getByTestId(`agent-task-participation-${fx.coderAgentId}`)
        .filter({ visible: true }),
    ).toContainText("Task target: Manual");

    // 2. Create a new task on the Board assigned directly to the coder attachment.
    await page.goto(`/projects/${fx.projectSlug}`);
    await page.getByRole("button", { name: /New task/u }).click();
    const createDialog = page.getByRole("dialog");

    await expect(createDialog).toBeVisible();
    await createDialog.getByRole("textbox", { name: /Title/u }).fill(taskTitle);
    await createDialog
      .getByRole("textbox", { name: /Prompt/u })
      .fill(`Deliver direct agent assignment check. ${E2E_HOLD_TURN_MARKER}`);
    await chooseSelectOption(createDialog, /Execution target/u, {
      value: "agent:" + fx.coderLinkId,
    });

    const createTaskRes = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === `/api/projects/${fx.projectSlug}/tasks` &&
        res.request().method() === "POST",
    );

    await createDialog
      .getByRole("button", { name: /Create task/u })
      .click();
    const created = await createTaskRes;

    expect(created.status(), await created.text()).toBe(201);
    const createdBody = (await created.json()) as {
      taskId: string;
      number: number;
      taskKey: string;
    };
    const assignedLinkInDb = await singleValue<string | null>(
      `SELECT assigned_agent_link_id AS value FROM tasks WHERE id = $1`,
      [createdBody.taskId],
    );

    expect(assignedLinkInDb).toBe(fx.coderLinkId);
    await expect(createDialog).toHaveCount(0);

    // 3. Verify Board card and /work table display the assigned agent.
    await page.goto(`/projects/${fx.projectSlug}`);
    const card = page
      .getByRole("main")
      .locator("article")
      .filter({ hasText: taskTitle });

    await expect(card).toBeVisible();
    await expect(card).toContainText("e2e-coder");

    const taskHref = `/projects/${fx.projectSlug}/tasks/${createdBody.number}`;

    await page.goto("/work");
    const workRow = page
      .getByRole("main")
      .getByRole("row")
      .filter({ has: page.locator(`a[href="${taskHref}"]`) });

    await expect(workRow).toHaveCount(1);
    await expect(workRow).toBeVisible();
    await expect(workRow).toContainText(taskTitle);
    await expect(workRow.getByTestId("work-row-assigned-agent")).toContainText(
      "e2e-coder",
    );

    // Exercise both auxiliary workspace modes through the Task Detail widget.
    await page.goto(taskHref);

    const runHelperThroughWidget = async (
      targetAgentId: string,
      expectedStatus: "Done" | "Review",
    ) => {
      await page.getByRole("main").getByTestId("task-more-actions").locator("> summary").click();
      const picker = page.getByRole("button", { name: /Agent to run/u });

      await expect(picker).toBeVisible({ timeout: 15_000 });
      await chooseSelectOption(page, picker, { value: targetAgentId });

      const helperOptionsSeen = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/task-launch-intents/options" &&
          new URL(res.url()).searchParams.get("helper") === "1" &&
          new URL(res.url()).searchParams.get("agentId") === targetAgentId,
      );

      await page.getByRole("button", { name: "Run agent", exact: true }).click();
      if (targetAgentId === fx.coderAgentId) {
        await page.getByRole("button", { name: "Refresh status", exact: true }).click();
        await page.getByRole("button", { name: "New launch", exact: true }).click();
      }
      const helperOptionsRes = await helperOptionsSeen;

      expect(helperOptionsRes.status()).toBe(200);

      const route = `/api/projects/${fx.projectSlug}/agents/${encodeURIComponent(targetAgentId)}/launch`;
      const helperLaunchAccepted = page.waitForResponse(
        (res) => new URL(res.url()).pathname === route && res.request().method() === "POST",
      );

      await page
        .getByRole("region", { name: "Launch this agent for the task", exact: true })
        .getByRole("button", { name: "Launch", exact: true })
        .click();
      const helperReceipt = await readTaskLaunchReceipt(await helperLaunchAccepted, route);
      const helperRunId = await waitForTaskLaunchRun(helperReceipt);
      const helperSession = await waitForSession(
        (record) =>
          record.request.runId === helperRunId && record.prompts.length > 0,
      );

      heldSessions.push(helperSession.sessionId);
      releaseSession(helperSession.sessionId);

      await expect
        .poll(
          () =>
            singleValue<string>(
              `SELECT status AS value FROM runs WHERE id = $1`,
              [helperRunId],
            ),
          { timeout: 30_000 },
        )
        .toBe(expectedStatus);

      expect(
        await singleValue<string | null>(
          `SELECT execution_role AS value FROM runs WHERE id = $1`,
          [helperRunId],
        ),
      ).toBe("auxiliary");
      expect(
        await singleValue<string>(
          `SELECT status AS value FROM tasks WHERE id = $1`,
          [createdBody.taskId],
        ),
      ).toBe("Backlog");

      return { helperRunId, previewUrl: helperOptionsRes.url() };
    };

    // The completed helper receipt survives reload. Start a separate attempt explicitly.
    const { helperRunId, previewUrl } = await runHelperThroughWidget(
      fx.helperAgentId,
      "Done",
    );
    const storageKeys = await page.evaluate(() => Object.keys(sessionStorage));

    expect(storageKeys).toContain(`maister.task-launch:${createdBody.taskId}:auxiliary`);
    expect(storageKeys).not.toContain(`maister.task-launch:${createdBody.taskId}:ordinary`);
    await page.reload();
    const coderHelper = await runHelperThroughWidget(fx.coderAgentId, "Review");
    const abandoned = await page.request.post(`/api/runs/${coderHelper.helperRunId}/abandon`, { data: {} });

    expect(abandoned.status(), await abandoned.text()).toBe(200);

    // The helper receipt must not replace the primary dialog's fresh preview.
    await page.goto(`/projects/${fx.projectSlug}`);
    await using scope = new AsyncDisposableStack();

    await holdRunnerCatalog(scope);

    const cardForLaunch = page
      .getByRole("main")
      .locator("article")
      .filter({ hasText: taskTitle });
    const preview = page.waitForResponse((response) => {
      const url = new URL(response.url());

      return (
        url.pathname === "/api/runs/launch-options" &&
        url.searchParams.get("taskId") === createdBody.taskId &&
        response.request().method() === "GET"
      );
    });

    await cardForLaunch
      .getByRole("button", { name: "Launch", exact: true })
      .click();
    const launchDialog = page.getByTestId("task-launch-dialog");
    const options = await preview;

    expect(options.status()).toBe(200);
    expect(await options.json()).toMatchObject({
      assignedAgent: {
        agentId: fx.coderAgentId,
        linkId: fx.coderLinkId,
        continuationSupport: "supported",
      },
    });
    await expect(launchDialog).toBeVisible();
    await expect(launchDialog).toContainText("Assigned project agent", {
      timeout: 15_000,
    });
    await expect(launchDialog).toContainText("e2e-coder");
    await expect(launchDialog).toContainText("Runner / Model · This launch");
    await expect(launchDialog).not.toContainText(
      "Interactive mid-run questions are not supported for assigned agents yet",
    );

    const launchAccepted = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/task-launch-intents" &&
        res.request().method() === "POST",
    );

    await launchDialog
      .getByRole("button", { name: "Launch", exact: true })
      .click();
    const primaryResponse = await launchAccepted;
    const submitted: Record<string, unknown> = primaryResponse.request().postDataJSON();

    // An untouched preview must preserve the attachment's branch and policy origins.
    for (const field of ["baseBranch", "targetBranch", "deliveryPolicy", "executionPolicy"]) {
      expect(submitted).not.toHaveProperty(field);
    }
    const receipt = await readTaskLaunchReceipt(primaryResponse);
    const primaryRunId = await waitForTaskLaunchRun(receipt);
    const primarySession = await waitForSession(
      (record) =>
        record.request.runId === primaryRunId && record.prompts.length > 0,
    );

    heldSessions.push(primarySession.sessionId);

    const primaryDb = await singleValue<{
      executionRole: string | null;
      primaryAttemptNumber: number | null;
      expectedAttemptNumber: number | null;
      attachmentId: string | null;
      contractKind: string | null;
    }>(
      `SELECT json_build_object(
         'executionRole', r.execution_role,
         'primaryAttemptNumber', r.primary_attempt_number,
         'expectedAttemptNumber', (i.preparation_identity->>'taskAttemptNumber')::int,
         'attachmentId', r.execution_witness->>'attachmentId',
         'contractKind', r.result_contract->>'kind'
       ) AS value
       FROM runs r
       JOIN task_launch_intents i ON i.id = r.task_launch_intent_id
       WHERE r.id = $1`,
      [primaryRunId],
    );

    expect(primaryDb).toEqual({
      executionRole: "primary",
      primaryAttemptNumber: primaryDb?.expectedAttemptNumber,
      expectedAttemptNumber: expect.any(Number),
      attachmentId: fx.coderLinkId,
      contractKind: "agent_task",
    });
    expect(primaryDb!.primaryAttemptNumber).toBeGreaterThanOrEqual(1);

    // 5. Emit a valid complete agent_task result and release the primary session into Review.
    const resultPayload = JSON.stringify({
      schemaVersion: 1,
      outcome: "complete",
      summary: "Delivered E2E-DTA-08 direct agent task.",
      work: { summary: "Direct assigned coding work completed cleanly." },
      verification: {
        reportedChecks: [{ name: "e2e-check", status: "passed" }],
        observedChecks: [],
      },
      limitations: [],
    });

    writeFileSync(
      path.join(STUB_SESSIONS_DIR, `${primarySession.sessionId}.message.txt`),
      `\`\`\`json maister:output\n${resultPayload}\n\`\`\``,
      "utf8",
    );
    releaseSession(primarySession.sessionId);

    await expect
      .poll(
        () =>
          singleValue<string>(
            `SELECT status AS value FROM runs WHERE id = $1`,
            [primaryRunId],
          ),
        { timeout: 30_000 },
      )
      .toBe("Review");

    await expect
      .poll(
        () =>
          singleValue<string>(
            `SELECT validity AS value FROM run_results WHERE run_id = $1 ORDER BY revision DESC LIMIT 1`,
            [primaryRunId],
          ),
        { timeout: 15_000 },
      )
      .toBe("valid");

    // 6. Task detail shows only the primary attempt in history (not the auxiliary helper)
    //    and a competing ordinary launch while primary is in Review is refused with 409.
    await page.goto(
      `/projects/${fx.projectSlug}/tasks/${createdBody.number}`,
    );
    await expect(page.getByRole("main")).toContainText("e2e-coder");
    await expect(
      page.locator(`a[href="/runs/${primaryRunId}"]`).first(),
    ).toBeVisible();
    await expect(
      page.locator(`a[href="/runs/${helperRunId}"]`),
    ).toHaveCount(0);

    // Use fresh preconditions so a stale preview cannot masquerade as a reservation conflict.
    const refreshed = await page.request.get(previewUrl);

    expect(refreshed.status(), await refreshed.text()).toBe(200);
    const helperPreview = (await refreshed.json()) as {
      taskRevision: number;
      settingsToken: string;
    };
    const competingRes = await page.request.post(
      `/api/projects/${fx.projectSlug}/agents/${encodeURIComponent(fx.helperAgentId)}/launch`,
      {
        headers: {
          Origin: new URL(page.url()).origin,
          "Idempotency-Key": crypto.randomUUID(),
        },
        data: {
          taskId: createdBody.taskId,
          workspace: "none",
          expectedTaskRevision: helperPreview.taskRevision,
          expectedSettingsToken: helperPreview.settingsToken,
        },
      },
    );

    expect(competingRes.status(), await competingRes.text()).toBe(409);
    expect(await competingRes.json()).toMatchObject({
      details: {
        reason: "launch_already_reserved",
        existing: { runId: primaryRunId },
      },
    });
    expect(
      await singleValue<string>(
        `SELECT status AS value FROM tasks WHERE id = $1`,
        [createdBody.taskId],
      ),
    ).toBe("InFlight");
  } finally {
    for (const sid of heldSessions) {
      releaseSession(sid);
    }
    await withE2EDb((pool) =>
      pool.query(
        "UPDATE agent_project_links SET task_participation = 'off' WHERE id = $1",
        [fx.coderLinkId],
      ),
    );
  }
});
