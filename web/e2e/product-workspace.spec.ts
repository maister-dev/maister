import type { Page } from "@playwright/test";

import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { invocationFromEnvironment } from "../test-support/process-invocation";

import { countRows, withE2EDb } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";

async function holdBoardResponse(page: Page, pathname: string) {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const sent = Promise.withResolvers<void>();

  await page.route(
    (url) =>
      url.pathname === pathname && url.searchParams.get("board") === "open",
    async (route) => {
      try {
        started.resolve();
        const response = await route.fetch();

        await release.promise;
        await route.fulfill({ response });
      } finally {
        sent.resolve();
      }
    },
    { times: 1 },
  );

  return {
    release: release.resolve,
    sent: sent.promise,
    started: started.promise,
  };
}

test("PW-01 switches the project presentation and retains the account choice after reload @product-browser", async ({
  page,
}) => {
  const { projectSlug } = loadFixtures().byKey.board;

  await page.goto(`/projects/${projectSlug}`);
  const mode = page.getByTestId("workspace-mode-desktop");

  await page.goto(`/product/projects/${projectSlug}`);
  await expect(
    mode.getByRole("button", { name: "Product", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#product-project-rail")).toBeVisible();
  await expect(page.getByTestId("rail-nav-inbox")).toBeVisible();
  await expect(page.getByTestId("rail-nav-activity")).toBeVisible();
  await expect(page.getByTestId("rail-nav-home")).toHaveCount(0);
  await expect(page.getByTestId("rail-nav-projects")).toHaveCount(0);
  await expect(page.getByTestId("rail-nav-studio")).toHaveCount(0);
  await page.goBack();
  await expect(
    mode.getByRole("button", { name: "Engineering", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#product-project-rail")).toHaveCount(0);
  await expect(page.getByTestId("rail-nav-home")).toBeVisible();
  let refuse = true;

  await page.route(`**/projects/${projectSlug}`, async (route) => {
    if (refuse && route.request().headers()["next-action"]) {
      refuse = false;
      await route.abort();

      return;
    }
    await route.fallback();
  });

  await mode.getByRole("button", { name: "Product", exact: true }).click();
  await expect(
    page.getByText("Could not save the view. Try again."),
  ).toBeVisible();
  await expect(page).toHaveURL(`/projects/${projectSlug}`);
  await expect(
    mode.getByRole("button", { name: "Engineering", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await mode.getByRole("button", { name: "Product", exact: true }).click();
  await expect(page).toHaveURL(`/product/projects/${projectSlug}`);
  await expect(
    mode.getByRole("button", { name: "Product", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page
      .locator("#product-project-rail")
      .getByRole("button", { expanded: true }),
  ).toHaveCount(1);
  const separator = page.getByRole("separator", { name: "Project rail width" });

  await separator.focus();
  await separator.press("End");
  await expect(separator).toHaveAttribute("aria-valuenow", "340");
  await separator.press("ArrowLeft");
  await expect(separator).toHaveAttribute("aria-valuenow", "330");

  await page.reload();
  await expect(separator).toHaveAttribute("aria-valuenow", "330");
  await expect(
    mode.getByRole("button", { name: "Product", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await mode.getByRole("button", { name: "Engineering", exact: true }).click();
  await expect(page).toHaveURL(`/projects/${projectSlug}`);

  await page.setViewportSize({ width: 412, height: 820 });
  const drawerToggle = page.getByTestId("mobile-rail-toggle");
  const mobile = page.getByTestId("workspace-mode-mobile");

  await drawerToggle.click();
  await mobile.getByRole("button", { name: "Product", exact: true }).click();
  await expect(page).toHaveURL(`/product/projects/${projectSlug}`);
  await expect(page.getByTestId("mobile-rail-drawer")).toHaveCount(0);
  expect(
    await page.locator("body").evaluate((body) => body.scrollWidth),
  ).toBeLessThanOrEqual(413);

  await drawerToggle.click();
  await mobile
    .getByRole("button", { name: "Engineering", exact: true })
    .click();
  await expect(page).toHaveURL(`/projects/${projectSlug}`);

  const origin = new URL(page.url()).origin;

  await page.context().addCookies([
    { name: "NEXT_LOCALE", value: "ru", url: origin },
    { name: "theme", value: "dark", url: origin },
  ]);
  await page.goto(`/product/projects/${projectSlug}`);
  await expect(page.locator("html")).toHaveAttribute("lang", "ru");
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await expect(
    page.getByRole("heading", { name: "Задачи в работе" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Доска задач", exact: true }),
  ).toHaveAttribute("aria-expanded", "false");
});

test("PW-02 explains when Product has no accessible projects @product-browser", async ({
  baseURL,
  browser,
}) => {
  const context = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });

  try {
    const reader = await context.newPage();
    const { nobody } = loadFixtures().byKey.desk;

    await reader.goto("/login");
    await reader.locator('input[name="email"]').fill(nobody.email);
    await reader.locator('input[name="password"]').fill(nobody.password);
    await reader.locator('form button[type="submit"]').click();
    await reader.waitForURL((url) => !url.pathname.startsWith("/login"));
    await reader.goto("/product");
    await expect(
      reader.getByText("No projects are available to you yet."),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});

test("PW-03 a keyed first send opens one native scratch Run after repeated delivery", async ({
  page,
  request,
}) => {
  const { projectId, projectSlug, runnerId } = loadFixtures().byKey.scratch;
  const before = await countRows("scratch_runs", "project_id = $1", [
    projectId,
  ]);

  await page.goto(`/product/projects/${projectSlug}/new`);
  const suggestion = "Summarize what I should review in this project.";

  await page.getByRole("button", { name: suggestion }).click();
  await expect(page.getByTestId("scratch-composer")).toContainText(suggestion);
  expect(await countRows("scratch_runs", "project_id = $1", [projectId])).toBe(
    before,
  );
  const launchKey = randomUUID();
  const data = {
    projectId,
    runnerId,
    launchKey,
    baseBranch: "main",
    prompt: "Summarize the project.",
  };
  const first = await request.post("/api/scratch-runs", { data });

  expect(first.status()).toBe(200);
  const body = await first.text();
  const result = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((frame) => frame.type === "scratch.launch_result");

  expect(result?.result?.runId).toBeTruthy();
  const replay = await request.post("/api/scratch-runs", { data });

  expect(replay.status()).toBe(200);
  expect(await replay.text()).toContain(result.result.runId);
  expect(await countRows("scratch_runs", "launch_key = $1", [launchKey])).toBe(
    1,
  );
  const changed = await request.post("/api/scratch-runs", {
    data: { ...data, prompt: "Different request" },
  });

  expect(changed.status()).toBe(409);
});

test("PW-03 starts a task discussion with its project context and retains the draft after refusal", async ({
  page,
}) => {
  const { projectId, projectSlug, runId } = loadFixtures().byKey.board;

  if (!runId) throw new Error("Expected a board Run");
  const {
    rows: [task],
  } = await withE2EDb((pool) =>
    pool.query<{ id: string; number: number }>(
      "SELECT t.id, t.number FROM runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=$1",
      [runId],
    ),
  );

  await page.goto(`/runs/${runId}`);
  const mode = page.getByTestId("workspace-mode-desktop");

  await mode.getByRole("button", { name: "Product", exact: true }).click();
  try {
    await page
      .getByRole("link", { name: "Discuss task in a new conversation" })
      .click();
    await expect(page).toHaveURL(
      `/product/projects/${projectSlug}/new?task=${task.number}`,
    );
    await expect(
      page.getByRole("main").getByRole("link", { name: /-\d+$/ }),
    ).toHaveAttribute("href", `/projects/${projectSlug}/tasks/${task.number}`);
    const draft = "What should I check before approving this task?";
    const editor = page.getByTestId("capability-composer-input");

    await editor.fill(draft);
    const engineering = mode.getByRole("button", {
      name: "Engineering",
      exact: true,
    });
    const product = mode.getByRole("button", { name: "Product", exact: true });

    await engineering.click();
    await expect(engineering).toHaveAttribute("aria-pressed", "true");
    await expect(editor).toHaveText(draft);
    await product.click();
    await expect(product).toHaveAttribute("aria-pressed", "true");
    await expect(editor).toHaveText(draft);
    await page.route("**/api/scratch-runs", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      await route.fulfill({ status: 503, json: { message: "Try again" } });
    });
    const request = page.waitForRequest(
      (item) =>
        item.method() === "POST" && item.url().endsWith("/api/scratch-runs"),
    );

    await page.getByRole("button", { name: "Launch scratch run" }).click();
    expect((await request).postDataJSON()).toMatchObject({
      projectId,
      linkedTaskId: task.id,
      prompt: draft,
    });
    await expect(
      page.getByRole("button", { name: "Launch scratch run" }),
    ).toBeEnabled();
    await expect(editor).toHaveText(draft);
  } finally {
    await mode
      .getByRole("button", { name: "Engineering", exact: true })
      .click();
  }
});

test("PW-06 defers the native board until explicitly opened @product-browser", async ({
  page,
}) => {
  const { projectId, projectSlug } = loadFixtures().byKey.board;
  const invocation = invocationFromEnvironment();

  if (!invocation)
    throw new Error("Expected an isolated production web fixture");
  const readCount = async () => {
    const log = await readFile(
      path.join(invocation.directory, "e2e-web.log"),
      "utf8",
    );

    return log
      .split("\n")
      .filter(
        (line) =>
          line.includes('"msg":"full board read"') &&
          line.includes(`"projectId":"${projectId}"`),
      ).length;
  };
  const requestedBoards: string[] = [];

  page.on("request", (request) => {
    const url = new URL(request.url());

    if (
      url.pathname === `/product/projects/${projectSlug}` &&
      url.searchParams.get("board") === "open"
    ) {
      requestedBoards.push(request.url());
    }
  });

  const initial = await readCount();
  const projectPath = `/product/projects/${projectSlug}`;
  const attention = Promise.withResolvers<void>();

  await page.route(
    "**/api/attention/stream**",
    async (route) => {
      await attention.promise;
      const id = String(Date.now());
      const tick = {
        type: "attention.tick",
        id,
        occurredAt: new Date().toISOString(),
        decisions: 0,
        updates: 0,
        changed: ["work"],
        projectIds: [],
      };

      await route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: `id: ${id}\nevent: attention.tick\ndata: ${JSON.stringify(tick)}\n\n`,
      });
    },
    { times: 1 },
  );
  await page.goto(projectPath);
  const disclosure = page.getByRole("button", {
    name: "Task board",
    exact: true,
  });

  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.focus();
  await disclosure.hover();
  const coldRefresh = page.waitForResponse((response) => {
    const url = new URL(response.url());

    return url.pathname === projectPath && url.searchParams.has("_rsc");
  });

  attention.resolve();
  expect((await coldRefresh).ok()).toBe(true);
  expect(requestedBoards).toHaveLength(0);
  expect(await readCount()).toBe(initial);

  await disclosure.press("Enter");
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.locator("#product-board-panel").getByTestId("flight-card").first(),
  ).toBeVisible();
  expect(requestedBoards).toHaveLength(1);
  expect(await readCount()).toBe(initial + 1);

  await page.goto(projectPath);
  const held = await holdBoardResponse(page, projectPath);

  try {
    await disclosure.click();
    await expect(page.getByText("Loading task board…")).toBeVisible();
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
    await expect(disclosure).toBeEnabled();
    await disclosure.press("Enter");
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  } finally {
    held.release();
  }
  await held.sent;
  await expect(page).toHaveURL(`/product/projects/${projectSlug}`);
  await expect(page.locator("#product-board-panel")).toBeEmpty();
  await expect(disclosure).toBeFocused();

  const beforeReopen = await readCount();

  await disclosure.press("Enter");
  await expect(
    page.locator("#product-board-panel").getByTestId("flight-card").first(),
  ).toBeVisible();
  expect((await readCount()) - beforeReopen).toBeLessThanOrEqual(1);

  await page.goto(projectPath);
  const delayed = await holdBoardResponse(page, projectPath);
  const readsBeforeRapidReopen = await readCount();
  const requestsBeforeRapidReopen = requestedBoards.length;

  try {
    await disclosure.click();
    await delayed.started;
    await disclosure.press("Enter");
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await disclosure.press("Enter");
    await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  } finally {
    delayed.release();
  }
  await delayed.sent;
  await expect(
    page.locator("#product-board-panel").getByTestId("flight-card").first(),
  ).toBeVisible();
  expect(
    requestedBoards.length - requestsBeforeRapidReopen,
  ).toBeLessThanOrEqual(2);
  expect((await readCount()) - readsBeforeRapidReopen).toBeLessThanOrEqual(2);

  await page.goto(projectPath);
  const failedRead = path.join(
    invocation.directory,
    `product-board-fail-${projectId}`,
  );

  await writeFile(failedRead, "", { flag: "wx" });
  try {
    const previous = await readCount();

    await disclosure.click();
    const panel = page.locator("#product-board-panel");

    await expect(panel.getByRole("alert")).toContainText(
      "Could not load the task board.",
    );
    await expect(
      page.getByRole("heading", { name: "E2E Acceptance Board" }),
    ).toBeVisible();
    expect(await readCount()).toBe(previous + 1);
    await panel.getByRole("button", { name: "Retry" }).click();
    const card = panel.getByTestId("flight-card-open").first();

    await expect(card).toBeVisible();
    expect(await readCount()).toBe(previous + 2);
    const runPath = await card.getAttribute("href");

    if (!runPath) throw new Error("Native card is missing its Run route");
    await card.press("Enter");
    await expect(page).toHaveURL(runPath);
  } finally {
    await rm(failedRead, { force: true });
  }
});

test("PW-06 discards an open board response after switching projects @product-browser", async ({
  page,
}) => {
  const { board, scratch } = loadFixtures().byKey;
  const boardPath = `/product/projects/${board.projectSlug}`;
  const scratchPath = `/product/projects/${scratch.projectSlug}`;

  await page.goto(boardPath);
  const mode = page.getByTestId("workspace-mode-desktop");

  await mode.getByRole("button", { name: "Product", exact: true }).click();
  const nextProject = page.locator(`a[href="${scratchPath}"]:visible`).first();
  const held = await holdBoardResponse(page, boardPath);

  try {
    await expect(nextProject).toBeVisible();
    await page.getByRole("button", { name: "Task board", exact: true }).click();
    await expect(page.getByText("Loading task board…")).toBeVisible();
    await nextProject.click();
    await expect(page).toHaveURL(scratchPath);
    held.release();
    await held.sent;
    await expect(
      page.getByRole("heading", { name: "E2E Acceptance Scratch" }),
    ).toBeVisible();
    await expect(page.locator("#product-board-panel")).toBeEmpty();
  } finally {
    held.release();
    await mode
      .getByRole("button", { name: "Engineering", exact: true })
      .click();
  }
});

test("PW-06 rechecks project access before an expanded board loads @product-browser", async ({
  browser,
  baseURL,
}) => {
  const fixtures = loadFixtures();
  const { projectId, projectSlug } = fixtures.byKey.scratch;
  const member = fixtures.users.member;
  const grantId = randomUUID();
  const reader = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  const release = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  const projectPath = `/product/projects/${projectSlug}`;

  try {
    await withE2EDb((pool) =>
      pool.query(
        "INSERT INTO project_members (id, project_id, user_id, role) VALUES ($1,$2,$3,'member')",
        [grantId, projectId, member.id],
      ),
    );
    const page = await reader.newPage();

    await page.goto("/login");
    await page.locator('input[name="email"]').fill(member.email);
    await page.locator('input[name="password"]').fill(member.password);
    await page.locator('form button[type="submit"]').click();
    await page.waitForURL((url) => !url.pathname.startsWith("/login"));
    await page.goto(projectPath);
    const project = page.getByRole("heading", {
      name: "E2E Acceptance Scratch",
    });

    await expect(project).toBeVisible();
    await page.route(
      (url) =>
        url.pathname === projectPath &&
        url.searchParams.get("board") === "open",
      async (route) => {
        requested.resolve();
        await release.promise;
        await route.continue();
      },
      { times: 1 },
    );
    await page.getByRole("button", { name: "Task board", exact: true }).click();
    await requested.promise;
    await withE2EDb((pool) =>
      pool.query("DELETE FROM project_members WHERE id=$1", [grantId]),
    );
    release.resolve();
    await expect(project).toHaveCount(0);
    await expect(page.locator("#product-board-panel")).toHaveCount(0);
  } finally {
    release.resolve();
    await reader.close();
    await withE2EDb((pool) =>
      pool.query("DELETE FROM project_members WHERE id=$1", [grantId]),
    );
  }
});
