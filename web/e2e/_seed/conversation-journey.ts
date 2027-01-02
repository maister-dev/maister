import type { Page } from "@playwright/test";
import type { Pool } from "pg";
import type { RealWeb } from "../../test-support/real-web";
import type { SeededConversationEvidence } from "./conversation-evidence";

import { writeFile } from "node:fs/promises";

import { expect } from "@playwright/test";
import { z } from "zod";

import { declareWriterCapability } from "@/lib/db/writer-capability";

import { prepareLessonAgents } from "./verified-lesson";

type Seed = SeededConversationEvidence & { pool: Pool };
const target = async ({ pool, runId }: Seed) => {
  const {
    rows: [anchor],
  } = await pool.query<{
    task: string;
    taskNumber: number;
    taskKey: string;
    project: string;
    agentId: string;
    path: string;
    runner: string;
    helper: string | null;
  }>(
    `SELECT r.task_id task,t.number AS "taskNumber",p.task_key AS "taskKey",r.project_id project,
    r.source_agent_id AS "agentId",a.source_path path,i.settings_snapshot->'sessions'->0->>'runnerId' runner,
    (SELECT id FROM runs WHERE task_id=r.task_id AND execution_role='auxiliary') helper
    FROM runs r JOIN tasks t ON t.id=r.task_id JOIN projects p ON p.id=r.project_id
    JOIN agents a ON a.id=r.source_agent_id JOIN task_launch_intents i ON i.id=r.task_launch_intent_id
    WHERE r.id=$1 AND r.status='Done' AND r.execution_role='primary'
    AND NOT EXISTS(SELECT FROM workspaces w WHERE w.run_id=r.id)`,
    [runId],
  );

  if (!anchor)
    throw new Error(
      "Expected a completed primary without its original workspace",
    );

  return anchor;
};

export async function prepareConversationJourney(seed: Seed) {
  await prepareLessonAgents(seed);
  const { project, path, runner } = await target(seed);
  const policy = { network: "allowlist", destinationIds: ["anthropic-api"] };

  await writeFile(
    path,
    `---
name: designer
description: Reviews historical work
kind: code_delivery
mode: session
workspace: none
platform_mcp: true
triggers: [manual]
risk_tier: read_only
---
Answer using the retained evidence.
`,
  );
  const client = await seed.pool.connect();

  try {
    await declareWriterCapability(client);
    await client.query(
      "UPDATE platform_runtime_settings SET isolation_policy=$1,isolation_revision=1 WHERE id='singleton'",
      [policy],
    );
    await client.query(
      "UPDATE projects SET isolation_policy=$1,isolation_revision=1,default_runner_id=$2 WHERE id=$3",
      [policy, runner, project],
    );
  } finally {
    client.release();
  }
}

export async function exerciseConversationJourney(
  page: Page,
  seed: Seed & { web: RealWeb },
) {
  const { task, taskKey, taskNumber, helper } = await target(seed);
  const { runId, base, web } = seed;

  if (!helper) throw new Error("Expected a newer helper");
  await page.goto(web.url + base + "?tab=work&role=primary");
  const main = page.getByRole("main").filter({ visible: true });
  const dialog = page.getByRole("dialog").filter({ visible: true });
  const work = main.getByTestId("agent-work");
  const row = work
    .getByTestId("agent-work-row")
    .filter({ hasText: new RegExp(`\\b${taskKey}-${taskNumber}\\b`) });

  await row.getByTestId("agent-work-expand").click();
  const opener = row.getByTestId("conversation-entry-completed_attempt");
  const workUrl = page.url();

  await opener.scrollIntoViewIfNeeded();
  const scroll = await page.evaluate(() => window.scrollY);

  expect(scroll).toBeGreaterThan(0);

  await opener.click();
  const panel = dialog.getByTestId("conversation-composer");

  await expect(panel.getByTitle(runId, { exact: true })).toHaveText(
    runId.slice(0, 8),
  );
  await expect(panel.getByTitle(helper, { exact: true })).toHaveCount(0);
  const question =
    "Quote the recorded result summary exactly as a fact and cite its retained result. Do not add other facts.";

  await panel.getByRole("textbox").fill(question);
  const [preview] = await Promise.all([
    page.waitForResponse((response) =>
      response.url().endsWith("/conversations/preview"),
    ),
    panel.getByTestId("conversation-preview").click(),
  ]);

  expect(preview.status()).toBe(200);
  expect(preview.request().postDataJSON()).toEqual({
    kind: "new",
    question,
    scope: { kind: "completed_attempt", taskId: task, runId },
    references: [],
  });
  const packet = z
    .object({
      sources: z.array(
        z.object({
          handle: z.string().regex(/^E[1-9][0-9]*$/u),
          kind: z.string(),
          runId: z.string().nullable(),
          revision: z.string().nullable(),
        }),
      ),
    })
    .parse(await preview.json());
  const result = packet.sources.find((source) => source.kind === "result");

  if (!result) throw new Error("Missing accepted result in preview");
  expect(result).toMatchObject({ runId, revision: "1" });
  await expect(panel.getByTestId("conversation-review")).toContainText(
    result.handle,
  );
  await expect(panel.getByTestId("conversation-profile-comparison")).toContainText(
    runId.slice(0, 8),
  );
  const [send] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith("/conversations"),
    ),
    panel.getByTestId("conversation-send").click(),
  ]);

  expect(send.status()).toBe(202);
  const receipt = z
    .object({
      conversationId: z.string(),
      turnId: z.string(),
      disposition: z.literal("queued"),
    })
    .parse(await send.json());

  await page.waitForURL(
    web.url + base + "/conversations/" + receipt.conversationId,
  );
  const turn = main.getByTestId("conversation-turn");

  await expect(turn).toContainText(question);
  await expect(turn.getByTestId("conversation-stop")).toBeVisible();
  if (web.options.controlledConversationHost)
    await releaseControlledWorkspace(seed.pool, receipt.turnId);
  const answer = turn.getByTestId("conversation-answer");
  const citation = answer
    .getByTestId("conversation-citation")
    .filter({ hasText: new RegExp("^" + result.handle + "$", "u") });

  await expect(answer.locator("li").first()).toContainText("Report", {
    timeout: 90_000,
  });
  await expect(citation).toBeVisible();
  await page.reload();
  await expect(answer.locator("li").first()).toContainText("Report");
  await expect(citation).toBeVisible();
  await citation.click();
  const source = dialog.getByTestId("conversation-source");

  await expect(source).toContainText("Retained findings");
  await expect(source).toContainText("Report");
  await source.getByRole("link").click();
  await page.waitForURL(web.url + "/knowledge/results/" + runId + "/1");
  await expect(main.getByRole("link", { name: runId })).toBeVisible();
  await page.goBack();
  await expect(citation).toBeFocused();
  await page.goBack();
  await expect(page).toHaveURL(workUrl);
  await expect(opener).toBeFocused();
  await expect.poll(async () => Math.abs((await page.evaluate(() => window.scrollY)) - scroll)).toBeLessThanOrEqual(4);
}

export async function releaseControlledWorkspace(pool: Pool, runId: string) {
  await expect
    .poll(
      async () =>
        (
          await pool.query(
            "SELECT state FROM execution_commands WHERE run_id=$1 AND kind='workspace.prepare'",
            [runId],
          )
        ).rows[0]?.state,
    )
    .toBe("queued");
  await pool.query("SELECT pg_notify('controlled_browser_workspace',$1)", [
    runId,
  ]);
}
