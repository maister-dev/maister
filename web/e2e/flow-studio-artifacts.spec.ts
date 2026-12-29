// The wait editor and the multi-step artifact journey each get their own draft.
// The artifact journey keeps the save, reload, edge and graph edits together.
import { expect, type Page } from "@playwright/test";

import { withE2ETransaction } from "./_seed/db";
import { test, type FlowStudioArtifactsFixture } from "./_seed/editor-draft";
import { chooseSelectOption, expectSelectedOption } from "./_seed/select-field";

test("E2E-UIB-20 W10 edits a bounded condition on a new wait node", async ({
  page,
  artifactDraft: fixture,
}) => {
  const editorUrl = await openEditor(page, fixture);
  const main = page.getByRole("main");

  await main.getByTestId("flow-tab-graph").click();
  await main.getByTestId("add-node-wait").click();
  const fields = main.getByTestId("wait-condition-editor");

  await expect(fields).toBeVisible();
  await fields.getByLabel("Condition JSON").fill('{"kind":"timer","after":0}');
  await fields.getByRole("button", { name: "Apply condition" }).click();
  await expect(fields.getByRole("alert")).toBeVisible();
  await fields
    .getByLabel("Condition JSON")
    .fill('{"kind":"signal","name":"ci","outcomes":["passed"]}');
  await fields.getByRole("button", { name: "Apply condition" }).click();
  await expect(fields.getByRole("alert")).toHaveText(
    "Choose a target for every outcome.",
  );
  await expectSelectedOption(fields, /Target for passed$/u, "");
  await chooseSelectOption(fields, /Target for passed$/u, {
    value: fixture.reviewNode,
  });
  await chooseSelectOption(fields, /Target for timeout$/u, { value: "done" });
  await chooseSelectOption(fields, /Target for cancelled$/u, { value: "done" });
  await fields.getByRole("button", { name: "Apply condition" }).click();
  await expect(fields.getByRole("alert")).toHaveCount(0);
  await saveDraft(page, editorUrl);
  await page.goto(editorUrl);
  await main.getByTestId("flow-tab-graph").click();
  await main.locator('.react-flow__node[data-id="wait_1"]').click();
  await expectSelectedOption(fields, /Target for passed$/u, fixture.reviewNode);
  await expectSelectedOption(fields, /Target for timeout$/u, "done");
});

// Open the dedicated authored draft's editor directly (no fork). Returns the
// editor URL so later journeys can reload the same draft in place.
async function openEditor(
  page: Page,
  fx: FlowStudioArtifactsFixture,
): Promise<string> {
  await page.goto(`/flows/${fx.projectSlug}/${fx.capId}`);

  // Phase B: the editor shell mounts (top bar + canvas + drawers). The package
  // files live in the [Files] drawer now (opened per file op below).
  await expect(
    page.getByRole("main").getByTestId("flow-editor-tabs"),
  ).toBeVisible();

  return page.url();
}

// Submit the draft and wait for the server action's OWN response. Do NOT use
// `waitForLoadState("networkidle")`: it cannot settle against a Next dev server
// (the HMR socket and RSC streams hold connections open), so it burns the whole
// test budget instead of the ~100 ms the save takes. The action POSTs back to
// the editor route, so its response is the exact "the round-trip is done"
// signal the reopen below needs — and it is equally the right signal for a
// REFUSED save: the CONFIG gate still answers the POST.
async function saveDraft(page: Page, editorUrl: string): Promise<void> {
  const pathname = new URL(editorUrl).pathname;
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === pathname,
  );

  await page.getByRole("button", { name: /save draft/i }).click();
  await saved;
}

// Ensure the [Files] drawer is open (the package-files tree + artifact editors
// live there in Phase B; it is closed by default on each load).
async function ensureFilesDrawer(page: Page): Promise<void> {
  const drawer = page.getByRole("main").getByTestId("flow-files-drawer");

  if (!(await drawer.isVisible())) {
    await page.getByRole("main").getByTestId("flow-tab-files").click();
    await expect(drawer).toBeVisible();
  }
}

// Open a bundle file in the package-files file tree by its leaf name. The tree
// renders each file as a <button> whose accessible text is the path leaf.
async function openPackageFile(page: Page, leafName: string): Promise<void> {
  await ensureFilesDrawer(page);
  await page.getByRole("button", { name: leafName, exact: true }).click();
}

// Replace the whole flow.yaml CodeMirror buffer (the yaml tab) with `text`.
async function replaceYamlEditor(page: Page, text: string): Promise<void> {
  const content = page
    .getByRole("main")
    .getByTestId("flow-yaml-editor")
    .locator(".cm-content")
    .first();

  await content.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText(text);
}

// Drag a ReactFlow connection from `source`'s source handle (Position.Right) to
// `target`'s target handle (Position.Left). xyflow starts the connection on the
// handle's mousedown and completes it on mouseup over a valid target handle. We
// drive the raw mouse (not Locator.click) because handles are 6px and sit under
// the connection-line layer — actionability-checked clicks get intercepted. The
// canvas is scrolled into view first so the handle bounding boxes land inside
// the viewport; intermediate moves clear the connection drag threshold.
async function connectNodes(
  page: Page,
  source: string,
  target: string,
): Promise<void> {
  const canvas = page.getByRole("main").getByTestId("flow-graph-editor");
  const sourceSelector = `.react-flow__node[data-id="${source}"] .react-flow__handle-right`;
  const targetSelector = `.react-flow__node[data-id="${target}"] .react-flow__handle-left`;
  const sourceHandle = canvas.locator(sourceSelector);
  const targetHandle = canvas.locator(targetSelector);

  await canvas.scrollIntoViewIfNeeded();
  await expect(sourceHandle).toBeVisible();
  await expect(targetHandle).toBeVisible();
  await sourceHandle.scrollIntoViewIfNeeded();

  const measured: { centers?: { x: number; y: number }[] } = {};

  await expect
    .poll(async () => {
      measured.centers = await canvas.evaluate(
        (element, selectors) => {
          return selectors.flatMap((selector) => {
            const rect = element
              .querySelector(selector)
              ?.getBoundingClientRect();

            if (!rect || !rect.width || !rect.height) return [];
            const x = rect.left + rect.width / 2;
            const y = rect.top + rect.height / 2;

            return x > 0 &&
              x < window.innerWidth &&
              y > 0 &&
              y < window.innerHeight
              ? [{ x, y }]
              : [];
          });
        },
        [sourceSelector, targetSelector],
      );

      return measured.centers.length;
    })
    .toBe(2);
  const [from, to] = measured.centers ?? [];

  if (!from || !to)
    throw new Error("Flow connection handles were not measured");
  const { x: fromX, y: fromY } = from;
  const { x: toX, y: toY } = to;

  await page.mouse.move(fromX, fromY);
  await page.mouse.down();
  await page.mouse.move((fromX + toX) / 2, (fromY + toY) / 2, { steps: 10 });
  await page.mouse.move(toX, toY, { steps: 10 });
  await page.mouse.up();
}

test("flow studio: artifact form + save gate, form-schema preview, typed edge, live yaml→graph", async ({
  page,
  artifactDraft: fx,
}) => {
  const editorUrl = await openEditor(page, fx);

  // ── Journey 1 — artifact-edit + the per-kind content validation gate (§8.3) ──
  // Open the seeded skill in the file tree → the frontmatter FORM. Clearing the
  // required `description` field must (a) surface the BLOCK content issue inline
  // (the client mirror of the server hard-gate) and (b) be REFUSED by the
  // draft-save hard-gate (CONFIG → not persisted). Restoring + saving lands GREEN.
  await openPackageFile(page, "SKILL.md");

  const descriptionField = page.getByRole("textbox", {
    name: "Description",
    exact: true,
  });

  await expect(descriptionField).toHaveValue(
    "A demo skill bundled with the viewer fixture flow.",
  );

  // Clear `description` → the frontmatter loses a required key → the inline
  // ArtifactContentIssues block surfaces a `frontmatter_field_missing` BLOCK.
  await descriptionField.fill("");
  await expect(
    page
      .getByRole("main")
      .locator('[data-testid="artifact-issue-frontmatter_field_missing"]'),
  ).toBeVisible();

  // Save with the BLOCK present. The server `assertAuthoredFlowContentValid`
  // gate throws CONFIG BEFORE the CAS, so the draft row is NOT mutated.
  await saveDraft(page, editorUrl);

  // Reopen the same draft: the cleared description was NEVER persisted (the
  // server BLOCK gate held) — the original frontmatter is intact.
  await page.goto(editorUrl);
  await openPackageFile(page, "SKILL.md");
  await expect(
    page.getByRole("textbox", { name: "Description", exact: true }),
  ).toHaveValue("A demo skill bundled with the viewer fixture flow.");

  // Now make a VALID edit and save → GREEN: the content panel reports clean and
  // the edit persists across a reload.
  const restoredDescription =
    "Demo skill description edited by the artifact e2e.";

  await page
    .getByRole("textbox", { name: "Description", exact: true })
    .fill(restoredDescription);
  await expect(
    page.getByRole("main").locator('[data-testid="artifact-content-ok"]'),
  ).toBeVisible();

  await saveDraft(page, editorUrl);

  await page.goto(editorUrl);
  await openPackageFile(page, "SKILL.md");
  await expect(
    page.getByRole("textbox", { name: "Description", exact: true }),
  ).toHaveValue(restoredDescription);

  // ── Journey 2 — form_schema builder + live preview (§7.4) ───────────────────
  // Open the seeded schema. The structured builder + the live HitlDecisionControls
  // preview render; editing a field's label is reflected in the preview pane.
  await openPackageFile(page, "review.json");

  await expect(
    page.getByRole("main").locator('[data-testid="form-schema-builder"]'),
  ).toBeVisible();

  const preview = page
    .getByRole("main")
    .locator('[data-testid="form-schema-preview"]');

  await expect(preview).toBeVisible();

  // The seeded schema's field 1 is `notes`; retitle its label and assert the
  // live preview re-renders with the new label text (preview reads field.label).
  const newLabel = "Reviewer notes (edited)";
  const notesLabelInput = page
    .getByRole("main")
    .locator('[data-testid="form-schema-field-1"]')
    .getByRole("textbox")
    .nth(1);

  await notesLabelInput.fill(newLabel);
  await expect(preview).toContainText(newLabel);

  // ── Journey 4 (run before 3) — typed-edge modal-on-connect (§8.4.18 / 4.7) ──
  // On the pristine canvas, drag a connection implement → review. The modal must
  // open; picking a NEW outcome (`failure`, not yet declared on implement) and
  // confirming routes through setTransition and adds the edge `implement:failure`.
  await page.getByRole("main").getByTestId("flow-tab-graph").click();
  await expect(
    page.getByRole("main").getByTestId("flow-graph-editor"),
  ).toBeVisible({
    timeout: 15_000,
  });
  await expect(
    page
      .getByRole("main")
      .locator(`.react-flow__node[data-id="${fx.implementNode}"]`),
  ).toBeVisible();

  await connectNodes(page, fx.implementNode, fx.reviewNode);

  const edgeModal = page.getByTestId("edge-connect-modal");

  await expect(edgeModal).toBeVisible();

  // `failure` is not yet an outcome on `implement` → no retarget warning; pick it
  // and confirm. The new edge id is `${source}:${outcome}` (upsertEdge).
  await edgeModal.getByTestId("edge-connect-suggestion-failure").click();
  await edgeModal.getByTestId("edge-connect-confirm").click();

  await expect(edgeModal).toHaveCount(0);
  await expect(
    page
      .getByRole("main")
      .locator(`[data-testid="rf__edge-${fx.implementNode}:failure"]`),
  ).toBeVisible();

  // ── Journey 3 (last) — live YAML→graph re-seed (§8.4.17 / 4.5) ──────────────
  // Editing the manifest on the yaml tab to ADD a node must re-seed the canvas
  // without a page reload. Switch to yaml, append a cli node, switch back to the
  // graph tab (which flushes the debounced sync) → the new node is on the canvas.
  await page.getByRole("main").getByTestId("flow-tab-yaml").click();
  await expect(
    page.getByRole("main").getByTestId("flow-yaml-editor"),
  ).toBeVisible();

  const manifestWithExtraNode = [
    "schemaVersion: 1",
    "name: flow-package-viewer-demo",
    "compat:",
    '  engine_min: "1.1.0"',
    "nodes:",
    `  - id: ${fx.implementNode}`,
    "    type: ai_coding",
    "    action:",
    '      prompt: "/aif-implement {{ task.prompt }}"',
    "    transitions:",
    `      success: ${fx.reviewNode}`,
    `  - id: ${fx.reviewNode}`,
    "    type: human",
    "    finish:",
    "      human:",
    "        role: maintainer",
    "        decisions: [approve, rework]",
    "    transitions:",
    `      approve: done`,
    `      rework: ${fx.implementNode}`,
    "  - id: extranode",
    "    type: cli",
    "    action:",
    '      command: "echo hi"',
    "",
  ].join("\n");

  await replaceYamlEditor(page, manifestWithExtraNode);

  // Switching to the graph tab flushes the pending yaml→canvas sync; the added
  // node lands on the canvas (humanizeToken("extranode") → "Extranode") with NO
  // page reload.
  await page.getByRole("main").getByTestId("flow-tab-graph").click();
  await expect(
    page.getByRole("main").getByTestId("flow-graph-editor"),
  ).toBeVisible({
    timeout: 15_000,
  });
  await expect(
    page
      .getByRole("main")
      .locator('[data-testid="flow-node"]', { hasText: /Extranode/i }),
  ).toBeVisible({ timeout: 15_000 });
});

test("E2E-DAR-01 enforces agent route_when bounds and 3.19.0 engine floor across Studio edits and reload", async ({
  page,
  artifactDraft: fixture,
}) => {
  test.setTimeout(120_000);
  const agentFileContent = [
    "---",
    "name: Developer",
    "description: Implements scoped engineering tasks",
    "runner: claude-default",
    "workspace: worktree",
    "mode: session",
    "triggers:",
    "  - manual",
    "risk_tier: standard",
    "recommended:",
    "  cron:",
    '    expr: "0 9 * * 1-5"',
    "    timezone: UTC",
    "---",
    "Deliver the assigned engineering task with tests.",
    "",
  ].join("\n");

  let flowYamlAt318 = "";

  await withE2ETransaction(async (client) => {
    const res = await client.query<{
      id: string;
      body: Record<string, unknown>;
    }>(
      `SELECT id, body FROM authored_capability_revisions WHERE capability_id = $1`,
      [fixture.capId],
    );
    const rev = res.rows[0];
    const body = rev.body as {
      files: Array<{ kind: string; path: string; content: string }>;
      flowYaml: string;
      manifest: Record<string, unknown>;
    };

    flowYamlAt318 = body.flowYaml.replace(
      'engine_min: "1.1.0"',
      'engine_min: "3.18.0"',
    );
    const nextManifest = {
      ...body.manifest,
      compat: { engine_min: "3.18.0" },
    };
    const nextBody = {
      ...body,
      flowYaml: flowYamlAt318,
      manifest: nextManifest,
      files: [
        ...body.files,
        {
          kind: "agent_definition",
          path: "maister-agents/developer.md",
          content: agentFileContent,
        },
      ],
    };

    await client.query(
      `UPDATE authored_capability_revisions
       SET body = $1::jsonb, manifest = $2::jsonb
       WHERE id = $3`,
      [JSON.stringify(nextBody), JSON.stringify(nextManifest), rev.id],
    );
  });

  const editorUrl = await openEditor(page, fixture);
  const main = page.getByRole("main");

  await openPackageFile(page, "developer.md");
  const routeField = main
    .getByTestId("agent-route-when")
    .locator("textarea")
    .first();

  await expect(routeField).toBeVisible();

  // 1. Below 3.19.0 floor -> BLOCK issue surfaces and save gate refuses persistence.
  const guidance =
    "Use for isolated backend bugs and small refactors; exclude cross-service migrations; expect unit tests.";

  await routeField.fill(guidance);
  await expect(
    main.locator('[data-testid="artifact-issue-frontmatter_field_missing"]'),
  ).toContainText("3.19.0");
  await saveDraft(page, editorUrl);

  await page.goto(editorUrl);
  await openPackageFile(page, "developer.md");
  await expect(
    main.getByTestId("agent-route-when").locator("textarea").first(),
  ).toHaveValue("");

  // 2. Bump compat.engine_min to 3.19.0 on YAML tab and save so the draft manifest advances.
  await main.getByTestId("flow-tab-yaml").click();
  await expect(main.getByTestId("flow-yaml-editor")).toBeVisible();
  await replaceYamlEditor(
    page,
    flowYamlAt318.replace('engine_min: "3.18.0"', 'engine_min: "3.19.0"'),
  );
  await saveDraft(page, editorUrl);
  await page.goto(editorUrl);

  // 3. Reopen developer.md -> oversized >2000 chars triggers schema warning + BLOCK and refuses save.
  await openPackageFile(page, "developer.md");
  const routeFieldAt319 = main
    .getByTestId("agent-route-when")
    .locator("textarea")
    .first();

  await routeFieldAt319.fill("x".repeat(2001));
  await expect(main.getByTestId("agent-schema-warning")).toBeVisible();
  await expect(
    main.locator('[data-testid="artifact-issue-frontmatter_field_missing"]'),
  ).toBeVisible();
  await saveDraft(page, editorUrl);

  // Reopen the draft after the refused >2000-char save: invalid content was not persisted.
  await page.goto(editorUrl);
  await openPackageFile(page, "developer.md");
  const recoveredRouteField = main
    .getByTestId("agent-route-when")
    .locator("textarea")
    .first();

  await expect(recoveredRouteField).toHaveValue("");

  // 4. Enter valid bounded guidance + clear runner -> clean validation, saves, and survives reload with cron intact.
  await recoveredRouteField.fill(guidance);
  const runnerField = main.getByRole("textbox", {
    name: "Runner (catalog runner id)",
    exact: true,
  });

  await expect(runnerField).toHaveValue("claude-default");
  await runnerField.fill("");
  await expect(
    main.locator('[data-testid="artifact-content-ok"]'),
  ).toBeVisible();

  await saveDraft(page, editorUrl);

  await page.goto(editorUrl);
  await openPackageFile(page, "developer.md");
  await expect(
    main.getByTestId("agent-route-when").locator("textarea").first(),
  ).toHaveValue(guidance);
  await expect(
    main.getByRole("textbox", {
      name: "Runner (catalog runner id)",
      exact: true,
    }),
  ).toHaveValue("");
  // Verify recommended.cron survived intact in the saved draft revision.
  await withE2ETransaction(async (client) => {
    const res = await client.query<{
      body: { files: Array<{ path: string; content: string }> };
    }>(
      `SELECT body FROM authored_capability_revisions WHERE capability_id = $1 AND lifecycle = 'DRAFT'`,
      [fixture.capId],
    );
    const saved = res.rows[0].body.files.find(
      (f) => f.path === "maister-agents/developer.md",
    );

    expect(saved?.content).toContain("route_when:");
    expect(saved?.content).toContain("0 9 * * 1-5");
    expect(saved?.content).not.toContain("\nrunner:");
  });
});
