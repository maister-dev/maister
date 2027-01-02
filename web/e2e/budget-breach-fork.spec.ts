import { randomUUID } from "node:crypto";

import { test, expect } from "@playwright/test";

import { expectActionAfterHydration } from "./helpers/action-hydration";
import { browserBaseURL } from "./_seed/browser-address";
import { withE2EDb } from "./_seed/db";
import { loadRunFixture } from "./_seed/run-fixtures";

test.describe.configure({ mode: "serial" });

test.describe("Budget breach fork HITL surface", () => {
  test("inbox card renders progress and the four server-provided options", async ({
    page,
  }) => {
    const fx = loadRunFixture("budgetFork");

    await page.goto("/inbox");

    const card = page
      .getByTestId("hitl-card")
      .filter({ hasText: fx.taskTitle, visible: true });

    await expect(card).toBeVisible();

    await card.locator("button[aria-expanded]").first().click();

    await expect(card.getByTestId("budget-progress")).toBeVisible();
    await expect(card.getByTestId("budget-progress")).toContainText(
      "1200 / 1000",
    );
    await expect(card.getByTestId("budget-breach-raise")).toBeVisible();
    await expect(card.getByTestId("budget-breach-restart")).toBeVisible();
    await expect(card.getByTestId("budget-breach-park")).toBeVisible();
    await expect(card.getByTestId("budget-breach-abandon")).toBeVisible();
    await expect(card.getByTestId("budget-drop-workspace")).toBeVisible();
  });

  test("run detail mirrors the budget fork controls in Russian locale", async ({
    baseURL,
    context,
    page,
  }) => {
    const fx = loadRunFixture("budgetFork");

    await context.addCookies([
      {
        name: "NEXT_LOCALE",
        value: "ru",
        url: browserBaseURL(baseURL),
      },
    ]);

    await page.goto(`/runs/${fx.runId}`);

    const panel = page
      .getByTestId("budget-breach-card")
      .filter({ visible: true });

    await expect(panel).toBeVisible();
    await expect(panel).toContainText("Превышение бюджета");
    await expect(panel.getByTestId("budget-progress")).toContainText(
      "1200 / 1000",
    );
    await expect(panel.getByTestId("budget-breach-raise")).toBeVisible();
    await expect(panel.getByTestId("budget-breach-restart")).toBeVisible();
    await expect(panel.getByTestId("budget-breach-park")).toBeVisible();
    await expect(panel.getByTestId("budget-breach-abandon")).toBeVisible();
  });

  test("a fresh Run page retries the saved restart and restores options after a stale refusal", async ({
    page,
  }) => {
    const fx = loadRunFixture("budgetFork");
    const restartLaunch = await withE2EDb(async (pool) => {
      // The confirming client disappeared before issuing a checkpoint. The
      // next viewer must recover its exact decision despite the task edit.
      const {
        rows: [task],
      } = await pool.query<{
        id: string;
        flow_id: string;
        revision: number;
      }>(
        `UPDATE tasks SET revision = revision + 1
         WHERE id = (SELECT task_id FROM runs WHERE id = $1)
         RETURNING id, flow_id, revision`,
        [fx.runId],
      );
      const request = {
        taskId: task.id,
        flowId: task.flow_id,
        relaunchOfRunId: fx.runId,
        expectedTaskRevision: task.revision - 1,
        expectedSettingsToken: "saved-before-task-edit",
      };
      const claim = await pool.query(
        `UPDATE hitl_requests SET response = $2
         WHERE id = $1 AND response IS NULL AND responded_at IS NULL`,
        [
          fx.hitlRequestId,
          {
            optionId: "restart",
            stage: "claimed",
            claimId: randomUUID(),
            checkpointCommandId: null,
            restartLaunch: request,
          },
        ],
      );

      expect(claim.rowCount).toBe(1);

      return request;
    });
    const retry = page
      .getByTestId("hitl-answer-stored")
      .getByRole("button", { name: "Retry delivery" });

    await expectActionAfterHydration(retry, () =>
      page.goto(`/runs/${fx.runId}`, { waitUntil: "commit" }),
    );
    await expect(page.getByTestId("budget-breach-abandon")).toHaveCount(0);
    const submitted = page.waitForResponse(
      (res) =>
        res
          .url()
          .endsWith(`/api/runs/${fx.runId}/hitl/${fx.hitlRequestId}/respond`) &&
        res.request().method() === "POST",
    );

    await retry.click();
    const response = await submitted;

    expect(response.request().postDataJSON()).toEqual({
      optionId: "restart",
      restartLaunch,
    });
    expect(response.status()).toBe(409);
    await expect(page.getByTestId("budget-breach-abandon")).toBeEnabled();
    await expect(retry).toHaveCount(0);
    const gate = await withE2EDb((pool) =>
      pool.query(
        "SELECT response, responded_at FROM hitl_requests WHERE id = $1",
        [fx.hitlRequestId],
      ),
    );

    expect(gate.rows).toMatchObject([
      {
        response: { stage: "failed", optionId: "restart", restartLaunch },
        responded_at: null,
      },
    ]);
  });

  test("raise submits the existing resume path", async ({
    baseURL,
    context,
    page,
  }) => {
    const fx = loadRunFixture("budgetFork");

    await context.addCookies([
      {
        name: "NEXT_LOCALE",
        value: "en",
        url: browserBaseURL(baseURL),
      },
    ]);

    const panel = page
      .getByTestId("budget-breach-card")
      .filter({ visible: true });

    const raise = panel.getByTestId("budget-breach-raise");

    await expectActionAfterHydration(raise, () =>
      page.goto(`/runs/${fx.runId}`, { waitUntil: "commit" }),
    );
    await expect(panel).toBeVisible();
    const responsePromise = page.waitForResponse(
      (response) =>
        response
          .url()
          .includes(`/api/runs/${fx.runId}/hitl/${fx.hitlRequestId}/respond`) &&
        response.request().method() === "POST",
    );

    await raise.click();

    const response = await responsePromise;

    expect(response.status()).toBe(202);
    expect(await response.json()).toMatchObject({
      ok: true,
      state: "resume-in-progress",
    });
    // The receipt precedes the worker opening the next human review.
    await expect(
      page.getByRole("region", { name: "Review workspace" }),
    ).toBeVisible({ timeout: 20_000 });
    await expect(panel).toHaveCount(0);
  });
});
