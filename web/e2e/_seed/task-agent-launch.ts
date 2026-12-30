import type { Page } from "@playwright/test";
import type { StubSessionRecord } from "./session-records";
import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";

import { expect } from "@playwright/test";

import { singleValue, withE2EDb } from "./db";
import { chooseSelectOption } from "./select-field";
import { readStubSessionRecords } from "./session-records";
import { STUB_SESSIONS_DIR } from "./stub-supervisor";
import { readTaskLaunchReceipt, waitForTaskLaunchRun } from "./task-launch";

export async function waitForSession(
  predicate: (record: StubSessionRecord) => boolean,
  timeoutMs = 30_000,
): Promise<StubSessionRecord> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const match = readStubSessionRecords(STUB_SESSIONS_DIR).find(predicate);

    if (match) return match;
    if (Date.now() > deadline) {
      throw new Error("stub supervisor session record did not appear");
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

// Binding a Run precedes checkout and materialization. Start the session
// deadline only after the scheduler commits dispatch for this exact Run.
export async function waitForTaskAgentPrompt(
  runId: string,
): Promise<StubSessionRecord> {
  await expect
    .poll(
      async () => {
        const state = await singleValue<{
          dispatchedRunId: string | null;
          outcome: string | null;
          reason: string | null;
        }>(
          `SELECT json_build_object(
             'dispatchedRunId', CASE WHEN i.dispatch_committed_at IS NOT NULL
               THEN i.dispatch_receipt->>'runId' END,
             'outcome', i.terminal_outcome, 'reason', i.reason
           ) AS value
           FROM runs r JOIN task_launch_intents i ON i.id = r.task_launch_intent_id
           WHERE r.id = $1 AND i.run_id = r.id`,
          [runId],
        );

        if (state?.outcome)
          throw new Error(
            `Task agent Run ${runId} settled before its prompt: ${JSON.stringify(state)}`,
          );

        return state;
      },
      { timeout: 45_000 },
    )
    .toMatchObject({ dispatchedRunId: runId });

  return waitForSession(
    (record) => record.request.runId === runId && record.prompts.length > 0,
  );
}

export async function launchTaskAgent(
  page: Page,
  agentId: string,
  projectSlug: string,
): Promise<
  StubSessionRecord & { preview: TaskLaunchOptionsSnapshot; previewUrl: string }
> {
  await page
    .getByRole("main")
    .getByTestId("task-more-actions")
    .locator("> summary")
    .click();
  const picker = page.getByRole("button", { name: /Agent to run/u });

  await expect(picker).toBeVisible();

  return withE2EDb(async (pool) => {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      // A different spec can edit global runners. The production admission
      // contract observes this catalog at preview, acceptance and dispatch.
      await client.query("LOCK TABLE platform_acp_runners IN SHARE MODE");
      await chooseSelectOption(page, picker, { value: agentId });
      const region = page.getByRole("region", {
        name: "Launch this agent for the task",
        exact: true,
      });
      const preview = page.waitForResponse((response) => {
        const url = new URL(response.url());

        return (
          response.request().method() === "GET" &&
          url.pathname === "/api/task-launch-intents/options" &&
          url.searchParams.get("agentId") === agentId &&
          url.searchParams.get("helper") === "1"
        );
      });

      await page.getByRole("button", { name: "Run agent" }).click();
      const options = await preview;

      expect(options.status(), await options.text()).toBe(200);
      const snapshot: TaskLaunchOptionsSnapshot = await options.json();
      const endpoint = `/api/projects/${encodeURIComponent(projectSlug)}/agents/${encodeURIComponent(agentId)}/launch`;
      const accepted = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === endpoint &&
          response.request().method() === "POST",
      );

      await region.getByRole("button", { name: "Launch", exact: true }).click();

      const response = await accepted;
      const receipt = await readTaskLaunchReceipt(response, endpoint);

      expect(response.request().postDataJSON()).toMatchObject({
        taskId: snapshot.taskId,
        expectedTaskRevision: snapshot.taskRevision,
        expectedSettingsToken: snapshot.settingsToken,
        workspace: snapshot.target?.workspace,
      });
      const runId = await waitForTaskLaunchRun(receipt);
      const session = await waitForTaskAgentPrompt(runId);

      return { ...session, preview: snapshot, previewUrl: options.url() };
    } finally {
      try {
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
  });
}
