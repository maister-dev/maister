import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { z } from "zod";

import { withE2EDb } from "./_seed/db";
import { loadBrowserBase, loadReviewBoard } from "./_seed/fixtures";
import { createScenarioMember, signInMember } from "./_seed/scenario-member";
import { scenarioNamespace } from "./_seed/scenario-namespace";

test("E2E-CLR-03: an addressed request appears in the recipient inbox and the recipient answers on the task", async ({
  baseURL,
  browser,
  page,
}, info) => {
  test.setTimeout(90_000);
  const fx = loadBrowserBase();
  const project = loadReviewBoard();

  await using recipient = await createScenarioMember(
    "clarification-" + scenarioNamespace(info),
  );
  await using resources = new AsyncDisposableStack();
  const membershipId = randomUUID();
  const clarificationId = randomUUID();
  const created = await page.request.post(
    `/api/projects/${project.projectSlug}/tasks`,
    {
      headers: { Origin: new URL(baseURL!).origin },
      data: {
        title: "Addressed clarification E2E",
        prompt: "Choose a region",
        flowId: project.flowId,
      },
    },
  );

  expect(created.status()).toBe(201);
  const { taskId, number: taskNumber } = z
    .object({ taskId: z.string().uuid(), number: z.number().int().positive() })
    .parse(await created.json());

  resources.defer(() =>
    withE2EDb(async (pool) => {
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    }),
  );
  const question = `Which region ${clarificationId.slice(0, 8)}?`;

  // The request route and its authority checks are exercised against Postgres
  // by IT-CLR-02/03/09. This browser test seeds its persisted result so the
  // UI path can run without starting a librarian ACP session.
  await withE2EDb(async (pool) => {
    await pool.query(
      `INSERT INTO project_members (id, project_id, user_id, role)
       VALUES ($1, $2, $3, 'member')`,
      [membershipId, project.projectId, recipient.id],
    );
    resources.defer(() =>
      withE2EDb(async (db) => {
        await db.query("DELETE FROM project_members WHERE id = $1", [
          membershipId,
        ]);
      }),
    );
    await pool.query(
      `INSERT INTO task_clarifications
         (id, task_id, seq, origin_kind, retrigger_mode, question, requester_user_id,
          recipient_user_id, reason, answer_format, blocking, status)
       VALUES ($1, $2, 1, 'user', 'none', $3, $4, $5,
               'The target is ambiguous', 'text', true, 'open')`,
      [clarificationId, taskId, question, fx.users.admin.id, recipient.id],
    );
  });

  const context = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });

  resources.defer(() => context.close());
  const recipientPage = await context.newPage();

  await signInMember(recipientPage, recipient);

  await recipientPage.goto("/inbox");
  const decision = recipientPage
    .getByRole("region", { name: /Needs your answer/ })
    .locator('[data-decision-kind="clarification"]', { hasText: question });

  await expect(decision).toBeVisible();
  await decision.getByRole("link").click();
  await recipientPage.waitForURL(
    `**/projects/${project.projectSlug}/tasks/${taskNumber}`,
    { timeout: 60_000 },
  );
  await expect(
    recipientPage.getByTestId("task-user-clarification").getByText(question),
  ).toBeVisible({ timeout: 20_000 });
  await recipientPage.getByRole("textbox", { name: "Answer" }).fill("EU");
  await recipientPage.getByRole("button", { name: "Send answer" }).click();
  await expect(
    recipientPage.getByTestId("task-user-clarification").getByText("Answered"),
  ).toBeVisible();
  await expect(
    recipientPage.getByTestId("task-user-clarification").getByText("EU"),
  ).toBeVisible();

  await recipientPage.goto("/inbox");
  await expect(decision).toHaveCount(0);
  const answer = await withE2EDb(async (pool) => {
    const result = await pool.query<{ status: string; answer: string }>(
      "SELECT status, answer FROM task_clarifications WHERE id = $1",
      [clarificationId],
    );

    return result.rows[0];
  });

  expect(answer).toEqual({ status: "answered", answer: "EU" });
});
