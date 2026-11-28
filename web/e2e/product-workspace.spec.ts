import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { countRows } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";
import { invocationFromEnvironment } from "../test-support/process-invocation";

test("PW-01 switches the project presentation and retains the account choice after reload", async ({
  page,
}) => {
  const { projectSlug } = loadFixtures().byKey.board;
  await page.goto(`/projects/${projectSlug}`);
  const mode = page.getByTestId("workspace-mode-desktop");

  await mode.getByRole("button", { name: "Product", exact: true }).click();
  await expect(page).toHaveURL(`/product/projects/${projectSlug}`);
  await expect(
    mode.getByRole("button", { name: "Product", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  await page.reload();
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
  await page.goto(`/product/projects/${projectSlug}`);
  const disclosure = page.getByRole("button", {
    name: "Task board",
    exact: true,
  });
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.focus();
  await disclosure.hover();
  expect(requestedBoards).toHaveLength(0);
  expect(await readCount()).toBe(initial);

  await disclosure.press("Enter");
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.locator("#product-board-panel").getByTestId("flight-card").first(),
  ).toBeVisible();
  expect(requestedBoards).toHaveLength(1);
  expect(await readCount()).toBe(initial + 1);
});
