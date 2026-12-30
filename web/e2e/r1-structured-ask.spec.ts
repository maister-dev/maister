import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Locator } from "@playwright/test";

import {
  buildCompiledMcp,
  connectCompiledMcp,
} from "../../mcp/test-support/compiled-client";
import { git, initRepoWithWorktree } from "../test-support/git-fixture";
import { generateToken } from "../lib/tokens/secret";

import { browserStatePath } from "./_seed/state";
import { withE2EDb } from "./_seed/db";
import { loadAskFixtures } from "./_seed/fixtures";

async function selectLookupResult(
  input: Locator,
  option: Locator,
): Promise<void> {
  await expect(input).toHaveAttribute("aria-expanded", "true");
  await expect(option).toBeVisible();
  await option.scrollIntoViewIfNeeded();
  const optionId = await option.getAttribute("id");

  if (!optionId) throw new Error("Lookup result has no accessible ID");
  await expect(input).toBeFocused();
  await input.page().keyboard.press("ArrowDown");
  await expect(input).toHaveAttribute("aria-activedescendant", optionId);
  await input.page().keyboard.press("Enter");
  await expect(input).toHaveValue("");
  // Clearing the query can reopen suggestions after the chip is selected.
  // Leave the lookup by keyboard before addressing the next form control.
  await input.press("Escape");
  await input.press("Tab");
  await expect(input).not.toBeFocused();
  await expect(input).toHaveAttribute("aria-expanded", "false");
}

const declaration = {
  kind: "structured_ask",
  version: 1,
  sections: [
    {
      title: "Delivery",
      questions: [
        {
          id: "target",
          type: "text",
          label: "Environment",
          required: true,
          defaultValue: "canary",
        },
        {
          id: "language",
          type: "lookup",
          label: "Language",
          required: true,
          mode: "single",
          source: {
            kind: "static",
            options: [
              { id: "en", label: "English" },
              { id: "ru", label: "Russian" },
            ],
          },
        },
        {
          id: "task",
          type: "lookup",
          label: "Related task",
          required: false,
          mode: "single",
          source: { kind: "server", catalog: "tasks" },
        },
        {
          id: "order",
          type: "ranking",
          label: "Priority",
          required: true,
          items: [
            { id: "observe", label: "Observe" },
            { id: "rollout", label: "Roll out" },
          ],
        },
      ],
    },
  ],
} as const;

for (const [locale, recovery] of [["en", "browser"], ["ru", "direct"], ["en", "personal"]] as const) {
  test(`R1-10 R1-11 ${recovery === "personal" ? "E2E-EXTH-05" : recovery} shares a Structured Ask draft and shows the token answer in the ${locale} Run transcript`, async ({
    page,
    request,
    baseURL,
    browser,
  }) => {
    test.setTimeout(90_000);
    const fixtures = loadAskFixtures();
    const runId = randomUUID();
    const questionId = randomUUID();
    const attemptId = randomUUID();
    const tokenId = randomUUID();
    const token = generateToken();
    const title = `R1 release ${questionId.slice(0, 8)}`;
    const note = "Decision recorded by external tooling.";
    const workspaceRoot =
      locale === "en" ? await mkdtemp(join(tmpdir(), "r1-mcp-journey-")) : null;
    const workspace = workspaceRoot
      ? await initRepoWithWorktree(workspaceRoot)
      : null;
    const workspaceId = randomUUID();
    const artifactId = randomUUID();
    let taskTitle = "";
    let taskId = "";
    let blockedDelivery: string | undefined;

    await withE2EDb(async (pool) => {
      await pool.query(
        `INSERT INTO runs(id,project_id,task_id,flow_id,run_kind,status,flow_version,flow_revision,current_step_id)
         SELECT $1,project_id,task_id,flow_id,'flow','NeedsInput',flow_version,flow_revision,'implement'
         FROM runs WHERE id=$2`,
        [runId, fixtures.byKey.m22.runId],
      );
      const { rows: tasks } = await pool.query<{ id: string; title: string }>(
        "SELECT t.id,t.title FROM tasks t JOIN runs r ON r.task_id=t.id WHERE r.id=$1",
        [runId],
      );

      taskTitle = tasks[0]?.title ?? "";
      taskId = tasks[0]?.id ?? "";
      if (workspace) {
        const base = await git(workspace.worktreePath, "rev-parse", "HEAD");
        const { rows } = await pool.query<{ slug: string }>(
          "SELECT p.slug FROM projects p JOIN runs r ON r.project_id=p.id WHERE r.id=$1",
          [runId],
        );

        blockedDelivery = browserStatePath(
          "runtime",
          ".maister",
          rows[0].slug,
          "runs",
          runId,
          "input-implement.json",
        );
        await writeFile(
          join(workspace.worktreePath, "r1-rollout.txt"),
          "R1 verified change\n",
        );
        await pool.query(
          `INSERT INTO workspaces(id,run_id,project_id,branch,worktree_path,parent_repo_path,base_commit)
           SELECT $1,id,project_id,$2,$3,$4,$5 FROM runs WHERE id=$6`,
          [
            workspaceId,
            workspace.branch,
            workspace.worktreePath,
            workspace.repoPath,
            base,
            runId,
          ],
        );
        await pool.query(
          `INSERT INTO artifact_instances(id,run_id,kind,producer,visibility,validity,locator)
           VALUES($1,$2,'plan','runner','shared','current',$3)`,
          [
            artifactId,
            runId,
            JSON.stringify({ kind: "inline", text: "Verified evidence" }),
          ],
        );
      }
      await pool.query(
        `INSERT INTO node_attempts(id,run_id,node_id,node_type,attempt,status,started_at)
         VALUES($1,$2,'implement','ai_coding',1,'NeedsInput',now())`,
        [attemptId, runId],
      );
      await pool.query(
        `INSERT INTO hitl_requests(id,run_id,step_id,kind,schema,prompt)
         VALUES($1,$2,'implement','form',$3,$4)`,
        [
          questionId,
          runId,
          JSON.stringify({ structuredAsk: declaration }),
          title,
        ],
      );
      await pool.query(
        `INSERT INTO run_messages(id,run_id,node_attempt_id,sequence,role,content,projection_tool_key)
         VALUES($1,$2,$3,1,'system','{"kind":"structured_ask"}',$4)`,
        [randomUUID(), runId, attemptId, "structured-ask:" + questionId],
      );
      await pool.query(
        `INSERT INTO project_tokens(id,name,token_kind,owner_user_id,prefix,token_hash,scopes)
         SELECT $1,'R1 browser witness','user',id,$2,$3,$4 FROM users WHERE email=$5`,
        [
          tokenId,
          token.prefix,
          token.hash,
          JSON.stringify([
            "hitl:respond:human",
            "hitl:inbox:read",
            "hitl:read",
            "tasks:read",
            "runs:changes:read",
            "runs:artifacts:read",
          ]),
          fixtures.adminEmail,
        ],
      );
    });
    try {
      const origin = baseURL ?? "http://localhost:3111";
      const session = page.context();

      await session.addCookies([
        { name: "NEXT_LOCALE", value: locale, url: origin },
        {
          name: "theme",
          value: locale === "en" ? "light" : "dark",
          url: origin,
        },
      ]);
      await page.goto("/inbox");
      // During streaming the same card can also exist in a hidden server
      // fragment outside main. Keep both visits scoped to the active Inbox.
      const inbox = page
        .getByRole("main")
        .getByTestId("hitl-card")
        .filter({ hasText: title, visible: true });
      const disclosure = inbox.getByRole("button", { name: title });

      await expect(inbox).toHaveCount(1);
      await disclosure.click();
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
      const card = inbox.getByTestId("structured-ask-card");

      await card.getByTestId("structured-ask-recommendations").click();
      await expect(
        card.getByRole("textbox", { name: "Environment" }),
      ).toHaveValue("canary");
      await card.getByRole("textbox", { name: "Environment" }).fill("staging");
      await card.getByTestId("structured-ask-recommendations").click();
      await expect(
        card.getByRole("textbox", { name: "Environment" }),
      ).toHaveValue("staging");
      const combo = card.getByRole("combobox", { name: "Language" });

      // Open the unfiltered collection before typing. A single fill can race
      // the focus-triggered opening and reset the keyboard target.
      const english = page.getByRole("option", { name: "English" });
      const russian = page.getByRole("option", { name: "Russian" });

      await combo.focus();
      await expect(english).toBeVisible();
      await expect(russian).toBeVisible();
      // The first character narrows the list to one option. React Aria
      // clears virtual focus on every input change, even for the same list.
      await combo.press("r");
      await expect(combo).toHaveValue("r");
      await expect(english).toHaveCount(0);
      await selectLookupResult(combo, russian);
      await expect(card.getByRole("button", { name: /Russian/ })).toBeVisible();
      expect(taskTitle).toBeTruthy();
      const taskSearch = card.getByRole("combobox", { name: "Related task" });
      const taskLookupPath = `/api/runs/${runId}/hitl/${questionId}/lookup/task`;
      const [taskResults] = await Promise.all([
        page.waitForResponse((response) => {
          const url = new URL(response.url());

          return (
            url.pathname === taskLookupPath &&
            url.searchParams.get("q") === taskTitle
          );
        }),
        taskSearch.fill(taskTitle),
      ]);

      expect(taskResults.status()).toBe(200);
      await selectLookupResult(
        taskSearch,
        page.getByRole("option", { name: taskTitle, exact: true }),
      );
      const chosenTask = (view: typeof card) =>
        view.getByRole("button").filter({ hasText: taskTitle });

      await expect(chosenTask(card)).toBeVisible();
      const promote = card.getByRole("button", {
        name: locale === "en" ? "Move Roll out up" : "Поднять «Roll out»",
      });

      await promote.focus();
      await promote.press("Enter");
      await expect(card.locator("ol li").first()).toContainText("Roll out");

      const runUrl = `/runs/${runId}?node=implement&inspector=closed`;

      if (locale === "en") {
        await page.goto(`/runs/${runId}?node=implement&inspector=open`);
        const decision = page
          .getByTestId("pending-input-card")
          .filter({ visible: true });

        await expect(
          decision.getByRole("textbox", { name: "Environment" }),
        ).toHaveValue("staging");
      }
      await page.goto(runUrl);
      const transcript = page
        .getByTestId("node-transcript-panel")
        .filter({ visible: true })
        .getByTestId("run-transcript-history");
      const ask = transcript.getByTestId("structured-ask-card");

      await expect(
        ask.getByRole("textbox", { name: "Environment" }),
      ).toHaveValue("staging");
      await expect(ask.getByRole("button", { name: /Russian/ })).toBeVisible();
      await page.reload();
      await expect(ask.locator("ol li").first()).toContainText("Roll out");
      await expect(chosenTask(ask)).toBeVisible();
      await expect(
        ask.getByRole("textbox", { name: "Environment" }),
      ).toHaveValue("staging");
      const staleTab = locale === "en" ? await session.newPage() : null;

      if (staleTab) await staleTab.goto(runUrl);
      const answers = {
        target: "canary",
        language: "ru",
        order: ["rollout", "observe"],
      };

      if (workspace) {
        await buildCompiledMcp();
        const { client, close } = await connectCompiledMcp({
          baseUrl: origin,
          token: token.secret,
          ...(recovery === "personal" && { toolset: "personal-assistant" }),
        });
        const call = async (name: string, args: Record<string, unknown>) => {
          const result = await client.callTool({ name, arguments: args });

          expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
          const content = result.content as { type: string; text: string }[];

          return JSON.parse(content[0].text);
        };

        try {
          const inboxResult = await call("hitl_inbox", { limit: 50 });
          const found = inboxResult.items.find(
            (item: { hitlRequestId: string }) =>
              item.hitlRequestId === questionId,
          );

          expect(found).toMatchObject({
            runId,
            structuredAsk: { version: 1 },
            links: { diff: expect.any(String), artifacts: expect.any(String) },
          });
          const changes = await call("run_changes", { runId, workspaceId });

          expect(changes.items).toContainEqual({
            path: "r1-rollout.txt",
            status: "added",
          });
          const diff = await call("run_diff", {
            runId,
            workspaceId,
            sourceWitness: changes.sourceWitness,
            path: "r1-rollout.txt",
          });

          expect(diff.preview.text).toContain("+R1 verified change");
          expect((await call("run_artifacts", { runId })).items).toContainEqual(
            expect.objectContaining({ artifactId, validity: "current" }),
          );
          expect(
            await call("run_artifact_text", { runId, artifactId }),
          ).toMatchObject({
            preview: { text: "Verified evidence" },
          });
          const options = await call("hitl_lookup_options", {
            runId,
            hitlRequestId: questionId,
            questionId: "task",
            selectedId: [taskId],
          });

          expect(options.items).toEqual([{ id: taskId, label: taskTitle }]);
          if (!blockedDelivery)
            throw new Error("Missing fixture delivery path");
          await mkdir(blockedDelivery, { recursive: true });
          const refusal = await client.callTool({
            name: "hitl_respond",
            arguments: {
              runId,
              hitlRequestId: questionId,
              response: { answers: { ...answers, task: options.items[0].id } },
              additionalNote: note,
            },
          });

          expect(refusal.isError).toBe(true);
          const errors = refusal.content as { text: string }[];

          expect(JSON.parse(errors[0].text)).toMatchObject({
            details: { reason: "delivery_unavailable" },
          });
          await rm(blockedDelivery, { recursive: true });
          blockedDelivery = undefined;

          if (staleTab) {
            const competing = await staleTab.request.post(
              `/api/runs/${runId}/hitl/${questionId}/respond`,
              {
                headers: { Origin: new URL(baseURL!).origin },
                data: {
                  response: {
                    answers: {
                      target: "staging",
                      language: "ru",
                      order: ["rollout", "observe"],
                    },
                  },
                  additionalNote: "A competing draft from another tab.",
                },
              },
            );

            expect(competing.status()).toBe(409);
            await staleTab.close();
          }
          await page.goto("/inbox", { waitUntil: "domcontentloaded" });
          await expect(inbox).toHaveCount(1);
          await disclosure.click();
          await expect(disclosure).toHaveAttribute("aria-expanded", "true");
          await expect(
            inbox.getByTestId("structured-ask-answered"),
          ).toContainText("via API token");
          await inbox
            .getByTestId("structured-ask-answered")
            .locator("summary")
            .click();
          await expect(
            inbox
              .getByTestId("structured-ask-answered")
              .locator("dd")
              .getByText(taskTitle, { exact: true }),
          ).toBeVisible();
          await expect(inbox.getByTestId("structured-ask-card")).toHaveCount(0);
          if (recovery === "personal") {
            const identity = { runId, hitlRequestId: questionId };
            const receipt = await call("hitl_answer_get", identity);
            expect(receipt).toMatchObject({ delivery: "failed", retryAllowed: true });
            const retry = await call("hitl_delivery_retry", { ...identity, acceptedId: receipt.acceptedId });
            expect(retry).toMatchObject({ acceptedId: receipt.acceptedId, delivery: "delivered", retryAllowed: false });
            await page.reload();
          } else {
            const [delivery] = await Promise.all([
              page.waitForResponse(
                (response) =>
                  response.request().method() === "POST" &&
                  new URL(response.url()).pathname ===
                    `/api/runs/${runId}/hitl/${questionId}/respond`,
              ),
              inbox.getByRole("button", { name: "Retry delivery" }).click(),
            ]);

            expect(delivery.status()).toBe(200);
          }
          await expect(
            page.getByRole("heading", { name: "Inbox", level: 1 }),
          ).toBeVisible();
          await expect(inbox).toHaveCount(0);
          await page.goto(runUrl);
        } finally {
          await close();
        }
      } else {
        const response = await request.post(
          `/api/v1/ext/runs/${runId}/hitl/${questionId}/respond`,
          {
            headers: { authorization: `Bearer ${token.secret}` },
            data: { response: { answers }, additionalNote: note },
          },
        );

        expect(response.status(), await response.text()).toBe(200);
      }
      const answered = transcript.getByTestId("structured-ask-answered");

      await expect(answered).toContainText(note, { timeout: 15_000 });
      await page.reload();
      await expect(answered).toContainText(note);
      await expect(
        answered.getByText(locale === "en" ? "via API token" : /API-токен/i),
      ).toBeVisible();
      await expect(answered.locator("summary")).toContainText("canary");
      await expect(answered).not.toHaveAttribute("open", "");
      await answered.locator("summary").click();
      await expect(
        answered.locator("dd").getByText("Roll out").first(),
      ).toBeVisible();

      if (locale === "en") {
        const reviewer = fixtures.users.member;
        const reviewPrompt = "Approve the next rollout stage?";

        await withE2EDb((pool) =>
          pool.query(
            `INSERT INTO hitl_requests
             (id,run_id,step_id,kind,prompt,schema,response,decision,created_at,
              responded_at,answer_attribution,additional_note)
             SELECT gen_random_uuid()::text,$1,'review','human',
                    CASE WHEN n = 0 THEN $2 ELSE 'Previous review ' || n END,
                    '{"review":true}','{"decision":"approve"}','approve',
                    now() - n * interval '1 day',now() - n * interval '1 day',$3,
                    CASE WHEN n = 0 THEN 'Proceed with the rollout.' END
             FROM generate_series(0,11) AS n`,
            [
              runId,
              reviewPrompt,
              JSON.stringify({
                version: 1,
                answeredVia: "session",
                ownerUserId: reviewer.id,
              }),
            ],
          ),
        );
        await page.goto(`/runs/${runId}?node=implement&inspector=open`);
        const inspector = page
          .getByTestId("run-shell-inspector")
          .filter({ visible: true });
        const decisionsLink = inspector.getByRole("link", {
          name: "Human decisions",
        });

        await expect(decisionsLink).toBeVisible();
        await Promise.all([
          page.waitForURL(`/work/runs/${runId}/decisions`),
          decisionsLink.click(),
        ]);
        const history = page.getByRole("main").filter({ visible: true });
        const tokenAnswer = history.getByTestId("structured-ask-answered");

        await expect(tokenAnswer).toContainText(
          `Answered by ${fixtures.users.admin.name}`,
        );
        await expect(tokenAnswer).toContainText("via API token");
        await expect(tokenAnswer).toContainText(note);
        await tokenAnswer.locator("summary").click();
        await expect(
          tokenAnswer.locator("dd").getByText(taskTitle, { exact: true }),
        ).toBeVisible();

        const review = history
          .getByRole("article")
          .filter({ hasText: reviewPrompt });

        await expect(review).toContainText("Approve");
        await expect(review).toContainText(`Answered by ${reviewer.name}`);
        await expect(review).toContainText("Proceed with the rollout.");
        await expect(review.getByText("via API token")).toHaveCount(0);
        await expect(
          history.getByText("Previous review 11", { exact: true }),
        ).toHaveCount(0);
        await history.getByRole("link", { name: "Older decisions" }).click();
        await expect(
          history.getByText("Previous review 11", { exact: true }),
        ).toBeVisible();
        await expect(
          history.getByText("Previous review 10", { exact: true }),
        ).toHaveCount(0);

        const viewer = await browser.newContext({
          storageState: { cookies: [], origins: [] },
        });

        try {
          const viewerPage = await viewer.newPage();
          const { viewerEmail, viewerPassword } = fixtures.byKey.m22;

          await viewerPage.goto(`${origin}/login`);
          await viewerPage.locator('input[name="email"]').fill(viewerEmail);
          await viewerPage
            .locator('input[name="password"]')
            .fill(viewerPassword);
          await viewerPage.locator('form button[type="submit"]').click();
          await viewerPage.waitForURL(
            (url) => !url.pathname.startsWith("/login"),
          );
          await viewerPage.goto(`${origin}/work/runs/${runId}/decisions`);
          await expect(
            viewerPage.getByRole("heading", { name: "Human decisions" }),
          ).toHaveCount(0);
          await expect(viewerPage.getByText(reviewPrompt)).toHaveCount(0);
        } finally {
          await viewer.close();
        }
      }
    } finally {
      await withE2EDb(async (pool) => {
        await pool.query("DELETE FROM runs WHERE id=$1", [runId]);
        await pool.query("DELETE FROM project_tokens WHERE id=$1", [tokenId]);
      });
      if (blockedDelivery)
        await rm(blockedDelivery, { recursive: true, force: true });
      if (workspaceRoot)
        await rm(workspaceRoot, { recursive: true, force: true });
    }
  });
}

test("R1-11 answers the Space assistant question at its original message", async ({
  page,
}) => {
  const title = "Review the Space rollout";
  const requester = loadAskFixtures().adminEmail;
  const created = await page.request.post("/api/space-discussions", {
    headers: { "Idempotency-Key": randomUUID() },
    data: { scopeKind: "unbound", title: "R1 rollout discussion" },
  });

  expect(created.status()).toBe(201);
  const { discussion } = (await created.json()) as {
    discussion: { id: string };
  };
  const source = randomUUID();
  const trigger = randomUUID();
  const turn = randomUUID();

  try {
    await withE2EDb(async (pool) => {
      await pool.query(
        "INSERT INTO space_discussion_messages (id,discussion_id,seq,role,author_user_id,scope_generation,context_epoch,body) SELECT $1,$2,1,'user',id,1,1,'Review rollout order' FROM users WHERE email=$3",
        [trigger, discussion.id, requester],
      );
      await pool.query(
        "INSERT INTO space_discussion_turns (id,discussion_id,trigger_message_id,requested_by_user_id,status,scope_generation,context_epoch,finished_at) SELECT $1,$2,$3,id,'completed',1,1,now() FROM users WHERE email=$4",
        [turn, discussion.id, trigger, requester],
      );
      const question = {
        question: title,
        schema: {
          ...declaration,
          sections: [
            {
              title: "Launch",
              questions: [
                {
                  id: "pilot",
                  type: "boolean",
                  label: "Start with the pilot",
                  required: true,
                  recommended: true,
                },
              ],
            },
          ],
        },
      };

      await pool.query(
        "INSERT INTO space_discussion_messages (id,discussion_id,seq,role,scope_generation,context_epoch,body,turn_id,structured_ask,structured_ask_recipient_id) SELECT $1,$2,2,'assistant',1,1,'I need a rollout decision.', $3,$4,id FROM users WHERE email=$5",
        [source, discussion.id, turn, JSON.stringify(question), requester],
      );
      await pool.query(
        "UPDATE space_discussion_turns SET response_message_id=$1 WHERE id=$2",
        [source, turn],
      );
    });
    await page.goto(`/product/discussions/${discussion.id}`);
    const card = page
      .getByTestId("structured-ask-card")
      .filter({ hasText: title });

    await card.getByTestId("structured-ask-recommendations").click();
    await card
      .getByRole("textbox", { name: "Additional note" })
      .fill("Observe the pilot first.");
    const accepted = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith(
          `/messages/${source}/question/answer`,
        ) && response.request().method() === "POST",
    );

    await card.getByRole("button", { name: "Submit answer" }).click();
    expect((await accepted).status()).toBe(202);
    await expect(
      page.getByTestId("structured-ask-answered").filter({ hasText: title }),
    ).toContainText("Observe the pilot first.");
    await page.getByTestId("librarian-trigger").click();
    const drawer = page.getByTestId("librarian-panel");

    await expect(
      drawer.getByTestId("librarian-space-context-badge"),
    ).toBeVisible();
    await expect(
      drawer.getByTestId("structured-ask-answered").filter({ hasText: title }),
    ).toContainText("Observe the pilot first.");
    const receipts = await withE2EDb(
      async (pool) =>
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM space_discussion_messages WHERE discussion_id=$1 AND ask_response_to_id=$2",
            [discussion.id, source],
          )
        ).rows[0].count,
    );

    expect(receipts).toBe(1);
  } finally {
    await withE2EDb((pool) =>
      pool.query("DELETE FROM space_discussions WHERE id=$1", [discussion.id]),
    );
  }
});

test("R1-11 renders retained answers in the Agent and Scratch conversation entry points", async ({
  page,
}) => {
  const { m22, scratchDetail } = loadAskFixtures().byKey;
  const agent = randomUUID();
  const scratch = randomUUID();
  const answers = {
    answers: {
      target: "canary",
      language: "ru",
      order: ["observe", "rollout"],
    },
  };

  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO runs(id,project_id,run_kind,status,flow_version,agent_workspace) SELECT $1,project_id,'agent','Done','v1','none' FROM runs WHERE id=$2",
      [agent, m22.runId],
    );
    await pool.query(
      "INSERT INTO runs(id,project_id,run_kind,status,flow_version,created_by_user_id) SELECT $1,project_id,'scratch','Running','scratch',created_by_user_id FROM scratch_runs WHERE run_id=$2",
      [scratch, scratchDetail.scratchRunId],
    );
    await pool.query(
      "INSERT INTO scratch_runs(run_id,project_id,name,initial_prompt,work_mode,reasoning_effort,plan_mode,base_branch,base_commit,target_branch,dialog_status,created_by_user_id) SELECT $1,project_id,'R1 Scratch history',initial_prompt,work_mode,reasoning_effort,plan_mode,base_branch,base_commit,target_branch,'WaitingForUser',created_by_user_id FROM scratch_runs WHERE run_id=$2",
      [scratch, scratchDetail.scratchRunId],
    );
    for (const [runId, title] of [
      [agent, "Agent rollout answer"],
      [scratch, "Scratch rollout answer"],
    ]) {
      const id = randomUUID();

      await pool.query(
        "INSERT INTO hitl_requests(id,run_id,step_id,kind,schema,prompt,response,responded_at) VALUES ($1,$2,'ask','form',$3,$4,$5,now())",
        [
          id,
          runId,
          JSON.stringify({ structuredAsk: declaration }),
          title,
          JSON.stringify(answers),
        ],
      );
      await pool.query(
        "INSERT INTO run_messages(id,run_id,sequence,role,content,projection_tool_key) VALUES ($1,$2,1,'system','{}',$3)",
        [randomUUID(), runId, "structured-ask:" + id],
      );
    }
  });
  try {
    await page.goto(`/runs/${agent}`);
    await expect(
      page
        .getByTestId("agent-run-transcript")
        .getByTestId("run-transcript-history")
        .filter({ visible: true })
        .getByTestId("structured-ask-answered")
        .filter({ hasText: "Agent rollout answer" }),
    ).toContainText("canary");
    await page.goto(`/scratch-runs/${scratch}`);
    await expect(
      page
        .getByTestId("scratch-conversation")
        .getByTestId("structured-ask-answered")
        .filter({ hasText: "Scratch rollout answer" }),
    ).toContainText("canary");
  } finally {
    await withE2EDb((pool) =>
      pool.query("DELETE FROM runs WHERE id IN ($1,$2)", [agent, scratch]),
    );
  }
});
