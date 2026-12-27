import { test, expect } from "@playwright/test";

import { loadScratchProject, loadReviewBoard } from "./_seed/fixtures";
import { holdRunnerCatalog } from "./_seed/runner-catalog";
import { chooseSelectOption, expectSelectedOption } from "./_seed/select-field";

test("platform ACP runners drive admin settings, task launch, and scratch launch", async ({
  page,
}) => {
  const board = loadReviewBoard();
  const scratch = loadScratchProject();

  await page.goto("/settings");

  const platformDefault = page.getByRole("button", {
    name: /Platform default runner$/u,
  });

  await expectSelectedOption(page, platformDefault, "claude-code");
  await expect(
    page.getByRole("heading", { name: "Adapter support" }),
  ).toBeVisible();
  // The compact adapter cards (ADR-094) show a per-adapter setup hint for
  // adapters the stub diagnostics does not report available; the binary moved
  // into a collapsed <details>, so it is no longer asserted here.
  await expect(
    page.getByRole("main").getByText(/Install the .gemini. CLI/i),
  ).toBeVisible();
  await expect(page.getByRole("cell", { name: "codex-zai-glm" })).toBeVisible();
  // codex-zai-glm is NotReady (openai_compatible) → its default-runner option is
  // disabled. Readiness now renders as a color dot, not a "NotReady" label.
  await platformDefault.click();
  const unableDefault = page.getByRole("option", {
    name: "codex-zai-glm",
    exact: true,
  });

  await expect(unableDefault).toHaveAttribute("aria-disabled", "true");
  await unableDefault.press("Escape");

  await page.goto(`/projects/${board.projectSlug}`);

  const backlogCard = page
    .getByRole("main")
    .getByRole("region", { name: "Task board", exact: true })
    .getByText("Acceptance backlog launch")
    .locator("xpath=ancestor::article");

  // Advanced options moved off the card and into the ADR-087 launch dialog, as a
  // collapsed <details> — so it is neither a button on the card nor a region.
  await backlogCard
    .getByRole("button", { name: "Launch", exact: true })
    .click();

  const launchDialog = page.getByTestId("task-launch-dialog");

  await expect(launchDialog).toBeVisible();
  await expect(
    launchDialog.getByText("Pinned model: claude-sonnet-4-6", { exact: true }),
  ).toBeVisible();

  const advanced = launchDialog.getByTestId("launch-advanced-options");

  await advanced.locator("> summary").click();
  await expect(advanced).toHaveAttribute("open", "");
  // `.first()`: the field renders its label twice, once visibly and once
  // `sr-only` for the control's accessible name.
  await expect(advanced.getByText("Base branch").first()).toBeVisible();

  await page.goto(`/scratch-runs/new?projectId=${scratch.projectId}`);

  const scratchRunner = page.getByRole("button", { name: /Runner$/u });

  await expect(scratchRunner).toBeVisible({ timeout: 15_000 });
  await expectSelectedOption(page, scratchRunner, scratch.runnerId);
  await expectSelectedOption(page, scratchRunner, "codex-openai");
  await scratchRunner.click();
  const unavailable = page.getByRole("option", { name: /codex-zai-glm/u });

  await expect(unavailable).toHaveAttribute("aria-disabled", "true");
  await unavailable.press("Escape");
});

test("E2E-UIB-21 admin can create, edit, and delete a platform ACP runner via the settings UI", async ({
  page,
}) => {
  await using scope = new AsyncDisposableStack();

  await holdRunnerCatalog(scope);
  const runnerId = "e2e-temp-runner";

  await page.goto("/settings");

  // --- Create: open the modal, fill a valid claude/anthropic_compatible runner.
  await page.getByRole("button", { name: "Add runner" }).click();

  const modal = page.getByRole("dialog");

  await expect(modal).toBeVisible();

  await modal.getByLabel("Runner id").fill(runnerId);
  await modal.getByLabel("Model").fill("glm-5.1");
  // The provider-kind select is labelled "Provider"; switching to the
  // anthropic-compatible kind reveals the Base URL + Auth token fields.
  await chooseSelectOption(modal, /Provider$/u, {
    value: "anthropic_compatible",
  });
  await modal.getByLabel("Base URL").fill("https://api.z.ai/api/anthropic");
  await modal.getByLabel("Auth token (env:NAME)").fill("env:ZAI_API_KEY");
  // The write waits for host diagnostics. Check its receipt before timing the UI refresh.
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/admin/acp-runners",
  );

  await modal.getByRole("button", { name: "Save" }).click();

  const receipt = await created;

  expect(receipt.status()).toBe(201);
  expect(await receipt.json()).toMatchObject({ ok: true, id: runnerId });
  await expect(page.getByRole("cell", { name: runnerId })).toBeVisible();

  // --- Edit: reopen the runner, change its model, expect the new model in-row.
  const createdRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("cell", { name: runnerId }) });

  await createdRow.getByRole("button", { name: "Edit" }).click();

  const editModal = page.getByRole("dialog");

  await expect(editModal).toBeVisible();
  await editModal.getByLabel("Model").fill("glm-5.1-edited");
  const edited = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname === `/api/admin/acp-runners/${runnerId}`,
  );

  await editModal.getByRole("button", { name: "Save" }).click();

  expect((await edited).status()).toBe(200);
  await expect(
    page
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name: runnerId }) })
      .getByRole("cell", { name: "glm-5.1-edited" }),
  ).toBeVisible();

  // --- Delete: it is NOT the platform default → the 204 path removes the row.
  await page
    .getByRole("row")
    .filter({ has: page.getByRole("cell", { name: runnerId }) })
    .getByRole("button", { name: "Edit" })
    .click();

  const deleteModal = page.getByRole("dialog");

  await expect(deleteModal).toBeVisible();
  const deleteOpener = deleteModal.getByRole("button", { name: "Delete" });
  const confirmation = page.getByRole("dialog", { name: "Delete runner?" });

  const deleteRequests: string[] = [];

  page.on("request", (request) => {
    if (request.method() === "DELETE") deleteRequests.push(request.url());
  });
  await deleteOpener.dblclick();
  await page.reload();
  await expect(createdRow).toBeVisible();
  expect(deleteRequests).toEqual([]);

  await createdRow.getByRole("button", { name: "Edit" }).click();
  await deleteOpener.click();
  await expect(confirmation).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirmation).toHaveCount(0);
  await expect(deleteOpener).toBeFocused();
  await deleteOpener.click();
  await confirmation
    .getByRole("button", { name: "Delete", exact: true })
    .click();

  await expect(page.getByRole("cell", { name: runnerId })).toHaveCount(0);

  // The table's quick-delete action uses the same confirmation. The platform
  // default runner remains assigned, so the real API refuses the deletion.
  const defaultRunnerRow = page.getByRole("row").filter({
    has: page.getByRole("cell", { name: "claude-code", exact: true }),
  });
  const quickDelete = defaultRunnerRow.getByRole("button", { name: "Delete" });

  await quickDelete.click();
  await confirmation
    .getByRole("button", { name: "Delete", exact: true })
    .click();

  await expect(confirmation.getByRole("alert")).toContainText(
    "This runner is still in use.",
  );
  await page.keyboard.press("Escape");
  await expect(quickDelete).toBeFocused();
});
