import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { countRows } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";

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
});

test("PW-03 a keyed first send opens one native scratch Run after repeated delivery", async ({
  request,
}) => {
  const { projectId, runnerId } = loadFixtures().byKey.scratch;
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
