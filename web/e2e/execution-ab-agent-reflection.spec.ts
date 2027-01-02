import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";
import { z } from "zod";

import {
  prepareConversationJourney,
  releaseControlledWorkspace,
} from "./_seed/conversation-journey";
import { withPrivateReceipt } from "./_seed/with-private-receipt";

for (const locale of ["en", "ru"] as const) {
  test(`E2E-PAR-03 scopes three exact attempts and inspects a controlled comparison without autonomous follow-up (${locale})`, async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await withPrivateReceipt(
      page,
      async ({ base, web, pairs, reason, feedback, pool, conversationId }) => {
        const main = page.getByRole("main").filter({ visible: true });
        const dialog = page.getByRole("dialog").filter({ visible: true });
        const workUrl = web.url + base + "?tab=work&role=primary";

        await page
          .context()
          .addCookies([{ name: "NEXT_LOCALE", value: locale, url: web.url }]);
        await page.goto(workUrl);
        const work = main.getByTestId("agent-work");
        const start = work.getByTestId("comparison-start");

        await expect(start).toHaveAccessibleName(
          locale === "en" ? "Compare work" : "Сравнить работу",
        );
        await start.press("Enter");
        const rows = work.getByTestId("agent-work-row");

        await expect(rows).toHaveCount(3);
        const confirm = work.getByTestId("comparison-confirm");
        const entry = work.getByTestId("conversation-entry-comparison");

        for (const [index, pair] of pairs.entries()) {
          const row = rows.filter({
            has: page.locator('a[href$="/tasks/' + (index + 1) + '"]'),
          });

          await row.getByTestId("agent-work-expand").press("Enter");
          await row
            .getByTestId("comparison-pick")
            .getByRole("checkbox")
            .press("Space");
          await expect(
            work.getByTestId("comparison-selection").getByTitle(pair.runId, { exact: true }),
          ).toHaveText(pair.runId.slice(0, 8));
          await expect(entry).toHaveCount(0);
          if (index === 0) {
            await confirm.getByRole("checkbox").press("Space");
            await entry.press("Enter");
            const partial = dialog.getByTestId("conversation-composer");

            await expect(
              partial.getByTitle(pair.runId, { exact: true }),
            ).toHaveText(pair.runId.slice(0, 8));
            await expect(
              partial.getByTitle(pairs[1].runId, { exact: true }),
            ).toHaveCount(0);
            await page.keyboard.press("Escape");
            await expect(entry).toBeFocused();
          }
        }
        await confirm.getByRole("checkbox").press("Space");
        await entry.press("Enter");
        const panel = dialog.getByTestId("conversation-composer");
        const question =
          locale === "en"
            ? "Was verification always missing? Compare the feedback to the revised report."
            : "Действительно ли проверка всегда отсутствовала? Сравни отзыв с исправленным отчётом.";

        await panel.getByRole("textbox").fill(question);
        const [preview] = await Promise.all([
          page.waitForResponse((r) =>
            r.url().endsWith("/conversations/preview"),
          ),
          panel.getByTestId("conversation-preview").click(),
        ]);

        expect(preview.request().postDataJSON()).toMatchObject({
          kind: "new",
          question,
          scope: { kind: "comparison", pairs },
          references: [],
        });

        expect(preview.status(), preview.ok() ? "" : await preview.text()).toBe(
          200,
        );
        const packet = z
          .object({
            selectionDigest: z.string().regex(/^[a-f0-9]{64}$/),
            sources: z.array(
              z.object({
                runId: z.string().nullable(),
                taskId: z.string().nullable(),
                kind: z.string(),
                handle: z.string(),
                revision: z.string().nullable(),
                recordedAt: z.string().nullable(),
              }),
            ),
          })
          .parse(await preview.json());

        const reviews = pairs.map((pair) => {
          const source = packet.sources.find(
            (s) =>
              s.kind === "review" &&
              s.runId === pair.runId &&
              s.taskId === pair.taskId,
          );

          if (!source?.recordedAt)
            throw new Error("Expected one dated review for each selected Run");

          return { ...source, recordedAt: source.recordedAt };
        });
        const revised = pairs[2];
        const result = packet.sources.find(
          (s) =>
            s.kind === "result" &&
            s.runId === revised.runId &&
            s.taskId === revised.taskId,
        );

        if (!result?.recordedAt)
          throw new Error("Missing the dated accepted report");
        expect(result.revision).toBe("2");
        expect(Date.parse(result.recordedAt)).toBeGreaterThan(
          Date.parse(reviews[2].recordedAt),
        );
        const [sent] = await Promise.all([
          page.waitForResponse(
            (r) =>
              r.request().method() === "POST" &&
              r.url().endsWith("/conversations"),
          ),
          panel.getByTestId("conversation-send").click(),
        ]);

        expect(sent.status(), sent.ok() ? "" : await sent.text()).toBe(202);
        const receipt = z
          .object({
            turnId: z.string(),
            conversationId: z.string(),
            disposition: z.literal("queued"),
          })
          .parse(await sent.json());

        expect(receipt.conversationId).not.toEqual(conversationId);
        await page.waitForURL(
          web.url + base + "/conversations/" + receipt.conversationId,
        );
        await expect(main.getByTestId("conversation-stop")).toBeVisible();
        await releaseControlledWorkspace(pool, receipt.turnId);
        const answer = main.getByTestId("conversation-answer");
        const conclusion =
          locale === "en"
            ? reason
            : "После отзыва в принятый отчёт добавили сведения о проверке развёртывания. Это контрпример к утверждению, что проверку всегда пропускали.";

        await expect(answer).toContainText(conclusion, { timeout: 90_000 });
        for (const [index, pair] of pairs.entries()) {
          const button = answer.getByTestId("conversation-citation").nth(index);

          await expect(button).toHaveText(reviews[index].handle);
          await button.press("Enter");
          const source = dialog.getByTestId("conversation-source");

          await expect(source).toContainText(feedback[index]);
          await expect(source.getByTestId("conversation-source-work")).toHaveAttribute(
            "title",
            `${pair.taskId} · ${pair.runId}`,
          );
          await page.keyboard.press("Escape");
          await expect(button).toBeFocused();
        }
        const citation = answer.getByTestId("conversation-citation").nth(3);
        const corrected = "Added deployment verification.";

        await expect(citation).toHaveText(result.handle);
        await citation.press("Enter");
        const source = dialog.getByTestId("conversation-source");
        const path = "/knowledge/results/" + revised.runId + "/2";

        await expect(source).toContainText(corrected);
        await expect(source.getByTestId("conversation-source-work")).toHaveAttribute(
          "title",
          `${revised.taskId} · ${revised.runId}`,
        );
        await expect(source.getByRole("link")).toHaveAttribute("href", path);
        await source.getByRole("link").press("Enter");
        await expect(page).toHaveURL(web.url + path);
        await expect(
          main.getByRole("link", { name: revised.runId }),
        ).toBeVisible();
        const value = main
          .locator("details")
          .filter({ has: page.locator("pre", { hasText: corrected }) });

        await value.locator("summary").press("Enter");
        await expect(value.locator("pre")).toContainText(corrected);
        await page.goBack();
        await expect(citation).toBeFocused();
        // Reject a blanket rule after inspecting the separately retained revision.
        const draft =
          locale === "en"
            ? "Assume deployment verification is missing in every report."
            : "Считать, что подтверждение развёртывания отсутствует в каждом отчёте.";

        await pool.query("SELECT pg_notify('controlled_browser_retire', $1)", [
          receipt.turnId,
        ]);
        const propose = main.getByTestId("conversation-change-open");

        await expect(propose).toBeVisible({ timeout: 25_000 });
        await propose.press("Enter");
        await main.getByTestId("conversation-change-action").getByRole("button").press("Enter");
        await page.getByRole("option", {
          name: locale === "en" ? "Create a memory note" : "Создать заметку в памяти",
          exact: true,
        }).press("Enter");
        await main.getByTestId("conversation-change-path")
          .locator("input")
          .fill("/memories/deployment-verification.md");
        await main.getByTestId("conversation-change-body")
          .locator("textarea")
          .fill(draft);
        await main.getByTestId("conversation-change-rationale")
          .locator("textarea")
          .fill(
            locale === "en"
              ? "Repeated review comments."
              : "Повторяющиеся замечания.",
          );
        await main.getByTestId("conversation-change-preview").press("Enter");
        await expect(
          main.getByTestId("conversation-change-diff"),
        ).toContainText(draft);
        await expect(
          main.getByTestId("conversation-change-confirm"),
        ).toBeVisible();
        await main.getByTestId("conversation-change-dismiss").press("Enter");
        await expect(
          main.getByTestId("conversation-change-confirm"),
        ).toHaveCount(0);
        await page.goBack();
        await expect(work).toBeVisible();
        expect(new URL(page.url()).searchParams.get("role")).toBe("primary");
        await expect(rows).toHaveCount(3);
        await expect(start).toBeFocused();
        const first = rows.first();

        await first.getByTestId("agent-work-expand").press("Enter");
        await expect(first.getByTestId("agent-work-expand")).toBeFocused();
        const { rows: counts } = await pool.query(
          `SELECT
          (SELECT count(*)::int FROM project_agent_conversation_turns WHERE conversation_id<>$1) AS turns,
          (SELECT count(*)::int FROM runs WHERE agent_conversation_id<>$1) AS private_runs,
          (SELECT count(*)::int FROM execution_commands WHERE kind='session.create') AS commands,
          (SELECT count(*)::int FROM agent_memory_proposals) AS proposals,
          (SELECT count(*)::int FROM project_agent_conversation_change_receipts) AS changes,
          (SELECT count(*)::int FROM run_schedules) AS scheduled`,
          [conversationId],
        );

        expect(counts).toEqual([
          {
            turns: 1,
            private_runs: 1,
            commands: 1,
            proposals: 0,
            changes: 0,
            scheduled: 0,
          },
        ]);
        const logs = await readFile(web.logFile, "utf8");

        for (const value of [
          question,
          conclusion,
          draft,
          corrected,
          ...feedback,
        ])
          expect(logs).not.toContain(value);
      },
      {
        scenario: "comparison",
        supervisorUrl: "http://127.0.0.1:1",
        controlledConversationHost: true,
        prepare: prepareConversationJourney,
      },
    );
  });
}
