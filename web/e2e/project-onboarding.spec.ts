import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { test, expect, type Page } from "@playwright/test";

import { expectActionAfterHydration } from "./helpers/action-hydration";
import { browserStatePath } from "./_seed/state";
import { countRows, withE2EDb } from "./_seed/db";

// Register a new-empty (greenfield) project and land on its board. Returns the
// derived slug. The greenfield repo is git-initialized on `main` with a
// DB defaults; manifest creation requires an explicit reviewed save.
async function registerNewEmpty(page: Page, location: string): Promise<string> {
  const slug = path.basename(location);

  await page.goto("/projects/new");
  await page.getByRole("radio", { name: "New empty project" }).click();
  await page
    .getByRole("textbox", { name: "Local path or clone folder", exact: true })
    .fill(location);
  await page.getByRole("button", { name: "Register project" }).click();
  await expect(page).toHaveURL((url) => url.pathname === `/projects/${slug}`);

  return slug;
}

// ADR-093 onboarding redesign. Runs as the seeded admin (authed storageState).
// Covers the two behaviors the headless component tests cannot drive:
//   1. live URL→name/key prefill (onChange) + dirty-stop,
//   2. the new-empty (greenfield) mode end-to-end.

test("prefills name + task key from the Git URL; a manual edit stops prefill", async ({
  page,
}) => {
  await page.goto("/projects/new");

  const url = page.getByRole("textbox", { name: "Git URL", exact: true });
  const name = page.getByRole("textbox", { name: "Project name", exact: true });
  const key = page.getByRole("textbox", { name: "Task key (optional)", exact: true });

  await expect(page.getByRole("radio", { name: "Clone from URL" })).toBeChecked();
  await url.fill("git@github.com:org/my-cool-repo.git");
  await expect(name).toHaveValue("my-cool-repo");
  await expect(key).toHaveValue("MYC");

  await name.fill("Custom Name");
  await url.fill("git@github.com:org/other-repo.git");
  await expect(name).toHaveValue("Custom Name");
});

test("registers a new empty project without writing maister.yaml", async ({
  page,
}) => {
  // Absolute path under the e2e runtime root → mkdir stays out of ~/.maister.
  const location = browserStatePath(`runtime/greenfield-${Date.now()}`);
  const expectedSlug = path.basename(location);

  await page.goto("/projects/new");

  // Switch to greenfield mode → the URL field disappears.
  await page.getByRole("radio", { name: "New empty project" }).click();
  await expect(page.getByRole("textbox", { name: "Git URL", exact: true })).toHaveCount(0);

  await page
    .getByRole("textbox", { name: "Local path or clone folder", exact: true })
    .fill(location);

  const registerResponse = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/projects") &&
      response.request().method() === "POST",
  );

  await page.getByRole("button", { name: "Register project" }).click();
  expect((await registerResponse).status()).toBe(201);

  await expect(page).toHaveURL(
    (url) => url.pathname === `/projects/${expectedSlug}`,
  );
  await expect(page.getByText(/make an initial commit/i)).toBeVisible();

  await expect(
    readFile(path.join(location, "maister.yaml"), "utf8"),
  ).rejects.toMatchObject({ code: "ENOENT" });

  const count = await countRows(
    "projects",
    "slug = $1 AND maister_yaml_path IS NULL",
    [expectedSlug],
  );

  expect(count).toBe(1);
});

test("renders a classified, collapsible error when a clone fails", async ({
  page,
}) => {
  await page.goto("/projects/new");

  // Unique repo name → a fresh clone is attempted; a refused localhost URL
  // fails fast → a classified clone PRECONDITION carrying advisory detail.
  await page
    .getByRole("textbox", { name: "Git URL", exact: true })
    .fill(`https://127.0.0.1:1/x/clonefail-${Date.now()}.git`);

  const res = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/projects") &&
      response.request().method() === "POST",
  );

  await page.getByRole("button", { name: "Register project" }).click();
  expect((await res).status()).toBe(409);

  // The collapsible git-output block is unique to the clone-error surface.
  await expect(page.getByText("Show git output")).toBeVisible();
});

test("adds a Git remote, cancels removal, and removes it after confirmation", async ({
  page,
}) => {
  const slug = await registerNewEmpty(
    page,
    browserStatePath(`runtime/remotes-${Date.now()}`),
  );

  await page.goto(`/projects/${slug}?tab=settings`);
  await expect(
    page.getByRole("heading", { name: "Git remotes" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Add remote" }).click();

  const dialog = page.getByRole("dialog");

  await dialog.getByPlaceholder("origin").fill("origin");
  await dialog
    .getByPlaceholder("git@github.com:org/app.git")
    .fill("https://github.com/e2e/added.git");

  const added = page.waitForResponse(
    (response) =>
      response.url().includes(`/projects/${slug}/remotes`) &&
      response.request().method() === "POST",
  );

  await dialog.getByRole("button", { name: "Add remote" }).click();
  expect((await added).status()).toBe(201);

  const remote = page.getByRole("cell", { name: "https://github.com/e2e/added.git", exact: true });

  await expect(remote).toBeVisible();
  await page.getByRole("button", { name: "Manage" }).click();
  const opener = page.getByRole("button", { name: "Remove", exact: true });
  const confirmation = page.getByRole("dialog", { name: "Remove Git remote?" });

  await opener.click();
  await expect(confirmation).toContainText("origin");
  await confirmation
    .getByRole("button", { name: "Cancel" })
    .filter({ hasText: "Cancel" })
    .click();
  await expect(confirmation).toBeHidden();
  await expect(opener).toBeFocused();
  await expect(remote).toBeVisible();
  await opener.click();
  const removed = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/projects/${slug}/remotes`) &&
      response.request().method() === "DELETE",
  );

  await confirmation
    .getByRole("button", { name: "Remove", exact: true })
    .click();
  const removal = await removed;

  expect(removal.ok()).toBe(true);
  expect(removal.request().postDataJSON()).toEqual({ name: "origin" });
  await expect(confirmation).toBeHidden();
  await expect(remote).toBeHidden();
});

async function openConfigReview(page: Page): Promise<void> {
  const response = page.waitForResponse(
    (value) =>
      value.url().endsWith("/persist-config/preview") &&
      value.request().method() === "POST",
  );

  await page
    .getByTestId("config-persist-open")
    .filter({ visible: true })
    .click();
  const actual = await response;

  expect(actual.status(), JSON.stringify(await actual.json())).toBe(200);
}

test("E2E-CPC-02: review precedes first commit, cancellation is inert and the Settings action survives repeated saves", async ({
  page,
}) => {
  test.slow();
  const location = browserStatePath(`runtime/config-save-${Date.now()}`);
  const created = await page.request.post("/api/projects", {
    data: {
      mode: "new",
      target: location,
      taskKey: `C${Date.now().toString(36).slice(-7).toUpperCase()}`,
    },
  });

  expect(created.status()).toBe(201);
  const { slug } = (await created.json()) as { slug: string };

  await page.setViewportSize({ width: 390, height: 600 });
  await page.goto(`/projects/${slug}?tab=settings`);
  await openConfigReview(page);
  const dialog = page.getByTestId("config-persist-dialog");

  expect((await dialog.boundingBox())?.height).toBeLessThanOrEqual(600);

  await dialog
    .locator("summary")
    .filter({ hasText: /maister\.yaml/ })
    .click();
  await expect(
    dialog.getByTestId("config-persist-diff").getByRole("textbox"),
  ).toHaveValue(/\+schemaVersion: 2/);
  await expect(dialog.getByTestId("config-persist-diff-view")).toContainText(
    "schemaVersion: 2",
  );
  await expect(dialog.getByTestId("config-persist-diff")).toBeVisible();
  await expect(dialog).toContainText("chore(maister): persist project config");
  await expect(dialog).toContainText("main");
  await dialog.getByTestId("config-persist-close").click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByTestId("config-persist-open").filter({ visible: true }),
  ).toBeFocused();
  await expect(
    readFile(path.join(location, "maister.yaml"), "utf8"),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await openConfigReview(page);
  let releaseConfirm!: () => void;
  let enteredConfirm!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseConfirm = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enteredConfirm = resolve;
  });
  let completedConfirm!: () => void;
  const completed = new Promise<void>((resolve) => {
    completedConfirm = resolve;
  });
  let submissions = 0;

  await page.route(`**/api/projects/${slug}/persist-config`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    submissions++;
    enteredConfirm();
    await held;
    await route.fulfill({ response: await route.fetch() });
    completedConfirm();
  });
  await dialog.getByTestId("config-persist-confirm").click();
  await entered;
  await expect(dialog.getByTestId("config-persist-confirm")).toBeDisabled();
  await expect(dialog.getByTestId("config-persist-close")).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Tab");
  expect(
    await dialog.evaluate((element) =>
      element.contains(document.activeElement),
    ),
  ).toBe(true);
  releaseConfirm();
  await completed;
  await expect(dialog.getByTestId("config-commit-success")).toBeVisible();
  expect(submissions).toBe(1);
  await page.unroute(`**/api/projects/${slug}/persist-config`);
  await dialog.getByTestId("config-persist-close").click();
  await page
    .getByTestId("config-persist-open")
    .filter({ visible: true })
    .click();
  await dialog.getByTestId("config-persist-refresh").click();
  await expect(dialog.getByTestId("config-persist-noop")).toBeVisible();
  await expect(dialog.getByTestId("config-persist-confirm")).toHaveCount(0);
});

async function createRecoveryProject(page: Page): Promise<{
  location: string;
  slug: string;
  projectId: string;
}> {
  const location = browserStatePath(`runtime/config-recovery-${Date.now()}`);
  const created = await page.request.post("/api/projects", {
    data: {
      mode: "new",
      target: location,
      taskKey: `R${Date.now().toString(36).slice(-7).toUpperCase()}`,
    },
  });

  expect(created.status()).toBe(201);
  const { slug, projectId } = (await created.json()) as {
    slug: string;
    projectId: string;
  };

  await page
    .context()
    .addCookies([
      { name: "NEXT_LOCALE", value: "ru", url: new URL(created.url()).origin },
    ]);

  return { location, slug, projectId };
}

async function attachRejectingOrigin(location: string): Promise<void> {
  const remote = `${location}-origin.git`;

  execFileSync("git", ["init", "--bare", remote], { stdio: "pipe" });
  execFileSync(
    "git",
    ["-C", location, "remote", "add", "origin", `file://${remote}`],
    {
      stdio: "pipe",
    },
  );
  await writeFile(
    path.join(remote, "hooks/pre-receive"),
    "#!/bin/sh\nexit 1\n",
    { mode: 0o755 },
  );
}

test("E2E-CPC-03: RU stale review, lost receipt reload and explicit push failure preserve the local commit", async ({
  page,
}) => {
  test.slow();
  const { location, slug, projectId } = await createRecoveryProject(page);

  await expectActionAfterHydration(
    page.getByTestId("config-persist-open").filter({ visible: true }),
    () => page.goto(`/projects/${slug}?tab=settings`, { waitUntil: "commit" }),
  );
  await expect(
    page.getByRole("main").getByTestId("config-persist-cached-status"),
  ).toHaveCount(0);
  await openConfigReview(page);
  const dialog = page.getByTestId("config-persist-dialog");

  await expect(dialog.getByTestId("config-persist-diff-view")).toBeVisible();
  await withE2EDb(async (pool) => {
    await pool.query("UPDATE projects SET name=$1 WHERE id=$2", [
      "Changed after review",
      projectId,
    ]);
  });
  const staleResponse = page.waitForResponse(
    (value) =>
      value.url().endsWith(`/api/projects/${slug}/persist-config`) &&
      value.request().method() === "POST",
  );

  await dialog.getByTestId("config-persist-confirm").click();
  const stale = await staleResponse;

  expect(stale.status()).toBe(409);
  expect(await stale.json()).toMatchObject({
    code: "CONFLICT",
    details: { reason: "stale_preview" },
  });
  await expect(dialog.getByRole("status")).toContainText("изменились");
  await expect(dialog.getByTestId("config-persist-confirm")).toHaveCount(0);
  await dialog.getByTestId("config-persist-refresh").click();
  await dialog
    .locator("summary")
    .filter({ hasText: /maister\.yaml/ })
    .click();
  await expect(
    dialog.getByTestId("config-persist-diff").getByRole("textbox"),
  ).toHaveValue(/Changed after review/);

  const base = `**/api/projects/${slug}/persist-config`;
  let serverFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    serverFinished = resolve;
  });
  let committedSha = "";
  let operationId = "";

  await page.route(`${base}**`, async (route) => {
    if (
      route.request().method() === "POST" &&
      route.request().url().endsWith("persist-config")
    ) {
      const response = await route.fetch();

      expect(response.status()).toBe(200);
      const receipt = (await response.json()) as {
        commitSha: string;
        operationId: string;
      };

      committedSha = receipt.commitSha;
      operationId = receipt.operationId;
      serverFinished();

      return route.abort("failed");
    }

    return route.abort("failed");
  });
  await dialog.getByTestId("config-persist-confirm").click();
  await finished;
  await expect(dialog.getByRole("alert")).toBeVisible();
  expect(committedSha).not.toBe("");
  expect(
    await page.evaluate(
      (project) =>
        Object.entries(sessionStorage).find(
          ([key]) =>
            key.startsWith("maister.config-operation.") &&
            key.endsWith(`.${project}`),
        )?.[1],
      slug,
    ),
  ).toBe(operationId);
  await page.unroute(`${base}**`);
  await page.reload();
  await page
    .getByTestId("config-persist-open")
    .filter({ visible: true })
    .click();
  await expect(dialog.getByTestId("config-commit-success")).toContainText(
    committedSha,
  );
  expect(
    execFileSync("git", ["-C", location, "rev-list", "--count", "HEAD"], {
      encoding: "utf8",
    }).trim(),
  ).toBe("1");

  await attachRejectingOrigin(location);
  const pushedPreview = page.waitForResponse((value) =>
    value.url().endsWith("/push/preview"),
  );

  await dialog.getByTestId("config-push-review").click();
  const reviewedPush = await pushedPreview;

  expect(reviewedPush.status(), JSON.stringify(await reviewedPush.json())).toBe(
    200,
  );
  await expect(
    dialog.getByRole("textbox", { name: "Отправляемые коммиты" }),
  ).toHaveValue(committedSha);
  await page.route(
    `**/api/projects/${slug}/persist-config/${operationId}`,
    async (route) => {
      if (route.request().method() === "GET") return route.abort("failed");

      return route.continue();
    },
  );
  const pushResponse = page.waitForResponse(
    (value) =>
      value.url().endsWith(`/${operationId}/push`) &&
      value.request().method() === "POST",
  );

  await dialog.getByTestId("config-push-confirm").click();
  const acknowledgedPush = await pushResponse;

  expect(acknowledgedPush.status()).toBe(200);
  expect(await acknowledgedPush.json()).toMatchObject({
    state: "failed",
    localCommitPreserved: true,
  });
  await expect(dialog.getByTestId("config-push-state")).toContainText(
    "Push не удался",
  );
  await expect(dialog.getByTestId("config-commit-success")).toContainText(
    committedSha,
  );
  expect(
    execFileSync("git", ["-C", location, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(),
  ).toBe(committedSha);
  await page.unroute(`**/api/projects/${slug}/persist-config/${operationId}`);
  await dialog.getByTestId("config-persist-close").click();
});

test("E2E-CPC-03: RU dismissed review stays hidden until an unknown push needs recovery", async ({
  page,
}) => {
  test.slow();
  const { location, slug, projectId } = await createRecoveryProject(page);
  const dialog = page.getByTestId("config-persist-dialog");
  const base = `/api/projects/${slug}/persist-config`;
  const preview = await page.request.post(`${base}/preview`, { data: {} });

  expect(preview.status()).toBe(200);
  const { previewId } = (await preview.json()) as { previewId: string };
  const commit = await page.request.post(base, { data: { previewId } });

  expect(commit.status()).toBe(200);
  const { operationId, commitSha } = (await commit.json()) as {
    operationId: string;
    commitSha: string;
  };

  await attachRejectingOrigin(location);
  const push = `${base}/${operationId}/push`;
  const review = await page.request.post(`${push}/preview`, { data: {} });

  expect(review.status()).toBe(200);
  const { pushPreviewId } = (await review.json()) as { pushPreviewId: string };
  const rejected = await page.request.post(push, { data: { pushPreviewId } });

  expect(rejected.status()).toBe(200);
  expect(await rejected.json()).toMatchObject({
    state: "failed",
    localCommitPreserved: true,
  });
  await withE2EDb(async (pool) => {
    await pool.query("UPDATE projects SET name=$1 WHERE id=$2", [
      "Applied only",
      projectId,
    ]);
  });
  const settings = page.getByRole("tab", { name: "Настройки", exact: true });

  await page.goto(`/projects/${slug}`);
  await page.getByRole("button", { name: "Скрыть", exact: true }).click();
  await page.reload();
  await expect(
    page.getByTestId("config-persist-open").filter({ visible: true }),
  ).toHaveCount(0);
  await settings.click();
  await expect(page).toHaveURL(`/projects/${slug}?tab=settings`);
  await expect(
    page.getByTestId("config-persist-open").filter({ visible: true }),
  ).toHaveCount(1);
  await expect(
    page.getByTestId("config-persist-open").filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("main").getByTestId("config-persist-status"),
  ).toContainText("Изменения конфигурации для проверки");
  const pendingReview = await page.request.post(
    `/api/projects/${slug}/persist-config/${operationId}/push/preview`,
    { data: {} },
  );

  expect(pendingReview.status()).toBe(200);
  const pending = (await pendingReview.json()) as { pushPreviewId: string };

  // Represent the accepted-before-child-ownership crash window; real transport
  // uncertainty/recovery is owned by the push integration suite.
  await withE2EDb(async (pool) => {
    await pool.query(
      "UPDATE project_config_push_intents SET state='pending',accepted_at=now(),owner_token=$2,owner_process_id=$3 WHERE id=$1",
      [pending.pushPreviewId, randomUUID(), process.pid],
    );
    await pool.query(
      "UPDATE project_config_push_intents SET state='unknown',error_reason='push_failed' WHERE id=$1",
      [pending.pushPreviewId],
    );
  });
  await page.goto(`/projects/${slug}`);
  await expect(
    page.getByTestId("config-persist-open").filter({ visible: true }),
  ).toHaveCount(1);
  await settings.click();
  await expect(page).toHaveURL(`/projects/${slug}?tab=settings`);
  // Settings exposes the preview action before the workflow GET settles.
  const resolve = page
    .getByTestId("config-persist-open")
    .filter({ visible: true });

  await expect(resolve).toHaveText("Разрешить");
  await resolve.click();
  await expect(dialog.getByTestId("config-push-state")).toContainText(
    "Результат push неизвестен",
  );
  await expect(
    dialog.getByRole("button", { name: /Восстановить|восстановить/ }),
  ).toBeVisible();
  await expect(dialog.getByTestId("config-persist-confirm")).toHaveCount(0);
  await expect(dialog.getByTestId("config-push-confirm")).toHaveCount(0);
  expect(
    execFileSync("git", ["-C", location, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(),
  ).toBe(commitSha);
  expect(
    execFileSync("git", ["-C", location, "rev-list", "--count", "HEAD"], {
      encoding: "utf8",
    }).trim(),
  ).toBe("1");
});

test("E2E-CPC-04: board save retains its receipt and push review across status refreshes", async ({
  page,
}) => {
  test.slow();
  const location = browserStatePath(`runtime/config-banner-${Date.now()}`);
  const created = await page.request.post("/api/projects", {
    data: {
      mode: "new",
      target: location,
      taskKey: `B${Date.now().toString(36).slice(-7).toUpperCase()}`,
    },
  });

  expect(created.status()).toBe(201);
  const { slug } = (await created.json()) as { slug: string };
  const base = `**/api/projects/${slug}/persist-config`;
  const remote = `${location}-origin.git`;

  execFileSync("git", ["init", "--bare", remote], { stdio: "pipe" });
  execFileSync(
    "git",
    ["-C", location, "remote", "add", "origin", `file://${remote}`],
    { stdio: "pipe" },
  );
  await page.goto(`/projects/${slug}`);
  await openConfigReview(page);
  const dialog = page.getByTestId("config-persist-dialog");
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/persist-config") &&
      response.request().method() === "POST",
  );

  await dialog.getByTestId("config-persist-confirm").click();
  const receipt = await saved;

  expect(receipt.status()).toBe(200);
  const savedReceipt = (await receipt.json()) as {
    commitSha: string;
    operationId: string;
  };
  const { commitSha, operationId } = savedReceipt;
  const refreshed = page.waitForResponse(
    (response) =>
      response.url().endsWith("/persist-config?view=workflow") &&
      response.request().method() === "GET",
  );

  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  expect(await (await refreshed).json()).toMatchObject({
    checkout: { state: "observed", status: { exportState: "in_sync" } },
  });
  await expect(dialog.getByTestId("config-commit-success")).toContainText(
    commitSha,
  );
  await dialog.getByTestId("config-push-review").click();
  await expect(dialog.getByTestId("config-push-confirm")).toBeVisible();

  const workflowUrl = (url: URL): boolean =>
    url.pathname.endsWith("/persist-config") &&
    url.searchParams.get("view") === "workflow";

  await page.route(workflowUrl, (route) =>
    route.fulfill({ status: 503, json: { code: "INTERNAL" } }),
  );
  const unavailable = page.waitForResponse(
    (response) =>
      workflowUrl(new URL(response.url())) && response.status() === 503,
  );

  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await unavailable;
  await expect(
    dialog.getByRole("textbox", { name: "Commits to publish" }),
  ).toHaveValue(commitSha);
  await page.unroute(workflowUrl);

  let releasePush!: () => void;
  let enteredPush!: () => void;
  const held = new Promise<void>((resolve) => {
    releasePush = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enteredPush = resolve;
  });

  await page.route(`${base}/*/push`, async (route) => {
    enteredPush();
    await held;
    await route.fulfill({ response: await route.fetch() });
  });
  const pushed = page.waitForResponse(
    (response) =>
      response.url().endsWith("/push") &&
      response.request().method() === "POST",
  );

  try {
    await dialog.getByTestId("config-push-confirm").click();
    await entered;
    const duringPush = page.waitForResponse(
      (response) =>
        response.url().endsWith("/persist-config?view=workflow") &&
        response.request().method() === "GET",
    );

    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    expect(await (await duringPush).json()).toMatchObject({
      checkout: { state: "observed", status: { exportState: "in_sync" } },
    });
    await expect(dialog.getByTestId("config-persist-close")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
  } finally {
    releasePush();
  }
  expect((await pushed).ok()).toBe(true);
  await expect(dialog.getByTestId("config-push-state")).toContainText(
    "Reviewed commit published successfully.",
  );
  expect(
    execFileSync("git", ["--git-dir", remote, "rev-parse", "refs/heads/main"], {
      encoding: "utf8",
    }).trim(),
  ).toBe(commitSha);

  await page.unroute(`${base}/*/push`);
  const receiptReads: string[] = [];
  let pushState = "pending";

  await page.route(`${base}/${operationId}`, (route) => {
    receiptReads.push(route.request().method());

    return route.fulfill({ json: { ...savedReceipt, pushState } });
  });
  await dialog
    .getByTestId("config-observation-details")
    .locator("summary")
    .click();
  const refresh = dialog.getByRole("button", { name: "Refresh status" });
  const recover = dialog.getByRole("button", {
    name: "Inspect and recover this operation",
  });

  await refresh.click();
  await expect(dialog.getByTestId("config-push-state")).toContainText(
    "The accepted push needs its outcome checked.",
  );
  await expect(recover).toHaveCount(0);
  pushState = "unknown";
  await refresh.click();
  await expect(recover).toBeVisible();
  pushState = "succeeded";
  await refresh.click();
  await expect(dialog.getByTestId("config-push-state")).toContainText(
    "Reviewed commit published successfully.",
  );
  await expect(recover).toHaveCount(0);
  await expect(dialog.getByTestId("config-commit-success")).toContainText(
    commitSha,
  );
  expect(receiptReads).toEqual(["GET", "GET", "GET"]);
  await dialog.getByTestId("config-persist-close").click();
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByTestId("config-persist-open").filter({ visible: true }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(
    page.getByTestId("config-persist-open").filter({ visible: true }),
  ).toHaveCount(0);
});
