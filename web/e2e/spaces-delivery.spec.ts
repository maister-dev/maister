import type { Page } from "@playwright/test";
import type {
  SpaceProposalEdge,
  SpaceProposalItem,
} from "@/lib/spaces/proposal-contract";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";
import { drizzle } from "drizzle-orm/node-postgres";

import { seedScratchRun } from "../test-support/execution-host-seed";

import { chooseSelectOption } from "./_seed/select-field";
import { withE2EDb } from "./_seed/db";
import { loadSpacesFixtures } from "./_seed/fixtures";

const execFileAsync = promisify(execFile);

async function enterNativeTaskText(
  page: Page,
  tasks: readonly SpaceProposalItem[],
): Promise<void> {
  for (const { itemId, title, summary } of tasks) {
    await page
      .getByTestId(`task-publication-title-${itemId}`)
      .locator("input")
      .fill(title);
    await page
      .getByTestId(`task-publication-summary-${itemId}`)
      .locator("textarea")
      .fill(summary);
  }
}

async function seedSpaceDraft(
  projectId: string,
  title: string,
  criterion: string,
  taskTitle: string,
  siblingProjectId?: string,
  coverageKind: "deliverable_only" | "release_coupled" = "deliverable_only",
) {
  const { adminEmail } = loadSpacesFixtures();
  const spaceId = randomUUID();
  const discussionId = randomUUID();
  const proposalId = randomUUID();
  const messageId = randomUUID();
  const spaceName = `Delivery for ${title}`;
  const items = [
    { itemId: "preview", projectId, title: taskTitle, summary: criterion },
  ];
  const edges: SpaceProposalEdge[] = [];

  if (siblingProjectId) {
    items.push({
      itemId: "contract",
      projectId: siblingProjectId,
      title: "Declare atlas minimum",
      summary: "Record the package requirement",
    });
    items.push({
      itemId: "joint-check",
      projectId,
      title: "Verify the joint launch behavior",
      summary: "Prove both contributions in a single launch check",
    });
    edges.push(
      {
        fromItemId: "contract",
        toItemId: "joint-check",
        kind: "blocks",
        reason: "The check requires the declared minimum",
      },
      {
        fromItemId: "preview",
        toItemId: "joint-check",
        kind: "blocks",
        reason: "The check requires the launch explanation",
      },
    );
  }
  await withE2EDb(async (pool) => {
    const {
      rows: [actor],
    } = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE email=$1",
      [adminEmail],
    );

    await pool.query(
      "INSERT INTO spaces (id, slug, name, created_by_user_id) VALUES ($1, $2, $3, $4)",
      [spaceId, `run-${spaceId}`, spaceName, actor.id],
    );
    await pool.query(
      "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'owner')",
      [spaceId, actor.id],
    );
    for (const repo of [
      projectId,
      ...(siblingProjectId ? [siblingProjectId] : []),
    ]) {
      await pool.query(
        "INSERT INTO space_projects (id, space_id, project_id, added_in_generation) VALUES ($1, $2, $3, 1)",
        [randomUUID(), spaceId, repo],
      );
    }
    await pool.query(
      "INSERT INTO space_discussions (id, scope_kind, space_id, title, created_by_user_id) VALUES ($1, 'space', $2, $3, $4)",
      [discussionId, spaceId, title, actor.id],
    );
    await pool.query(
      "INSERT INTO space_discussion_messages (id, discussion_id, seq, role, author_user_id, scope_generation, context_epoch, body) VALUES ($1, $2, 1, 'user', $3, 1, 1, $4)",
      [messageId, discussionId, actor.id, criterion],
    );
    await pool.query(
      "INSERT INTO space_proposals (id, space_id, discussion_id, coverage_kind, proposed_owner_user_id) VALUES ($1, $2, $3, $4, $5)",
      [proposalId, spaceId, discussionId, coverageKind, actor.id],
    );
    await pool.query(
      `INSERT INTO space_proposal_revisions
       (id, proposal_id, revision, source_message_id, scope_generation, coverage_kind, title, outcome_summary, criteria_json, items_json, edges_json, visibility_refs, payload_digest)
       VALUES ($1, $2, 1, $3, 1, $10, $4, $5, $6, $7, $8, '[]', $9)`,
      [
        randomUUID(),
        proposalId,
        messageId,
        title,
        criterion,
        JSON.stringify([{ criterionId: "outcome", summary: criterion }]),
        JSON.stringify(items),
        JSON.stringify(edges),
        "a".repeat(64),
        coverageKind,
      ],
    );
  });

  return {
    spaceId,
    spaceName,
    discussionId,
    proposalId,
    messageId,
    tasks: items,
  };
}

async function confirmInitiative(
  page: Page,
  draft: Readonly<{
    spaceId: string;
    discussionId: string;
    proposalId: string;
    title: string;
  }>,
): Promise<string> {
  const path = `/api/space-discussions/${draft.discussionId}/proposals/${draft.proposalId}/confirm`;
  const [response] = await Promise.all([
    page.waitForResponse(
      (candidate) =>
        candidate.request().method() === "POST" &&
        new URL(candidate.url()).pathname === path,
    ),
    page.getByRole("button", { name: "Confirm and create tasks" }).click(),
  ]);

  expect(response.status(), await response.text()).toBe(201);
  const { initiativeId }: { initiativeId: string } = await response.json();

  expect(initiativeId).toBeTruthy();
  await expect(page).toHaveURL(
    `/product/spaces/${draft.spaceId}/initiatives/${initiativeId}`,
  );
  await expect(
    page.getByRole("heading", { name: draft.title, level: 1 }),
  ).toBeVisible();

  return initiativeId;
}

test("SPC-08 confirms a pinned Space draft and navigates to the linked project task @product-browser", async ({
  page,
}) => {
  const { projAlpha, projBeta } = loadSpacesFixtures().byKey.spaces;
  const title = "Make package compatibility visible";
  const { spaceId, spaceName, discussionId, proposalId, messageId, tasks } =
    await seedSpaceDraft(
      projAlpha.id,
      title,
      "Show atlas 4.2",
      "Explain atlas requirement",
      projBeta.id,
    );

  await page.goto(`/product/projects/${projAlpha.slug}`);
  await page
    .getByRole("link", { name: spaceName, exact: true })
    .and(page.locator(`a[href="/product/spaces/${spaceId}"]`))
    .click();
  await expect(page).toHaveURL(new RegExp(`/product/spaces/${spaceId}`));
  const conversations = page.getByTestId("space-discussions-section");
  const draft = conversations.getByRole("link", { name: title, exact: true });
  const disclosure = conversations.getByRole("button");

  if ((await disclosure.getAttribute("aria-expanded")) === "false") {
    await disclosure.click();
  }
  await expect(draft).toHaveAttribute(
    "href",
    `/product/discussions/${discussionId}`,
  );
  await draft.click();
  await expect(
    page
      .getByTestId("space-proposal")
      .getByRole("listitem")
      .filter({ hasText: /^Show atlas 4\.2$/ }),
  ).toBeVisible();
  const contributions = page
    .getByTestId("space-proposal")
    .getByText("Project contributions and dependencies", { exact: true });

  if ((await contributions.locator("..").getAttribute("open")) === null) {
    await contributions.click();
  }
  for (const [taskTitle, projectName] of [
    ["Explain atlas requirement", projAlpha.name],
    ["Declare atlas minimum", projBeta.name],
  ]) {
    await expect(
      page
        .getByTestId("space-proposal")
        .getByRole("listitem")
        .filter({ has: page.getByText(taskTitle, { exact: true }) }),
    ).toContainText(projectName);
  }
  await expect(
    page.getByText(
      "Declare atlas minimum blocks Verify the joint launch behavior",
      { exact: true },
    ),
  ).toBeVisible();
  await enterNativeTaskText(page, tasks);
  await contributions.focus();
  const note = "Keep the compatibility explanation short.";
  const postedNote = await page.request.post(
    `/api/space-discussions/${discussionId}/messages`,
    {
      headers: { "Idempotency-Key": randomUUID() },
      data: { expectedScopeGeneration: 1, body: note, invokeLibrarian: false },
    },
  );

  expect(postedNote.status(), await postedNote.text()).toBe(202);
  await expect(page.getByTestId("discussion-messages")).toContainText(note);
  await expect(contributions).toBeFocused();
  await expect(contributions.locator("..")).toHaveAttribute("open", "");
  await page
    .getByRole("button", { name: "Review task publication" })
    .press("Enter");
  await expect(page.getByTestId("publication-review")).toBeVisible();
  await confirmInitiative(page, { spaceId, discussionId, proposalId, title });
  const initiativeUrl = page.url();

  // Verify a cold document read and a reload independently of the SPA's
  // pending history entry. The new tab shares only the signed-in context.
  const reader = await page.context().newPage();

  try {
    const document = await reader.goto(initiativeUrl);

    expect(document?.status()).toBe(200);
    await expect(reader).toHaveURL(initiativeUrl);
    await expect(
      reader.getByRole("heading", { name: title, level: 1 }),
    ).toBeVisible();
    const reloaded = await reader.reload();

    expect(reloaded?.status()).toBe(200);
    await expect(reader).toHaveURL(initiativeUrl);
    await expect(
      reader.getByRole("heading", { name: title, level: 1 }),
    ).toBeVisible();
  } finally {
    await reader.close();
  }

  for (const [task, slug] of [
    ["Declare atlas minimum", projBeta.slug],
    ["Explain atlas requirement", projAlpha.slug],
    ["Verify the joint launch behavior", projAlpha.slug],
  ]) {
    const taskLink = page.getByRole("link", {
      name: new RegExp(` · ${task}$`),
    });

    await expect(taskLink).toHaveAttribute(
      "href",
      new RegExp(`/projects/${slug}/tasks/`),
    );
    await taskLink.click();
    await page
      .getByRole("link", { name: `I-1 · ${title}`, exact: true })
      .click();
    await expect(page).toHaveURL(initiativeUrl);
  }
  await page.getByRole("link", { name: "Original conversation" }).click();
  await expect(page).toHaveURL(new RegExp(`anchor=${messageId}`));

  const origin = new URL(page.url()).origin;

  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().addCookies([
    { name: "NEXT_LOCALE", value: "ru", url: origin },
    { name: "theme", value: "dark", url: origin },
  ]);
  await page.goto(initiativeUrl);
  await expect(page.locator("html")).toHaveAttribute("lang", "ru");
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await expect(
    page.getByRole("region", { name: "Приёмка результата" }),
  ).toBeVisible();
  expect(
    await page.locator("body").evaluate((body) => body.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.getByRole("link", { name: "Исходная беседа" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`anchor=${messageId}`));
});

test("E2E-EXPW-12 SPC-REVIEW accepts an independent export sample and reloads the receipt in a second context @product-browser", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(75_000);
  const projectId = randomUUID();
  const runId = randomUUID();
  const slug = `export-review-${projectId}`;
  const taskKey = `EXP${projectId.slice(0, 8).toUpperCase()}`;

  await withE2EDb((pool) =>
    pool.query(
      "INSERT INTO projects (id,slug,name,repo_path,task_key) VALUES ($1,$2,'E2E Export Review',$3,$4)",
      [projectId, slug, path.join(tmpdir(), slug), taskKey],
    ),
  );

  const title = "Export wording";
  const { spaceId, discussionId, proposalId, tasks } = await seedSpaceDraft(
    projectId,
    title,
    "Names the exported format",
    "Clarify the export button",
  );

  await page.goto(`/product/discussions/${discussionId}`);
  await enterNativeTaskText(page, tasks);
  await page
    .getByRole("button", { name: "Review task publication" })
    .press("Enter");
  await expect(page.getByTestId("publication-review")).toBeVisible();
  await confirmInitiative(page, { spaceId, discussionId, proposalId, title });
  const artifactId = randomUUID();
  const previewText = "Export CSV";
  const digest = createHash("sha256").update(previewText).digest("hex");

  await withE2EDb(async (pool) => {
    const {
      rows: [item],
    } = await pool.query<{ task_id: string; user_id: string }>(
      `SELECT map.task_id, s.created_by_user_id AS user_id
       FROM space_initiative_tasks map
       JOIN space_initiatives i ON i.id = map.initiative_id
       JOIN spaces s ON s.id = i.space_id
       WHERE i.space_id=$1`,
      [spaceId],
    );

    if (!item) throw new Error("The export review requires a published task");
    await pool.query("UPDATE tasks SET status='Done' WHERE id=$1", [
      item.task_id,
    ]);
    await seedScratchRun(drizzle(pool), {
      runId,
      projectId,
      createdByUserId: item.user_id,
      linkedTaskId: item.task_id,
      status: "Done",
      dialogStatus: "Done",
      visibility: "project",
    });
    await pool.query("UPDATE runs SET task_id=$2 WHERE id=$1", [
      runId,
      item.task_id,
    ]);
    await pool.query(
      "INSERT INTO artifact_instances(id,run_id,kind,producer,locator,hash) VALUES ($1,$2,'preview','human',$3,$4)",
      [
        artifactId,
        runId,
        JSON.stringify({ kind: "inline", text: previewText }),
        digest,
      ],
    );
    await pool.query(
      `INSERT INTO product_artifact_revisions(id,run_id,result_id,revision,intent_key,request_digest,content_digest,assignment_id,assignment_epoch,turn_id,title,object_id,artifact_id)
       VALUES ($1,$2,$1,1,$1,$3,$3,'export-proof',1,'review-witness','Export CSV',$4,$1)`,
      [artifactId, runId, digest, randomUUID()],
    );
    await pool.query(
      "INSERT INTO product_task_materials(id,task_id,run_id,revision_id,kind,fingerprint) VALUES ($1,$2,$3,$1,'artifact',$4)",
      [artifactId, item.task_id, runId, digest],
    );
  });
  await page.reload();
  const review = page.getByRole("region", { name: "Outcome review" });

  await review
    .locator("summary")
    .filter({ hasText: "Attach evidence" })
    .click();
  await chooseSelectOption(review, "Artifact revision", { value: artifactId });
  await review.getByRole("button", { name: "Attach evidence" }).click();
  const initiativeUrl = page.url();

  await expect(
    review.getByRole("link", { name: "View exact sample" }),
  ).toHaveAttribute("href", `/product/shared/${runId}?artifact=${artifactId}`);
  await review.getByRole("link", { name: "View exact sample" }).click();
  await expect(
    page.getByRole("heading", { name: "Shared conversation" }),
  ).toBeVisible();
  const bytes = await page.request.get(
    `/api/runs/${runId}/artifacts/${artifactId}/payload?view=preview`,
  );

  expect(bytes.ok()).toBe(true);
  expect(await bytes.text()).toContain(previewText);
  await page.goto(initiativeUrl);
  await review.getByRole("button", { name: "Accept outcome" }).click();
  await expect(
    review.getByText("Outcome accepted", { exact: true }),
  ).toBeVisible();
  const viewer = loadSpacesFixtures().byKey.spaces.restrictedMember;
  const grantId = randomUUID();

  await withE2EDb(async (pool) => {
    await pool.query(
      "INSERT INTO space_members(space_id,user_id,role) VALUES ($1,$2,'reader')",
      [spaceId, viewer.id],
    );
    await pool.query(
      "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
      [grantId, projectId, viewer.id],
    );
  });
  const second = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });

  try {
    const reader = await second.newPage();

    await reader.goto("/login");
    await reader.locator('input[name="email"]').fill(viewer.email);
    await reader.locator('input[name="password"]').fill(viewer.password);
    await reader.locator('form button[type="submit"]').click();
    await reader.waitForURL((url) => !url.pathname.startsWith("/login"));
    await reader.goto(initiativeUrl);
    await expect(
      reader
        .getByRole("region", { name: "Outcome review" })
        .getByText("Outcome accepted", { exact: true }),
    ).toBeVisible();
    await expect(
      reader.getByRole("button", { name: "Accept outcome" }),
    ).toHaveCount(0);

    await withE2EDb((pool) =>
      pool.query("DELETE FROM project_members WHERE id=$1", [grantId]),
    );
    const path = new URL(initiativeUrl).pathname.replace("/product/", "/api/");

    expect((await reader.request.get(path)).status()).toBe(404);
  } finally {
    await second.close();
    await withE2EDb((pool) =>
      pool.query("DELETE FROM project_members WHERE id=$1", [grantId]),
    );
  }
});

test("SPC-RELEASE explains why a passing candidate cannot be rolled out @product-browser", async ({
  page,
}) => {
  const { projAlpha, projBeta } = loadSpacesFixtures().byKey.spaces;
  const title = "Coordinate a compatible launch stack";
  const { spaceId, spaceName, discussionId, proposalId, tasks } =
    await seedSpaceDraft(
      projAlpha.id,
      title,
      "Explain the installed launch minimum",
      "Explain the installed package constraint",
      projBeta.id,
      "release_coupled",
    );

  await page.goto(`/product/discussions/${discussionId}`);
  await enterNativeTaskText(page, tasks);
  await page
    .getByRole("button", { name: "Review task publication" })
    .press("Enter");
  await expect(page.getByTestId("publication-review")).toBeVisible();
  const initiativeId = await confirmInitiative(page, {
    spaceId,
    discussionId,
    proposalId,
    title,
  });
  const platformBaseline = {
    projectId: projAlpha.id,
    commitSha: "1".repeat(40),
  };
  const platformCandidate = {
    projectId: projAlpha.id,
    commitSha: "2".repeat(40),
  };
  const packageBaseline = {
    projectId: projBeta.id,
    commitSha: "3".repeat(40),
    packageName: "atlas",
    packageTag: "v1.0.0",
    peeledSha: "3".repeat(40),
    materialDigest: "4".repeat(64),
  };
  const packageCandidate = {
    ...packageBaseline,
    commitSha: "5".repeat(40),
    packageTag: "v2.0.0",
    peeledSha: "5".repeat(40),
    materialDigest: "6".repeat(64),
  };
  const baseline = { pins: [platformBaseline, packageBaseline] };
  const candidate = { pins: [platformCandidate, packageCandidate] };
  const steps = await Promise.all(
    candidate.pins.map(async (pin) => {
      const targetResponse = await page.request.post(
        `/api/spaces/${spaceId}/release-targets`,
        {
          headers: { "Idempotency-Key": randomUUID() },
          data: {
            targetKind: "external_environment",
            projectId: pin.projectId,
            displayName: "Controlled browser target",
            targetKey: `browser-${pin.projectId}`,
            canonicalTargetRef: `browser-${spaceId}-${pin.projectId}`,
            environmentTier: "dev",
          },
        },
      );

      expect(targetResponse.status(), await targetResponse.text()).toBe(201);
      const { targetId } = (await targetResponse.json()) as {
        targetId: string;
      };

      return {
        targetId,
        stepKind: "external_deploy",
        expectedRef: pin.commitSha,
        expectedDigest: "3".repeat(64),
      };
    }),
  );
  const releaseResponse = await page.request.post(
    `/api/spaces/${spaceId}/initiatives/${initiativeId}/release-sets`,
    {
      headers: { "Idempotency-Key": randomUUID() },
      data: {
        expectedAgreementRevision: 1,
        environmentTier: "dev",
        contractVersion: "v1",
        baselineTuple: baseline,
        candidateTuple: candidate,
        steps,
      },
    },
  );

  expect(releaseResponse.status(), await releaseResponse.text()).toBe(201);
  const { releaseSetId } = (await releaseResponse.json()) as {
    releaseSetId: string;
  };

  const reportDirectory = await mkdtemp(
    path.join(tmpdir(), "spaces-browser-qualification-"),
  );

  try {
    const reportPath = path.join(reportDirectory, "observations.json");
    const executedAt = new Date().toISOString();
    const report = [
      [platformBaseline, packageBaseline, "passed"],
      [platformCandidate, packageBaseline, "guarded_refusal"],
      [platformBaseline, packageCandidate, "guarded_refusal"],
      [platformCandidate, packageCandidate, "passed"],
    ] as const;

    // Supply fixture observations through the same trusted importer used by
    // the isolated compatibility runner. The release status is derived.
    await writeFile(
      reportPath,
      JSON.stringify(
        report.map(([platform, pkg, outcome]) => ({
          platformSha: platform.commitSha,
          packagePeeledSha: pkg.peeledSha,
          tag: pkg.packageTag,
          digest: pkg.materialDigest,
          engine: platform === platformBaseline ? "3.13.0" : "3.15.0",
          packageName: pkg.packageName,
          outcome,
          refusal:
            outcome === "guarded_refusal"
              ? "The mixed pair is incompatible"
              : null,
          nativeInstallId: outcome === "passed" ? randomUUID() : null,
          executedAt,
          qualificationGeneration: 1,
        })),
      ),
    );
    await execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        "./scripts/_register-shim.mjs",
        "scripts/record-space-qualification.ts",
        releaseSetId,
        loadSpacesFixtures().users.admin.id,
        reportPath,
      ],
      { timeout: 15_000 },
    );
  } finally {
    await rm(reportDirectory, { recursive: true, force: true });
  }
  await expect(
    page.getByText("Acceptance requires a verified installation.", {
      exact: false,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Accept outcome" }),
  ).toHaveCount(0);
  await page.goto(`/projects/${projAlpha.slug}`);
  await page.getByTestId("space-origin-chooser").click();
  await page
    .getByTestId("space-origin-chooser-list")
    .getByRole("link", { name: spaceName, exact: true })
    .and(page.locator(`a[href="/spaces/${spaceId}"]`))
    .click();
  await page
    .getByTestId("engineering-release-work")
    .getByRole("link", { name: title, exact: true })
    .click();
  await expect(page).toHaveURL(
    new RegExp(`/spaces/${spaceId}/initiatives/${initiativeId}$`),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  const matrix = page.getByRole("region", {
    name: "Compatibility by installed version",
  });

  await expect(
    matrix.getByText("The final combination passed qualification."),
  ).toBeVisible();
  await expect(matrix.getByText("Neither rollout order is safe")).toBeVisible();
  await expect(matrix.getByText("Incompatible", { exact: true })).toHaveCount(
    2,
  );
  await expect(
    matrix.getByRole("button", { name: "Apply next step" }),
  ).toHaveCount(0);
  const firstFingerprint = matrix.locator("summary").first();

  await firstFingerprint.focus();
  await page.keyboard.press("Enter");
  await expect(firstFingerprint.locator("..")).toHaveAttribute("open", "");
  expect(
    await page.locator("body").evaluate((body) => body.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await matrix.getByRole("button", { name: "Hold release" }).click();
  await expect(matrix.getByText("On hold", { exact: true })).toBeVisible();
  await matrix.getByRole("link", { name: "Open Product initiative" }).click();
  await expect(page).toHaveURL(
    new RegExp(`/product/spaces/${spaceId}/initiatives/${initiativeId}$`),
  );
});

test("E2E-SDS-06 binds an unbound discussion through the scoped preview", async ({
  page,
}) => {
  const { spaceA } = loadSpacesFixtures().byKey.spaces;
  const created = await page.request.post("/api/space-discussions", {
    headers: { "Idempotency-Key": randomUUID() },
    data: {
      scopeKind: "unbound",
      title: "Discussion binding from shared controls",
    },
  });

  expect(created.status(), await created.text()).toBe(201);

  const { discussion } = (await created.json()) as {
    discussion: { id: string };
  };
  const endpoint = `/api/space-discussions/${discussion.id}`;

  await page.goto(`/product/discussions/${discussion.id}`);
  const bind = page.getByRole("button", { name: "Bind", exact: true });

  await bind.click();
  const dialog = page.getByRole("dialog", { name: "Bind discussion" });

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(bind).toBeFocused();

  await bind.click();
  await chooseSelectOption(dialog, "Target space", { value: spaceA.id });
  await dialog.getByRole("button", { name: "Preview binding" }).click();
  await expect(dialog.getByTestId("discussion-bind-preview")).toBeVisible();
  await dialog.getByRole("button", { name: "Confirm bind" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Discussion bound.")).toBeVisible();

  const detail = await page.request.get(endpoint);

  expect(detail.status(), await detail.text()).toBe(200);
  expect(await detail.json()).toMatchObject({
    discussion: { id: discussion.id, scopeKind: "space", spaceId: spaceA.id },
  });
});
