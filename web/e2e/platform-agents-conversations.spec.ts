import type { ConversationScope } from "@/lib/agent-conversations/inputs";

import { randomUUID } from "node:crypto";

import { expect, test, type Locator, type Page } from "@playwright/test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { z } from "zod";

import { insertAssignedTaskInTransaction } from "../test-support/assigned-task";

import { prepareConversationJourney } from "./_seed/conversation-journey";
import { withPrivateReceipt } from "./_seed/with-private-receipt";

async function expectScopeId(container: Locator, id: string): Promise<void> {
  const label = container.getByTitle(id, { exact: true }).filter({ visible: true });

  await expect(label).toHaveText(id.slice(0, 8));
}

async function expectNoScopeId(container: Locator, id: string): Promise<void> {
  await expect(container.getByTitle(id, { exact: true })).toHaveCount(0);
  await expect(container).not.toContainText(id.slice(0, 8));
}

async function openDraft(page: Page, kind: string, label: string) {
  const opener = page.getByRole("main").filter({ visible: true }).getByTestId("conversation-entry-" + kind)
    .filter({ visible: true });

  await expect(opener).toHaveAccessibleName(label);
  await opener.click();
  const panel = page.getByRole("dialog").filter({ visible: true }).getByTestId("conversation-composer");

  await expect(panel.getByRole("textbox")).toHaveValue("");
  await panel.getByRole("textbox").fill("private draft " + kind);
  expect(decodeURIComponent(page.url())).not.toContain("private draft");

  return panel;
}

test("E2E-PAE-04 opens the exact native decision from a controlled private answer and discloses a changed model", async ({
  page,
}) => {
  const main = page.getByRole("main").filter({ visible: true });
  const dialog = page.getByRole("dialog").filter({ visible: true });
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
      pairs,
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
      const [{ sources }] = z
        .object({
          turns: z.object({
            items: z
              .array(
                z.object({
                  sources: z.array(
                    z.object({
                      handle: z.string(),
                      label: z.string(),
                      revision: z.string().nullable(),
                      runId: z.string().nullable(),
                    }),
                  ),
                }),
              )
              .length(1),
          }),
        })
        .parse(await detail.json()).turns.items;
      const sourceFor = (label: string) => {
        const source = sources.find((item) => item.label === label);
        if (!source) throw new Error("Missing historical source " + label);
        return source;
      };
      const index = sourceFor("memory_index");
      const lesson = sourceFor("memory_applied");
      const handoff = sourceFor("rework");
      expect(index.revision).not.toBe(lesson.revision);
      expect(index.runId).toBe(runId);
      expect(lesson.runId).toBe(runId);
      expect(handoff.runId).not.toBe(runId);
      await page.goto(href);
      const answer = main.getByTestId("conversation-answer");

      for (const line of feedback) await expect(answer).toContainText(line);
      await expect(answer).toContainText(
        "No rationale was recorded for either review comment.",
      );
      await expect(answer).toContainText(reason);
      await main.getByTestId("conversation-context").click();
      await main.getByTestId("conversation-source-" + model).click();
      const changed = dialog.getByTestId("conversation-model-change");

      await expect(changed).toContainText("sonnet");
      await expect(changed).toContainText("configured");
      await page.keyboard.press("Escape");
      const source = dialog.getByTestId("conversation-source");
      const badges = source
        .getByTestId("conversation-memory-evidence")
        .getByRole("listitem");
      const inspectMemory = async (
        available: string,
        injected: string,
        consulted: string,
        applied: string,
      ) => {
        await main.getByTestId("conversation-source-" + index.handle).click();
        await expect(source).toContainText("Use staged deployment");
        await expect(badges).toHaveText([available, injected]);
        await page.keyboard.press("Escape");
        await main.getByTestId("conversation-source-" + lesson.handle).click();
        await expect(source).toContainText("Check release signature.");
        await expect(badges).toHaveText([available, consulted, applied]);
        await page.keyboard.press("Escape");
      };
      await inspectMemory(
        "Memory was available.",
        "Included in the context.",
        "Consultation was recorded.",
        "Evidence of application was recorded.",
      );
      await main.getByTestId("conversation-source-" + handoff.handle).click();
      await expect(source).toContainText("Cover the missing case");
      await expect(source).toContainText("Return for corrections");
      await expect(source.locator("blockquote")).toContainText('"seed":"retained_result"');
      await expect(source.getByRole("link")).toHaveAttribute(
        "href",
        "/runs/" + pairs[1].runId,
      );
      await page.keyboard.press("Escape");
      const reasonCitation = answer
        .getByRole("listitem")
        .filter({ hasText: reason })
        .getByTestId("conversation-citation");

      await reasonCitation.click();
      await dialog.getByTestId("conversation-source").getByRole("link").click();
      await expect(main.getByTestId("decision-excerpt")).toContainText(reason);
      expect(decodeURIComponent(new URL(page.url()).pathname)).toBe(
        "/work/runs/" + runId + "/decisions/choice:" + answerId,
      );
      await page.goBack();
      await expect(reasonCitation).toBeFocused();
      await page
        .context()
        .addCookies([{ name: "NEXT_LOCALE", value: "ru", url: web.url }]);
      await page.reload();
      await expect(answer).toContainText(reason);
      await main.getByTestId("conversation-context").click();
      await inspectMemory(
        "Заметка была доступна.",
        "Добавлено в контекст.",
        "Обращение к заметке зафиксировано.",
        "Есть подтверждение применения.",
      );
      await page
        .context()
        .addCookies([{ name: "NEXT_LOCALE", value: "en", url: web.url }]);

      const prefix = randomUUID();

      // Opening a decision can project the consultation event after the original prompt.
      await pool.query(
        `WITH prior AS (SELECT max(sequence) AS last_sequence FROM run_messages
          WHERE run_id=$2 AND node_attempt_id IS NULL)
        INSERT INTO run_messages(id,run_id,sequence,role,content,created_at)
        SELECT $1 || n::text, $2, prior.last_sequence+n, 'assistant','Retained message '||n::text, now()+n*interval '1 second'
        FROM prior CROSS JOIN generate_series(1,125) AS n`,
        [prefix, runId],
      );
      await page.goto(web.url + "/runs/" + runId + "#message=" + prefix + "3");
      const history = main.getByTestId("run-transcript-history")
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
    { scenario: "history" },
  );
});

async function submitContext(page: Page, scope: ConversationScope) {
  const panel = page.getByRole("dialog").filter({ visible: true }).getByTestId("conversation-composer");
  const question = "private draft " + scope.kind;
  const [preview] = await Promise.all([
    page.waitForResponse((response) =>
      response.url().endsWith("/conversations/preview"),
    ),
    panel.getByTestId("conversation-preview").click(),
  ]);
  expect(preview.status(), await preview.text()).toBe(200);
  expect(preview.request().postDataJSON()).toEqual({
    kind: "new",
    question,
    scope,
    references: [],
  });
  const [send] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/conversations") &&
        response.request().method() === "POST",
    ),
    panel.getByTestId("conversation-send").click(),
  ]);
  expect(send.status(), await send.text()).toBe(202);
  const { conversationId } = z
    .object({
      conversationId: z.string().min(1),
      disposition: z.literal("queued"),
    })
    .parse(await send.json());
  await page.waitForURL((url) =>
    url.pathname.endsWith("/conversations/" + conversationId),
  );
  const turn = page.getByRole("main").filter({ visible: true }).getByTestId("conversation-turn");
  await expect(turn).toHaveCount(1);
  await expect(turn).toContainText(question);
  await expect(turn.getByTestId("conversation-stop")).toBeVisible();
  return conversationId;
}

for (const locale of ["en", "ru"] as const) {
  test(`E2E-PAC-09 opens independent private contexts and clears revoked drafts (${locale})`, async ({
    page,
    context,
  }) => {
    const main = page.getByRole("main").filter({ visible: true });
    test.setTimeout(180_000);
    await withPrivateReceipt(
      page,
      async ({ web, base, runId, pool, conversationId, userId }) => {
        const {
          rows: [owner],
        } = await pool.query<{
          projectId: string;
          linkId: string;
          slug: string;
          originalTask: string;
        }>(
          `SELECT p.id AS "projectId",r.agent_link_id AS "linkId",p.slug,r.task_id AS "originalTask"
         FROM runs r JOIN projects p ON p.id=r.project_id WHERE r.id=$1`,
          [runId],
        );
        const { projectId, linkId, slug, originalTask } = owner;
        const taskId = randomUUID();
        const number = await drizzle(pool).transaction(async (tx) => {
          const {
            rows: [next],
          } = await tx.execute<{ number: number }>(sql`
          UPDATE projects SET next_task_number=next_task_number+1 WHERE id=${projectId}
          RETURNING next_task_number-1 AS number`);
          await insertAssignedTaskInTransaction(tx, {
            id: taskId,
            projectId,
            number: next.number,
            title: "Unattempted work",
            prompt: "Awaiting review",
            targetRevision: 1,
            targetSource: "explicit",
            assignedAgentLinkId: linkId,
          });
          return next.number;
        });
        const path = "/memories/convention.md";
        const response = await page.request.post(
          web.url + "/api" + base + "/memory/commands",
          {
            headers: { Origin: web.url },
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
          web.url +
            "/api" +
            base +
            "/memory/notes?" +
            new URLSearchParams({ path }),
        );
        expect(note.ok(), await note.text()).toBe(true);
        const { noteId, revisionId } = z
          .object({ noteId: z.string(), revisionId: z.string() })
          .parse(await note.json());

        await context.addCookies([
          { name: "NEXT_LOCALE", value: locale, url: web.url },
        ]);
        const en = locale === "en";
        const listUrl = web.url + base + "?tab=conversations";
        const memoryUrl =
          web.url +
          base +
          "?" +
          new URLSearchParams({
            tab: "memory",
            memoryNoteId: noteId,
            memoryRevision: revisionId,
          });
        const list = main.getByTestId("conversation-list");
        const openThread = async (id: string) => {
          await page.goto(listUrl);
          await list.locator(`a[href$="/conversations/${id}"]`).click();
          await page.waitForURL((url) =>
            url.pathname.endsWith("/conversations/" + id),
          );
        };
        await openThread(conversationId);
        await main.getByTestId("conversation-archive").click();
        await expect(main.getByTestId("conversation-reopen")).toBeVisible();
        await page.reload();
        await main.getByTestId("conversation-reopen").click();
        await expect(main.getByTestId("conversation-archive")).toBeVisible();
        await main.getByTestId("conversation-composer")
          .getByRole("textbox")
          .fill("Private follow-up");
        await page.goto(listUrl);
        await expect(list).toContainText(en ? "Only you" : "Только вы");

        await openDraft(
          page,
          "general",
          en ? "New conversation" : "Новый диалог",
        );
        const generalId = await submitContext(page, { kind: "general" });
        await page.goto(web.url + `/projects/${slug}/tasks/${number}`);
        const task = await openDraft(
          page,
          "task",
          en
            ? "Discuss this task · designer · Assigned, no attempts yet"
            : "Обсудить задачу · designer · Назначен, попыток ещё не было",
        );
        await expectScopeId(task, taskId);
        await expectNoScopeId(task, runId);
        const taskThread = await submitContext(page, { kind: "task", taskId });
        await page.goto(web.url + "/runs/" + runId);
        const run = await openDraft(
          page,
          "completed_attempt",
          en ? "Discuss this Run" : "Обсудить этот запуск",
        );
        await expectScopeId(run, originalTask);
        await expectScopeId(run, runId);
        const runThread = await submitContext(page, {
          kind: "completed_attempt",
          taskId: originalTask,
          runId,
        });
        await page.goto(memoryUrl);
        const label = en ? "Discuss this revision" : "Обсудить эту версию";
        await openDraft(page, "memory", label);
        const memoryThread = await submitContext(page, {
          kind: "memory",
          noteId,
          revisionId,
        });
        expect(
          new Set([
            conversationId,
            generalId,
            taskThread,
            runThread,
            memoryThread,
          ]).size,
        ).toBe(5);

        await page.goto(listUrl);
        const search = list.getByRole("searchbox");
        const found = list.locator(`a[href$="/conversations/${taskThread}"]`);
        const other = list.locator(`a[href$="/conversations/${generalId}"]`);

        await expect(other).toBeVisible();
        await search.fill("private draft task");
        await search.press("Enter");
        await expect(other).toHaveCount(0);
        await expect(found).toBeVisible();
        expect([...new URL(page.url()).searchParams.values()]).not.toContain("private draft task");
        await page.reload();
        await expect(search).toHaveValue("private draft task");
        await expect(found).toBeVisible();
        await expect(other).toHaveCount(0);
        await found.click();
        await page.waitForURL((url) => url.pathname.endsWith("/conversations/" + taskThread));
        await page.reload();
        const turn = main.getByTestId("conversation-turn");
        await expect(turn).toHaveCount(1);
        await expect(turn).toContainText("private draft task");
        await expectScopeId(turn, taskId);
        await expectNoScopeId(turn, runId);
        await expectNoScopeId(turn, revisionId);
        await expect(turn).not.toContainText("Private follow-up");
        await expect(turn.getByTestId("conversation-stop")).toBeVisible();
        await openThread(memoryThread);
        await expect(turn).toContainText("private draft memory");
        await expectScopeId(turn, noteId);
        await expectScopeId(turn, revisionId);
        await expectNoScopeId(turn, taskId);

        await page.goto(memoryUrl);
        const memory = await openDraft(page, "memory", label);
        await expectScopeId(memory, noteId);
        await expectScopeId(memory, revisionId);
        await expect(memory.getByRole("textbox")).toHaveValue(
          "private draft memory",
        );
        await expect(memory.getByTestId("conversation-preview")).toBeEnabled();
        // Revoke in flight so an SSE invalidation cannot close the draft before the click.
        await page.route(
          "**/conversations/preview",
          async (route) => {
            const { rowCount } = await pool.query(
              "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
              [projectId, userId],
            );
            expect(rowCount).toBe(1);
            await route.continue();
          },
          { times: 1 },
        );
        const [revoked] = await Promise.all([
          page.waitForResponse((res) => res.url().endsWith("/conversations/preview")),
          memory.getByTestId("conversation-preview").click(),
        ]);

        expect(revoked.status()).toBe(404);
        await expect(memory).toHaveCount(0);
        await expect(main.getByTestId("conversation-entry-memory")).toHaveCount(0);
        await expect(main.filter({ hasText: "Deployment convention" })).toHaveCount(0);
        await expect(page.getByTestId("conversation-send")).toHaveCount(0);
        const denied = await page.request.get(
          web.url +
            "/api" +
            base +
            "/conversations/" +
            memoryThread +
            "?limit=64",
        );
        expect(denied.status()).toBe(404);
      },
      {
        scenario: "journey",
        supervisorUrl: "http://127.0.0.1:1",
        controlledConversationHost: true,
        prepare: prepareConversationJourney,
      },
    );
  });
}
