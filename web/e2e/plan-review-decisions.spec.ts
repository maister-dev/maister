import { expect, test } from "@playwright/test";

import { loadFixtures } from "./_seed/fixtures";

test.describe("Plan-review decision requests", () => {
  test("answers a blocking decision from Inbox, keeps its parent chat, and schedules rework after the final answer", async ({
    page,
  }) => {
    const fixture = loadFixtures().byKey.planReview;
    const inboxProject = page.getByRole("region", {
      name: "MAIster E2E Plan Review",
    });

    await page.goto("/inbox");

    await expect(inboxProject.getByTestId("hitl-card")).toHaveCount(3);
    const inboxDatabaseDecision = inboxProject
      .getByTestId("hitl-card")
      .filter({ hasText: "Choose a database" });

    await inboxDatabaseDecision
      .getByRole("button", { name: "Respond" })
      .click();
    await expect(
      inboxDatabaseDecision.getByTestId("plan-decision-card"),
    ).toBeVisible();
    await inboxDatabaseDecision
      .getByRole("radio", { name: /Postgres/ })
      .check();
    await inboxDatabaseDecision
      .getByRole("button", { name: "Answer", exact: true })
      .click();
    await expect(
      inboxProject
        .getByTestId("hitl-card")
        .filter({ hasText: "Choose a database" }),
    ).toHaveCount(0);

    await page.goto(`/runs/${fixture.runId}`);

    await expect(
      page.getByRole("heading", { name: fixture.taskTitle, exact: true }),
    ).toBeVisible();
    const decisionCards = page
      .getByRole("main")
      .getByTestId("plan-decision-card");
    const databaseDecision = decisionCards.filter({
      hasText: "Choose a database",
    });
    const resumeDecision = decisionCards.filter({
      hasText: "Choose a resume mode",
    });

    await expect(page.getByRole("main").locator("#agent-chat")).toBeVisible();
    await expect(decisionCards).toHaveCount(1);
    await expect(databaseDecision).toHaveCount(0);
    await expect(resumeDecision).toHaveCount(1);

    const answered = page.waitForResponse((response) => {
      const { pathname } = new URL(response.url());

      return response.request().method() === "POST" &&
        pathname.startsWith(`/api/runs/${fixture.runId}/hitl/`) &&
        pathname.endsWith("/respond");
    });

    await resumeDecision.getByRole("radio", { name: /Graph/ }).check();
    await resumeDecision
      .getByRole("button", { name: "Answer", exact: true })
      .click();
    expect((await answered).status()).toBe(202);

    await expect(decisionCards.filter({ visible: true })).toHaveCount(0);
    await expect(page.getByRole("main").locator("#agent-chat")).toBeHidden();
  });
});
