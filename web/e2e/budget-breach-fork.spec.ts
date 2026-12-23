import { test, expect } from "@playwright/test";

import { expectActionAfterHydration } from "./helpers/action-hydration";
import { browserBaseURL } from "./_seed/browser-address";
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
