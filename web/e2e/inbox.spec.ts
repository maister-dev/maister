import { randomUUID } from "node:crypto";

import { test, expect } from "@playwright/test";
import { drizzle } from "drizzle-orm/node-postgres";

import { generateToken } from "../lib/tokens/secret";
import { insertAssignedTaskInTransaction } from "../test-support/assigned-task";

import { chooseSelectOption } from "./_seed/select-field";
import { loadBrowserBase, loadHumanAsk } from "./_seed/fixtures";
import { loadReview } from "./_seed/review-fixtures";
import { seedDefaultRunSession, withE2EDb } from "./_seed/db";

// Inbox card redesign: the full-bleed, project-grouped /inbox surface rendering
// the unified 3-tier HitlCard, plus the canonical `decisions` badge fan-out
// (ADR-169). Relies on the shared seed having at least one pending
// cross-project HITL (the board / m17 fixtures seed NeedsInput runs), so
// `decisions` > 0.

// The lazy expanded tier is asserted against a mocked inbox-context response so
// the gates/message/progress/diff render is deterministic regardless of the
// shared seed's per-run state.
const MOCK_INBOX_CONTEXT = {
  lastAgentMessage: {
    text: "Need a decision on the migration.",
    at: "2026-06-01T10:00:00.000Z",
  },
  gates: [
    {
      gateId: "lint",
      kind: "command_check",
      mode: "blocking",
      status: "failed",
    },
  ],
  diff: { files: 2, additions: 10, deletions: 3 },
  progress: { done: 1, total: 4 },
};

test("E2E-UIB-08 AV-04 applies a webhook run's pending note through Inbox while the amber count stays fixed", async ({
  browser,
  page,
}) => {
  test.setTimeout(150_000);
  const runId = randomUUID();
  const projectId = randomUUID();
  const slug = `inbox-vault-${projectId.slice(0, 8)}`;
  const agentId = `fixture:${slug}`;
  const token = generateToken();
  const reviewerId = randomUUID();
  const reviewerEmail = `vault-${reviewerId}@example.test`;
  const { adminEmail, adminPassword } = loadBrowserBase();
  const administratorState = await page.context().storageState();

  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO agent_memory_cutover(generation) VALUES (1) ON CONFLICT DO NOTHING",
    );
    await pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,task_key,brain_enabled) VALUES ($1,$2,'Inbox vault fixture',$3,$4,true)",
      [
        projectId,
        slug,
        `/tmp/${slug}`,
        `VR${projectId.slice(0, 7).toUpperCase()}`,
      ],
    );
    // The reviewer's rail counts only this project while other workers create
    // and resolve unrelated decisions in parallel.
    await pool.query(
      `INSERT INTO users(id,email,password_hash,role,account_status,must_change_password)
       SELECT $1,$2,password_hash,'member','active',false FROM users WHERE email=$3`,
      [reviewerId, reviewerEmail, adminEmail],
    );
    await pool.query(
      "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'owner')",
      [randomUUID(), projectId, reviewerId],
    );
    await pool.query(
      `INSERT INTO tasks(id,project_id,number,title,prompt,status,triage_status,triage_flag_origin)
       VALUES ($1,$2,1,'Review pending request','Inbox fixture','Backlog','flagged','explicit')`,
      [randomUUID(), projectId],
    );
    await pool.query(
      `INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
      VALUES ($1,'fixture','v1','git','Webhook Vault','Fixture','none','session','[]','read_only','/unused/webhook-vault.md')`,
      [agentId],
    );
    await pool.query(
      "INSERT INTO agent_project_links(id,project_id,agent_id,memory_enabled) VALUES ($1,$2,$3,true)",
      [randomUUID(), projectId, agentId],
    );
    // The token belongs to an active webhook session. A Pending Run is
    // eligible for dispatch and can add an unrelated failure to the Inbox.
    await pool.query(
      `INSERT INTO runs(id,project_id,run_kind,agent_id,status,flow_version,agent_workspace,trigger_source)
      VALUES ($1,$2,'agent',$3,'Running','test','none','webhook')`,
      [runId, projectId, agentId],
    );
    await seedDefaultRunSession(pool, {
      runId,
      runnerId: null,
      capabilityAgent: "claude",
    });
    await pool.query(
      `INSERT INTO project_tokens(id,project_id,bound_run_id,origin_kind,name,token_kind,agent_id,prefix,token_hash,scopes,expires_at)
      VALUES ($1,$2,$3,'agent_run',$4,'agent',$5,$6,$7,'["agent_memory:read","agent_memory:write"]',now()+interval '1 hour')`,
      [
        randomUUID(),
        projectId,
        runId,
        `agent-run:${runId}`,
        agentId,
        token.prefix,
        token.hash,
      ],
    );
  });

  await page.context().clearCookies();
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(reviewerEmail);
  await page.locator('input[name="password"]').fill(adminPassword);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));

  await page.goto(
    `/inbox?${new URLSearchParams({ kind: "vault", projectId, agentId })}`,
  );
  const rail = page.locator('nav[aria-label="Sections"]');
  const decisions = rail.getByTestId("inbox-nav-badge");
  const knowledge = rail.getByRole("link", { name: /^Memory & Knowledge/u });
  const reviews = knowledge.getByTestId("reviews-nav-badge");

  await expect(decisions).toHaveText("1");
  await expect(knowledge).toHaveAttribute("href", "/knowledge");
  await expect(reviews).toHaveCount(0);
  const group = page.getByRole("region", { name: "Knowledge & memory" });
  const pathname = "/memories/index.md";
  const pending = await page.request.post("/api/v1/ext/agent/memory/commands", {
    headers: { authorization: `Bearer ${token.secret}` },
    data: {
      command: "create",
      path: pathname,
      file_text: "Permanent after review",
      ifHash: null,
      ifRevisionId: null,
      requestKey: "webhook-inbox-memory",
    },
  });

  expect(pending.status()).toBe(202);
  const receipt = (await pending.json()) as { proposalId: string };
  const authorized = await page.request.get(
    `/api/inbox/reviews?${new URLSearchParams({ kind: "vault", projectId, agentId })}`,
  );

  expect(await authorized.json()).toMatchObject({
    items: [{ id: receipt.proposalId }],
  });

  await expect(reviews).toHaveText("1", {
    timeout: 45_000,
  });
  await expect(decisions).toHaveText("1");
  const preview = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/inbox/reviews/vault/${receipt.proposalId}`),
    { timeout: 30_000 },
  );

  await group.getByRole("button", { name: "View proposal" }).click();
  expect((await preview).ok()).toBe(true);
  const dialog = page.getByRole("dialog", { name: pathname });

  await expect(
    dialog.getByText("+Permanent after review", { exact: false }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Close proposal" }).click();
  const historyTab = group.getByRole("link", { name: "History", exact: true });

  await historyTab.click();
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get("kind") === "vault" &&
      url.searchParams.get("view") === "history",
  );
  await expect(historyTab).toHaveAttribute("aria-current", "page");
  await group.getByRole("link", { name: "Clear filters" }).click();
  await expect(page).toHaveURL("/inbox#knowledge-memory");
  await page.goto(`/inbox?proposalKind=vault&proposalId=${receipt.proposalId}`);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close proposal" }).click();
  await expect(page).toHaveURL("/inbox#knowledge-memory");
  await expect(dialog).toBeHidden();

  await page.goto(
    `/knowledge/memory?${new URLSearchParams({ projectId, agentId })}`,
  );
  const catalog = page.getByRole("region", {
    name: "Agent memory",
    exact: true,
  });

  await expect(
    page.getByRole("link", { name: "Webhook Vault", exact: true }),
  ).toBeVisible();
  await catalog.getByRole("button", { name: "Clear filters" }).click();
  await expect(page).toHaveURL(
    (url) =>
      !url.searchParams.has("projectId") &&
      url.searchParams.get("agentId") === agentId,
  );
  await page.getByRole("link", { name: "Webhook Vault", exact: true }).click();
  await page.getByRole("link", { name: "Back to vaults" }).click();
  await expect(page).toHaveURL(
    (url) =>
      !url.searchParams.has("locationId") &&
      url.searchParams.get("agentId") === agentId,
  );

  await page.setViewportSize({ width: 390, height: 844 });
  const direct = `/api/inbox/reviews/vault/${receipt.proposalId}`;
  const workspace = `/knowledge/reviews?${new URLSearchParams({ kind: "vault", projectId })}`;

  await page.goto(workspace);
  await page.getByRole("button", { name: "Switch to dark mode" }).click();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  const rowLink = page.getByRole("link", {
    name: "View proposal",
    exact: true,
  });

  await rowLink.focus();
  await page.keyboard.press("Enter");
  const selected = page.getByRole("region", { name: pathname });

  await expect(selected.getByRole("heading", { name: pathname })).toBeFocused();
  await selected.getByRole("button", { name: "Close proposal" }).click();
  await expect(rowLink).toBeFocused();

  await page.route(`**${direct}`, (route) =>
    route.fulfill({ status: 503, json: { code: "CRASH" } }),
  );
  const isVaultWatch = (url: URL): boolean =>
    url.pathname === "/api/attention/stream" &&
    url.searchParams.get("reviewKind") === "vault" &&
    url.searchParams.get("reviewId") === receipt.proposalId;
  const reviewWatch = page.waitForResponse((response) =>
    isVaultWatch(new URL(response.url())),
  );

  await page.goto(
    `/knowledge/reviews?${new URLSearchParams({ kind: "vault", projectId, proposalKind: "vault", proposalId: receipt.proposalId })}`,
  );
  // Opening the selected review stream revalidates and replaces the decision
  // controls. Let it open while the transient error still owns the Retry action.
  expect((await reviewWatch).ok()).toBe(true);
  await expect(
    page.getByText("The proposal could not be loaded."),
  ).toBeVisible();
  await page.unroute(`**${direct}`);
  const [retried] = await Promise.all([
    page.waitForResponse((response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname === direct,
    ),
    page.getByRole("button", { name: "Retry" }).press("Enter"),
  ]);

  expect(retried.ok()).toBe(true);
  expect(await retried.json()).toMatchObject({
    id: receipt.proposalId,
    domainState: "pending",
    allowed: expect.arrayContaining(["accept"]),
  });
  await expect(
    selected.getByText("+Permanent after review", { exact: false }),
  ).toBeVisible();
  await expect(
    selected.getByText("Apply the proposed memory changes.", { exact: true }),
  ).toBeVisible();
  const accept = selected.getByRole("button", { name: "Accept proposal" });

  await accept.focus();
  await expect(accept).toBeFocused();
  const [result] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `${direct}/decision`,
      { timeout: 30_000 },
    ),
    page.keyboard.press("Enter"),
  ]);

  expect(result.request().postDataJSON()).toMatchObject({ decision: "accept" });
  expect(result.ok()).toBe(true);
  expect(await result.json()).toMatchObject({
    receiptId: expect.any(String),
    domainState: "accepted",
    outcome: { type: "applied_vault_operation" },
  });
  await expect(
    selected.getByText("Applied vault operation", { exact: true }),
  ).toBeVisible();
  await expect(reviews).toHaveCount(0, { timeout: 45_000 });
  await expect(decisions).toHaveText("1");
  await withE2EDb(async (pool) => {
    const evidence = await pool.query(
      `SELECT p.state, r.author->>'runId' AS author_run_id, payload.content
      FROM agent_memory_proposals p JOIN agent_memory_revisions r ON r.operation_id=p.applied_operation_id
      JOIN agent_memory_revision_payloads payload ON payload.revision_id=r.id WHERE p.id=$1`,
      [receipt.proposalId],
    );

    expect(evidence.rows).toEqual([
      {
        state: "accepted",
        author_run_id: runId,
        content: "Permanent after review",
      },
    ]);
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page
    .context()
    .addCookies([
      { name: "NEXT_LOCALE", value: "ru", url: new URL(page.url()).origin },
    ]);
  await page.getByRole("button", { name: "Switch to light mode" }).click();
  await page.reload();
  const applied = page.getByRole("link", {
    name: "Применённое изменение памяти",
    exact: true,
  });

  await expect(applied).toBeVisible();
  await expect(page.locator("html")).toHaveClass(/\blight\b/);
  await applied.click();
  await expect(page).toHaveURL(/\/knowledge\/memory\?.*memoryRevision=/);
  const vault = page.getByRole("region", { name: "Хранилище памяти" });

  await expect(
    vault.getByText("Permanent after review", { exact: true }),
  ).toBeVisible();
  await expect(
    vault.getByRole("button", { name: "Редактировать заметку", exact: true }),
  ).toHaveCount(0);
  const exact = new URL(page.url()).searchParams;
  const legacy = new URLSearchParams({
    tab: "memory",
    memoryNoteId: exact.get("memoryNoteId")!,
    memoryRevision: exact.get("memoryRevision")!,
    memoryView: "source",
  });

  await page.goto(
    `/projects/${slug}/agents/${encodeURIComponent(agentId)}?${legacy}`,
  );
  await expect(
    vault.getByText("Permanent after review", { exact: true }),
  ).toBeVisible();
  const current = new URLSearchParams({
    locationId: exact.get("locationId")!,
    memoryNoteId: exact.get("memoryNoteId")!,
  });

  await page.goto(`/knowledge/memory?${current}`);
  await expect(
    vault.getByRole("region", { name: "Обратные ссылки", exact: true }),
  ).toContainText("Видимых заметок со ссылкой сюда нет.");
  await vault
    .getByRole("button", { name: "Предложить на основе заметки" })
    .click();
  await chooseSelectOption(
    vault,
    /Назначение и тип предложения/u,
    "Inbox vault fixture · Изменение проекта",
  );
  const title = "Project knowledge from the reviewed note";

  await vault.getByLabel("Заголовок предложения").fill(title);
  await vault.getByRole("button", { name: "Отправить на проверку" }).click();
  await expect(
    vault.getByText("Отправлено на проверку.", { exact: true }),
  ).toBeVisible();
  await vault.getByRole("link", { name: "Открыть предложение" }).click();
  await expect(page.getByRole("region", { name: title })).toBeVisible();
  await expect(page).toHaveURL(
    /\/knowledge\/reviews\?proposalKind=brain&proposalId=/,
  );

  const history = new URLSearchParams({
    kind: "vault",
    projectId,
    proposalKind: "vault",
    proposalId: receipt.proposalId,
    view: "history",
  });
  const observer = await page.context().newPage();

  try {
    const watch = observer.waitForResponse((response) =>
      isVaultWatch(new URL(response.url())),
    );

    await observer.goto(`/knowledge/reviews?${history}`);
    const historyList = observer.getByRole("region", {
      name: "Знания и память",
      exact: true,
    });

    await expect(
      historyList.getByRole("listitem").filter({ hasText: pathname }),
    ).toHaveCount(1);
    await expect(
      historyList.getByText("Предложений: 1", { exact: true }),
    ).toBeVisible();
    await expect(
      observer.getByText("+Permanent after review", { exact: false }),
    ).toBeVisible();
    expect((await watch).ok()).toBe(true);
    const revisionId = exact.get("memoryRevision");

    expect(revisionId).toBeTruthy();
    const administrator = await browser.newContext({
      storageState: administratorState,
    });

    try {
      const redactionUrl = new URL(
        `/api/agent-memory/revisions/${revisionId}/redact`,
        page.url(),
      );
      const redacted = await administrator.request.post(redactionUrl.href, {
        headers: { Origin: redactionUrl.origin },
        data: {
          reason: "Withdraw the reviewed source from the open history view",
          requestKey: `inbox-review-redact-${projectId}`,
        },
      });

      expect(redacted.status(), await redacted.text()).toBe(200);
    } finally {
      await administrator.close();
    }

    await expect(
      observer.getByText("+Permanent after review", { exact: false }),
    ).toHaveCount(0, { timeout: 45_000 });
    await expect(
      observer
        .getByRole("main")
        .getByRole("alert")
        .filter({ hasText: "Предложение недоступно." }),
    ).toBeVisible();
    await expect(
      observer.getByRole("link", {
        name: "Применённое изменение памяти",
        exact: true,
      }),
    ).toHaveCount(0);
    await expect(
      historyList.getByRole("listitem").filter({ hasText: pathname }),
    ).toHaveCount(0);
    await expect(
      historyList.getByText("Предложений: 0", { exact: true }),
    ).toBeVisible();
  } finally {
    await observer.close();
  }
});

test.describe("Inbox card redesign", () => {
  test("shows an active agent clarification after its source agent has ended", async ({
    page,
  }) => {
    const humanAsk = loadHumanAsk();

    await page.goto("/inbox");

    const card = page
      .getByTestId("hitl-card")
      .filter({ visible: true })
      .filter({ has: page.getByText(humanAsk.question, { exact: true }) });

    await expect(card).toHaveCount(1);
    await expect(card).toHaveAttribute("data-kind", "agent_question");
    await expect(
      card.getByText("Agent question", { exact: true }),
    ).toBeVisible();

    await card.locator("button[aria-expanded]").first().click();
    const response = card.getByTestId("agent-question-response");

    await expect(response).toBeVisible();
    await expect(
      response.getByRole("button", { name: "Answer clarification" }),
    ).toBeVisible();
  });

  test("the Inbox nav reaches /inbox and renders unified HITL cards", async ({
    page,
  }) => {
    await page.goto("/");

    await page.locator('nav[aria-label="Sections"] a[href="/inbox"]').click();

    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await expect(
      page.getByTestId("hitl-card").filter({ visible: true }).first(),
    ).toBeVisible();
  });

  test("a Flow review card routes to the code Review Workspace without an inline decision", async ({
    page,
  }) => {
    // This parked gate has a real Git worktree and stays open after the
    // diff-scope scenario records its dirty-worktree decision.
    const reviewRunId = loadReview("reviewDiffScopes").runId;

    await page.goto("/inbox");

    const card = page
      .getByTestId("hitl-card")
      .filter({ visible: true })
      .filter({
        has: page.locator(
          `a[href="/runs/${reviewRunId}?wb=review&scope=review"]`,
        ),
      });

    await expect(card).toHaveCount(1);
    await expect(card.getByRole("link", { name: "Review code" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Respond" })).toHaveCount(0);

    await card.getByRole("link", { name: "Review code" }).click();

    await expect(page).toHaveURL(
      new RegExp(`/runs/${reviewRunId}\\?wb=review&scope=review`),
    );
    await expect(
      page.getByRole("region", { name: "Review workspace" }),
    ).toBeVisible({ timeout: 15_000 });
  });

  test("expanding a card lazily fetches and renders its decision context", async ({
    page,
  }) => {
    await page.route("**/api/runs/*/inbox-context", (route) =>
      route.fulfill({ json: MOCK_INBOX_CONTEXT }),
    );

    await page.goto("/inbox");

    const card = page
      .getByTestId("hitl-card")
      .filter({ visible: true })
      .first();

    await expect(card).toBeVisible();
    // The collapsed card carries a View-run link to the run page.
    await expect(card.locator('a[href^="/runs/"]').first()).toBeVisible();

    // The header toggle drives the collapsed → expanded disclosure and the
    // lazy inbox-context fetch.
    const toggle = card.locator("button[aria-expanded]").first();

    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    const contextResponse = page.waitForResponse("**/api/runs/*/inbox-context");

    await toggle.click();
    await contextResponse;

    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    // The fetched context renders: a gate chip, the last agent message, the
    // done/total progress fraction, and the changes summary.
    await expect(card.getByText("lint")).toBeVisible();
    await expect(
      card.getByText("Need a decision on the migration."),
    ).toBeVisible();
    await expect(card.getByText("1 / 4")).toBeVisible();
    await expect(card.getByText(/2 files/)).toBeVisible();
  });

  test("a failed context load surfaces an error with a working retry", async ({
    page,
  }) => {
    let calls = 0;

    await page.route("**/api/runs/*/inbox-context", async (route) => {
      calls += 1;
      if (calls === 1) {
        await route.fulfill({
          status: 500,
          json: { code: "CRASH", message: "boom" },
        });
      } else {
        await route.fulfill({ json: MOCK_INBOX_CONTEXT });
      }
    });

    await page.goto("/inbox");

    const card = page
      .getByTestId("hitl-card")
      .filter({ visible: true })
      .first();
    const toggle = card.locator("button[aria-expanded]").first();

    await toggle.click();

    // The failed fetch shows the alert + retry control, not the context.
    const alert = card.getByRole("alert");

    await expect(alert).toBeVisible();
    await expect(card.getByText("lint")).toHaveCount(0);

    // Retry succeeds (second response is 200) and the context renders.
    await alert.getByRole("button").click();
    await expect(card.getByText("lint")).toBeVisible();
  });

  test("the rail badge and the portfolio summary show the same canonical count", async ({
    page,
  }) => {
    // The summary card moved to `/projects` with the portfolio (ADR-172 D2);
    // the Desk's own tile-versus-badge case lives in `e2e/desk.spec.ts`.
    await page.goto("/projects");

    const railBadge = page.getByTestId("inbox-nav-badge");
    const summaryCount = page
      .getByTestId("decisions-count")
      .filter({ visible: true });

    await expect(railBadge).toBeVisible();
    await expect(summaryCount).toBeVisible();

    const rail = Number((await railBadge.textContent())?.trim());
    const summary = Number((await summaryCount.textContent())?.trim());

    expect(rail).toBeGreaterThan(0);
    expect(rail).toBe(summary);
  });

  test("E2E-DAC-06 surfaces assigned-question disposition choices, blocked recoverable checkpoints, EN/RU localization, and End/Clarification history", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const projectId = randomUUID();
    const slug = `inbox-dac06-${projectId.slice(0, 8)}`;
    const agentId = `fixture:${slug}-dev`;
    const linkId = randomUUID();
    const checkpointHostId = randomUUID();
    const reviewerId = randomUUID();
    const reviewerEmail = `dac06-${reviewerId}@example.test`;
    const { adminEmail, adminPassword } = loadBrowserBase();

    const task1Id = randomUUID();
    const run1Id = randomUUID();
    const hitl1Id = randomUUID();
    const transcriptRunId = randomUUID();
    const transcriptQuestionId = randomUUID();

    const task2Id = randomUUID();
    const run2Id = randomUUID();
    const hitl2Id = randomUUID();
    const task3Id = randomUUID();
    const run3Id = randomUUID();
    const hitl3Id = randomUUID();
    const task5Id = randomUUID();
    const run5Id = randomUUID();
    const hitl5Id = randomUUID();
    const task6Id = randomUUID();
    const run6Id = randomUUID();
    const hitl6Id = randomUUID();

    const digest64 = "a".repeat(64);
    const sha40 = "b".repeat(40);
    const witness1 = JSON.stringify({
      version: 1,
      role: "primary",
      targetKind: "agent",
      flowId: null,
      attachmentId: linkId,
      targetRevision: 1,
      inputRevision: 1,
      attachmentDigest: digest64,
      resultContractSha256: null,
      predecessorRunId: null,
    });

    await withE2EDb(async (pool) => {
      const client = await pool.connect();

      function checkpointSchema(assignmentId: string, field: string): string {
        return JSON.stringify({
          schemaVersion: 1,
          fields: [{ name: field, type: "string", required: true }],
          kind: "agent_question",
          supervisorSessionId: randomUUID(),
          agentPrompt: {
            version: 1,
            commandId: randomUUID(),
            turnId: randomUUID(),
            promptOrdinal: 0,
            assignmentId,
            incarnationId: randomUUID(),
          },
        });
      }

      async function seedParkedPrimaryRun(opts: {
        taskId: string;
        taskNumber: number;
        title: string;
        prompt: string;
        runId: string;
        adapter?: "claude" | "gemini";
      }): Promise<string> {
        const adapter = opts.adapter ?? "claude";
        const intentId = randomUUID();
        const assignmentId = randomUUID();
        const inputSnapshot = JSON.stringify({
          version: 2,
          projectId,
          taskId: opts.taskId,
          number: opts.taskNumber,
          title: opts.title,
          prompt: opts.prompt,
          statementRevision: 0,
          sourceVersion: 0,
          target: "main",
          deliveryTarget: "main",
          clarifications: [],
        });
        const settingsSnapshot = JSON.stringify({
          version: 2,
          kind: "agent",
          flowId: null,
          flowRefId: null,
          flowRevisionId: null,
          packageInstallId: null,
          agentId,
          definitionSha256: digest64,
          workspace: "worktree",
          baseBranch: "main",
          baseCommit: sha40,
          targetBranch: "main",
          promotionMode: "local_merge",
          autoPromote: false,
          executionPolicy: {},
          deliveryPolicy: {},
          taskSettingsDigest: digest64,
          resolutionToken: digest64,
          capabilityResolutionDigest: digest64,
          resolvedCapabilitySet: null,
          sessions: [
            {
              sessionName: "default",
              runnerId: adapter === "gemini" ? "r-dac06-gemini" : "r-dac06",
              runnerSnapshot: {
                id: adapter === "gemini" ? "r-dac06-gemini" : "r-dac06",
                adapter,
                model:
                  adapter === "gemini"
                    ? "gemini-2.5-pro"
                    : "claude-sonnet-4-6",
              },
              runnerConfigDigest: digest64,
            },
          ],
        });
        const basis = JSON.stringify({ kind: "manual", userId: reviewerId });
        const preparationIdentity = JSON.stringify({
          version: 2,
          kind: "agent",
          workspace: "worktree",
          runId: opts.runId,
          taskAttemptNumber: 1,
          branch: `maister/dac06-${opts.runId.slice(0, 8)}`,
          parentRepoPath: `/tmp/${slug}`,
          worktreePath: `/tmp/${slug}/wt-${opts.runId.slice(0, 8)}`,
          runtimePath: `/tmp/${slug}/rt-${opts.runId.slice(0, 8)}`,
          resourceId: digest64,
          incarnationId: randomUUID(),
          baseCommit: sha40,
          inputDigest: digest64,
          settingsDigest: digest64,
        });
        const admissionSnapshot = JSON.stringify({
          version: 2,
          policyVersion: 2,
          mode: "manual",
          intentId,
          basis: "manual",
          inputRevision: 1,
          qualificationId: null,
          qualificationRevision: null,
          evidenceTarget: "main",
          evidenceSha: sha40,
          parent: null,
        });

        await insertAssignedTaskInTransaction(drizzle(client), {
          id: opts.taskId,
          projectId,
          number: opts.taskNumber,
          title: opts.title,
          prompt: opts.prompt,
          status: "InFlight",
          revision: 0,
          assignedAgentLinkId: linkId,
          targetRevision: 1,
          targetSource: "explicit",
          qualificationInputRevision: 1,
        });
        // These parked Inbox examples have no host dispatch receipt. Keep them
        // out of first-dispatch selection for the lifetime of the test database.
        await client.query(
          `INSERT INTO task_launch_intents(
             id,schema_version,project_id,task_id,principal_kind,principal_id,actor_user_id,
             launch_source,operation,reservation_lane,request_key,payload_digest,
             task_revision,input_revision,input_digest,input_snapshot,
             settings_digest,settings_snapshot,basis,
             state,due_at,state_version,attempts,
             agent_link_id,execution_witness
           ) VALUES (
             $1,1,$2,$3,'session_user',$4,$4,
             'web','launch','ordinary',$5,$6,
             0,1,$6,$7::jsonb,
             $6,$8::jsonb,$9::jsonb,
             'queued',now() + interval '1 day',1,0,
             $10,$11::jsonb
           )`,
          [
            intentId,
            projectId,
            opts.taskId,
            reviewerId,
            `req-dac06-${opts.runId.slice(0, 8)}`,
            digest64,
            inputSnapshot,
            settingsSnapshot,
            basis,
            linkId,
            witness1,
          ],
        );
        await client.query(
          `UPDATE task_launch_intents
           SET state='preparing', lease_token=$1, lease_expires_at=clock_timestamp()+interval '60 seconds',
               preparation_identity=$2::jsonb, preparation_phase='reserved', state_version=2
           WHERE id=$3`,
          [randomUUID(), preparationIdentity, intentId],
        );
        await client.query(
          `INSERT INTO runs(
             id,project_id,task_id,run_kind,agent_kind,persistent,agent_id,source_agent_id,agent_link_id,
             task_launch_intent_id,execution_role,primary_attempt_number,execution_witness,
             task_admission_snapshot,execution_policy,agent_activity_snapshot,
             activity_sort_at,activity_timestamp_provenance,
             status,flow_version,agent_workspace,trigger_source
           ) VALUES (
             $1,$2,$3,'agent','code_delivery',false,$4,$4,$5,
             $6,'primary',1,$7::jsonb,
             $8::jsonb,'{}'::jsonb,$9::jsonb,
             now(),'verified_creation',
             'Pending','agent','worktree','manual'
           )`,
          [
            opts.runId,
            projectId,
            opts.taskId,
            agentId,
            linkId,
            intentId,
            witness1,
            admissionSnapshot,
            JSON.stringify({
              version: 1,
              agentId,
              definitionSha256: digest64,
            }),
          ],
        );
        await client.query(
          `UPDATE task_launch_intents
           SET state='run_bound', run_id=$1, original_run_id=$1, lease_token=NULL, lease_expires_at=NULL,
               preparation_phase='run_bound', state_version=3
           WHERE id=$2`,
          [opts.runId, intentId],
        );
        await client.query(
          `UPDATE runs SET status='Running', task_admission_checked_at=now() WHERE id=$1`,
          [opts.runId],
        );
        // The parked question belongs to the released execution assignment.
        // A question without that owner must never authorize ending a Run.
        await client.query(
          `INSERT INTO execution_assignments
             (id, run_id, execution_host_id, epoch, state, placement_reason, ended_at, released_reason)
           VALUES ($1, $2, $3,
                   1, 'released', 'launch', now(), 'checkpointed')`,
          [assignmentId, opts.runId, checkpointHostId],
        );
        await client.query(
          `UPDATE runs SET status='NeedsInputIdle', checkpoint_at=now(), execution_assignment_id=$2 WHERE id=$1`,
          [opts.runId, assignmentId],
        );
        await seedDefaultRunSession(client, {
          runId: opts.runId,
          runnerId: null,
          capabilityAgent: adapter,
        });

        return assignmentId;
      }

      try {
        await client.query("BEGIN");
        await client.query(
          "SET LOCAL maister.direct_task_assignment_writer = 'v1'",
        );
        await client.query("SET LOCAL maister.task_launch_writer = 'v3'");
        await client.query("SET LOCAL maister.execution_host_registry_writer = 'v2'");
        // Use a historical owner so the fixture neither requires an earlier
        // launch nor registers a competing live host for the rest of the suite.
        await client.query(
          `INSERT INTO execution_hosts (id, host_key, kind, display_name, transport, retired_at)
           VALUES ($1, $2, 'local_direct', 'Inbox checkpoint host', '{"kind":"local_direct"}', now())`,
          [checkpointHostId, `eh_${checkpointHostId.replaceAll("-", "")}`],
        );
        await client.query(
          "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES ($1,$2,'Assigned Question E2E',$3,$4)",
          [
            projectId,
            slug,
            `/tmp/${slug}`,
            `DQ${projectId.slice(0, 6).toUpperCase()}`,
          ],
        );
        await client.query(
          `INSERT INTO users(id,email,password_hash,role,account_status,must_change_password)
           SELECT $1,$2,password_hash,'member','active',false FROM users WHERE email=$3`,
          [reviewerId, reviewerEmail, adminEmail],
        );
        await client.query(
          "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'owner')",
          [randomUUID(), projectId, reviewerId],
        );
        await client.query(
          `INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
           VALUES ($1,'fixture','v1','git','Assigned Dev','Fixture dev','worktree','session','["manual"]','standard','/unused/assigned-dev.md')`,
          [agentId],
        );
        await client.query(
          `INSERT INTO agent_project_links(id,project_id,agent_id,enabled,task_participation)
           VALUES ($1,$2,$3,true,'manual')`,
          [linkId, projectId, agentId],
        );

        // Task 1 + parked Run 1: open human_choice assigned question.
        const openOwner = await seedParkedPrimaryRun({
          taskId: task1Id,
          taskNumber: 1,
          title: "Clarify migration target",
          prompt: "Implement migration safely",
          runId: run1Id,
        });
        await client.query(
          `INSERT INTO hitl_requests(
             id,run_id,task_id,step_id,kind,activation_state,retrigger_mode,
             assigned_question_version,assigned_question_turn_ordinal,assigned_question_request_key,
             assigned_question_payload_digest,requested_disposition,
             prompt,schema
           ) VALUES (
             $1,$2,$3,'agent','agent_question','active','agent',
             1,0,'dac06-open-q1',$4,'human_choice',
             'Which database region should receive the migration?',
             $5::jsonb
           )`,
          [
            hitl1Id,
            run1Id,
            task1Id,
            digest64,
            checkpointSchema(openOwner, "region"),
          ],
        );
        await client.query(
          `INSERT INTO task_clarifications(id,task_id,seq,source_hitl_request_id,origin_run_id,origin_agent_id,origin_kind,question,question_schema,retrigger_mode)
           VALUES ($1,$2,1,$3,$4,$5,'agent_run','Which database region should receive the migration?',$6::jsonb,'agent')`,
          [
            randomUUID(),
            task1Id,
            hitl1Id,
            run1Id,
            agentId,
            JSON.stringify({
              schemaVersion: 1,
              fields: [{ name: "region", type: "string", required: true }],
            }),
          ],
        );

        const transcriptTaskId = randomUUID();
        const transcriptOwner = await seedParkedPrimaryRun({
          taskId: transcriptTaskId,
          taskNumber: 4,
          title: "Review the migration window",
          prompt: "Check the selected maintenance window",
          runId: transcriptRunId,
        });
        const structuredAsk = {
          kind: "structured_ask",
          version: 1,
          sections: [{
            title: "Deployment",
            questions: [{ id: "window", type: "text", label: "Maintenance window", required: true }],
          }],
        };
        const prompt = "When should the migration run?";

        await client.query(
          `INSERT INTO hitl_requests(
             id,run_id,task_id,step_id,kind,activation_state,retrigger_mode,
             assigned_question_version,assigned_question_turn_ordinal,assigned_question_request_key,
             assigned_question_payload_digest,requested_disposition,prompt,schema
           ) VALUES ($1,$2,$3,'agent','agent_question','active','agent',1,0,
             'dac06-transcript',$4,'human_choice',$5,$6::jsonb)`,
          [transcriptQuestionId, transcriptRunId, transcriptTaskId, digest64, prompt,
            JSON.stringify({ ...JSON.parse(checkpointSchema(transcriptOwner, "window")), structuredAsk })],
        );
        await client.query(
          `INSERT INTO task_clarifications(id,task_id,seq,source_hitl_request_id,origin_run_id,origin_agent_id,origin_kind,question,question_schema,retrigger_mode)
           VALUES ($1,$2,1,$3,$4,$5,'agent_run',$6,$7::jsonb,'agent')`,
          [randomUUID(), transcriptTaskId, transcriptQuestionId, transcriptRunId, agentId, prompt, JSON.stringify(structuredAsk)],
        );
        await client.query(
          `INSERT INTO run_messages(id,run_id,sequence,role,content,projection_tool_key)
           VALUES ($1,$2,1,'system','{}',$3)`,
          [randomUUID(), transcriptRunId, `structured-ask:${transcriptQuestionId}`],
        );

        // Separate retry and end paths so a queued resume cannot race a stop.
        for (const { taskId, taskNumber, title, runId, questionId, disposition } of [
          {
            taskId: task2Id, taskNumber: 2, title: "Recover blocked checkpoint",
            runId: run2Id, questionId: hitl2Id, disposition: "resume",
          },
          {
            taskId: task3Id, taskNumber: 3, title: "Recover fresh attempt",
            runId: run3Id, questionId: hitl3Id, disposition: "new_attempt",
          },
        ] as const) {
          const blockedOwner = await seedParkedPrimaryRun({
            taskId,
            taskNumber,
            title,
            prompt: "Preserve worktree progress",
            runId,
          });
          await client.query(
            `INSERT INTO hitl_requests(
               id,run_id,task_id,step_id,kind,activation_state,retrigger_mode,
               assigned_question_version,assigned_question_turn_ordinal,assigned_question_request_key,
               assigned_question_payload_digest,requested_disposition,chosen_disposition,
               continuation_outcome,continuation_reason,successor_run_id,
               prompt,schema,response,responded_at,accepted_id,answer_accepted_at
             ) VALUES (
               $1,$2,$3,'agent','agent_question','active','agent',
               1,0,$8,$4,$9,$9,
               'refused','resumed_worktree_missing',$10,
               'Confirm rollout window for cluster B?',
               $5::jsonb,$6::jsonb,now(),$7,now()
             )`,
            [
              questionId,
              runId,
              taskId,
              digest64,
              checkpointSchema(blockedOwner, "window"),
              JSON.stringify({ window: "sunday-0200-utc" }),
              randomUUID(),
              `dac06-blocked-${taskNumber}`,
              disposition,
              disposition === "resume" ? runId : null,
            ],
          );
          await client.query(
            `INSERT INTO task_clarifications(id,task_id,seq,source_hitl_request_id,origin_run_id,origin_agent_id,origin_kind,question,question_schema,answer,answered_by_user_id,answered_at,status,retrigger_mode)
             VALUES ($1,$2,1,$3,$4,$5,'agent_run','Confirm rollout window for cluster B?',$6::jsonb,$7::jsonb,$8,now(),'answered','agent')`,
            [
              randomUUID(),
              taskId,
              questionId,
              runId,
              agentId,
              JSON.stringify({
                schemaVersion: 1,
                fields: [{ name: "window", type: "string", required: true }],
              }),
              JSON.stringify({ window: "sunday-0200-utc" }),
              reviewerId,
            ],
          );
        }

        // Task 5: answered assigned question queued on capacity_wait.
        const capacityWaitOwner = await seedParkedPrimaryRun({
          taskId: task5Id,
          taskNumber: 5,
          title: "Capacity-queued checkpoint",
          prompt: "Wait for an execution slot before resuming",
          runId: run5Id,
        });
        await client.query(
          `INSERT INTO hitl_requests(
             id,run_id,task_id,step_id,kind,activation_state,retrigger_mode,
             assigned_question_version,assigned_question_turn_ordinal,assigned_question_request_key,
             assigned_question_payload_digest,requested_disposition,chosen_disposition,
             continuation_outcome,continuation_reason,
             prompt,schema,response,responded_at,accepted_id,answer_accepted_at
           ) VALUES (
             $1,$2,$3,'agent','agent_question','active','agent',
             1,0,'dac06-capacity-wait',$4,'human_choice','resume',
             'queued','capacity_wait',
             'Confirm shard allocation before resuming?',
             $5::jsonb,$6::jsonb,now(),$7,now()
           )`,
          [
            hitl5Id,
            run5Id,
            task5Id,
            digest64,
            checkpointSchema(capacityWaitOwner, "shard"),
            JSON.stringify({ shard: "shard-alpha" }),
            randomUUID(),
          ],
        );
        await client.query(
          `INSERT INTO task_clarifications(id,task_id,seq,source_hitl_request_id,origin_run_id,origin_agent_id,origin_kind,question,question_schema,answer,answered_by_user_id,answered_at,status,retrigger_mode)
           VALUES ($1,$2,1,$3,$4,$5,'agent_run','Confirm shard allocation before resuming?',$6::jsonb,$7::jsonb,$8,now(),'answered','agent')`,
          [
            randomUUID(),
            task5Id,
            hitl5Id,
            run5Id,
            agentId,
            JSON.stringify({
              schemaVersion: 1,
              fields: [{ name: "shard", type: "string", required: true }],
            }),
            JSON.stringify({ shard: "shard-alpha" }),
            reviewerId,
          ],
        );

        // Task 6: unanswered human_choice question on an adapter without verified writable session resume.
        const nonResumableOwner = await seedParkedPrimaryRun({
          taskId: task6Id,
          taskNumber: 6,
          title: "Non-resumable adapter clarification",
          prompt: "Clarify deployment region on a non-resumable adapter",
          runId: run6Id,
          adapter: "gemini",
        });
        await client.query(
          `INSERT INTO hitl_requests(
             id,run_id,task_id,step_id,kind,activation_state,retrigger_mode,
             assigned_question_version,assigned_question_turn_ordinal,assigned_question_request_key,
             assigned_question_payload_digest,requested_disposition,
             prompt,schema
           ) VALUES (
             $1,$2,$3,'agent','agent_question','active','agent',
             1,0,'dac06-nonresumable',$4,'human_choice',
             'Which fallback cluster should be used?',
             $5::jsonb
           )`,
          [
            hitl6Id,
            run6Id,
            task6Id,
            digest64,
            checkpointSchema(nonResumableOwner, "cluster"),
          ],
        );
        await client.query(
          `INSERT INTO task_clarifications(id,task_id,seq,source_hitl_request_id,origin_run_id,origin_agent_id,origin_kind,question,question_schema,retrigger_mode)
           VALUES ($1,$2,1,$3,$4,$5,'agent_run','Which fallback cluster should be used?',$6::jsonb,'agent')`,
          [
            randomUUID(),
            task6Id,
            hitl6Id,
            run6Id,
            agentId,
            JSON.stringify({
              schemaVersion: 1,
              fields: [{ name: "cluster", type: "string", required: true }],
            }),
          ],
        );

        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    });

    await page.context().clearCookies();
    await page.goto("/login");
    await page.locator('input[name="email"]').fill(reviewerEmail);
    await page.locator('input[name="password"]').fill(adminPassword);
    await page.locator('form button[type="submit"]').click();
    await page.waitForURL((url) => !url.pathname.startsWith("/login"));

    await page.goto(`/runs/${transcriptRunId}`);
    const transcript = page.getByTestId("run-transcript-history");
    const answer = transcript.getByRole("textbox", { name: "Maintenance window" });
    const sendAnswer = transcript.locator('button[type="submit"]');

    await answer.fill("Sunday");
    await sendAnswer.click();
    await expect(transcript.getByText("Select how the assigned agent should continue before submitting.")).toBeVisible();
    await expect(answer).toHaveValue("Sunday");
    await transcript.getByText("Record answer only", { exact: true }).click();
    const answered = page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/runs/${transcriptRunId}/hitl/${transcriptQuestionId}/respond`,
    );

    await sendAnswer.click();
    const recorded = await answered;

    expect(recorded.status(), await recorded.text()).toBe(200);
    expect(recorded.request().postDataJSON()).toMatchObject({
      response: { answers: { window: "Sunday" } }, chosenDisposition: "record_only",
    });
    await expect(transcript.getByTestId("assigned-question-disposition-picker")).toHaveCount(0);
    await expect(page.getByTestId("assigned-question-checkpoint").first()).toBeVisible();

    await page.goto("/inbox");

    // 1. Open human_choice assigned question card: requires explicit disposition & preserves draft on refusal.
    const openCard = page
      .getByTestId("hitl-card")
      .filter({ hasText: "Clarify migration target" })
      .first();

    await expect(openCard).toBeVisible();
    await openCard.getByRole("button", { name: "Answer clarification" }).click();

    const picker = openCard.getByTestId("assigned-question-disposition-picker");

    await expect(picker).toBeVisible();
    await expect(picker.locator('[data-disposition="resume"]')).toBeVisible();
    await expect(
      picker.locator('[data-disposition="new_attempt"]'),
    ).toBeVisible();
    await expect(
      picker.locator('[data-disposition="record_only"]'),
    ).toBeVisible();

    const assignedForm = openCard.getByTestId("agent-question-response");
    await expect(assignedForm).toContainText("This run is paused.");
    await expect(assignedForm).not.toContainText("the original run stays complete");
    const regionInput = openCard.locator('input[type="text"]').first();
    const submitClarificationBtn = openCard
      .getByTestId("agent-question-response")
      .getByRole("button", { name: "Answer clarification" });

    await regionInput.fill("eu-west-1");
    await submitClarificationBtn.click();
    // Validation requires selecting a disposition and preserves unsent draft text.
    await expect(
      openCard.getByText(
        "Select how the assigned agent should continue before submitting.",
      ),
    ).toBeVisible();
    await expect(regionInput).toHaveValue("eu-west-1");

    await picker.getByText("Resume session", { exact: true }).click();
    await expect(assignedForm).toContainText("requests a resume of the paused session");
    await picker.getByText("Start new attempt", { exact: true }).click();
    await expect(assignedForm).toContainText("Confirm the new attempt separately to start it.");
    // Select record_only and submit -> becomes paused checkpoint with saved answer!
    await picker.getByText("Record answer only", { exact: true }).click();
    await expect(picker.getByRole("radio", { name: /Record answer only/ })).toBeChecked();
    await expect(assignedForm).toContainText("No new attempt will start.");
    const respondPromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/runs/${run1Id}/hitl/${hitl1Id}/respond`) &&
        res.request().method() === "POST",
    );

    await submitClarificationBtn.click();
    const respondRes = await respondPromise;

    expect(respondRes.status()).toBe(200);
    await expect(
      openCard.getByTestId("assigned-question-checkpoint"),
    ).toBeVisible({ timeout: 15_000 });
    await expect(openCard.getByTestId("hitl-answer-stored")).toContainText(
      "eu-west-1",
    );
    await expect(
      openCard.getByTestId("assigned-question-resume-btn"),
    ).toBeVisible();
    await expect(
      openCard.getByTestId("assigned-question-new-attempt-btn"),
    ).toHaveCount(0);
    await expect(
      openCard.getByTestId("assigned-question-end-btn"),
    ).toBeVisible();

    // 1b. Capacity-wait recoverable checkpoint card: paused banner, no resume/new-attempt buttons, End stays available.
    const capacityCard = page
      .getByTestId("hitl-card")
      .filter({ hasText: "Capacity-queued checkpoint" })
      .first();

    await expect(capacityCard).toBeVisible();
    await expect(
      capacityCard.locator(
        '[data-testid="assigned-question-checkpoint"][data-blocker-reason="capacity_wait"]',
      ),
    ).toBeVisible();
    const capacityBlocker = capacityCard.getByTestId(
      "assigned-question-blocker",
    );

    await expect(capacityBlocker).toContainText(
      "Session paused — answer saved",
    );
    await expect(capacityBlocker).toContainText(
      "Resume is queued and waiting for execution capacity.",
    );
    await expect(capacityBlocker).not.toContainText("capacity_wait");
    await expect(
      capacityCard.getByTestId("assigned-question-resume-btn"),
    ).toHaveCount(0);
    await expect(
      capacityCard.getByTestId("assigned-question-new-attempt-btn"),
    ).toHaveCount(0);
    await expect(
      capacityCard.getByTestId("assigned-question-end-btn"),
    ).toBeVisible();

    // 1c. Adapter without verified writable resume: adapter notice shown, Resume hidden, New attempt & Record only available.
    const nonResumableCard = page
      .getByTestId("hitl-card")
      .filter({ hasText: "Non-resumable adapter clarification" })
      .first();

    await expect(nonResumableCard).toBeVisible();
    await nonResumableCard
      .getByRole("button", { name: "Answer clarification" })
      .click();
    const nonResumablePicker = nonResumableCard.getByTestId(
      "assigned-question-disposition-picker",
    );

    await expect(nonResumablePicker).toBeVisible();
    const adapterNotice = nonResumablePicker.getByTestId(
      "assigned-question-adapter-notice",
    );

    await expect(adapterNotice).toBeVisible();
    await expect(adapterNotice).toContainText(
      "This runner cannot resume the same session after a question.",
    );
    await expect(
      nonResumablePicker.locator('[data-disposition="resume"]'),
    ).toHaveCount(0);
    await expect(
      nonResumablePicker.locator('[data-disposition="new_attempt"]'),
    ).toBeVisible();
    await expect(
      nonResumablePicker.locator('[data-disposition="record_only"]'),
    ).toBeVisible();

    // 2. Blocked recoverable checkpoint card (resumed_worktree_missing) on Inbox & Run Detail.
    const blockedCard = page
      .getByTestId("hitl-card")
      .filter({ hasText: "Recover blocked checkpoint" })
      .first();

    await expect(blockedCard).toBeVisible();
    const blockerBanner = blockedCard.getByTestId("assigned-question-blocker");

    await expect(blockerBanner).toBeVisible();
    await expect(blockerBanner).toContainText(
      "Continuation blocked — answer saved",
    );
    await expect(blockerBanner).toContainText("retained worktree is missing");
    const preservation = blockedCard.getByTestId("assigned-question-preserve");

    await preservation.getByText("How to preserve work").click();
    await expect(preservation).toContainText("restore the original worktree");
    await expect(preservation.getByRole("link")).toHaveCount(0);
    // Raw internal reason token must NOT leak into visible copy.
    await expect(blockerBanner).not.toContainText("resumed_worktree_missing");
    await expect(blockedCard.getByTestId("hitl-answer-stored")).toContainText(
      "sunday-0200-utc",
    );
    await expect(
      blockedCard.getByTestId("assigned-question-resume-btn"),
    ).toHaveText(/Retry resume/);

    // A missing worktree refuses a fresh attempt without consuming the answer or reservation.
    const freshCard = page.getByTestId("hitl-card").filter({ hasText: "Recover fresh attempt" });
    const nextAction = () => page.waitForResponse(
      (res) => new URL(res.url()).pathname === `/api/runs/${run3Id}/hitl/${hitl3Id}/assigned-action` &&
        res.request().method() === "POST",
    );
    const freshResponse = nextAction();

    await freshCard.getByTestId("assigned-question-new-attempt-btn").click();
    const failedTransfer = await freshResponse;

    expect(failedTransfer.request().postDataJSON()).toMatchObject({ action: "new_attempt" });
    expect(failedTransfer.status()).toBe(409);
    expect(await failedTransfer.json()).toMatchObject({ details: { reason: "seed_unavailable" } });
    await expect(freshCard.getByTestId("hitl-answer-stored")).toContainText("sunday-0200-utc");
    await expect(freshCard.getByTestId("assigned-question-resume-btn")).toHaveText(/Retry resume/);
    const retryResponse = nextAction();

    await freshCard.getByTestId("assigned-question-resume-btn").click();
    const resumed = await retryResponse;

    expect(resumed.request().postDataJSON()).toMatchObject({ action: "resume" });
    expect(resumed.status(), await resumed.text()).toBe(202);
    expect(await resumed.json()).toEqual({ runId: run3Id, state: "resume-queued" });
    await withE2EDb(async (pool) => {
      const saved = await pool.query(
        `SELECT h.response, h.chosen_disposition, i.state
           FROM hitl_requests h JOIN task_launch_intents i ON i.task_id=h.task_id
           WHERE h.id=$1`, [hitl3Id],
      );

      expect(saved.rows).toEqual([{
        response: { window: "sunday-0200-utc" }, chosen_disposition: "new_attempt", state: "run_bound",
      }]);
    });

    // Navigate to Run Detail via Inspect run link and verify RU localization + End action.
    await blockedCard.getByTestId("assigned-question-inspect-link").click();
    await expect(page).toHaveURL(new RegExp(`/runs/${run2Id}`));
    const runMain = page.locator("main").filter({ visible: true }).first();

    await expect(
      runMain.getByTestId("assigned-question-blocker").first(),
    ).toContainText("Continuation blocked — answer saved");

    await page
      .context()
      .addCookies([
        { name: "NEXT_LOCALE", value: "ru", url: new URL(page.url()).origin },
      ]);
    await page.reload();

    const runMainRu = page.locator("main").filter({ visible: true }).first();

    await expect(
      runMainRu.getByTestId("assigned-question-blocker").first(),
    ).toContainText("Продолжение заблокировано — ответ сохранён");
    await expect(runMainRu.getByTestId("assigned-question-preserve").first()).toContainText("Как сохранить изменения");
    const endBtnRu = runMainRu.getByTestId("assigned-question-end-btn").first();

    await expect(endBtnRu).toContainText("Завершить попытку");

    const endResponse = page.waitForResponse(
      (res) =>
        res
          .url()
          .includes(`/api/runs/${run2Id}/hitl/${hitl2Id}/assigned-action`) &&
        res.request().method() === "POST",
    );

    await endBtnRu.click();
    await page.getByTestId("assigned-question-end-confirm-btn").click();
    expect((await endResponse).status()).toBe(200);

    await withE2EDb(async (pool) => {
      const [runRow] = (
        await pool.query("SELECT status FROM runs WHERE id = $1", [run2Id])
      ).rows;
      const [hitlRow] = (
        await pool.query(
          "SELECT response, continuation_outcome, continuation_reason, successor_run_id FROM hitl_requests WHERE id = $1",
          [hitl2Id],
        )
      ).rows;

      expect(runRow).toEqual({ status: "Abandoned" });
      expect(hitlRow).toMatchObject({
        response: { window: "sunday-0200-utc" },
        continuation_outcome: "skipped",
        continuation_reason: "explicit_end",
        successor_run_id: run2Id,
      });
    });

    // 3. Task detail clarification history preserves saved answer + continuation state badges.
    await page.goto(`/projects/${slug}/tasks/2`);
    const taskMain = page.locator("main").filter({ visible: true }).first();
    const history = taskMain.getByTestId("task-clarification-history").first();

    await expect(history).toBeVisible();
    await expect(history).toContainText("sunday-0200-utc");
    await expect(
      history.getByTestId("task-clarification-continuation-state").first(),
    ).toBeVisible();

    await page.goto("/inbox");
    await nonResumableCard.getByRole("button", { name: "Ответить на уточнение" }).click();
    const ruForm = nonResumableCard.getByTestId("agent-question-response");
    await expect(ruForm).toContainText("Запуск приостановлен.");
    await nonResumablePicker.getByText("Начать новую попытку", { exact: true }).click();
    await expect(ruForm).toContainText("Для запуска новой попытки потребуется отдельное подтверждение.");
    await nonResumablePicker.getByText("Только сохранить ответ", { exact: true }).click();
    await expect(ruForm).toContainText("новая попытка не начнётся.");
  });
});
