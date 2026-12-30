import { randomUUID } from "node:crypto";

import { expect, test, type Page } from "@playwright/test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { insertAssignedTaskInTransaction } from "../test-support/assigned-task";

import { acceptedConversationTarget } from "./_seed/conversation";
import { withE2EDb } from "./_seed/db";
import { withPrivateReceipt } from "./_seed/with-private-receipt";

async function openDraft(page: Page, kind: string, label: string) {
  const opener = page
    .getByTestId("conversation-entry-" + kind)
    .filter({ visible: true });

  await expect(opener).toHaveAccessibleName(label);
  await opener.click();
  const panel = page.getByTestId("conversation-composer");

  await expect(panel.getByRole("textbox")).toHaveValue("");
  await panel.getByRole("textbox").fill("private draft " + kind);
  expect(decodeURIComponent(page.url())).not.toContain("private draft");

  return panel;
}

test("E2E-PAE-04 opens the exact native decision from a controlled private answer and discloses a changed model", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await withPrivateReceipt(
    page,
    async ({
      web,
      base,
      runId,
      answerId,
      model,
      conversationId,
      feedback,
      reason,
      pool,
    }) => {
      const href = web.url + base + "/conversations/" + conversationId;

      const detail = await page.request.get(
        web.url +
          "/api" +
          base +
          "/conversations/" +
          conversationId +
          "?limit=64",
      );

      expect(detail.status()).toBe(200);
      await page.goto(href);
      const answer = page.getByTestId("conversation-answer");

      for (const line of feedback) await expect(answer).toContainText(line);
      await expect(answer).toContainText(
        "No rationale was recorded for either review comment.",
      );
      await expect(answer).toContainText(reason);
      await page.getByTestId("conversation-context").click();
      await page.getByTestId("conversation-source-" + model).click();
      const changed = page.getByTestId("conversation-model-change");

      await expect(changed).toContainText("sonnet");
      await expect(changed).toContainText("configured");
      await page.keyboard.press("Escape");
      const reasonCitation = answer
        .getByRole("listitem")
        .filter({ hasText: reason })
        .getByTestId("conversation-citation");

      await reasonCitation.click();
      await page.getByTestId("conversation-source").getByRole("link").click();
      await expect(page.getByTestId("decision-excerpt")).toContainText(reason);
      expect(decodeURIComponent(new URL(page.url()).pathname)).toBe(
        "/work/runs/" + runId + "/decisions/choice:" + answerId,
      );
      await page.goBack();
      await expect(reasonCitation).toBeFocused();
      await page.reload();
      await expect(answer).toContainText(reason);

      const prefix = randomUUID();

      await pool.query(
        `INSERT INTO run_messages(id,run_id,sequence,role,content,created_at)
        SELECT $1 || n::text, $2, n, 'assistant','Retained message '||n::text, now()+n*interval '1 second'
        FROM generate_series(1,125) AS n`,
        [prefix, runId],
      );
      await page.goto(web.url + "/runs/" + runId + "#message=" + prefix + "3");
      const history = page
        .getByTestId("run-transcript-history")
        .filter({ visible: true });

      await expect(
        history.getByText("Retained message 3", { exact: true }),
      ).toBeInViewport();
      await page.goto(web.url + "/runs/" + runId + "#message=" + randomUUID());
      await page.reload();
      await expect(
        history.getByTestId("transcript-message-unavailable"),
      ).toBeVisible();
    },
  );
});

for (const locale of ["en", "ru"] as const) {
  test(`E2E-PAC-09 opens independent private contexts and clears revoked drafts (${locale})`, async ({
    page,
    context,
    baseURL,
  }) => {
    const target = await acceptedConversationTarget(page);
    const { projectId, linkId, base, slug, runId } = target;
    const taskId = randomUUID();
    const number = target.number + 1;

    await withE2EDb((pool) =>
      drizzle(pool).transaction(async (tx) => {
        await insertAssignedTaskInTransaction(tx, {
          id: taskId,
          projectId,
          number,
          title: "Unattempted work",
          prompt: "Awaiting review",
          targetRevision: 1,
          targetSource: "explicit",
          assignedAgentLinkId: linkId,
        });
        await tx.execute(
          sql`UPDATE projects SET next_task_number=next_task_number+1 WHERE id=${projectId}`,
        );
        await tx.execute(
          sql`INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING`,
        );
        await tx.execute(
          sql`UPDATE agent_project_links SET memory_enabled=true,link_revision=link_revision+1 WHERE id=${linkId}`,
        );
      }),
    );
    const path = "/memories/convention.md";
    const response = await page.request.post(
      "/api" + base + "/memory/commands",
      {
        data: {
          command: "create",
          path,
          file_text: "Deployment convention",
          ifHash: null,
          ifRevisionId: null,
          requestKey: randomUUID(),
        },
      },
    );

    expect(response.ok(), await response.text()).toBe(true);
    const note = await page.request.get(
      "/api" + base + "/memory/notes?" + new URLSearchParams({ path }),
    );

    expect(note.ok()).toBe(true);
    const { noteId, revisionId } = (await note.json()) as {
      noteId: string;
      revisionId: string;
    };

    await context.addCookies([
      { name: "NEXT_LOCALE", value: locale, url: baseURL! },
    ]);
    const en = locale === "en";

    await page.goto(base + "?tab=conversations");
    await expect(page.getByTestId("conversation-list")).toContainText(
      en ? "Only you" : "Только вы",
    );
    await openDraft(page, "general", en ? "New conversation" : "Новый диалог");
    await page.keyboard.press("Escape");
    await page.goto(`/projects/${slug}/tasks/${number}`);
    const task = await openDraft(
      page,
      "task",
      en ? "Discuss this task" : "Обсудить задачу",
    );

    await expect(task).toContainText(taskId);
    await expect(task).not.toContainText(runId);
    await page.goto("/runs/" + runId);
    const run = await openDraft(
      page,
      "settled_run",
      en ? "Discuss this Run" : "Обсудить этот запуск",
    );

    await expect(run).toContainText(runId);
    await page.goto(
      base +
        "?" +
        new URLSearchParams({
          tab: "memory",
          memoryNoteId: noteId,
          memoryRevision: revisionId,
        }),
    );
    const memory = await openDraft(
      page,
      "memory",
      en ? "Discuss this revision" : "Обсудить эту версию",
    );

    await expect(memory).toContainText(revisionId);
    await expect(memory.getByRole("textbox")).toHaveValue(
      "private draft memory",
    );
    await expect(memory.getByTestId("conversation-preview")).toBeEnabled();
    await withE2EDb((pool) =>
      pool.query("DELETE FROM project_members WHERE project_id=$1", [
        projectId,
      ]),
    );
    await expect(memory.getByRole("textbox")).toHaveValue("");
    await expect(memory.getByTestId("conversation-preview")).toBeDisabled();
    await expect(memory.getByTestId("conversation-send")).toHaveCount(0);
  });
}
