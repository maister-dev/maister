import { expect } from "@playwright/test";

import { test } from "./_seed/plan-review";

test.describe("Plan-review decision requests", () => {
  test("answers a blocking decision from Inbox, keeps its parent chat, and schedules rework after the final answer", async ({
    page,
    review: fixture,
  }) => {
    const inboxProject = page.getByRole("region", {
      name: fixture.projectName,
      exact: true,
    });

    await page.goto("/inbox");

    const review = inboxProject.getByTestId("hitl-task-card");
    const position = review.getByTestId("plan-review-decision-position");
    const decision = review.getByTestId("plan-decision-card");
    const responseFor = (id: string) =>
      page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          new URL(response.url()).pathname ===
            `/api/runs/${fixture.runId}/hitl/${id}/respond`,
      );

    await expect(inboxProject).toContainText("· 3 waiting");
    await expect(review).toHaveCount(1);
    await expect(review).toHaveAttribute("data-run-id", fixture.runId);
    await expect(position).toHaveText("Decision 1 of 2");
    await review.getByRole("button", { name: "Respond" }).click();
    await expect(decision).toContainText("Choose a database");
    await decision.getByRole("radio", { name: /Postgres/ }).check();
    const first = responseFor(fixture.databaseRequestId);

    await decision.getByRole("button", { name: "Answer", exact: true }).click();
    const recorded = await first;

    expect(recorded.status()).toBe(200);
    expect(await recorded.json()).toMatchObject({
      ok: true,
      state: "awaiting-decisions",
      remainingDecisionCount: 1,
    });
    await expect(inboxProject).toContainText("· 2 waiting");
    await expect(position).toHaveText("Decision 2 of 2");
    await expect(decision).toContainText("Choose a resume mode");
    await expect(review.getByText("Choose a database")).toHaveCount(0);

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

    const answered = responseFor(fixture.resumeRequestId);

    await resumeDecision.getByRole("radio", { name: /Graph/ }).check();
    await resumeDecision
      .getByRole("button", { name: "Answer", exact: true })
      .click();
    const queued = await answered;

    expect(queued.status()).toBe(202);
    expect(await queued.json()).toMatchObject({
      ok: true,
      state: expect.stringMatching(/^(resume-queued|rework-scheduled)$/),
      remainingDecisionCount: 0,
    });

    await expect(decisionCards.filter({ visible: true })).toHaveCount(0);
    await expect(page.getByRole("main").locator("#agent-chat")).toBeHidden();
  });
});
