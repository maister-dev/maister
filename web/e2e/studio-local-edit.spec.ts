import type { SearchResponse } from "@/lib/local-packages/catalog-contract";

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test, expect, type Locator, type Page } from "@playwright/test";

import { singleValue, withE2EDb } from "./_seed/db";
import { loadScratchProject, loadReviewBoard } from "./_seed/fixtures";
import { chooseSelectOption } from "./_seed/select-field";
import { browserStatePath } from "./_seed/state";
import {
  readTaskLaunchReceipt,
  waitForTaskLaunchRun,
} from "./_seed/task-launch";

// M36 Phase 2 — the editable-local-package walk: install a package, FORK it to a
// local package from the viewer, and land in the /studio/edit editor. The fork
// API + cut-version + the working-dir save/lock are exhaustively integration-
// tested (lib/local-packages/__tests__/{fork-cut,working-dir-files,service}.
// integration.test.ts); this e2e covers the UI navigation the integration tests
// cannot — viewer → Fork-to-local → editor route. The install flow mirrors
// package-management.spec.ts.
const RUN_TAG = `e2elocal${Date.now().toString(36)}`;
const PICKER_RUN_TAG = `e2epicker${Date.now().toString(36)}`;
const STRUCT_RUN_TAG = `e2estruct${Date.now().toString(36)}`;

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "e2e",
      GIT_AUTHOR_EMAIL: "e2e@test",
      GIT_COMMITTER_NAME: "e2e",
      GIT_COMMITTER_EMAIL: "e2e@test",
    },
  });
}

function buildPackageRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "maister-e2e-local-"));

  git(repo, "init", "-b", "main");
  const pkgDir = join(repo, "packages", RUN_TAG);

  mkdirSync(join(pkgDir, "flows/e2e-flow"), { recursive: true });
  writeFileSync(
    join(pkgDir, "maister-package.yaml"),
    `schemaVersion: 1\nname: ${RUN_TAG}\nflows:\n  - { id: ${RUN_TAG}-flow, path: flows/e2e-flow }\n`,
  );
  writeFileSync(
    join(pkgDir, "flows/e2e-flow/flow.yaml"),
    `schemaVersion: 1\nname: ${RUN_TAG}-flow\ncompat:\n  engine_min: 1.1.0\nnodes:\n  - id: s1\n    type: cli\n    action:\n      command: echo hi\n    transitions:\n      success: done\n`,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "init");
  git(repo, "tag", `${RUN_TAG}/v1.0.0`);

  return repo;
}

function buildReferencePickerPackageRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "maister-e2e-picker-"));

  git(repo, "init", "-b", "main");
  const pkgDir = join(repo, "packages", PICKER_RUN_TAG);

  mkdirSync(join(pkgDir, "flows/e2e-flow"), { recursive: true });
  mkdirSync(join(pkgDir, "maister-agents"), { recursive: true });
  mkdirSync(join(pkgDir, "schemas"), { recursive: true });
  writeFileSync(
    join(pkgDir, "maister-package.yaml"),
    `schemaVersion: 1\nname: ${PICKER_RUN_TAG}\nflows:\n  - { id: ${PICKER_RUN_TAG}-flow, path: flows/e2e-flow }\n`,
  );
  writeFileSync(
    join(pkgDir, "maister-agents/reviewer.md"),
    `---\nname: reviewer\ndescription: Reviews release plans\n---\n# Reviewer\n`,
  );
  writeFileSync(
    join(pkgDir, "schemas/intake.json"),
    `{"schemaVersion":1,"fields":[]}\n`,
  );
  writeFileSync(
    join(pkgDir, "flows/e2e-flow/flow.yaml"),
    `schemaVersion: 1
name: ${PICKER_RUN_TAG}-flow
compat:
  engine_min: 1.9.0
nodes:
  - id: decide_release
    type: consensus
    prompt: "Produce a release plan."
    participants:
      - id: architect
        runner: codex
      - id: reviewer
        runner: codex
    material_axes:
      - scope_matches_milestone
    rounds:
      mode: single_pass
      max: 1
    on_no_consensus: escalate
    synthesizer:
      runner: codex
    output:
      produces:
        - id: consensus_plan
          kind: plan
          current: true
        - id: debate_log
          kind: human_note
          current: true
  - id: intake
    type: form
    settings:
      form_schema: ./schemas/intake.json
`,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "init");
  git(repo, "tag", `${PICKER_RUN_TAG}/v1.0.0`);

  return repo;
}

// A package whose flow exercises the structured node-form controls (TE.3): an
// ai_coding node (`/`-autosuggest action.prompt) and a
// human node (roles StringListField), plus a bundled skill so `/` has a catalog.
function buildStructuredControlsPackageRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "maister-e2e-struct-"));

  git(repo, "init", "-b", "main");
  const pkgDir = join(repo, "packages", STRUCT_RUN_TAG);

  mkdirSync(join(pkgDir, "flows/e2e-flow"), { recursive: true });
  mkdirSync(join(pkgDir, "skills/aif-plan"), { recursive: true });
  mkdirSync(join(pkgDir, "schemas"), { recursive: true });
  writeFileSync(
    join(pkgDir, "maister-package.yaml"),
    `schemaVersion: 1\nname: ${STRUCT_RUN_TAG}\nflows:\n  - { id: ${STRUCT_RUN_TAG}-flow, path: flows/e2e-flow }\n`,
  );
  writeFileSync(
    join(pkgDir, "skills/aif-plan/SKILL.md"),
    `---\nname: aif-plan\ndescription: Plan a feature\n---\n# aif-plan\n`,
  );
  writeFileSync(
    join(pkgDir, "schemas/intake.json"),
    `{"schemaVersion":1,"fields":[{"name":"title","type":"string","required":true}]}\n`,
  );
  writeFileSync(
    join(pkgDir, "schemas/plan.json"),
    `{"schemaVersion":1,"fields":[{"name":"verdict","type":"string","required":true},{"name":"notes","type":"string"}]}\n`,
  );
  writeFileSync(
    join(pkgDir, "flows/e2e-flow/flow.yaml"),
    `schemaVersion: 1
name: ${STRUCT_RUN_TAG}-flow
compat:
  engine_min: 1.3.0
nodes:
  - id: intake
    type: form
    settings:
      form_schema: ./schemas/intake.json
    transitions:
      plan: plan
      skip: code
  - id: plan
    type: ai_coding
    action:
      prompt: "draft a plan"
    output:
      result:
        schema: ./schemas/plan.json
      produces:
        - id: plan_doc
          kind: plan
    transitions:
      success: code
  - id: code
    type: ai_coding
    action:
      prompt: "do the work"
    transitions:
      success: review
  - id: review
    type: human
    settings:
      roles:
        - maintainer
`,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "init");
  git(repo, "tag", `${STRUCT_RUN_TAG}/v1.0.0`);

  return repo;
}

function visibleComposition(page: Page): Locator {
  return page
    .getByRole("main")
    .getByTestId("package-composition")
    .filter({ visible: true });
}

async function installPackageFromRepo(
  page: Page,
  repo: string,
  tag: string,
): Promise<string> {
  await page.goto("/studio/sources");
  await page.getByRole("button", { name: "Add package source" }).click();
  const dialog = page.getByRole("dialog");

  await dialog.getByRole("radio", { name: "Local directory" }).click();
  await dialog.getByLabel("Absolute directory path").fill(repo);
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/admin/package-sources",
  );

  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  const sourceReceipt = await created;

  expect(sourceReceipt.status(), await sourceReceipt.text()).toBe(201);
  const source = page.getByRole("row").filter({ hasText: repo });

  await expect(source).toBeVisible({ timeout: 30_000 });
  await source.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText(tag, { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  // ADR-132: a `kind:local` source installs its CURRENT bytes, and the version
  // label is SERVER-derived from the content digest (`local-<digest12>`) — so
  // the chip reads `local-… · install`, never the `<tag>/v1.0.0` git form this
  // helper expected. `installPackageRevision` returns exactly
  // `entry.digestVersionLabel` for a local source
  // (`local-source-attach.integration.test.ts`), and the panel renders one
  // digest chip instead of a tag list when `pkg.tags` is empty.
  //
  // The label therefore is not knowable before the run, so locate the chip by
  // its package row and its trailing verb. The `$` matters: without it
  // `· install` would also match `· installed`. This spec is the ONLY e2e
  // cover of the local-directory source path, which is why it keeps that
  // source kind rather than switching to the `file://` form its siblings use.
  const row = page.locator("tr", { hasText: tag });

  const installed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/admin/package-installs" &&
      response.request().method() === "POST",
  );

  await row.getByRole("button", { name: /· install$/u }).click();
  const receipt = await installed;

  expect(receipt.status()).toBe(201);
  const { id } = (await receipt.json()) as { id: string };

  await expect(row.getByRole("button", { name: /· installed$/u })).toBeVisible({
    timeout: 30_000,
  });

  return id;
}

async function selectGraphNode(page: Page, nodeId: string): Promise<void> {
  const node = page.locator(`.react-flow__node[data-id="${nodeId}"]`);

  await page.getByTestId("flow-graph-editor").scrollIntoViewIfNeeded();
  await expect(node).toBeVisible();
  await node.dispatchEvent("click");
}

// Save through the editor top bar and wait for the write burst it triggers.
//
// There is NO navigation and NO route POST to wait for: `saveAction` is a
// CLIENT function handed to `<form action={...}>`, so React calls it directly
// and it emits one PUT (or DELETE) per changed file to
// `/api/studio/local-packages/<id>/files/<path>`. The old
// `waitForLoadState("networkidle")` was therefore waiting for an event that
// never happens — and against a Next dev server networkidle cannot settle
// anyway, so it burned this test's entire 180 s budget on every run.
//
// A save can emit several writes, so wait for the burst to go quiet rather than
// for the first response: at least one write, then a poll with no new ones.
async function saveViaTopBar(page: Page, packageId: string): Promise<void> {
  const prefix = `/api/studio/local-packages/${packageId}/files/`;
  let writes = 0;
  const count = (response: { url: () => string }): void => {
    if (response.url().includes(prefix)) writes += 1;
  };

  page.on("response", count);

  try {
    await page.getByTestId("topbar-save").click();

    let settledAt = -1;

    await expect
      .poll(
        () => {
          const quiet = writes > 0 && writes === settledAt;

          settledAt = writes;

          return quiet;
        },
        { intervals: [250], timeout: 30_000 },
      )
      .toBe(true);
  } finally {
    page.off("response", count);
  }
}

test("C19 combines Studio package filters and restores them without losing recovery context", async ({
  page,
}) => {
  const query = `c19-${RUN_TAG}`;
  const recoveryUrl = "/studio/packages?create=flow&recovery=rolled-back";
  const installs = [
    {
      name: `${query}-trusted`,
      source: "trusted-source",
      trust: "trusted",
      status: "Installed",
    },
    {
      name: `${RUN_TAG}-needs-trust`,
      source: `${query}-source`,
      trust: "untrusted",
      status: "Installed",
    },
    {
      name: `${RUN_TAG}-other`,
      source: "other-source",
      trust: "trusted",
      status: "Installed",
    },
    {
      name: `${query}-removed`,
      source: "removed-source",
      trust: "trusted",
      status: "Removed",
    },
  ].map((install) => ({ ...install, id: `${install.name}-install` }));
  const [trustedMatch, needsTrustMatch, other, removed] = installs;
  const group = (name: string): Locator =>
    page.getByText(name, { exact: true });
  const dialog = page.getByTestId("create-flow-dialog");
  const search = page.getByRole("searchbox", {
    name: "Filter by name or source",
  });
  const trust = page.getByRole("button", { name: /\bTrust$/u });
  const notice = page
    .locator('[role="status"]')
    .filter({ hasText: "Creation stopped before its Flow data was saved" });
  const trustedHref = `/studio/packages/${trustedMatch.name}?install=${trustedMatch.id}`;
  const trustedLink = page.locator(`a[href="${trustedHref}"]`);

  async function expectCombinedSelection(): Promise<void> {
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === "/studio/packages" &&
        url.searchParams.get("create") === "flow" &&
        url.searchParams.get("recovery") === "rolled-back" &&
        url.searchParams.get("q") === query &&
        url.searchParams.get("trust") === "trusted",
    );
    await expect(trustedLink).toBeVisible();
    await expect(group(needsTrustMatch.name)).toHaveCount(0);
    await expect(group(other.name)).toHaveCount(0);
    await expect(notice).toBeVisible();
  }

  try {
    await withE2EDb(async (pool) => {
      for (const { id, name, source, status, trust } of installs) {
        await pool.query(
          `INSERT INTO package_installs
             (id, source_url, name, version_label, resolved_revision, manifest,
              manifest_digest, installed_path, package_status, trust_status)
           VALUES ($1, $2, $3, 'v1.0.0', $1, '{"spec":{"flows":[]}}'::jsonb,
                   'fixture', $4, $5, $6)`,
          [id, `https://example.test/${source}`, name, tmpdir(), status, trust],
        );
      }
    });

    await page.goto("/studio");
    await page.goto(recoveryUrl);
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(group(other.name)).toBeVisible();
    await expect(group(removed.name)).toHaveCount(0);

    await search.fill(query);
    await expect(group(other.name)).toHaveCount(0);
    await expect(trustedLink).toBeVisible();
    await expect(group(needsTrustMatch.name)).toBeVisible();
    await chooseSelectOption(page, trust, "Trusted");
    await expectCombinedSelection();

    await page.goBack();
    await expect(page).toHaveURL("/studio");
    await page.goForward();
    await expectCombinedSelection();
    await page.reload();
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expectCombinedSelection();
    await expect(search).toHaveValue(query);
    await expect(trust).toHaveText("Trusted");

    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(page).toHaveURL(`${recoveryUrl}&trust=trusted`);
    await expect(group(other.name)).toBeVisible();
    await expect(group(needsTrustMatch.name)).toHaveCount(0);
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(page).toHaveURL(recoveryUrl);
    await expect(group(needsTrustMatch.name)).toBeVisible();
    await expect(group(removed.name)).toHaveCount(0);
    await expect(notice).toBeVisible();
    await expect(dialog).toBeHidden();
  } finally {
    await withE2EDb((pool) =>
      pool.query("DELETE FROM package_installs WHERE id = ANY($1)", [
        installs.map(({ id }) => id),
      ]),
    );
  }
});

test("C19 restores Show archived in Local Packages from its URL", async ({
  page,
}) => {
  const name = `archive-${RUN_TAG}`;
  const created = await page.request.post("/api/studio/local-packages", {
    data: {
      name,
      flow: {
        id: name,
        metadata: {
          title: "Archive filter",
          summary: "Archive fixture",
          route_when: "Archive test",
        },
      },
    },
  });

  expect(created.status(), await created.text()).toBe(201);
  const {
    localPackage: { id },
  } = (await created.json()) as { localPackage: { id: string } };
  const endpoint = `/api/studio/local-packages/${id}`;

  try {
    await page.goto("/studio/local");
    const row = page
      .getByTestId("local-list")
      .getByRole("listitem")
      .filter({ hasText: name });

    await expect(row).toBeVisible();
    await row.getByTestId("local-archive").click();
    await expect(row).toHaveCount(0);
    const archived = page
      .getByTestId("local-show-archived")
      .getByRole("checkbox");

    await archived.press("Space");
    await expect(page).toHaveURL("/studio/local?archived=1");
    await page.reload();
    await expect(row).toHaveAttribute("data-archived", "true");
    await expect(row.getByRole("link")).toHaveAttribute(
      "href",
      `/studio/edit/${id}`,
    );
    await expect(row.getByTestId("local-unarchive")).toBeEnabled();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(page).toHaveURL("/studio/local");
    await expect(row).toHaveCount(0);
  } finally {
    const removed = await page.request.delete(endpoint);

    expect(removed.ok(), await removed.text()).toBe(true);
  }
});

// Package attachment changes invalidate a pending launch. The parallel package
// tests deliberately change the review board's attachments during this walk.
async function registerWizardProject(page: Page) {
  const name = `wizard-${RUN_TAG}`;
  const target = browserStatePath("runtime", name);

  mkdirSync(target, { recursive: true });
  git(target, "init", "-b", "main");
  writeFileSync(
    join(target, "maister.yaml"),
    `schemaVersion: 2\nproject:\n  name: ${name}\n  default_runner: ${loadReviewBoard().runnerId}\nflows: []\n`,
  );
  git(target, "add", "maister.yaml");
  git(target, "commit", "-m", "Initialize Studio launch project");
  const created = await page.request.post("/api/projects", {
    data: { mode: "existing", target, taskKey: `W${RUN_TAG.slice(-7).toUpperCase()}` },
  });

  expect(created.status(), await created.text()).toBe(201);
  const { projectId, slug } = (await created.json()) as {
    projectId: string;
    slug: string;
  };

  return { projectId, projectSlug: slug };
}

test("canonical Studio wizard creates a package Flow and adds another Flow in the same editor", async ({
  baseURL,
  page,
}) => {
  test.setTimeout(180_000);
  const packageName = `Canonical ${RUN_TAG}`;
  const firstFlowId = `${RUN_TAG}-first`;
  const secondFlowId = `${RUN_TAG}-second`;

  await page.goto("/studio/packages?create=flow");
  const create = page.getByTestId("create-flow-dialog");

  await expect(create).toBeVisible();
  await create
    .getByTestId("create-flow-package-name")
    .locator("input")
    .fill(packageName);
  await create.getByTestId("create-flow-id").locator("input").fill(firstFlowId);
  await create
    .getByTestId("create-flow-title")
    .locator("input")
    .fill("First canonical Flow");
  await create
    .getByTestId("create-flow-summary")
    .locator("textarea")
    .fill("Creates a usable Flow package.");
  await create
    .getByTestId("create-flow-route-when")
    .locator("textarea")
    .fill("Use when creating a package.");
  await create.getByTestId("create-flow-submit").click();

  await page.waitForURL(
    new RegExp(`/studio/edit/[^/]+/flows/${firstFlowId}/flow\\.yaml`),
    { timeout: 30_000 },
  );
  await expect(page.getByTestId("flow-graph-editor")).toBeVisible();

  const packageId = new URL(page.url()).pathname.split("/")[3];

  expect(packageId).toBeTruthy();
  await page.goto(`/studio/edit/${packageId}`);
  await expect(visibleComposition(page)).toBeVisible();
  await page.getByTestId("composition-create-flow-open").click();

  const add = page.getByTestId("create-flow-dialog");

  await add.getByTestId("create-flow-id").locator("input").fill(secondFlowId);
  await add
    .getByTestId("create-flow-title")
    .locator("input")
    .fill("Second canonical Flow");
  await add
    .getByTestId("create-flow-summary")
    .locator("textarea")
    .fill("A second usable Flow.");
  await add
    .getByTestId("create-flow-route-when")
    .locator("textarea")
    .fill("Use when another Flow is required.");
  await add.getByTestId("create-flow-submit").click();

  await page.waitForURL(
    new RegExp(`/studio/edit/${packageId}/flows/${secondFlowId}/flow\\.yaml`),
    { timeout: 30_000 },
  );
  await expect(page.getByTestId("flow-graph-editor")).toBeVisible();

  // Use the real lock/file/commit/cut API plumbing beneath the already-proven
  // wizard UI, then launch the immutable attached package from the board. The
  // test Flow is all-cli so the real engine reaches a terminal state without an
  // ACP agent session.
  // Leave the editor BEFORE driving the lock/file API directly. The open editor
  // runs a keep-alive that refreshes its OWN lock session, so the competing
  // session acquired below can be taken back from under this test between the
  // acquire and the PUT — the write then fails the lock guard, with a bare
  // `expect(write.ok()).toBeTruthy()` as the only clue. Running this file
  // alongside the other studio specs widens that window enough to hit it
  // regularly; alone it mostly wins the race.
  await page.getByTestId("local-editor-end-edit").click();
  await page.waitForURL(/\/studio\/local$/, { timeout: 15_000 });

  const sessionId = `canonical-e2e-${Math.random().toString(36).slice(2, 10)}`;
  const lock = await page.request.post(
    `/api/studio/local-packages/${packageId}/lock-refresh`,
    { data: { sessionId } },
  );

  expect(lock.ok()).toBeTruthy();
  const cliFlow = [
    "schemaVersion: 1",
    `name: ${firstFlowId}`,
    "metadata:",
    "  title: First canonical Flow",
    "  summary: Creates a usable Flow package.",
    "  route_when: Use when creating a package.",
    "compat:",
    "  engine_min: 3.0.0",
    "capabilities: []",
    "artifacts: []",
    "nodes:",
    "  - id: start",
    "    type: cli",
    "    action:",
    "      command: echo canonical-create-flow",
    "    transitions:",
    "      success: done",
    "",
  ].join("\n");
  const write = await page.request.put(
    `/api/studio/local-packages/${packageId}/files/flows/${firstFlowId}/flow.yaml`,
    { data: { sessionId, content: cliFlow } },
  );

  expect(write.ok()).toBeTruthy();
  const commit = await page.request.post(
    `/api/studio/local-packages/${packageId}/commit`,
    { data: { sessionId, message: "canonical Flow lifecycle" } },
  );

  expect(commit.ok()).toBeTruthy();
  const fx = await registerWizardProject(page);
  const cut = await page.request.post(
    `/api/studio/local-packages/${packageId}/cut-version`,
    { data: { attachToProjectId: fx.projectId } },
  );

  expect(cut.ok()).toBeTruthy();
  expect(((await cut.json()) as { versionLabel: string }).versionLabel).toMatch(
    /^local-[a-f0-9]+$/,
  );
  await page.request.post(
    `/api/studio/local-packages/${packageId}/lock-release`,
    { data: { sessionId } },
  );

  let flowRowId = "";

  await withE2EDb(async (pool) => {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT f.id
       FROM flows f
       JOIN projects p ON p.id = f.project_id
       WHERE p.slug = $1 AND f.flow_ref_id = $2`,
      [fx.projectSlug, `canonical-${RUN_TAG}-f-${firstFlowId}`],
    );

    flowRowId = rows[0]?.id ?? "";
  });
  expect(flowRowId).toBeTruthy();

  const taskTitle = `Canonical lifecycle ${RUN_TAG}`;
  const task = await page.request.post(
    `/api/projects/${fx.projectSlug}/tasks`,
    {
      headers: { Origin: new URL(baseURL!).origin },
      data: {
        title: taskTitle,
        prompt: "Run the canonical all-cli Flow.",
        flowId: flowRowId,
      },
    },
  );

  expect(task.status()).toBe(201);
  const { taskId } = (await task.json()) as { taskId: string };

  await page.goto(`/projects/${fx.projectSlug}`);
  const launch = page
    .getByRole("region", { name: "Task board", exact: true })
    .getByText(taskTitle)
    .locator("xpath=ancestor::article")
    .getByRole("button", { name: "Launch", exact: true });

  await expect(launch).toBeEnabled();
  const launchResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/task-launch-intents" &&
      response.request().method() === "POST",
  );

  await launch.click();
  const dialog = page.getByTestId("task-launch-dialog");

  await dialog.getByRole("button", { name: "Launch", exact: true }).click();
  const receipt = await readTaskLaunchReceipt(await launchResponse);

  expect(receipt.taskId).toBe(taskId);
  const runId = await waitForTaskLaunchRun(receipt);

  await expect
    .poll(
      () =>
        singleValue<string>(`SELECT status AS value FROM runs WHERE id = $1`, [
          runId,
        ]),
      { timeout: 30_000, intervals: [400] },
    )
    .toBe("Review");
  const attempts = await withE2EDb(async (pool) =>
    pool.query<{ node_id: string; status: string }>(
      `SELECT node_id, status FROM node_attempts WHERE run_id = $1`,
      [runId],
    ),
  );

  expect(attempts.rows).toContainEqual({
    node_id: "start",
    status: "Succeeded",
  });
});

test("fork an installed package to local → land in the /studio/edit editor", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const repo = buildPackageRepo();

  // Install the package (source → discovery → install), mirroring package-management.
  const installId = await installPackageFromRepo(page, repo, RUN_TAG);

  // Fork-to-local from the package viewer → clone into a local package + open
  // the editor (the route changes to /studio/edit/{localPackageId}).
  await page.goto(`/studio/packages/${RUN_TAG}?install=${installId}`);
  await page.getByTestId("package-fork").click();
  await page.waitForURL(/\/studio\/edit\//, { timeout: 30_000 });
  expect(page.url()).toMatch(/\/studio\/edit\//);

  // M39 (ADR-105, as revised by ADR-116): the no-path editor lands on the
  // package COMPOSITION view, NOT an empty flow canvas — so there is no
  // spurious "YAML is invalid" sync banner. End-edit releases the lock and
  // returns to the local list.
  const editId = page.url().match(/\/studio\/edit\/([^/?#]+)/)?.[1];

  expect(editId).toBeTruthy();
  await page.goto(`/studio/edit/${editId}`);
  await expect(visibleComposition(page)).toBeVisible();
  await expect(page.getByTestId("flow-yaml-sync-error")).toHaveCount(0);

  // The manifest form is reached by OPENING the manifest, not by landing.
  // ADR-116 deleted `PackageHome` and recorded that "the manifest form is
  // reused inside the composition header" — but `PackageComposition` never
  // referenced `PackageManifestForm`, so that consequence went unimplemented
  // and the form survives only as the per-file editor for a `manifest`-kind
  // file. Asserting it on the landing (what this spec used to do) therefore
  // tested a screen that does not exist. Open the file so the coverage stays.
  await page.getByRole("tab", { name: /^Files/u }).click();
  await page
    .getByRole("button", { name: "maister-package.yaml", exact: true })
    .click();
  await expect(page.getByTestId("package-manifest-form")).toBeVisible();
  await page.goto(`/studio/edit/${editId}`);
  await page.getByTestId("local-editor-end-edit").click();
  await page.waitForURL(/\/studio\/local$/, { timeout: 15_000 });
});

test("local editor reference pickers save runner, agent, free-text agent, and schema draft", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const repo = buildReferencePickerPackageRepo();

  const installId = await installPackageFromRepo(page, repo, PICKER_RUN_TAG);

  await page.goto(`/studio/packages/${PICKER_RUN_TAG}?install=${installId}`);
  await page.getByTestId("package-fork").click();
  await page.waitForURL(/\/studio\/edit\//, { timeout: 30_000 });

  const editId = page.url().match(/\/studio\/edit\/([^/?#]+)/)?.[1];

  expect(editId).toBeTruthy();
  await page.goto(`/studio/edit/${editId}/flows/e2e-flow/flow.yaml`);
  await expect(page.getByTestId("flow-graph-editor")).toBeVisible({
    timeout: 15_000,
  });
  await selectGraphNode(page, "decide_release");
  await expect(
    page.getByTestId("node-consensus-participant-source-0"),
  ).toBeVisible();

  await page
    .getByTestId("node-consensus-participant-source-0")
    .locator("input")
    .fill("codex");
  await page.getByTestId("node-consensus-participant-source-1").click();
  await page
    .getByTestId("node-consensus-participant-source-1-option")
    .filter({ hasText: "reviewer" })
    .first()
    .click();
  await page
    .getByTestId("node-consensus-synthesizer-source")
    .locator("input")
    .fill("external-agent");
  await page
    .getByTestId("node-consensus-synthesizer-source-unknown")
    .getByRole("button", { name: "as agent" })
    .click();

  await selectGraphNode(page, "intake");
  await expect(page.getByTestId("node-form-schema")).toBeVisible();
  await page
    .getByTestId("node-form-schema-title")
    .locator("input")
    .fill("Review intake");
  await page
    .getByTestId("node-form-schema-json")
    .locator("textarea")
    .fill('{"schemaVersion":1,"fields":[{"name":"decision","type":"string"}]}');
  await page.getByTestId("node-form-schema-create").click();

  const flowYamlInput = page.locator('input[name="flowYaml"]');

  await expect(flowYamlInput).toHaveValue(/runner: codex/);
  await expect(flowYamlInput).toHaveValue(
    new RegExp(`${PICKER_RUN_TAG}-local:reviewer`),
  );
  await expect(flowYamlInput).toHaveValue(/agent: external-agent/);
  await expect(flowYamlInput).toHaveValue(/review-intake/);
  await expect(page.locator('input[name="packageFilesJson"]')).toHaveValue(
    /schemas\/review-intake\.json/,
  );

  await expect(page.getByTestId("topbar-save")).toBeEnabled();
  await saveViaTopBar(page, editId as string);

  await page.goto(`/studio/edit/${editId}`);
  const composition = visibleComposition(page);

  await expect(composition).toBeVisible();
  // The composition lands on the Flows tab; the package file list lives on the
  // Files tab, and that tree starts with every folder COLLAPSED — so the saved
  // schema needs both the tab and its folder opened before it is on screen.
  await composition.getByRole("tab", { name: /^Files/u }).click();
  await composition
    .getByRole("button", { name: "schemas", exact: true })
    .click();
  await expect(
    composition.getByRole("button", {
      name: "review-intake.json",
      exact: true,
    }),
  ).toBeVisible();
});

test("E2E-UIB-19 local editor structured controls: /-autosuggest prompt, roles string-list, assistant composer", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const repo = buildStructuredControlsPackageRepo();

  const installId = await installPackageFromRepo(page, repo, STRUCT_RUN_TAG);

  await page.goto(`/studio/packages/${STRUCT_RUN_TAG}?install=${installId}`);
  await page.getByTestId("package-fork").click();
  await page.waitForURL(/\/studio\/edit\//, { timeout: 30_000 });

  const editId = page.url().match(/\/studio\/edit\/([^/?#]+)/)?.[1];

  expect(editId).toBeTruthy();
  await page.goto(`/studio/edit/${editId}/flows/e2e-flow/flow.yaml`);
  await expect(page.getByTestId("flow-graph-editor")).toBeVisible({
    timeout: 15_000,
  });

  const flowYamlInput = page.locator('input[name="flowYaml"]');
  const packageFilesInput = page.locator('input[name="packageFilesJson"]');

  // --- ai_coding node: /-autosuggest prompt composer ---
  await selectGraphNode(page, "code");

  // (a/c) the action.prompt is the capability composer, not a plain textarea
  const prompt = page.getByTestId("node-action-prompt");
  const promptEditor = prompt.locator(".ProseMirror");

  await expect(prompt).toBeVisible();
  await expect(prompt.locator(".capability-composer__editor")).toBeVisible();
  await expect(promptEditor).toBeVisible();
  await expect(packageFilesInput).toHaveValue(/skills\/aif-plan\/SKILL\.md/);

  await promptEditor.click();
  await promptEditor.focus();
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+A" : "Control+A",
  );
  await page.keyboard.type("compose regression");
  await expect(promptEditor).toContainText("compose regression");
  await expect(promptEditor).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(promptEditor).toContainText("compose regressio");
  await expect(promptEditor).toBeFocused();
  await expect(page.locator('.react-flow__node[data-id="code"]')).toBeVisible();

  await page.getByTestId("capability-variable-button").click();
  const variableMenu = page.getByTestId("capability-variable-menu");

  await expect(variableMenu).toBeVisible();
  await expect(variableMenu).toHaveCSS("position", "fixed");
  await expect(variableMenu).toHaveCSS("overflow-y", "auto");
  await page.getByTestId("capability-variable-button").click();

  await expect(page.getByTestId("node-skills")).toHaveCount(0);

  // (c) insert a skill chip via `/` autosuggest → stores a canonical token
  await promptEditor.click();
  await promptEditor.focus();
  await expect(promptEditor).toBeFocused();
  await promptEditor.pressSequentially(" /", { delay: 25 });
  await expect(page.getByTestId("capability-suggestions")).toBeVisible();
  await page
    .getByTestId("capability-suggestion-item")
    .filter({ hasText: "aif-plan" })
    .first()
    .click();
  await expect(prompt.getByTestId("capability-chip")).toBeVisible();
  await expect(flowYamlInput).toHaveValue(/@skill:aif-plan/);

  // Raw typed slash skills promote only at the blur/save boundary.
  await promptEditor.click();
  await promptEditor.focus();
  await promptEditor.pressSequentially(" /aif-plan ", { delay: 25 });
  await page.getByTestId("node-mcps-input").click();
  await expect(flowYamlInput).toHaveValue(/@skill:aif-plan/);

  // `{{` autosuggest inserts definite required variables as bare template refs.
  await promptEditor.click();
  await promptEditor.focus();
  await promptEditor.pressSequentially(" {{", { delay: 25 });
  await expect(page.getByTestId("variable-suggestions")).toBeVisible();
  await page
    .getByTestId("variable-suggestion-item")
    .filter({ hasText: "steps.intake.vars.title" })
    .first()
    .click();
  await expect(flowYamlInput).toHaveValue(/steps\.intake\.vars\.title/);
  await expect(flowYamlInput).not.toHaveValue(
    /steps\.intake\.vars\.title \?\? ''/,
  );

  // The compact variable picker inserts optional artifact vars and conditional
  // upstream vars with the explicit `?? ''` default.
  await page.getByTestId("capability-variable-button").click();
  await page
    .getByTestId("capability-variable-item")
    .filter({ hasText: "artifacts.plan_doc.uri" })
    .first()
    .click();
  await expect(flowYamlInput).toHaveValue(/artifacts\.plan_doc\.uri \?\? ''/);
  await page.getByTestId("capability-variable-button").click();
  const conditionalVerdict = page
    .getByTestId("capability-variable-item")
    .filter({ hasText: "steps.plan.vars.verdict" })
    .first();

  await expect(conditionalVerdict).toContainText("may be absent");
  await conditionalVerdict.click();
  await expect(flowYamlInput).toHaveValue(/steps\.plan\.vars\.verdict \?\? ''/);
  await page.getByTestId("capability-variable-button").click();
  await expect(
    page
      .getByTestId("capability-variable-item")
      .filter({ hasText: "steps.review.output" }),
  ).toHaveCount(0);

  // --- human node: roles StringListField add/remove a row ---
  await selectGraphNode(page, "review");
  await expect(page.getByTestId("node-roles")).toBeVisible();
  await expect(page.getByTestId("node-roles-0").locator("input")).toHaveValue(
    "maintainer",
  );
  await page.getByTestId("node-roles-add").click();
  await page.getByTestId("node-roles-1").locator("input").fill("reviewer");
  await expect(flowYamlInput).toHaveValue(/reviewer/);
  await page.getByTestId("node-roles-remove-1").click();
  await expect(flowYamlInput).not.toHaveValue(/reviewer/);

  // (a) the docked assistant first-prompt input is the same /-autosuggest
  // composer. Open the dock first: it starts collapsed (`aiOpen` defaults to
  // false) AND selecting a graph node force-closes it — which the `review`
  // selection above just did. The panel is rendered but `hidden`, so the old
  // `scrollIntoViewIfNeeded()` never failed fast; it retried "element is not
  // visible" for the entire 180 s budget, which is what made this spec slow
  // rather than merely red.
  await page.getByTestId("local-editor-ai-toggle").click();
  await expect(page.getByTestId("local-editor-ai-panel")).toBeVisible();
  await expect(page.getByTestId("studio-ai-prompt")).toBeVisible();
  await expect(
    page
      .getByTestId("studio-ai-prompt")
      .locator(".capability-composer__editor"),
  ).toBeVisible();
  await expect(page.getByTestId("studio-ai-launch")).toBeVisible();
});

test("UX-03A/B Fit View and keyboard location keep eleven editor nodes reachable", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const repo = buildPackageRepo();
  const packagePath = join(repo, "packages", RUN_TAG);
  const nodeIds = Array.from({ length: 11 }, (_, i) =>
    i === 10 ? "zoom-destination" : `step-${i}`,
  );
  const nodes = nodeIds.map(
    (id, i) =>
      `  - id: ${id}\n    type: cli\n    action:\n      command: echo step\n    transitions:\n      success: ${nodeIds[i + 1] ?? "done"}`,
  );

  writeFileSync(
    join(packagePath, "flows/e2e-flow/flow.yaml"),
    `schemaVersion: 1\nname: ${RUN_TAG}-flow\ncompat:\n  engine_min: 1.1.0\nnodes:\n${nodes.join("\n")}\n`,
  );
  const install = await page.request.post("/api/admin/package-installs", {
    data: { localPath: packagePath },
  });

  expect(install.status(), await install.text()).toBe(201);
  const { id } = (await install.json()) as { id: string };
  const fork = await page.request.post(
    `/api/studio/packages/${RUN_TAG}/fork?install=${id}`,
    { data: { forceNew: true } },
  );

  expect(fork.status(), await fork.text()).toBe(201);
  const { localPackageId } = (await fork.json()) as { localPackageId: string };

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/studio/edit/${localPackageId}/flows/e2e-flow/flow.yaml`);
  const canvas = page.getByTestId("flow-graph-editor").locator(".react-flow");
  const controls = canvas.locator(".react-flow__controls-fitview");

  await controls.click();
  const fullyVisible = (): Promise<number> =>
    canvas.evaluate((el) => {
      const bounds = el.getBoundingClientRect();

      return [...el.querySelectorAll(".react-flow__node")].filter((node) => {
        const rect = node.getBoundingClientRect();

        return (
          rect.width > 0 &&
          rect.left >= bounds.left + 4 &&
          rect.right <= bounds.right - 4 &&
          rect.top >= bounds.top + 4 &&
          rect.bottom <= bounds.bottom - 4
        );
      }).length;
    });

  await expect.poll(fullyVisible).toBe(11);
  for (const id of ["zoom-destination", "step-0"]) {
    await canvas.locator(`.react-flow__node[data-id="${id}"]`).click();
    await expect(page.getByTestId("node-side-form")).toBeVisible();
  }
  await page.setViewportSize({ width: 1100, height: 760 });
  await expect.poll(fullyVisible).toBe(11);
  const locator = canvas.getByRole("combobox", { name: "Locate a node" });

  await locator.focus();
  await expect(locator).toBeFocused();
  await locator.press("z");
  const transform = canvas.locator(".react-flow__viewport");

  await expect(transform).toHaveAttribute("style", /scale\(0\.95\)/);
  await expect(page.getByTestId("node-side-form")).toContainText(
    "zoom-destination · cli",
  );
  await page.setViewportSize({ width: 1250, height: 850 });
  await expect(transform).toHaveAttribute("style", /scale\(0\.95\)/);
  await controls.click();
  await expect.poll(fullyVisible).toBe(11);

  await canvas.getByRole("button", { name: /minimap/i }).click();
  await canvas.locator(".react-flow__minimap").hover();
  const overview = await transform.getAttribute("style");

  await page.mouse.wheel(0, -200);
  await expect(transform).not.toHaveAttribute("style", overview!);
  const minimapCamera = await transform.getAttribute("style");
  const width = await canvas.evaluate((el) => el.clientWidth);

  await page.setViewportSize({ width: 1200, height: 800 });
  await expect
    .poll(() => canvas.evaluate((el) => el.clientWidth))
    .toBeLessThan(width);
  // Allow the canvas ResizeObserver and the viewport effect to settle.
  await canvas.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  await expect(transform).toHaveAttribute("style", minimapCamera!);
});

test("E2E-CAT-02 discards stale catalog replies and delivers the edited skill and MCP to two projects", async ({
  page,
}) => {
  test.setTimeout(180000);
  const name = "catalog-" + Date.now().toString(36);
  const created = await page.request.post("/api/studio/local-packages", {
    data: {
      name,
      flow: {
        id: name,
        metadata: {
          title: "Catalog",
          summary: "Catalog test",
          route_when: "Catalog work",
        },
      },
    },
  });

  expect(created.status(), await created.text()).toBe(201);
  const {
    localPackage: { id },
  } = await created.json();
  const base = "/api/studio/local-packages/" + id;
  const oldSearch = Promise.withResolvers<void>();
  const oldSearchFinished = Promise.withResolvers<void>();
  const releaseRepositories = Promise.withResolvers<void>();
  const repositoryPage = Promise.withResolvers<SearchResponse>();
  const requestedContinuation = Promise.withResolvers<void>();
  const releaseContinuation = Promise.withResolvers<void>();
  let continuationRequests = 0;
  const oldPreview = Promise.withResolvers<void>();
  const oldPreviewFinished = Promise.withResolvers<void>();

  // Delay browser delivery while the production API performs search and review.
  await page.route("**/catalog/search?**", async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const scope = params.get("scope");
    const old = params.get("q") === "old" && scope !== "skills.sh";
    const response = await route.fetch();

    if (old) await oldSearch.promise;
    if (params.get("q") === "design" && scope === "repositories") {
      repositoryPage.resolve(await response.json());
      await releaseRepositories.promise;
    }
    if (params.get("q") === "fixture-paging" && params.has("cursor")) {
      continuationRequests++;
      requestedContinuation.resolve();
      await releaseContinuation.promise;
    }
    await route.fulfill({ response });
    if (old) oldSearchFinished.resolve();
  });
  await page.route("**/catalog/preview", async (route) => {
    const { destination } = route.request().postDataJSON();
    const old = destination.endsWith("/old-preview");
    const response = await route.fetch();

    if (old) await oldPreview.promise;
    await route.fulfill({ response });
    if (old) oldPreviewFinished.resolve();
  });
  for (const kind of ["skills", "mcps"]) {
    await page.goto("/studio/edit/" + id + "?tab=" + kind);
    await page.getByTestId("catalog-open").click();
    const panel = page.getByTestId("catalog-panel");
    const search = panel.getByRole("searchbox");
    const results = panel.getByRole("listbox", { name: "Catalog results" });

    if (kind === "skills") {
      const requested = page.waitForRequest((r) => {
        const url = new URL(r.url());

        return (
          url.pathname.endsWith("/catalog/search") &&
          url.searchParams.get("q") === "old" &&
          url.searchParams.get("scope") !== "skills.sh"
        );
      });

      await search.fill("old");
      await requested;
      await expect(panel.getByTestId("catalog-results")).toHaveAttribute(
        "aria-busy",
        "true",
      );
      await search.fill("intermediate");
      await results
        .getByRole("option", { name: "intermediate · fixture/catalog-skills" })
        .waitFor();
      await search.fill("");
      oldSearch.resolve();
      await oldSearchFinished.promise;
      await expect(results).toHaveCount(0);

      await search.fill("unavailable");
      await expect(
        panel.getByRole("status").filter({ hasText: "skills.sh:" }),
      ).toHaveText("skills.sh: Source rate limit reached");
      await results
        .getByRole("option", { name: "unavailable · fixture/catalog-skills" })
        .click();
      await expect(panel.getByRole("alert")).toHaveText(
        "The catalog item or draft is unavailable.",
      );
      await expect(
        panel.getByText("Catalog item unavailable", { exact: true }),
      ).toHaveCount(0);

      const requestedPreview = page.waitForRequest(
        (r) =>
          r.url().endsWith("/catalog/preview") &&
          r.postDataJSON()?.destination.endsWith("/old-preview"),
      );

      await search.fill("old-preview");
      await results
        .getByRole("option", { name: "old-preview · fixture/catalog-skills" })
        .click();
      await requestedPreview;
    } else {
      await search.fill("needs-config");
      const refused = page.waitForResponse((response) =>
        response.url().endsWith("/catalog/preview"),
      );

      await results
        .getByRole("option", { name: "com.example/needs-config · com.example" })
        .click();
      const refusedResponse = await refused;

      expect(refusedResponse.status()).toBe(422);
      expect(await refusedResponse.text()).not.toContain("hidden-source-");
      await expect(panel.getByRole("alert")).toHaveText(
        "Choose a public Streamable HTTP server that works without headers or URL variables. Declared header names: Authorization. URL variables: tenant.",
      );
    }
    if (kind === "mcps") {
      const more = panel.getByRole("button", { name: "More results" });

      try {
        await search.fill("fixture-paging");
        await expect(
          results.getByRole("option", { name: /paging-first/ }),
        ).toBeVisible();
        await more.click();
        await requestedContinuation.promise;
        await expect(more).toBeDisabled();
        await more.evaluate((button) => (button as HTMLButtonElement).click());
        releaseContinuation.resolve();
        await expect(
          results.getByRole("option", { name: /paging-second/ }),
        ).toBeVisible();
        await expect(
          results.getByRole("option", { name: /paging-first/ }),
        ).toBeVisible();
        await expect(more).toHaveCount(0);
        expect(continuationRequests).toBe(1);
      } finally {
        releaseContinuation.resolve();
      }
    }
    await search.fill("design");
    const preview = page.getByTestId("catalog-preview");

    if (kind === "skills") {
      const indexedSkill = results.getByRole("option", {
        name: "design · catalog-author/checkout-skills",
        exact: true,
      });
      const distinctSkill = results.getByRole("option", {
        name: "design · fixture/catalog-skills",
        exact: true,
      });

      try {
        await expect(indexedSkill).toBeVisible();
        await expect(distinctSkill).toHaveCount(0);
        await indexedSkill.click();
        await expect(preview).toContainText("companion.md");
      } finally {
        releaseRepositories.resolve();
      }
      await expect(distinctSkill).toBeVisible();
      expect((await repositoryPage.promise).results).toContainEqual(
        expect.objectContaining({
          sourceId: "indexed-fixture-skills",
          resultId: "skills/library/design-workflow",
          canonicalSkillId: "catalog-author/checkout-skills/design",
        }),
      );
      await expect(results.getByRole("option")).toHaveCount(2);
      await expect(indexedSkill).toHaveAttribute("aria-selected", "true");
    } else {
      await results
        .getByRole("option", {
          name: "com.example/design · com.example",
          exact: true,
        })
        .click();
    }

    await expect(preview).toContainText(
      kind === "skills" ? "companion.md" : "mcps/design.yaml",
    );
    if (kind === "mcps") {
      await expect(
        preview.getByText("Compatible runner adapters"),
      ).toBeVisible();
      await expect(preview).toContainText(
        "claude, codex, gemini, opencode, mimo, agy",
      );
      await expect(preview).toContainText(
        "Transport support only. Launch still checks runner readiness and MCP approval.",
      );
      const integrity =
        "sha512-" +
        createHash("sha512").update("fixture archive").digest("base64");
      const artifactDigest = createHash("sha256")
        .update(
          JSON.stringify([
            "com.example/design",
            "maister-e2e-design-mcp",
            "1.0.0",
            integrity,
            "design-mcp",
          ]),
        )
        .digest("hex");

      await expect(
        preview.getByTestId("catalog-artifact-digest"),
      ).toContainText(artifactDigest);
      await preview
        .locator("summary")
        .filter({ hasText: "mcps/design.yaml" })
        .click();
      const descriptorDiff = preview.getByTestId("catalog-file-diff");

      await expect(descriptorDiff).toContainText(
        "packageName: maister-e2e-design-mcp",
      );
      await expect(descriptorDiff).toContainText("version: 1.0.0");
    } else {
      oldPreview.resolve();
      await oldPreviewFinished.promise;
      await expect(preview).toContainText("capability/skills/design");
      await expect(preview.getByRole("link")).toHaveAttribute(
        "href",
        `https://github.com/catalog-author/checkout-skills/tree/${"a".repeat(40)}/skills/library/design-workflow`,
      );
      await expect(preview.getByText("Compatible runner adapters")).toHaveCount(
        0,
      );
      await expect(preview.getByTestId("catalog-artifact-digest")).toHaveCount(
        0,
      );
      await preview
        .locator("summary")
        .filter({ hasText: "companion.md" })
        .click();
      await expect(preview.getByTestId("catalog-file-diff")).toContainText(
        "Fixture journey",
      );
    }
    const applied = page.waitForResponse((r) =>
      r.url().endsWith("/catalog/apply"),
    );

    await panel.getByTestId("catalog-apply").click();
    const appliedResponse = await applied;

    expect(appliedResponse.ok(), await appliedResponse.text()).toBeTruthy();
    await expect(page).toHaveURL(
      kind === "skills" ? /\/skills\/design$/ : /tab=mcps&sel=design$/,
    );
  }
  const shareAcrossProject = page.getByRole("checkbox", {
    name: "Share this MCP across project sessions",
  });

  await shareAcrossProject.press("Space");
  await expect(shareAcrossProject).toBeChecked();
  const saveMcp = page.getByTestId("composition-inline-save-top");

  await saveMcp.click();
  await expect(saveMcp).toBeDisabled();
  await page.getByTestId("local-editor-end-edit").click();
  await page.waitForURL(/\/studio\/local$/);
  const sessionId = "catalog-e2e";
  const lock = await page.request.post(base + "/lock-refresh", {
    data: { sessionId },
  });

  expect(lock.ok()).toBeTruthy();
  const filePath = "capability/skills/design/companion.md";
  const edit = await page.request.put(base + "/files/" + filePath, {
    data: { sessionId, content: "Updated checkout journey" },
  });

  expect(edit.ok(), await edit.text()).toBeTruthy();
  const commit = await page.request.post(base + "/commit", {
    data: { sessionId, message: "Catalog acceptance" },
  });

  expect(commit.ok(), await commit.text()).toBeTruthy();
  const board = loadReviewBoard();
  const scratch = loadScratchProject();
  const cut = await page.request.post(base + "/cut-version", {
    data: { attachToProjectId: board.projectId },
  });

  expect(cut.ok(), await cut.text()).toBeTruthy();
  const { installId } = await cut.json();
  const attachment = await page.request.post(
    `/api/projects/${scratch.projectSlug}/packages`,
    { data: { packageInstallId: installId } },
  );

  expect(attachment.ok(), await attachment.text()).toBeTruthy();
  const installed = await withE2EDb(
    async (pool) =>
      (
        await pool.query<{ installed_path: string; project_id: string }>(
          "select pi.installed_path, pa.project_id from package_installs pi join project_package_attachments pa on pa.package_install_id=pi.id where pi.id=$1 and pa.project_id=any($2::text[])",
          [installId, [board.projectId, scratch.projectId]],
        )
      ).rows,
  );

  expect(installed.map((row) => row.project_id).sort()).toEqual(
    [board.projectId, scratch.projectId].sort(),
  );
  for (const { installed_path } of installed) {
    expect(readFileSync(join(installed_path, filePath), "utf8")).toBe(
      "Updated checkout journey",
    );
    expect(
      readFileSync(join(installed_path, "maister-package.yaml"), "utf8"),
    ).toContain("packageName: maister-e2e-design-mcp");
    expect(
      readFileSync(join(installed_path, "mcps/design.yaml"), "utf8"),
    ).toContain("scope: project");
  }

  await page.goto(`/projects/${scratch.projectSlug}?tab=mcps`);
  const scope = page.getByRole("button", {
    name: new RegExp(`Sharing for ${name} / design`),
  });

  await expect(scope).toContainText("Use package setting (Entire project)");
  await scope.click();
  await page
    .getByRole("option", { name: "Owning package", exact: true })
    .click();
  await expect(
    page.getByText("MCP sharing saved", { exact: true }),
  ).toBeVisible();
  await expect(scope).toContainText("Owning package");
});
