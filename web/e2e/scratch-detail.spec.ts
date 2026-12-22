// M35 (T3.5): the scratch run detail on the shared run shell — conversation
// center, composer enablement, the toggleable inspector with change size +
// actions, and the Files/Diff workbench — end-to-end through the real UI + the
// real scratch/diff/file APIs, against the seeded `scratchDetail` fixture
// (e2e/_seed/seed-e2e.ts → seedScratchDetailFixture). ONE scratch run parked at
// dialog_status WaitingForUser with a committed branch diff (README.md), tracked
// files, and a two-message transcript.
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { test, expect } from "@playwright/test";

import { browserStatePath } from "./_seed/state";
import { singleValue, withE2EDb } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";
import { stopScratchFixture } from "./_seed/scratch";
import {
  E2E_HOLD_TURN_MARKER,
  STUB_SESSIONS_DIR,
} from "./_seed/stub-supervisor";

type ScratchDetailFixture = {
  projectSlug: string;
  repoPath: string;
  scratchRunId: string;
  branch: string;
};

function loadScratchDetailFixture(): ScratchDetailFixture {
  const all = JSON.parse(
    readFileSync(browserStatePath("auth/fixtures.json"), "utf8"),
  ) as { byKey: { scratchDetail: ScratchDetailFixture } };

  return all.byKey.scratchDetail;
}

test("scratch detail lands on the conversation with an enabled composer", async ({
  browserName,
  page,
}) => {
  const fx = loadScratchDetailFixture();

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`/scratch-runs/${fx.scratchRunId}`);
  await expect(
    page.getByTestId("run-outcome").filter({ visible: true }),
  ).toBeInViewport();

  // The conversation is the primary center; the seeded transcript renders.
  const conversation = page.locator('[data-testid="scratch-conversation"]');

  await expect(conversation).toBeVisible();
  if (browserName === "chromium")
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
  for (const text of [
    "Please tweak the README.",
    "Done — updated README.md. Anything else?",
  ]) {
    const copy = conversation
      .getByRole("article")
      .filter({ hasText: text })
      .getByRole("button", { name: /^copy$/i });

    await expect(copy).toBeVisible();
    await copy.focus();
    await page.keyboard.press("Enter");
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(text);
  }
  const context = conversation.getByTestId("context-usage");

  await expect(context).toContainText("Not reported");
  await expect(context.getByRole("meter")).toHaveCount(0);
  await context.getByRole("button", { name: "Context usage details" }).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Context usage details" }),
  ).toContainText("Not reported");
  await page.keyboard.press("Escape");

  // WaitingForUser → the composer is primary and enabled.
  const composer = page.locator(
    '[data-testid="scratch-message-composer"] [data-testid="capability-composer-input"]',
  );

  await expect(composer).toBeVisible();
  await expect(composer).toBeEditable();
});

test("scratch history opens on the latest 100 messages and pages back to the beginning", async ({
  page,
}) => {
  const runId = randomUUID();
  const source = loadScratchDetailFixture().scratchRunId;
  const detailPath = `/api/scratch-runs/${runId}`;

  try {
    await withE2EDb(async (pool) => {
      await pool.query(
        `INSERT INTO runs(id, project_id, run_kind, status, flow_version, created_by_user_id)
         SELECT $1, project_id, 'scratch', 'Running', 'scratch', created_by_user_id
           FROM scratch_runs WHERE run_id = $2`,
        [runId, source],
      );
      await pool.query(
        `INSERT INTO scratch_runs(run_id, project_id, name, initial_prompt, base_branch, base_commit, dialog_status, created_by_user_id)
         SELECT $1, project_id, 'Scratch history', initial_prompt, base_branch, base_commit, 'WaitingForUser', created_by_user_id
           FROM scratch_runs WHERE run_id = $2`,
        [runId, source],
      );
      await pool.query(
        `INSERT INTO run_messages(id, run_id, sequence, role, content)
         SELECT gen_random_uuid()::text, $1, n, 'assistant', 'Scratch history entry ' || n
           FROM generate_series(1, 105) n`,
        [runId],
      );
    });

    // Existing API callers can still request the complete transcript.
    const legacy = await page.request.get(detailPath);

    expect(legacy.ok()).toBe(true);
    expect((await legacy.json()).messages).toHaveLength(105);
    const loaded = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === detailPath &&
        response.request().method() === "GET",
    );

    await page.goto(`/scratch-runs/${runId}`);
    const response = await loaded;

    expect(response.ok()).toBe(true);
    const detail = (await response.json()) as {
      messages: { sequence: number }[];
    };

    expect(detail.messages.map(({ sequence }) => sequence)).toEqual(
      Array.from({ length: 100 }, (_, index) => index + 6),
    );
    const conversation = page
      .getByTestId("scratch-conversation")
      .filter({ visible: true });

    await expect(
      conversation.getByText("Scratch history entry 105", { exact: true }),
    ).toBeVisible();
    await expect(
      conversation.getByText("Scratch history entry 1", { exact: true }),
    ).toHaveCount(0);

    await conversation
      .getByRole("button", { name: "Load earlier messages" })
      .click();
    await expect(
      conversation.getByText("Scratch history entry 1", { exact: true }),
    ).toBeVisible();
    await expect(
      conversation.getByText("Scratch history entry 5", { exact: true }),
    ).toBeVisible();
    await expect(
      conversation.getByRole("button", { name: "Load earlier messages" }),
    ).toHaveCount(0);
    await conversation.getByRole("button", { name: "Jump to latest" }).click();
    await expect(
      conversation.getByText("Scratch history entry 105", { exact: true }),
    ).toBeVisible();
  } finally {
    await page.close();
    await withE2EDb((pool) =>
      pool.query("DELETE FROM runs WHERE id = $1", [runId]),
    );
  }
});

test("continue from a user request sends an edited turn from the recorded files and conversation", async ({
  baseURL,
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const origin = new URL(baseURL!).origin;
  const { projectSlug } = loadScratchDetailFixture();
  const projectId = await singleValue<string>(
    "SELECT id AS value FROM projects WHERE slug = $1",
    [projectSlug],
  );
  const launchKey = randomUUID();
  const first = "Keep the first design decision.";
  const selected = "Use the original layout.";
  const later = "Decision made only in the original Run.";
  const edited = "Try the alternative layout.";
  const launch = await request.post("/api/scratch-runs", {
    headers: { origin },
    data: { projectId, launchKey, baseBranch: "main", prompt: first },
  });

  expect(await launch.text()).toContain('"type":"scratch.launch_result"');
  const source = await singleValue<string>(
    "SELECT run_id AS value FROM scratch_runs WHERE launch_key=$1",
    [launchKey],
  );

  if (!source) throw new Error("Scratch launch did not record its Run");
  const workspaceFor = async (runId: string): Promise<string> => {
    const directory = await singleValue<string>(
      "SELECT worktree_path AS value FROM workspaces WHERE run_id=$1",
      [runId],
    );

    if (!directory) throw new Error(`Missing Scratch workspace for ${runId}`);

    return directory;
  };
  const sourcePath = await workspaceFor(source);
  const marker = "branch-design.txt";

  writeFileSync(path.join(sourcePath, marker), "before the request");
  const send = await request.post(`/api/scratch-runs/${source}/messages`, {
    headers: { origin },
    data: {
      content: selected,
      attachments: [
        { kind: "text_note", value: "Use the attached design brief." },
      ],
    },
  });

  expect(send.status(), await send.text()).toBe(202);
  writeFileSync(path.join(sourcePath, marker), "later in the source");
  const continuation = await request.post(
    `/api/scratch-runs/${source}/messages`,
    {
      headers: { origin },
      data: { content: later },
    },
  );

  expect(continuation.status(), await continuation.text()).toBe(202);

  await page.goto(`/scratch-runs/${source}`);
  const canvas = page
    .getByTestId("scratch-conversation")
    .filter({ visible: true });
  const row = canvas.getByRole("article").filter({ hasText: selected });
  const branch = row.getByRole("button", { name: "Continue from here" });

  await canvas.getByRole("button", { name: "Compact", exact: true }).click();
  await branch.click();
  const dialog = page.getByRole("dialog", { name: "Continue from here" });
  const input = dialog.getByRole("textbox");

  await expect(input).toHaveValue(selected);
  await expect(dialog.getByRole("checkbox")).toBeChecked();
  await dialog
    .getByRole("button", { name: "Cancel", exact: true })
    .last()
    .click();
  await expect(dialog).toHaveCount(0);
  await canvas.getByRole("button", { name: "Detailed", exact: true }).click();
  await branch.click();
  await input.fill(edited);
  const accepted = page.waitForResponse(
    (response) =>
      response.url().endsWith("/branch") &&
      response.request().method() === "POST",
  );

  await dialog.getByRole("button", { name: "Send", exact: true }).click();
  const response = await accepted;

  expect(response.status(), await response.text()).toBe(202);
  const child = ((await response.json()) as { runId: string }).runId;

  expect(child).not.toBe(source);
  await page.waitForURL((url) => url.pathname === `/scratch-runs/${child}`);
  await expect(canvas.getByText(first, { exact: true })).toBeVisible();
  await expect(canvas.getByText(edited, { exact: true })).toBeVisible();
  await expect(canvas.getByText(later, { exact: true })).toHaveCount(0);
  await expect(canvas.getByText(selected, { exact: true })).toHaveCount(0);
  const childPath = await workspaceFor(child);

  expect(childPath).not.toBe(sourcePath);
  expect(readFileSync(path.join(childPath, marker), "utf8")).toBe(
    "before the request",
  );
  expect(readFileSync(path.join(sourcePath, marker), "utf8")).toBe(
    "later in the source",
  );
  const session = await singleValue<string>(
    "SELECT host_session_id AS value FROM run_sessions WHERE run_id=$1",
    [child],
  );

  if (!session) throw new Error("Child Run has no delivered session");
  const readDelivered = (): unknown[] => {
    const receipt = JSON.parse(
      readFileSync(path.join(STUB_SESSIONS_DIR, `${session}.json`), "utf8"),
    ) as { prompts: unknown[] };

    return receipt.prompts;
  };

  await expect.poll(() => readDelivered().length).toBe(1);
  const delivered = JSON.stringify(readDelivered()[0]);

  for (const value of [first, edited, "Use the attached design brief."])
    expect(delivered).toContain(value);
  for (const value of [selected, later]) expect(delivered).not.toContain(value);

  const replay = await request.post(response.url(), {
    data: response.request().postDataJSON(),
    headers: { Origin: new URL(response.url()).origin },
  });

  expect(replay.status(), await replay.text()).toBe(202);
  expect(await replay.json()).toMatchObject({ runId: child });
});

test("scratch detail composer suggests project skills before live commands arrive", async ({
  page,
}) => {
  const fx = loadScratchDetailFixture();
  const catalogLoaded = page.waitForResponse(
    (response) => response.url().includes("/capability-catalog"),
    { timeout: 20_000 },
  );

  await page.goto(`/scratch-runs/${fx.scratchRunId}`);
  await catalogLoaded;

  const composer = page.locator(
    '[data-testid="scratch-message-composer"] [data-testid="capability-composer-input"]',
  );

  await composer.click();
  await page.keyboard.type("/aif");

  const item = page.locator(
    '[data-testid="capability-suggestion-item"][data-slug="aif-plan"]',
  );

  await expect(item).toBeVisible({ timeout: 10_000 });
});

test("scratch detail composer submits with Cmd or Ctrl Enter", async ({
  page,
}) => {
  const fx = loadScratchDetailFixture();
  const posted = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().includes(`/api/scratch-runs/${fx.scratchRunId}/messages`),
  );

  await page.route(
    `**/api/scratch-runs/${fx.scratchRunId}/messages`,
    async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();

        return;
      }

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true }),
      });
    },
  );
  await page.goto(`/scratch-runs/${fx.scratchRunId}`);

  const composer = page.locator(
    '[data-testid="scratch-message-composer"] [data-testid="capability-composer-input"]',
  );

  await composer.click();
  await page.keyboard.type("Keyboard submit check");
  await page.keyboard.press("ControlOrMeta+Enter");

  const request = await posted;
  const payload = request.postDataJSON() as { content?: string };

  expect(payload.content).toBe("Keyboard submit check");
});

test("scratch inspector toggles and surfaces change size + actions", async ({
  page,
}) => {
  const fx = loadScratchDetailFixture();

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/scratch-runs/${fx.scratchRunId}?inspector=open`);

  await expect(
    page.getByRole("main").locator('[data-testid="run-shell"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("main").locator('[data-testid="run-shell-inspector"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("main").locator('[data-testid="run-inspector"]'),
  ).toBeVisible();

  // The committed branch diff (README.md) gives a non-empty change size in the
  // always-visible header summary.
  await expect(
    page.getByRole("main").locator('[data-testid="run-header-change-summary"]'),
  ).toContainText("+");

  // The inspector action group: lifecycle actions + promote (existing routes).
  await expect(
    page.getByRole("main").locator('[data-testid="scratch-inspector-actions"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("main").locator('[data-testid="scratch-promote"]'),
  ).toBeVisible();

  // The inspector toggles closed and back open.
  await page.getByRole("button", { name: "Close inspector" }).click();
  await expect(
    page.getByRole("main").locator('[data-testid="run-shell-inspector"]'),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Open inspector" }).click();
  await expect(
    page.getByRole("main").locator('[data-testid="run-shell-inspector"]'),
  ).toBeVisible();
});

test("scratch workbench exposes the shared Diff renderer and a readable file tree", async ({
  page,
}) => {
  const fx = loadScratchDetailFixture();

  await page.goto(`/scratch-runs/${fx.scratchRunId}`);
  await page
    .getByRole("main")
    .getByRole("link", { name: /^Changes:/ })
    .click();
  await expect(page).toHaveURL(/[?&]wb=diff/);

  // The Changes link opens the collapsed Files/Diff workbench and selects Diff.
  await expect(
    page
      .getByRole("main")
      .getByTestId("workbench-disclosure")
      .filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("main").locator('[data-testid="run-diff"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("main").locator('[data-testid="diff-view"]'),
  ).toBeVisible();

  // Files tab → the tracked file tree; a member can open a file into the pane.
  await page.getByRole("tab", { name: "Files" }).click();
  await page.waitForURL(/[?&]wb=files/);
  await expect(
    page.getByRole("main").locator('[data-testid="file-tree"]'),
  ).toBeVisible();
  await expect(
    page
      .getByRole("main")
      .locator('[data-testid="file-tree-entry"]', { hasText: "README.md" }),
  ).toBeVisible();

  // Open the tracked Markdown file → the shared file pane renders the rich
  // Markdown view inside the copy-to-clipboard header (M35 T4.2), reusing the
  // same readRepoFiles + repoRelPathSchema path as flow runs.
  await page
    .locator('[data-testid="file-tree-entry"][data-entry-type="file"]', {
      hasText: "README.md",
    })
    .click();
  await page.waitForURL(/[?&]file=README\.md/);
  await expect(
    page.getByRole("main").locator('[data-testid="file-pane-shell"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("main").locator('[data-testid="file-copy-button"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("main").locator('[data-testid="markdown-rich-view"]'),
  ).toBeVisible();
});

// ADR-182 (T4.6): a message sent while the agent is busy is accepted by the
// server — the test supervisor advertises no steering, so it is QUEUED behind
// the running turn and dispatched when that turn ends. The browser holds no
// queue of its own. The launch prompt carries the seed's hold marker, so its
// turn stays open until the spec drops `<sessionId>.turn-release`.
test("sending while the agent is busy shows a Queued row and the composer stays usable", async ({
  page,
  baseURL,
}) => {
  test.setTimeout(150_000);
  const fx = loadScratchDetailFixture();
  const projectId = await singleValue<string>(
    "SELECT id AS value FROM projects WHERE slug = $1",
    [fx.projectSlug],
  );
  const name = `Busy send ${randomUUID().slice(0, 8)}`;
  // The launch answers after its first turn, which the seed holds: fire it
  // and find the run in the database.
  const launching = page.request.post("/api/scratch-runs", {
    headers: { origin: new URL(baseURL!).origin },
    data: {
      projectId,
      baseBranch: "main",
      name,
      visibility: "project",
      // The fixture's own branch `maister/<slug>` would shadow the derived
      // `maister/<slug>/scratch/...` ref.
      branchName: `e2e-busy-send/${randomUUID().slice(0, 8)}`,
      prompt: `${E2E_HOLD_TURN_MARKER} e2e:observe-context Keep working until told otherwise.`,
      reasoningEffort: "high",
      attachments: [],
    },
    timeout: 150_000,
  });
  let runId: string | null = null;
  let launchFailure: string | null = null;

  // The launch streams its stages; a refusal after the headers is an error
  // frame in a 200 body, and a held first turn never finishes the body.
  void launching.then(
    async (launch) => {
      launchFailure = `${launch.status()} ${await launch.text()}`;
    },
    (error: unknown) => {
      launchFailure = String(error);
    },
  );
  await expect
    .poll(
      async () => {
        runId = await singleValue<string>(
          "SELECT run_id AS value FROM scratch_runs WHERE name = $1",
          [name],
        );

        if (!runId && launchFailure)
          throw new Error(`launch ended without a run: ${launchFailure}`);

        return runId
          ? singleValue<string>(
              "SELECT dialog_status AS value FROM scratch_runs WHERE run_id = $1",
              [runId],
            )
          : null;
      },
      { timeout: 60_000 },
    )
    .toBe("Running");

  // Open the live tail after the initial prompt and usage have been ingested.
  // The provider holds its next transcript-changing event until instructed.
  await expect
    .poll(
      () =>
        singleValue<string>(
          "SELECT host_session_id AS value FROM run_context_usage WHERE run_id=$1 AND node_attempt_id IS NULL AND used_tokens=72000",
          [runId],
        ),
      { timeout: 30_000 },
    )
    .toBeTruthy();
  let streamOpens = 0;
  let detailReads = 0;

  page.on("request", (request) => {
    if (
      request.method() === "GET" &&
      new URL(request.url()).pathname === `/api/scratch-runs/${runId}`
    )
      detailReads++;

    if (
      request.resourceType() === "eventsource" &&
      new URL(request.url()).pathname === `/api/runs/${runId}/stream`
    )
      streamOpens++;
  });
  await page.goto(`/scratch-runs/${runId}`);
  const composer = page.locator(
    '[data-testid="scratch-message-composer"] [data-testid="capability-composer-input"]',
  );

  await expect(page.getByTestId("scratch-composer-stop")).toBeVisible({
    timeout: 30_000,
  });
  const context = page
    .getByTestId("scratch-conversation")
    .getByTestId("context-usage");

  await expect(context.getByRole("meter")).toHaveAttribute(
    "aria-valuenow",
    "72000",
  );
  expect(streamOpens).toBe(1);
  const hostSessionId = await singleValue<string>(
    "SELECT host_session_id AS value FROM run_sessions WHERE run_id = $1",
    [runId],
  );

  // The page boot and the ready catch-up both read the current detail.
  await expect.poll(() => detailReads).toBe(2);

  writeFileSync(
    path.join(STUB_SESSIONS_DIR, `${hostSessionId}.context-refresh`),
    "",
  );
  await expect(context.getByRole("meter")).toHaveAttribute(
    "aria-valuenow",
    "74000",
  );
  expect(detailReads).toBe(2);
  writeFileSync(
    path.join(STUB_SESSIONS_DIR, `${hostSessionId}.context-start`),
    "",
  );
  await expect(context).toContainText("Compacting context");
  await page.reload();
  await expect(context.getByRole("meter")).toHaveAttribute(
    "aria-valuenow",
    "74000",
  );
  await expect(context).toContainText("Compacting context");
  await composer.click();
  const queuedText = "e2e:context-output-limit Queued while the agent works";

  await page.keyboard.type(queuedText);
  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes(`/api/scratch-runs/${runId}/messages`),
  );

  await page.getByTestId("scratch-composer-send").click();
  const response = await sent;

  expect(response.status()).toBe(202);
  expect(await response.json()).toMatchObject({
    delivery: "queued",
    dialogStatus: "Running",
  });
  const badge = page.locator(
    '[data-testid="scratch-delivery-badge"][data-delivery="queued"]',
  );

  await expect(badge).toBeVisible({ timeout: 30_000 });
  await expect(badge).toHaveText("Queued");
  const queuedMessage = page
    .getByTestId("scratch-conversation")
    .locator("[data-transcript-message-id]")
    .filter({ hasText: queuedText });
  const queuedId = await queuedMessage.getAttribute(
    "data-transcript-message-id",
  );

  expect(queuedId).toBeTruthy();
  await expect(page.getByTestId("scratch-delivery-notice")).toBeVisible();
  // The composer stays usable while the agent works.
  await expect(composer).toBeEditable();

  // Observe compaction before the held prompt settles.
  writeFileSync(
    path.join(STUB_SESSIONS_DIR, `${hostSessionId}.context-complete`),
    "",
  );
  await expect(context).toContainText("Not reported", { timeout: 30_000 });
  await expect(context.getByRole("meter")).toHaveCount(0);
  await expect(
    page.getByText("Context compacted", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Context compaction failed", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Context compaction cancelled", { exact: true }),
  ).toBeVisible();
  const compaction = page.getByText("Context compacted", { exact: true });

  await expect(compaction).toHaveCount(1);
  await compaction.click();
  await expect(page.getByText("Synthetic compaction summary")).toBeVisible();
  const compactionSequence = await singleValue<string>(
    `SELECT run_sequence::text AS value FROM execution_events
       WHERE run_id = $1 AND ingest_disposition = 'accepted'
         AND event_type = 'session.update'
         AND payload->'update'->>'sessionUpdate' = 'compaction_update'
         AND payload->'update'->>'compactionId' = 'e2e-context'
         AND payload->'update'->>'status' = 'completed'`,
    [runId],
  );

  if (!compactionSequence)
    throw new Error("Completed compaction has no durable event sequence");
  const replay = await page.evaluate(
    async ({ id, sequence }) => {
      const abort = new AbortController();
      const timeout = setTimeout(() => abort.abort(), 10_000);

      try {
        const response = await fetch(
          `/api/runs/${id}/stream?context=1&lastEventId=0`,
          {
            signal: abort.signal,
          },
        );

        if (!response.ok || !response.body)
          throw new Error("Context replay did not open");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let events = "";
        const targetObserved = (): boolean =>
          events
            .split("\n\n")
            .slice(0, -1)
            .some(
              (frame) =>
                frame.startsWith(`id: ${sequence}\n`) &&
                frame.includes('"type":"session.update"'),
            );

        while (
          !events.includes('"type":"session.context_snapshot"') ||
          !targetObserved()
        ) {
          const next = await reader.read();

          if (next.done) break;
          events += decoder.decode(next.value, { stream: true });
        }

        return {
          snapshot: events.includes('"type":"session.context_snapshot"'),
          targetObserved: targetObserved(),
          summaryDisclosed: events.includes("Synthetic compaction summary"),
        };
      } finally {
        clearTimeout(timeout);
        abort.abort();
      }
    },
    { id: runId, sequence: compactionSequence },
  );

  expect(replay).toEqual({
    snapshot: true,
    targetObserved: true,
    summaryDisclosed: false,
  });
  writeFileSync(
    path.join(STUB_SESSIONS_DIR, `${hostSessionId}.context-after`),
    "",
  );
  await expect(context.getByRole("meter")).toHaveAttribute(
    "aria-valuenow",
    "35000",
  );
  await expect(page.getByText("After 35,000 / 100,000 tokens")).toBeVisible();
  await expect(badge).toHaveText("Queued");

  // End the running turn so the queued message can be dispatched.
  writeFileSync(
    path.join(STUB_SESSIONS_DIR, `${hostSessionId}.turn-release`),
    "",
  );
  await expect(page.getByTestId("scratch-delivery-badge")).toHaveCount(0, {
    timeout: 60_000,
  });
  await expect(queuedMessage).toHaveAttribute(
    "data-transcript-message-id",
    queuedId!,
  );
  expect(
    await singleValue<string>(
      "SELECT delivery AS value FROM run_messages WHERE run_id = $1 AND content = $2",
      [runId, queuedText],
    ),
  ).toBe("prompted");
  expect((await launching).status()).toBe(200);
  const promptLimit = page.getByTestId("scratch-context-limit");

  await expect(promptLimit).toContainText(
    "The response reached the agent’s output limit.",
  );
  await expect(composer).toBeEditable();
  await page
    .context()
    .addCookies([{ name: "NEXT_LOCALE", value: "ru", url: baseURL! }]);
  await page.reload();
  await expect(page.getByText("Контекст сжат", { exact: true })).toBeVisible();
  await expect(promptLimit).toContainText("Ответ достиг лимита вывода агента.");
});

test("E2E-SID-12 T29 Pending startup stage, busy + Attachment parity, requestId retry deduplication, and EN/RU error copy", async ({
  page,
  baseURL,
}) => {
  const source = loadScratchDetailFixture().scratchRunId;
  const pendingRunId = randomUUID();
  const busyRunId = randomUUID();

  try {
    await withE2EDb(async (pool) => {
      // 1. Seed a Pending host-owned Scratch Run at pre_create_stage = 'pending_inputs'
      await pool.query(
        `INSERT INTO runs(id, project_id, run_kind, status, flow_version, created_by_user_id)
         SELECT $1, project_id, 'scratch', 'Pending', 'scratch', created_by_user_id
           FROM scratch_runs WHERE run_id = $2`,
        [pendingRunId, source],
      );
      await pool.query(
        // The scheduler blocks pending_inputs without a launch capture.
        // Publish the two rows atomically and keep delivery outside the UI test window.
        `WITH pending AS (
           INSERT INTO scratch_runs(run_id, project_id, name, initial_prompt, base_branch, base_commit, dialog_status, pre_create_stage, created_by_user_id)
           SELECT $1, project_id, 'Pending Startup UX', initial_prompt, base_branch, base_commit, 'Starting', 'pending_inputs', created_by_user_id
             FROM scratch_runs WHERE run_id = $2
           RETURNING run_id, created_by_user_id
         )
         INSERT INTO scratch_turn_input_captures(id, run_id, turn_scope_key, actor_user_id, manifest_digest, next_attempt_at, deadline_at)
         SELECT gen_random_uuid()::text, run_id, 'launch', created_by_user_id, repeat('a', 64),
                now() + interval '5 minutes', now() + interval '10 minutes'
           FROM pending`,
        [pendingRunId, source],
      );

      // 2. Seed a Running Scratch Run to verify busy + Attachment parity & requestId retry
      await pool.query(
        `INSERT INTO runs(id, project_id, run_kind, status, flow_version, created_by_user_id)
         SELECT $1, project_id, 'scratch', 'Running', 'scratch', created_by_user_id
           FROM scratch_runs WHERE run_id = $2`,
        [busyRunId, source],
      );
      await pool.query(
        `INSERT INTO scratch_runs(run_id, project_id, name, initial_prompt, base_branch, base_commit, dialog_status, created_by_user_id)
         SELECT $1, project_id, 'Busy Attachments UX', initial_prompt, base_branch, base_commit, 'Running', created_by_user_id
           FROM scratch_runs WHERE run_id = $2`,
        [busyRunId, source],
      );
    });

    // Verify dedicated Pending startup stage (no agentBusy spinner, no broken Stop button)
    await page.goto(`/scratch-runs/${pendingRunId}`);
    const pendingConv = page
      .getByTestId("scratch-conversation")
      .filter({ visible: true });

    await expect(
      pendingConv.getByTestId("scratch-startup-stage"),
    ).toContainText("Publishing attachments to execution host…");
    await expect(pendingConv.getByTestId("scratch-agent-busy")).toHaveCount(0);
    await expect(pendingConv.getByTestId("scratch-composer-stop")).toHaveCount(
      0,
    );

    // RU locale check on Pending startup stage
    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: "ru", url: baseURL! }]);
    await page.reload();
    await expect(
      pendingConv.getByTestId("scratch-startup-stage"),
    ).toContainText("Загружаем вложения на хост исполнения…");

    // Switch back to EN for busy composer checks
    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: "en", url: baseURL! }]);

    const sentBodies: Array<Record<string, unknown>> = [];

    await page.route(
      `**/api/scratch-runs/${busyRunId}/messages`,
      async (route) => {
        const parsed = JSON.parse(route.request().postData() ?? "{}") as Record<
          string,
          unknown
        >;

        sentBodies.push(parsed);
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            code: "CONFLICT",
            message: "transfer interrupted",
            details: { reason: "transfer_interrupted" },
          }),
        });
      },
    );

    await page.goto(`/scratch-runs/${busyRunId}`);
    const busyConv = page
      .getByTestId("scratch-conversation")
      .filter({ visible: true });

    // + Attachment metadata button MUST be available while busy (Running + sendsWhileBusy)
    const addAttachmentBtn = busyConv.getByRole("button", {
      name: /\+ Attachment/u,
    });

    await expect(addAttachmentBtn).toBeVisible();
    await addAttachmentBtn.click();
    await busyConv.getByLabel("URL, path, or note").fill("src/example.ts");

    const editor = busyConv.locator(
      '[data-testid="scratch-message-composer"] [data-testid="capability-composer-input"]',
    );

    await editor.click();
    await expect(editor).toBeFocused();
    await editor.fill("Check this file while busy");

    const sendBtn = busyConv.getByTestId("scratch-composer-send");

    await sendBtn.click();
    await expect(busyConv.getByRole("alert")).toContainText(
      "Attachment transfer was interrupted before completion. Retry sending — your draft and request ID are preserved.",
    );

    // Retry unchanged draft -> exact same requestId UUID
    await sendBtn.click();
    await expect.poll(() => sentBodies.length).toBe(2);
    expect(sentBodies[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(sentBodies[1]?.requestId).toBe(sentBodies[0]?.requestId);
    expect(sentBodies[0]?.attachments).toEqual([
      { kind: "text_note", value: "src/example.ts" },
    ]);

    // RU error copy check on transfer_interrupted
    await page
      .context()
      .addCookies([{ name: "NEXT_LOCALE", value: "ru", url: baseURL! }]);
    await page.reload();
    const ruEditor = busyConv.locator(
      '[data-testid="scratch-message-composer"] [data-testid="capability-composer-input"]',
    );

    await ruEditor.click();
    await expect(ruEditor).toBeFocused();
    await ruEditor.fill("Проверка локализации ошибки");
    await busyConv.getByTestId("scratch-composer-send").click();
    await expect(busyConv.getByRole("alert")).toContainText(
      "Передача вложений прервалась до завершения. Повторите отправку — черновик и идентификатор запроса сохранены.",
    );
  } finally {
    await page.close();
    await withE2EDb((pool) =>
      pool.query("DELETE FROM runs WHERE id = ANY($1::text[])", [
        [pendingRunId, busyRunId],
      ]),
    );
  }
});

test("E2E-SID-17 enforces private scratch run 404 for another user and real-server message requestId deduplication", async ({
  baseURL,
  browser,
  request,
}) => {
  const origin = new URL(baseURL!).origin;
  const fixtures = loadFixtures();
  const fx = fixtures.byKey.scratch;
  const member = fixtures.users.member;
  const secretPrompt = `Private scratch marker ${randomUUID()}`;
  const launchRequestId = randomUUID();
  let runId: string | undefined;
  const otherContext = await browser.newContext({
    storageState: { cookies: [], origins: [] },
  });

  try {
    const launched = await request.post("/api/scratch-runs", {
      headers: { origin },
      data: {
        projectId: fx.projectId,
        runnerId: fx.runnerId,
        requestId: launchRequestId,
        baseBranch: "main",
        visibility: "private",
        name: `Private ${launchRequestId.slice(0, 8)}`,
        prompt: secretPrompt,
      },
    });
    const launchText = await launched.text();

    expect(launched.status(), launchText).toBe(200);
    runId = launchText
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map(
        (line) =>
          JSON.parse(line.slice(5)) as {
            type?: string;
            result?: { runId?: string };
          },
      )
      .find((frame) => frame.type === "scratch.launch_result")?.result?.runId;
    expect(runId).toBeTruthy();

    // Real-server message requestId deduplication & conflict
    const msgRequestId = randomUUID();
    const content = `Idempotent follow-up ${msgRequestId.slice(0, 8)}`;
    const firstMsg = await request.post(`/api/scratch-runs/${runId}/messages`, {
      headers: { origin },
      data: { requestId: msgRequestId, content },
    });

    expect(firstMsg.status(), await firstMsg.text()).toBe(202);
    const firstBody = (await firstMsg.json()) as { messageId: string };

    expect(firstBody.messageId).toBeTruthy();

    const replayMsg = await request.post(
      `/api/scratch-runs/${runId}/messages`,
      {
        headers: { origin },
        data: { requestId: msgRequestId, content },
      },
    );

    expect(replayMsg.status()).toBe(202);
    expect((await replayMsg.json()).messageId).toBe(firstBody.messageId);
    expect(
      await singleValue<number>(
        "SELECT count(*)::int AS value FROM run_messages WHERE run_id = $1 AND role = 'user' AND content = $2",
        [runId, content],
      ),
    ).toBe(1);

    const conflictMsg = await request.post(
      `/api/scratch-runs/${runId}/messages`,
      {
        headers: { origin },
        data: { requestId: msgRequestId, content: `${content} mutated` },
      },
    );

    expect(conflictMsg.status()).toBe(409);
    expect(await conflictMsg.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "request_id_conflict" },
    });

    // Private-run 404 isolation for another signed-in user
    const otherPage = await otherContext.newPage();

    await otherPage.goto("/login");
    await otherPage.locator('input[name="email"]').fill(member.email);
    await otherPage.locator('input[name="password"]').fill(member.password);
    await otherPage.locator('form button[type="submit"]').click();
    await otherPage.waitForURL((url) => !url.pathname.startsWith("/login"));

    const getRes = await otherContext.request.get(`/api/scratch-runs/${runId}`);

    expect(getRes.status()).toBe(404);
    expect(await getRes.text()).not.toContain(secretPrompt);

    const postRes = await otherContext.request.post(
      `/api/scratch-runs/${runId}/messages`,
      {
        headers: { origin },
        data: { content: "Unauthorized write" },
      },
    );

    expect(postRes.status()).toBe(404);

    await otherPage.goto(`/scratch-runs/${runId}`);
    await expect(otherPage.getByRole("heading", { name: "404" })).toBeVisible();
    await expect(
      otherPage.getByText(secretPrompt, { exact: true }),
    ).toHaveCount(0);
  } finally {
    await otherContext.close();
    if (runId) await stopScratchFixture(request, origin, runId);
  }
});

test("E2E-EDGE-EXPW-03 copy retains only the selected text and linking requires a distinct audience confirmation", async ({
  request,
  page,
  baseURL,
}) => {
  test.setTimeout(120000);
  const { projectSlug } = loadScratchDetailFixture();
  const projectId = await singleValue<string>(
    "SELECT id AS value FROM projects WHERE slug=$1",
    [projectSlug],
  );
  const taskId = randomUUID();
  const secretText = "Not selected " + randomUUID();
  const selected = "Retain only this paragraph @reviewer " + randomUUID();

  await withE2EDb((pool) =>
    pool.query(
      "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES($1,$2,99441,'Reviewed destination','Target')",
      [taskId, projectId],
    ),
  );
  const tokenRequest = await request.post("/api/account/tokens", {
    data: {
      name: "Scratch selection " + randomUUID(),
      scopes: [
        "scratch:read",
        "scratch:share",
        "tasks:read",
        "tasks:update",
        "comments:create",
      ],
    },
  });

  expect(tokenRequest.status()).toBe(201);
  const { id, token } = await tokenRequest.json();

  try {
    const interactiveHeaders = { origin: new URL(baseURL!).origin };
    const launch = await request.post("/api/scratch-runs", {
      headers: interactiveHeaders,
      data: {
        projectId,
        baseBranch: "main",
        prompt: secretText,
        visibility: "private",
        reasoningEffort: "high",
        attachments: [],
      },
    });

    expect(await launch.text()).toContain('"type":"scratch.launch_result"');
    const runId = await singleValue<string>(
      "SELECT run_id AS value FROM scratch_runs WHERE initial_prompt=$1",
      [secretText],
    );
    const posted = await request.post(
      "/api/scratch-runs/" + runId + "/messages",
      { headers: interactiveHeaders, data: { content: selected } },
    );

    expect(posted.ok(), await posted.text()).toBe(true);
    const headers = { authorization: "Bearer " + token };
    const base =
      "/api/v1/ext/projects/" + projectSlug + "/scratch-runs/" + runId;
    const read = async () => (await request.get(base, { headers })).json();
    const original = await read();
    const selection = {
      expectedRevision: original.revision,
      taskId,
      mode: "copy",
      selectionIds: [original.turnId],
    };
    const post = (data: object, key = randomUUID() as string) =>
      request.post(base + "/handoff", {
        data,
        headers: { ...headers, "Idempotency-Key": key },
      });
    const preview = async (data: object) => {
      const response = await request.post(base + "/handoff/preview", {
        data,
        headers,
      });

      expect(response.status(), await response.text()).toBe(200);
      const { previewDigest, expiresAt, output } = await response.json();

      return { previewDigest, expiresAt, output };
    };
    const obsolete = await preview(selection);

    await withE2EDb((pool) =>
      pool.query("UPDATE tasks SET revision=revision+1 WHERE id=$1", [taskId]),
    );
    expect(
      (
        await post({
          ...selection,
          previewDigest: obsolete.previewDigest,
          expiresAt: obsolete.expiresAt,
        })
      ).status(),
    ).toBe(409);
    const { output, ...proof } = await preview(selection);

    expect(output).toEqual([selected]);
    const key = randomUUID();
    const copy = await post({ ...selection, ...proof }, key);

    expect(copy.status(), await copy.text()).toBe(200);
    expect(await (await post({ ...selection, ...proof }, key)).json()).toEqual(
      await copy.json(),
    );
    expect(await read()).toMatchObject({
      visibility: "private",
      revision: original.revision,
    });
    await withE2EDb(async (pool) => {
      expect(
        (
          await pool.query("SELECT body FROM task_comments WHERE task_id=$1", [
            taskId,
          ])
        ).rows,
      ).toEqual([{ body: selected }]);
      expect(
        (
          await pool.query(
            "SELECT visibility,linked_task_id FROM scratch_runs WHERE run_id=$1",
            [runId],
          )
        ).rows,
      ).toEqual([{ visibility: "private", linked_task_id: null }]);
      expect(
        (
          await pool.query(
            "SELECT id FROM product_task_materials WHERE task_id=$1",
            [taskId],
          )
        ).rowCount,
      ).toBe(0);
    });
    const link = { ...selection, mode: "link", selectionIds: [] };
    const { previewDigest, expiresAt } = await preview(link);

    expect((await post({ ...link, previewDigest, expiresAt })).status()).toBe(
      422,
    );
    const accepted = await post({
      ...link,
      previewDigest,
      expiresAt,
      confirmShare: true,
    });

    expect(accepted.status(), await accepted.text()).toBe(200);
    expect(await read()).toMatchObject({ visibility: "shared" });
    expect(
      await singleValue<string>(
        "SELECT linked_task_id AS value FROM scratch_runs WHERE run_id=$1",
        [runId],
      ),
    ).toBe(taskId);
    await page.goto("/scratch-runs/" + runId);
    await expect(
      page
        .getByTestId("scratch-conversation")
        .getByText(selected, { exact: true }),
    ).toBeVisible();
  } finally {
    await request.delete("/api/account/tokens/" + id);
  }
});
