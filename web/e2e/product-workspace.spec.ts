import type { Page } from "@playwright/test";

import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "@playwright/test";
import { drizzle } from "drizzle-orm/node-postgres";

import { seedScratchRun } from "../test-support/execution-host-seed";
import { invocationFromEnvironment } from "../test-support/process-invocation";

import { browserBaseURL } from "./_seed/browser-address";
import { countRows, withE2EDb } from "./_seed/db";
import { activeMemberForCase } from "./_seed/account";
import {
  loadBrowserBase,
  loadDesk,
  loadProductBoardDeferral,
  loadProductLaunch,
  loadReviewBoard,
  loadScratchProject,
  loadSpacesFixtures,
} from "./_seed/fixtures";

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

test("E2E-UIB-06 global header controls share a 36px row and the account popover restores focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/work");

  const nav = page.getByRole("navigation", { name: "Primary navigation" });
  const account = nav.getByRole("button", { name: /E2E Admin/i });
  const common = [
    nav.getByTestId("librarian-trigger"),
    nav.getByRole("button", { name: /Switch language/ }),
    nav.getByRole("button", { name: /Switch to (dark|light) mode/ }),
    account,
  ];

  for (const control of [
    ...common,
    nav.getByTestId("workspace-mode-desktop"),
  ]) {
    await expect(control).toHaveCSS("height", "36px");
  }

  await account.click();
  const menu = page.getByRole("dialog", { name: "User menu" });
  const link = menu.locator('a[href="/account/password"]');

  await expect(menu).toBeVisible();
  await expect(menu.locator("..")).toHaveCSS("z-index", "60");
  await link.focus();
  await expect(link).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(account).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  for (const control of [...common, nav.getByTestId("mobile-rail-toggle")]) {
    await expect(control).toHaveCSS("height", "36px");
  }
  expect(
    await nav.evaluate((element) => element.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test("PW-01 switches the project presentation and retains the account choice after reload @product-browser", async ({
  page,
}) => {
  const { projectSlug } = loadReviewBoard();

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
    const { nobody } = loadDesk();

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
  baseURL,
  page,
  request,
}) => {
  const { projectId, projectSlug, runnerId } = loadProductLaunch();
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
  const origin = new URL(baseURL!).origin;
  const first = await request.post("/api/scratch-runs", {
    headers: { origin },
    data,
  });

  expect(first.status()).toBe(200);
  const body = await first.text();
  const result = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((frame) => frame.type === "scratch.launch_result");

  expect(result?.result?.runId).toBeTruthy();
  const replay = await request.post("/api/scratch-runs", {
    headers: { origin },
    data,
  });

  expect(replay.status()).toBe(200);
  expect(await replay.text()).toContain(result.result.runId);
  expect(await countRows("scratch_runs", "launch_key = $1", [launchKey])).toBe(
    1,
  );
  const changed = await request.post("/api/scratch-runs", {
    headers: { origin },
    data: { ...data, prompt: "Different request" },
  });

  expect(changed.status()).toBe(409);
});

test("PW-03 starts a task discussion with its project context and retains the draft after refusal", async ({
  page,
}) => {
  const { projectId, projectSlug, runId } = loadReviewBoard();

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
  const { projectId, projectSlug } = loadProductBoardDeferral();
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
          line.includes('"msg":"product board load started"') &&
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

  // The one-shot route below owns the only tick in this test. Suppress live
  // reconnects so concurrent tests cannot trigger extra board refreshes.
  await page.route("**/api/attention/stream**", (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.route(
    "**/api/attention/stream**",
    async (route) => {
      await attention.promise;
      // Keep the cursor and counts consistent so the real reconnect cannot
      // enqueue a second refresh for changes only introduced by the fixture.
      const counters = new URL(route.request().url()).searchParams;
      const id = String(Date.now());
      const tick = {
        type: "attention.tick",
        id,
        occurredAt: new Date().toISOString(),
        decisions: Number(counters.get("decisions")),
        updates: Number(counters.get("updates")),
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
  const panel = page.getByRole("main").locator("#product-board-panel");
  const disclosure = page.getByRole("button", {
    name: "Task board",
    exact: true,
  });

  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.focus();
  await disclosure.hover();
  const coldRefresh = page.waitForResponse((response) => {
    const url = new URL(response.url());

    return (
      url.pathname === projectPath &&
      response.request().headers().rsc === "1" &&
      response.request().headers()["next-router-prefetch"] !== "1"
    );
  });

  attention.resolve();
  const refreshed = await coldRefresh;

  expect(refreshed.ok()).toBe(true);
  expect(requestedBoards).toHaveLength(0);
  expect(await readCount()).toBe(initial);

  const opened = page.waitForResponse((response) => {
    const url = new URL(response.url());

    return (
      url.pathname === projectPath &&
      url.searchParams.get("board") === "open" &&
      response.request().method() === "GET"
    );
  });

  await disclosure.press("Enter");
  expect((await opened).ok()).toBe(true);
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(panel.getByTestId("flight-card").first()).toBeVisible();
  expect(await readCount()).toBeGreaterThan(initial);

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
  // A streamed replacement can still be staged outside the active main.
  await expect(panel).toBeEmpty();
  await expect(disclosure).toBeFocused();

  const beforeReopen = await readCount();

  await disclosure.press("Enter");
  await expect(panel.getByTestId("flight-card").first()).toBeVisible();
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
  await expect(panel.getByTestId("flight-card").first()).toBeVisible();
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

    await expect(panel.getByRole("alert")).toContainText(
      "Could not load the task board.",
    );
    await expect(
      page.getByRole("heading", { name: "E2E Product Board Deferral" }),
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
  const board = loadReviewBoard();
  const scratch = loadScratchProject();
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
    await expect(
      page.getByRole("main").locator("#product-board-panel"),
    ).toBeEmpty();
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
  const { projectId, projectSlug } = loadScratchProject();
  const member = await activeMemberForCase(test.info());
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

test("a teammate's open Product rail updates when a Scratch conversation is hidden and shared", async ({
  page,
  browser,
  baseURL,
}) => {
  const { projectId, projectSlug } = loadScratchProject();
  const member = await activeMemberForCase(test.info());
  const runId = randomUUID();
  const grantId = randomUUID();
  const title = `Conversation visibility ${runId.slice(0, 8)}`;
  const context = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });

  try {
    await withE2EDb(async (pool) => {
      await pool.query(
        "INSERT INTO project_members (id, project_id, user_id, role) VALUES ($1,$2,$3,'member')",
        [grantId, projectId, member.id],
      );
      await seedScratchRun(drizzle(pool), {
        runId,
        projectId,
        createdByUserId: loadBrowserBase().users.admin.id,
        visibility: "project",
        status: "Done",
        dialogStatus: "Done",
        name: title,
      });
    });
    const teammate = await context.newPage();

    await Promise.all([page.goto("/work"), teammate.goto("/login")]);
    await teammate.locator('input[name="email"]').fill(member.email);
    await teammate.locator('input[name="password"]').fill(member.password);
    await teammate.locator('form button[type="submit"]').click();
    await teammate.waitForURL((url) => !url.pathname.startsWith("/login"));
    await teammate.goto(`/product/projects/${projectSlug}`);
    const rail = teammate.locator("#product-project-rail");

    await rail.getByRole("button", { name: "Team conversations" }).click();
    const conversation = rail.getByRole("link", { name: title, exact: true });

    await expect(conversation).toBeVisible();
    await expect(teammate.getByTestId("run-stream-liveness")).toHaveText(
      "Live",
    );
    for (const visibility of ["private", "project"]) {
      const status = await page.evaluate(
        async ({ runId, visibility }) => {
          const response = await fetch(
            `/api/scratch-runs/${runId}/visibility`,
            {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ visibility }),
            },
          );

          return response.status;
        },
        { runId, visibility },
      );

      expect(status).toBe(200);
      if (visibility === "private") await expect(conversation).toHaveCount(0);
      else await expect(conversation).toBeVisible();
    }
  } finally {
    await context.close();
    await withE2EDb(async (pool) => {
      await pool.query("DELETE FROM runs WHERE id=$1", [runId]);
      await pool.query("DELETE FROM project_members WHERE id=$1", [grantId]);
    });
  }
});

test.describe.serial("Working Spaces browser & board-deferral checks", () => {
  test("E2E-SPC-06 SPC-NAV-01 rail grouping, Create space modal, ?fromSpace= origin, chooser, Back and zero board reads @product-browser", async ({
    page,
  }) => {
    const { projAlpha, spaceA, spaceB } = loadSpacesFixtures().byKey.spaces;
    const invocation = invocationFromEnvironment();

    if (!invocation)
      throw new Error("Expected an isolated production web fixture");

    const readBoardCount = async (projectId: string) => {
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

    const createdSlug = `e2e-created-${randomUUID().slice(0, 8)}`;
    let createdId: string | null = null;

    try {
      await page.goto("/product");
      await expect(page.getByTestId("product-spaces-rail")).toBeVisible();
      await expect(page.locator("#product-project-rail")).toBeVisible();

      const spacesRail = page.getByTestId("product-spaces-rail");
      const spaceAChevron = spacesRail.getByRole("button", {
        name: spaceA.name,
        exact: true,
      });

      await expect(spaceAChevron).toHaveAttribute("aria-expanded", "false");
      await spaceAChevron.click();
      await expect(spaceAChevron).toHaveAttribute("aria-expanded", "true");
      await expect(page).toHaveURL(/\/product$/);

      // Create a new Space via the rail "+" trigger and verify redirect + toast.
      await page.getByTestId("desktop-rail-create-space").click();
      const dialog = page.getByRole("dialog");

      await expect(dialog).toBeVisible();
      await dialog.getByLabel("Name").fill("E2E Created Space");
      await dialog.getByLabel("Slug").fill(createdSlug);
      await dialog
        .getByLabel("Description")
        .fill("Created from product rail modal");
      await dialog.getByRole("button", { name: "Create space" }).click();

      await page.waitForURL(/\/product\/spaces\/[0-9a-f-]+$/i);
      createdId = new URL(page.url()).pathname.split("/").pop() ?? null;
      await expect(page.getByText("Space created.")).toBeVisible();
      await expect(
        page.getByRole("heading", { level: 1, name: "E2E Created Space" }),
      ).toBeVisible();

      // Navigate from spaceA -> projAlpha (?fromSpace=) with zero full-board reads.
      const initialReads = await readBoardCount(projAlpha.id);

      await page.goto(`/product/spaces/${spaceA.id}?groupBy=project`);
      await expect(page.getByTestId("space-projects-grid")).toBeVisible();
      await page
        .getByTestId("space-projects-grid")
        .getByRole("link", { name: projAlpha.name, exact: true })
        .click();
      await expect(page).toHaveURL(
        `/product/projects/${projAlpha.slug}?fromSpace=${spaceA.id}`,
      );
      expect(await readBoardCount(projAlpha.id)).toBe(initialReads);
      await expect(
        page.getByRole("button", { name: "Task board", exact: true }),
      ).toHaveAttribute("aria-expanded", "false");

      // Go to space returns deterministically to spaceA.
      await page.getByTestId("space-origin-direct").click();
      await expect(page).toHaveURL(`/product/spaces/${spaceA.id}`);

      // Direct entry without ?fromSpace= shows access-filtered chooser (spaceA + spaceB).
      await page.goto(`/product/projects/${projAlpha.slug}`);
      expect(await readBoardCount(projAlpha.id)).toBe(initialReads);
      const chooser = page.getByTestId("space-origin-chooser");

      await expect(chooser).toBeVisible();
      await chooser.click();
      const chooserList = page.getByTestId("space-origin-chooser-list");

      await expect(
        chooserList.getByRole("link", { name: spaceA.name, exact: true }),
      ).toBeVisible();
      await expect(
        chooserList.getByRole("link", { name: spaceB.name, exact: true }),
      ).toBeVisible();
      await chooserList
        .getByRole("link", { name: spaceB.name, exact: true })
        .click();
      await expect(page).toHaveURL(`/product/spaces/${spaceB.id}`);

      await page.goBack();
      await expect(page).toHaveURL(`/product/projects/${projAlpha.slug}`);
    } finally {
      if (createdId) {
        await withE2EDb((pool) =>
          pool.query("DELETE FROM spaces WHERE id = $1", [createdId]),
        );
      }
    }
  });

  test("SPC-NAV-02 engineering entry points, mode switch symmetry, empty and retired spaces @product-browser", async ({
    page,
  }) => {
    const { projAlpha, spaceA, spaceEmpty, spaceRetired } =
      loadSpacesFixtures().byKey.spaces;

    try {
      // Desk strip + zero permanent "Spaces" nav item in Engineering left rail.
      await page.goto("/");
      const strip = page.getByRole("main").getByTestId("desk-spaces-strip");

      await expect(strip).toBeVisible();
      await expect(
        strip.getByRole("link", { name: new RegExp(spaceA.name) }),
      ).toHaveAttribute("href", `/spaces/${spaceA.id}`);
      await expect(
        page
          .locator("aside nav")
          .getByRole("link", { name: "Spaces", exact: true }),
      ).toHaveCount(0);

      // Portfolio project card Space chip.
      await page.goto("/projects");
      await expect(
        page
          .getByTestId("project-card-spaces")
          .getByRole("link", { name: spaceA.name, exact: true })
          .first(),
      ).toHaveAttribute("href", `/spaces/${spaceA.id}`);

      // Engineering project board header Space chooser/chip.
      await page.goto(`/projects/${projAlpha.slug}`);
      const boardHeader = page
        .getByTestId("project-board-header")
        .filter({ visible: true });

      await boardHeader.getByTestId("space-origin-chooser").click();
      await expect(
        boardHeader
          .getByTestId("space-origin-chooser-list")
          .getByRole("link", { name: spaceA.name, exact: true }),
      ).toHaveAttribute("href", `/spaces/${spaceA.id}`);

      // /spaces/[spaceId] <-> /product/spaces/[spaceId] mode switch symmetry.
      await page.goto(`/spaces/${spaceA.id}`);
      await expect(page.getByTestId("engineering-space-view")).toBeVisible();
      await expect(page.getByTestId("engineering-release-work")).toBeVisible();

      const mode = page.getByTestId("workspace-mode-desktop");

      await mode.getByRole("button", { name: "Product", exact: true }).click();
      await expect(page).toHaveURL(`/product/spaces/${spaceA.id}`);
      await expect(page.getByTestId("space-overview")).toBeVisible();

      await mode
        .getByRole("button", { name: "Engineering", exact: true })
        .click();
      await expect(page).toHaveURL(`/spaces/${spaceA.id}`);
      await expect(page.getByTestId("engineering-space-view")).toBeVisible();

      // Empty space renders Add/Manage project CTA cleanly.
      await page.goto(`/product/spaces/${spaceEmpty.id}?groupBy=project`);
      await expect(page.getByTestId("space-empty-projects")).toBeVisible();
      await expect(
        page.getByTestId("space-empty-projects").getByRole("button", {
          name: "Manage space",
        }),
      ).toBeVisible();

      // Retired space renders banner, keeps readable project link, and disables edits.
      await page.goto(`/product/spaces/${spaceRetired.id}?groupBy=project`);
      await expect(page.getByTestId("space-retired-banner")).toBeVisible();
      await expect(
        page
          .getByTestId("space-projects-grid")
          .getByRole("link", { name: projAlpha.name, exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Manage space" }).click();
      const managePanel = page.getByTestId("space-manage-panel");

      await expect(managePanel).toBeVisible();
      await expect(managePanel.getByLabel("Name")).toBeDisabled();
      await expect(
        managePanel.getByRole("button", { name: "Restore space" }),
      ).toBeEnabled();
    } finally {
      await page.goto(`/spaces/${spaceA.id}`).catch(() => {});
      const engBtn = page
        .getByTestId("workspace-mode-desktop")
        .getByRole("button", { name: "Engineering", exact: true });

      if (await engBtn.isVisible().catch(() => false)) {
        await engBtn.click().catch(() => {});
      }
    }
  });
});

test("SPC-AUTH-01 enforces Space isolation for global admin without membership and restricted member", async ({
  browser,
  baseURL,
}) => {
  const {
    projAlpha,
    projBeta,
    spaceA,
    spaceB,
    restrictedMember,
    globalAdminNoSpace,
  } = loadSpacesFixtures().byKey.spaces;

  // 1. Global admin with zero space_members rows gets 404 and zero leakage.
  const adminCtx = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });

  try {
    const adminPage = await adminCtx.newPage();

    await adminPage.goto("/login");
    await adminPage
      .locator('input[name="email"]')
      .fill(globalAdminNoSpace.email);
    await adminPage
      .locator('input[name="password"]')
      .fill(globalAdminNoSpace.password);
    await adminPage.locator('form button[type="submit"]').click();
    await adminPage.waitForURL((url) => !url.pathname.startsWith("/login"));

    // Next streams the app shell via loading.tsx before notFound() renders inside RSC.
    await adminPage.goto(`/product/spaces/${spaceA.id}`);
    await expect(
      adminPage.getByRole("heading", { name: "404", exact: true }),
    ).toBeVisible();
    await expect(adminPage.getByTestId("space-overview")).toHaveCount(0);
    await expect(adminPage.getByText(spaceA.name, { exact: true })).toHaveCount(
      0,
    );

    await adminPage.goto(`/spaces/${spaceA.id}`);
    await expect(
      adminPage.getByRole("heading", { name: "404", exact: true }),
    ).toBeVisible();
    await expect(adminPage.getByTestId("engineering-space-view")).toHaveCount(
      0,
    );
    await expect(adminPage.getByText(spaceA.name, { exact: true })).toHaveCount(
      0,
    );

    expect(
      (await adminPage.request.get(`/api/spaces/${spaceA.id}`)).status(),
    ).toBe(404);

    await adminPage.goto("/");
    await expect(
      adminPage
        .getByTestId("desk-spaces-strip")
        .getByRole("link", { name: new RegExp(spaceA.name) }),
    ).toHaveCount(0);

    await adminPage.goto(`/product/projects/${projAlpha.slug}`);
    await expect(adminPage.getByText(spaceA.name, { exact: true })).toHaveCount(
      0,
    );
  } finally {
    await adminCtx.close();
  }

  // 2. Restricted member sees only authorized project inside Space A and only Space A on projAlpha.
  const memberCtx = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });

  try {
    const memberPage = await memberCtx.newPage();

    await memberPage.goto("/login");
    await memberPage
      .locator('input[name="email"]')
      .fill(restrictedMember.email);
    await memberPage
      .locator('input[name="password"]')
      .fill(restrictedMember.password);
    await memberPage.locator('form button[type="submit"]').click();
    await memberPage.waitForURL((url) => !url.pathname.startsWith("/login"));

    await memberPage.goto(`/product/spaces/${spaceA.id}?groupBy=project`);
    await expect(
      memberPage
        .getByTestId("space-projects-grid")
        .getByRole("link", { name: projAlpha.name, exact: true }),
    ).toBeVisible();
    await expect(memberPage.getByText(projBeta.name)).toHaveCount(0);

    await memberPage.goto(`/product/projects/${projAlpha.slug}`);
    await expect(memberPage.getByTestId("space-origin-direct")).toContainText(
      spaceA.name,
    );
    await expect(
      memberPage.getByText(spaceB.name, { exact: true }),
    ).toHaveCount(0);
  } finally {
    await memberCtx.close();
  }
});

test("SPC-I18N-01 renders Space routes cleanly in RU/EN, light/dark themes, and narrow mobile drawer @product-browser", async ({
  baseURL,
  page,
}) => {
  const { spaceA, spaceB } = loadSpacesFixtures().byKey.spaces;
  const origin = new URL(browserBaseURL(baseURL)).origin;
  const missingHits: string[] = [];

  page.on("console", (msg) => {
    if (msg.text().includes("MISSING_MESSAGE")) {
      missingHits.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    if (err.message.includes("MISSING_MESSAGE")) {
      missingHits.push(err.message);
    }
  });

  for (const theme of ["light", "dark"] as const) {
    await page.context().addCookies([
      { name: "NEXT_LOCALE", value: "ru", url: origin },
      { name: "theme", value: theme, url: origin },
    ]);

    await page.goto(`/product/spaces/${spaceA.id}?groupBy=project`);
    await expect(page.locator("html")).toHaveAttribute("lang", "ru");
    await expect(page.locator("html")).toHaveClass(
      new RegExp(`\\b${theme}\\b`),
    );
    await expect(
      page.getByRole("button", { name: "По проектам", exact: true }),
    ).toBeVisible();

    await page.goto(`/spaces/${spaceA.id}`);
    await expect(page.locator("html")).toHaveAttribute("lang", "ru");
    await expect(
      page.getByRole("heading", { name: "Доступные проекты" }),
    ).toBeVisible();
  }

  await page.setViewportSize({ width: 412, height: 820 });
  await page.goto(`/product/spaces/${spaceA.id}`);
  expect(
    await page.locator("body").evaluate((body) => body.scrollWidth),
  ).toBeLessThanOrEqual(413);

  await page.getByTestId("mobile-rail-toggle").click();
  const drawer = page.getByTestId("mobile-rail-drawer");

  await expect(drawer).toBeVisible();
  await drawer.getByRole("link", { name: spaceB.name, exact: true }).click();
  await expect(page).toHaveURL(`/product/spaces/${spaceB.id}`);
  await expect(page.getByTestId("mobile-rail-drawer")).toHaveCount(0);
  expect(missingHits).toEqual([]);
});
