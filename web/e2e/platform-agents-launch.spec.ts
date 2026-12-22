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
import { accountForCase } from "./_seed/account";
import { loadPlatformAgents } from "./_seed/fixtures";
import {
  E2E_HOLD_TURN_MARKER,
  STUB_SESSIONS_DIR,
} from "./_seed/stub-supervisor";
import { launchTaskAgent, waitForSession } from "./_seed/task-agent-launch";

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
    const viewer = await accountForCase(test.info(), {
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });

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
