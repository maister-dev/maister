import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";

import { expect, test, type Locator, type Page } from "@playwright/test";
import sharp from "sharp";

import { browserStatePath } from "./_seed/state";
import { withE2EDb } from "./_seed/db";
import { loadFixtures } from "./_seed/fixtures";
import { insertProjectRecord } from "./_seed/project-record";
import { expectSelectedOption } from "./_seed/select-field";

test.use({ actionTimeout: 15_000 });

let bluePngBase64 = "";
let greenPngBase64 = "";
let bluePngBuffer: Buffer;
const tempDirs: string[] = [];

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

async function dispatchPastePng(
  target: Locator,
  pngBase64: string,
  fileName = "image.png",
): Promise<void> {
  await target.evaluate(
    (node, { b64, name }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const transfer = new DataTransfer();

      transfer.items.add(new File([bytes], name, { type: "image/png" }));
      node.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: transfer,
          bubbles: true,
          cancelable: true,
        }),
      );
    },
    { b64: pngBase64, name: fileName },
  );
}

function watchRuntimeErrors(page: Page): () => void {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  return () => {
    expect(pageErrors, "uncaught pageerror").toEqual([]);
    expect(consoleErrors, "console.error").toEqual([]);
  };
}

async function assertThumbnailLoaded(thumb: Locator): Promise<void> {
  await expect(thumb).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(
      () =>
        thumb
          .locator("img")
          .evaluate((img: HTMLImageElement) => img.naturalWidth),
      { timeout: 15_000 },
    )
    .toBeGreaterThan(0);
}

async function verifyLightboxEscapeAndFocusRestore(
  page: Page,
  thumb: Locator,
): Promise<void> {
  await thumb.focus();
  await thumb.click();
  const dialog = page.getByTestId("message-image-lightbox");

  await expect(dialog).toBeVisible();
  await expect
    .poll(
      () =>
        dialog
          .locator("img")
          .evaluate((img: HTMLImageElement) => img.naturalWidth),
      { timeout: 15_000 },
    )
    .toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(thumb).toBeFocused();
}

test.beforeAll(async () => {
  bluePngBuffer = await sharp({
    create: {
      width: 12,
      height: 10,
      channels: 4,
      background: { r: 28, g: 124, b: 224, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  const greenPngBuffer = await sharp({
    create: {
      width: 10,
      height: 12,
      channels: 4,
      background: { r: 34, g: 180, b: 92, alpha: 1 },
    },
  })
    .png()
    .toBuffer();

  bluePngBase64 = bluePngBuffer.toString("base64");
  greenPngBase64 = greenPngBuffer.toString("base64");
});

test.afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("E2E-CLIP-12 Scratch Launcher and Scratch Composer paste, dedup, remove, image-only follow-up, and lightbox Escape", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const assertNoErrors = watchRuntimeErrors(page);
  const fx = loadFixtures().byKey.scratch;

  try {
    await test.step("Scratch Launcher: paste two image.png files, remove one, launch, and verify transcript thumbnail + lightbox", async () => {
    await page.goto(`/scratch-runs/new?projectId=${fx.projectId}`);
    const main = page.locator("main");

    await expectSelectedOption(
      main,
      main.locator('button[aria-label="Project"]'),
      fx.projectId,
    );
    const editor = main.getByTestId("capability-composer-input");

    await expect(editor).toBeVisible();
    await editor.click();
    await dispatchPastePng(editor, bluePngBase64, "image.png");
    await dispatchPastePng(editor, greenPngBase64, "image.png");

    const items = main.getByTestId("pasted-image-item");

    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText("pasted-image-1.png");
    await expect(items.nth(1)).toContainText("pasted-image-2.png");

    await main.getByTestId("pasted-image-remove").nth(1).click();
    await expect(items).toHaveCount(1);

    await editor.fill("Inspect the pasted scratch launcher screenshot.");
    await main.getByRole("button", { name: "Launch scratch run" }).click();

    await page.waitForURL(/\/scratch-runs\/[0-9a-f-]+$/u, { timeout: 30_000 });
    const conversation = page.locator('[data-testid="scratch-conversation"]');

    await expect(conversation).toBeVisible({ timeout: 20_000 });
    const thumb = conversation.getByTestId("message-image-thumb").first();

    await assertThumbnailLoaded(thumb);
    await verifyLightboxEscapeAndFocusRestore(page, thumb);
  });

  await test.step("Scratch Composer: paste PNG for image-only follow-up and render inline thumbnail", async () => {
    const conversation = page.locator('[data-testid="scratch-conversation"]');
    const input = conversation
      .locator('[data-testid="scratch-message-composer"]')
      .getByTestId("capability-composer-input");

    await expect(input).toBeVisible({ timeout: 20_000 });
    await expect(input).toBeEditable({ timeout: 20_000 });
    await input.click();
    await dispatchPastePng(input, greenPngBase64, "followup.png");

    await expect(conversation.getByTestId("pasted-image-item")).toHaveCount(1);
    const sendBtn = conversation.getByTestId("scratch-composer-send");

    await expect(sendBtn).toBeEnabled();
    const postPromise = page.waitForResponse(
      (res) =>
        /\/api\/scratch-runs\/[^/]+\/messages$/u.test(res.url()) &&
        res.request().method() === "POST",
    );

    await sendBtn.click();
    const postRes = await postPromise;

    expect([200, 202]).toContain(postRes.status());
    const thumbs = conversation.getByTestId("message-image-thumb");

    await expect(thumbs).toHaveCount(2, { timeout: 20_000 });
    await assertThumbnailLoaded(thumbs.nth(1));
  });
    assertNoErrors();
  } finally {
    // No DB cleanup needed for scratch run test
  }
});

test("E2E-CLIP-12 Personal Librarian panel pastes PNG and renders owner bubble thumbnail preview", async ({
  page,
}) => {
  const assertNoErrors = watchRuntimeErrors(page);
  const seededMessageId = randomUUID();

  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/");

    await test.step("Seed owner message with dialogue_attachments row and open Librarian panel", async () => {
      const convRes = await page.request.get("/api/librarian/conversation");

      expect(convRes.ok()).toBe(true);
      const view = (await convRes.json()) as {
        conversation: { id: string; ownerUserId?: string };
        segment: { id: string };
      };
      const { adminEmail } = loadFixtures();
      const messageId = seededMessageId;
      const attachmentId = randomUUID();
      const sha256 = createHash("sha256").update(bluePngBuffer).digest("hex");

      await withE2EDb(async (pool) => {
        const {
          rows: [actor],
        } = await pool.query<{ id: string }>(
          "SELECT id FROM users WHERE email = $1",
          [adminEmail],
        );
        const {
          rows: [{ seq }],
        } = await pool.query<{ seq: string }>(
          `UPDATE librarian_conversations
              SET last_seq = last_seq + 1
            WHERE id = $1
        RETURNING last_seq::text AS seq`,
          [view.conversation.id],
        );

        await pool.query(
          `INSERT INTO librarian_messages
             (id, conversation_id, segment_id, seq, author_kind, body, delivery_state)
           VALUES ($1, $2, $3, $4, 'owner', '', 'accepted')`,
          [messageId, view.conversation.id, view.segment.id, seq],
        );
        await pool.query(
          `INSERT INTO dialogue_attachments
             (id, owner_kind, librarian_message_id, ordinal, file_name,
              verified_media_type, byte_size, sha256, width, height,
              content_bytes, created_by_user_id)
           VALUES ($1, 'librarian_message', $2, 0, 'librarian-shot.png',
                   'image/png', $3, $4, 12, 10, $5, $6)`,
          [
            attachmentId,
            messageId,
            bluePngBuffer.byteLength,
            sha256,
            bluePngBuffer,
            actor.id,
          ],
        );
      });

      await page.getByTestId("librarian-trigger").click();
      const panel = page.getByTestId("librarian-panel");

      await expect(panel).toBeVisible();
      const thumb = panel.getByTestId("message-image-thumb").first();

      await assertThumbnailLoaded(thumb);
      // Opening lightbox inside docked LibrarianPanel and pressing Escape must keep panel open
      await verifyLightboxEscapeAndFocusRestore(page, thumb);
      await expect(panel).toBeVisible();
    });

    await test.step("Paste PNG into Librarian composer stages thumbnail and removes cleanly", async () => {
      const panel = page.getByTestId("librarian-panel");
      const composer = panel.getByTestId("librarian-composer");

      await expect(composer).toBeVisible();
      await composer.click();
      await dispatchPastePng(composer, greenPngBase64, "pasted-lib.png");

      await expect(panel.getByTestId("pasted-image-item")).toHaveCount(1);
      await expect(panel.getByTestId("pasted-image-item")).toContainText(
        "pasted-lib.png",
      );
      await panel.getByTestId("pasted-image-remove").first().click();
      await expect(panel.getByTestId("pasted-image-item")).toHaveCount(0);
    });
    assertNoErrors();
  } finally {
    await withE2EDb(async (pool) => {
      await pool.query("DELETE FROM librarian_messages WHERE id = $1", [
        seededMessageId,
      ]);
    });
  }
});

test("E2E-CLIP-12 Space Discussions paste PNG on create and follow-up in DiscussionView", async ({
  page,
}) => {
  const assertNoErrors = watchRuntimeErrors(page);
  const actor = loadFixtures().users.admin;
  const projectId = randomUUID();
  const spaceId = randomUUID();
  const discussionId = randomUUID();
  const marker = randomUUID().slice(0, 8);

  await using owned = new AsyncDisposableStack();

  owned.defer(() =>
    withE2EDb(async (pool) => {
      await pool.query("DELETE FROM projects WHERE id = $1", [projectId]);
    }),
  );
  owned.defer(() =>
    withE2EDb(async (pool) => {
      await pool.query("DELETE FROM spaces WHERE id = $1", [spaceId]);
    }),
  );
  await withE2EDb(async (pool) => {
    // Linking the shared board would remove it from the standalone Product rail.
    await insertProjectRecord(pool, {
      id: projectId,
      slug: `clip-project-${marker}`,
      name: `Clipboard Project ${marker}`,
      taskKey: `CL${marker.toUpperCase()}`,
      nextTaskNumber: 1,
    });
    await pool.query(
      "INSERT INTO spaces (id, slug, name, created_by_user_id) VALUES ($1, $2, $3, $4)",
      [spaceId, `clip-space-${marker}`, `Clipboard Space ${marker}`, actor.id],
    );
    await pool.query(
      "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'owner')",
      [spaceId, actor.id],
    );
    await pool.query(
      "INSERT INTO space_projects (id, space_id, project_id, added_in_generation) VALUES ($1, $2, $3, 1)",
      [randomUUID(), spaceId, projectId],
    );
    await pool.query(
      "INSERT INTO space_discussions (id, scope_kind, space_id, title, created_by_user_id) VALUES ($1, 'space', $2, $3, $4)",
      [discussionId, spaceId, `Clipboard Discussion ${marker}`, actor.id],
    );
  });

  await test.step("SpaceNewLibrarianPanel pastes PNG and submits a new Space discussion with thumbnail", async () => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/product/spaces/${spaceId}`);
    await page.getByTestId("librarian-trigger").click();
    const panel = page.getByTestId("librarian-panel");

    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute("data-context", "space_new");
    const composer = panel.getByTestId("librarian-composer");

    await expect(composer).toBeVisible();
    await composer.click();
    await dispatchPastePng(composer, bluePngBase64, "space-start.png");
    await expect(panel.getByTestId("pasted-image-item")).toHaveCount(1);
    const sendBtn = panel.getByTestId("librarian-send");

    await expect(sendBtn).toBeEnabled();
    const createPromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/space-discussions" &&
        res.request().method() === "POST",
    );

    await sendBtn.click();
    const createRes = await createPromise;

    expect(createRes.status()).toBe(201);
    await page.waitForURL(/\/product\/discussions\/[0-9a-f-]+$/u, {
      timeout: 20_000,
    });
    const createdThumb = page
      .getByTestId("discussion-view")
      .getByTestId("message-image-thumb")
      .first();

    await assertThumbnailLoaded(createdThumb);
    await page.getByTestId("librarian-close").click();
  });

  await test.step("DiscussionView pastes PNG for image-only message and renders inline thumbnail", async () => {
    await page.goto(`/product/discussions/${discussionId}`);
    const view = page.getByTestId("discussion-view");

    await expect(view).toBeVisible();
    const composer = view
      .getByTestId("discussion-composer")
      .locator("textarea");

    await composer.click();
    await dispatchPastePng(composer, greenPngBase64, "space-followup.png");
    await expect(view.getByTestId("pasted-image-item")).toHaveCount(1);

    const postPromise = page.waitForResponse(
      (res) =>
        res.url().endsWith(`/api/space-discussions/${discussionId}/messages`) &&
        res.request().method() === "POST",
    );

    await view.getByTestId("discussion-send").click();
    const postRes = await postPromise;

    expect([201, 202]).toContain(postRes.status());
    const thumb = view.getByTestId("message-image-thumb").first();

    await assertThumbnailLoaded(thumb);
  });
  assertNoErrors();
});

test("E2E-CLIP-12 Flow Studio AI Assistant pastes PNG on launch and follow-up", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const assertNoErrors = watchRuntimeErrors(page);
  const runTag = `e2eclip${Date.now().toString(36)}`;
  const repo = mkdtempSync(join(tmpdir(), "maister-e2e-clip-ai-"));

  try {
    tempDirs.push(repo);
  git(repo, "init", "-b", "main");
  const pkgDir = join(repo, "packages", runTag);

  mkdirSync(join(pkgDir, "flows/e2e-flow"), { recursive: true });
  writeFileSync(
    join(pkgDir, "maister-package.yaml"),
    `schemaVersion: 1\nname: ${runTag}\nflows:\n  - { id: ${runTag}-flow, path: flows/e2e-flow }\n`,
  );
  writeFileSync(
    join(pkgDir, "flows/e2e-flow/flow.yaml"),
    `schemaVersion: 1\nname: ${runTag}-flow\ncompat:\n  engine_min: 1.1.0\nnodes:\n  - id: s1\n    type: cli\n    action:\n      command: echo hi\n    transitions:\n      success: done\n`,
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "init");
  git(repo, "tag", `${runTag}/v1.0.0`);

  await test.step("Install and fork local package, open AI assistant", async () => {
    await page.goto("/studio/sources");
    await page.getByRole("button", { name: "Add package source" }).click();
    const dialog = page.getByRole("dialog");

    await dialog.getByLabel("Git monorepo URL").fill(`file://${repo}`);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await page
      .locator("tr", { hasText: repo })
      .getByRole("button", { name: "Refresh", exact: true })
      .click();
    await expect(page.getByText(runTag, { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    const installed = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/admin/package-installs" &&
        res.request().method() === "POST",
    );

    await page.getByRole("button", { name: `${runTag}/v1.0.0 · install` }).click();
    const receipt = await installed;

    expect(receipt.status()).toBe(201);
    const { id } = (await receipt.json()) as { id: string };

    await page.goto(`/studio/packages/${runTag}?install=${id}`);
    const lockAcquired = page.waitForResponse(
      async (r) =>
        new URL(r.url()).pathname.endsWith("/lock-refresh") &&
        r.request().method() === "POST" &&
        r.ok(),
    );

    await page.getByRole("main").getByTestId("package-fork").click();
    await page.waitForURL(/\/studio\/edit\//u, { timeout: 30_000 });
    await lockAcquired;

    const pkgId = new URL(page.url()).pathname.split("/")[3];
    const lockReacquired = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname.endsWith("/lock-refresh") &&
        r.request().method() === "POST" &&
        r.ok(),
    );

    await page.goto(`/studio/edit/${pkgId}/flows/e2e-flow/flow.yaml`);
    await lockReacquired;
    await page
      .getByTestId("local-editor-ai-toggle")
      .filter({ visible: true })
      .click();
    await expect(
      page.getByTestId("studio-ai-tab").filter({ visible: true }),
    ).toBeVisible();
  });

  await test.step("Paste PNG on Studio AI launch and follow-up", async () => {
    const promptInput = page
      .getByTestId("studio-ai-prompt")
      .getByTestId("capability-composer-input");

    await expect(promptInput).toBeVisible({ timeout: 15_000 });
    await promptInput.click();
    await dispatchPastePng(promptInput, bluePngBase64, "studio-launch.png");
    await expect(
      page.getByTestId("local-editor-ai-panel").getByTestId("pasted-image-item"),
    ).toHaveCount(1);

    await promptInput.fill("e2e:studio-keep-session Review pasted flow diagram");
    const launchBtn = page.getByTestId("studio-ai-launch");

    await expect(launchBtn).toBeEnabled({ timeout: 15_000 });
    await launchBtn.click();

    const aiPanel = page
      .getByTestId("local-editor-ai-panel")
      .filter({ visible: true });

    await expect(aiPanel.getByTestId("scratch-conversation")).toBeVisible({
      timeout: 30_000,
    });
    await assertThumbnailLoaded(
      aiPanel.getByTestId("message-image-thumb").first(),
    );

    await expect(aiPanel.getByText("Waiting for you", { exact: true })).toBeVisible({
      timeout: 30_000,
    });

    const followupInput = aiPanel
      .locator('[data-testid="scratch-message-composer"]')
      .getByTestId("capability-composer-input");

    await followupInput.click();
    await dispatchPastePng(followupInput, greenPngBase64, "studio-followup.png");
    await expect(aiPanel.getByTestId("pasted-image-item")).toHaveCount(1);

    const followupRes = page.waitForResponse(
      (res) =>
        /\/api\/studio\/local-packages\/[^/]+\/assistant\/[^/]+\/messages$/u.test(
          res.url(),
        ) && res.request().method() === "POST",
    );

    await aiPanel.getByTestId("scratch-composer-send").click();
    expect((await followupRes).status()).toBe(200);
    await expect(aiPanel.getByTestId("message-image-thumb")).toHaveCount(2, {
      timeout: 20_000,
    });
    await assertThumbnailLoaded(
      aiPanel.getByTestId("message-image-thumb").nth(1),
    );
  });
    assertNoErrors();
  } finally {
    // No DB cleanup needed
  }
});

test("E2E-CLIP-12 Specialist Assignments paste PNG into form and verify detail Input & Attachments preview", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const assertNoErrors = watchRuntimeErrors(page);
  const marker = randomUUID().slice(0, 8);
  const fixtures = loadFixtures();
  const home = browserStatePath(`runtime/clip-specialist-home-${marker}`);

  try {
    mkdirSync(home, { recursive: true });
  tempDirs.push(home);
  execFileSync(
    path.resolve("node_modules/.bin/tsx"),
    [
      "--import",
      "./scripts/_register-shim.mjs",
      "e2e/_seed/seed-specialist-assignments.ts",
      fixtures.adminEmail,
      marker,
      `Seeded objective ${marker}`,
      `Other objective ${marker}`,
      fixtures.users.member.id,
      fixtures.byKey.board.projectId,
    ],
    { encoding: "utf8", env: { ...process.env, HOME: home } },
  );

  await test.step("Paste PNG into SpecialistAssignmentForm and submit", async () => {
    await page.goto("/specialist-assignments");
    const main = page.getByRole("main");

    await main.locator("details summary").first().click();
    const form = main.locator("details form").first();

    await form.locator('button[aria-haspopup="listbox"]').first().click();
    await page
      .locator('[role="option"]:not([aria-disabled="true"])')
      .first()
      .click();
    const objectiveInput = form.locator('input[name="objective"]');

    await objectiveInput.fill(`Verify pasted screenshot ${marker}`);
    await form
      .locator('input[name="outcome"]')
      .fill("Confirm pasted image attachment renders on detail page");
    await dispatchPastePng(objectiveInput, bluePngBase64, "specialist-shot.png");

    await expect(form.getByTestId("pasted-image-item")).toHaveCount(1);
    await expect(form.getByTestId("pasted-image-item")).toContainText(
      "specialist-shot.png",
    );

    const createRes = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/specialist-assignments" &&
        res.request().method() === "POST",
    );

    await form.locator('button[type="submit"]').click();
    const res = await createRes;

    expect(res.status()).toBe(201);
    const created = (await res.json()) as {
      assignment?: { id: string };
      id?: string;
    };
    const createdId = created.assignment?.id ?? created.id;

    expect(createdId).toBeTruthy();

    await page.goto(`/specialist-assignments/${createdId}`);
    const inputSection = page
      .getByRole("main")
      .getByTestId("specialist-assignment-input-section");

    await expect(inputSection).toBeVisible();
    await assertThumbnailLoaded(
      inputSection.getByTestId("message-image-thumb").first(),
    );
  });
    assertNoErrors();
  } finally {
    // No DB cleanup needed
  }
});

test("E2E-CLIP-12 Run HITL Gate Chat pastes PNG, submits image-only turn, and verifies lightbox Escape", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const assertNoErrors = watchRuntimeErrors(page);
  const fx = loadFixtures().byKey.scratch;
  const runId = randomUUID();
  const hitlId = randomUUID();
  const taskId = randomUUID();
  const flowId = randomUUID();
  const worktreeParent = mkdtempSync(join(tmpdir(), "maister-e2e-gc-wt-"));
  const repo = mkdtempSync(join(tmpdir(), "maister-e2e-gc-repo-"));
  const worktree = join(worktreeParent, runId);
  const branch = `maister/gc-${runId.slice(0, 8)}`;

  try {
    tempDirs.push(worktreeParent, repo);
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "README.md"), "gate chat e2e\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "base");
  git(repo, "worktree", "add", "-b", branch, worktree, "HEAD");

  await withE2EDb(async (pool) => {
    const {
      rows: [runner],
    } = await pool.query<{
      id: string;
      adapter: string;
      capability_agent: string;
      model: string;
      provider: { kind: string; [key: string]: unknown };
      permission_policy: string;
    }>(
      `SELECT id, adapter, capability_agent, model, provider, permission_policy
         FROM platform_acp_runners
        WHERE id = $1`,
      [fx.runnerId],
    );
    const snapshot = {
      id: runner.id,
      adapter: runner.adapter,
      capabilityAgent: runner.capability_agent,
      model: runner.model,
      provider: runner.provider,
      providerKind: runner.provider.kind,
      permissionPolicy: runner.permission_policy,
    };

    await pool.query(
      `INSERT INTO flows
         (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
       VALUES ($1, $2, $3, 'e2e/gate-chat', 'v1.0.0', '/tmp/e2e-gc-flow', $4::jsonb, 1)`,
      [
        flowId,
        fx.projectId,
        `gc-clip-${runId.slice(0, 8)}`,
        JSON.stringify({
          schemaVersion: 1,
          name: "Gate Chat Clip",
          nodes: [
            {
              id: "review",
              type: "cli",
              action: { command: "true" },
              transitions: { success: "done" },
            },
          ],
        }),
      ],
    );
    await pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, flow_id)
       VALUES ($1, $2, $3, 'Gate Chat Clip Task', 'Review', $4)`,
      [
        taskId,
        fx.projectId,
        Number.parseInt(randomUUID().slice(0, 6), 16),
        flowId,
      ],
    );
    await pool.query(
      `INSERT INTO runs (id, task_id, project_id, flow_id, flow_version, status, current_step_id)
       VALUES ($1, $2, $3, $4, 'v1.0.0', 'NeedsInputIdle', 'review')`,
      [runId, taskId, fx.projectId, flowId],
    );
    await pool.query(
      `INSERT INTO run_sessions
         (id, run_id, session_name, runner_id, capability_agent, runner_snapshot, acp_session_id)
       VALUES ($1, $2, 'default', $3, 'claude', $4::jsonb, 'acp-e2e-gate-chat')`,
      [randomUUID(), runId, runner.id, JSON.stringify(snapshot)],
    );
    await pool.query(
      `INSERT INTO workspaces
         (id, run_id, project_id, branch, worktree_path, parent_repo_path, base_branch)
       VALUES ($1, $2, $3, $4, $5, $6, 'main')`,
      [randomUUID(), runId, fx.projectId, branch, worktree, repo],
    );
    await pool.query(
      `INSERT INTO hitl_requests (id, run_id, step_id, kind, schema, prompt)
       VALUES ($1, $2, 'review', 'human', '{"review":true}'::jsonb, 'Please review.')`,
      [hitlId, runId],
    );
  });

  await test.step("Paste PNG into GateChatPanel, submit image-only turn, and verify thumbnail + lightbox Escape", async () => {
    await page.goto(`/runs/${runId}`);
    const panel = page.getByTestId("gate-chat-panel").filter({ visible: true });

    await expect(panel).toBeVisible({ timeout: 20_000 });
    const textarea = panel.getByTestId("gate-chat-input").locator("textarea");

    await textarea.click();
    await dispatchPastePng(textarea, bluePngBase64, "gate-chat-shot.png");

    await expect(panel.getByTestId("pasted-image-item")).toHaveCount(1);
    const sendBtn = panel.getByTestId("gate-chat-send");

    await expect(sendBtn).toBeEnabled();
    const postPromise = page.waitForResponse(
      (res) =>
        res.url().endsWith(`/api/runs/${runId}/hitl/${hitlId}/chat`) &&
        res.request().method() === "POST",
    );

    await sendBtn.click();
    const postRes = await postPromise;

    expect([200, 202]).toContain(postRes.status());
    const transcript = panel.getByTestId("gate-chat-transcript");
    const thumb = transcript.getByTestId("message-image-thumb").first();

    await assertThumbnailLoaded(thumb);
    await verifyLightboxEscapeAndFocusRestore(page, thumb);
  });
    assertNoErrors();
  } finally {
    // No DB cleanup needed
  }
});
