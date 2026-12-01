import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { generateToken } from "../lib/tokens/secret";
import { withE2EDb } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";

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

for (const locale of ["en", "ru"] as const) {
  test(`R1-10 R1-11 shares a Structured Ask draft and shows the token answer in the ${locale} Run transcript`, async ({
    page,
    request,
    baseURL,
  }) => {
    test.setTimeout(90_000);
    const fixtures = loadFixtures();
    const runId = randomUUID();
    const questionId = randomUUID();
    const attemptId = randomUUID();
    const tokenId = randomUUID();
    const token = generateToken();
    const title = `R1 release ${questionId.slice(0, 8)}`;
    const note = "Decision recorded by external tooling.";
    await withE2EDb(async (pool) => {
      await pool.query(
        `INSERT INTO runs(id,project_id,task_id,flow_id,run_kind,status,flow_version,flow_revision,current_step_id)
         SELECT $1,project_id,task_id,flow_id,'flow','NeedsInput',flow_version,flow_revision,'implement'
         FROM runs WHERE id=$2`,
        [runId, fixtures.byKey.m22.runId],
      );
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
          JSON.stringify(["hitl:respond:human"]),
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
      const inbox = page.getByTestId("hitl-card").filter({ hasText: title });
      await inbox.locator("button[aria-expanded]").first().click();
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
      await combo.fill("Russ");
      await expect(page.getByRole("option", { name: "Russian" })).toBeVisible();
      await combo.press("ArrowDown");
      await combo.press("Enter");
      await combo.press("Escape");
      await combo.press("Tab");
      await expect(card.getByRole("button", { name: /Russian/ })).toBeVisible();
      const promote = card.getByRole("button", {
        name: locale === "en" ? "Move Roll out up" : "Поднять «Roll out»",
      });
      await promote.focus();
      await promote.press("Enter");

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
      await expect(
        ask.getByRole("textbox", { name: "Environment" }),
      ).toHaveValue("staging");
      const staleTab = locale === "en" ? await session.newPage() : null;
      if (staleTab) await staleTab.goto(runUrl);
      const response = await request.post(
        `/api/v1/ext/runs/${runId}/hitl/${questionId}/respond`,
        {
          headers: { authorization: `Bearer ${token.secret}` },
          data: {
            response: {
              answers: {
                target: "canary",
                language: "ru",
                order: ["rollout", "observe"],
              },
            },
            additionalNote: note,
          },
        },
      );
      expect(response.status(), await response.text()).toBe(200);
      if (staleTab) {
        const competing = await staleTab.request.post(
          `/api/runs/${runId}/hitl/${questionId}/respond`,
          {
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
    } finally {
      await withE2EDb(async (pool) => {
        await pool.query("DELETE FROM runs WHERE id=$1", [runId]);
        await pool.query("DELETE FROM project_tokens WHERE id=$1", [tokenId]);
      });
    }
  });
}

test("R1-11 answers the Space assistant question at its original message", async ({
  page,
}) => {
  const title = "Review the Space rollout";
  const requester = loadFixtures().adminEmail;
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
  const source = loadFixtures().byKey.m22.runId;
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
      [agent, source],
    );
    await pool.query(
      "INSERT INTO runs(id,project_id,run_kind,status,flow_version,created_by_user_id) SELECT $1,project_id,'scratch','Running','scratch',created_by_user_id FROM scratch_runs WHERE name='Scratch detail fixture'",
      [scratch],
    );
    await pool.query(
      "INSERT INTO scratch_runs(run_id,project_id,name,initial_prompt,work_mode,reasoning_effort,plan_mode,base_branch,base_commit,target_branch,dialog_status,created_by_user_id) SELECT $1,project_id,'R1 Scratch history',initial_prompt,work_mode,reasoning_effort,plan_mode,base_branch,base_commit,target_branch,'WaitingForUser',created_by_user_id FROM scratch_runs WHERE name='Scratch detail fixture'",
      [scratch],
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
