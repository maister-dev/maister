import { expect, test } from "@playwright/test";

import { startRealSupervisor } from "../test-support/real-supervisor";
import { resolveTestWorktreesRoot } from "../test-support/worktree-test-root";

import { acceptedConversationTarget } from "./_seed/conversation";
import {
  exerciseConversationJourney,
  prepareConversationJourney,
} from "./_seed/conversation-journey";
import { withE2EDb } from "./_seed/db";
import { installedConversationJourney } from "./_seed/installed-conversation-journey";
import { withPrivateReceipt } from "./_seed/with-private-receipt";
import {
  exerciseReviewedLesson,
  prepareLessonAgents,
} from "./_seed/verified-lesson";

test("E2E-PAC-05 submits a private question and reopens the cited accepted revision via controlled ACP", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withPrivateReceipt(
    page,
    (seed) => exerciseConversationJourney(page, seed),
    {
      supervisorUrl: "http://127.0.0.1:1",
      controlledConversationHost: true,
      prepare: prepareConversationJourney,
      seedScrollFiller: true,
      scenario: "journey",
    },
  );
});

// Allocated only on an explicitly authorized, prequalified disposable install.
const liveBinding = process.env.E2E_PAC_DISPOSABLE_LIVE;

if (liveBinding !== undefined) {
  test("E2E-PAC-05 installed Linux host validates the selected revision with a live provider", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await withPrivateReceipt(
      page,
      (seed) => exerciseConversationJourney(page, seed),
      await installedConversationJourney(liveBinding),
    );
  });
}

test("E2E-PAI-03 correlates an approved lesson to a fresh assigned Run and independent verification", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const supervisor = await startRealSupervisor({
    workspaceRoots: [resolveTestWorktreesRoot("e2e", process.env)],
    fixtureAdapters: ["claude", "codex"],
    fixtureArgs: ["--verify-vault-mcp"],
  });

  try {
    await withPrivateReceipt(
      page,
      (session) => exerciseReviewedLesson(page, session),
      { supervisorUrl: supervisor.url, prepare: prepareLessonAgents },
    );
  } finally {
    await supervisor.stop();
  }
});

test("E2E-PAC-05 targets the accepted primary after cleanup and refuses unqualified execution", async ({
  page,
}) => {
  const target = await acceptedConversationTarget(page);

  await page.goto(target.base);
  const work = page.getByRole("main").filter({ visible: true }).getByTestId("agent-work");

  await work.getByTestId("agent-work-expand").click();
  const opener = work.getByTestId("conversation-entry-completed_attempt");

  await opener.click();
  const panel = page.getByRole("dialog").filter({ visible: true }).getByTestId("conversation-composer");

  await expect(panel).toContainText(target.runId);
  await expect(panel).not.toContainText(target.helperId);
  const question = "Why did you choose this approach?";

  await panel.getByRole("textbox").fill(question);
  const [preview] = await Promise.all([
    page.waitForResponse((response) =>
      response.url().endsWith("/conversations/preview"),
    ),
    panel.getByTestId("conversation-preview").click(),
  ]);

  expect(preview.request().postDataJSON()).toEqual({
    kind: "new",
    question,
    scope: {
      kind: "completed_attempt",
      taskId: target.taskId,
      runId: target.runId,
    },
    references: [],
  });
  expect(page.url()).not.toContain(target.runId);
  expect(decodeURIComponent(page.url())).not.toContain(question);
  // The stock lane has a real Supervisor with a scripted ACP adapter. This
  // cannot attest a Linux isolation tuple. Never mint a fake capability.
  expect(preview.status()).toBe(422);
  expect(["purpose_isolation_unavailable", "profile_unqualified"]).toContain(
    (await preview.json()).details?.reason,
  );
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(panel.getByTestId("conversation-send")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
  await withE2EDb(async (pool) => {
    const { rows } = await pool.query(
      "SELECT id,status FROM runs WHERE project_id=$1 ORDER BY id",
      [target.projectId],
    );

    expect(rows).toEqual(
      [target.helperId, target.runId]
        .sort()
        .map((id) => ({ id, status: "Done" })),
    );
    expect(
      (
        await pool.query(
          "SELECT id FROM project_agent_conversations WHERE project_id=$1",
          [target.projectId],
        )
      ).rowCount,
    ).toBe(0);
  });
});
