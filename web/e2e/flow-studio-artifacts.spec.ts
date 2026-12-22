// T5.1 (e2e): the Flow Studio Phase 2 INTERACTIVE editing journeys deferred
// from Phase 3/4 — artifact frontmatter form + save validation gate, the
// form_schema builder + live preview, live YAML→graph re-seed, and the
// typed-edge modal-on-connect. These close the QA-flagged e2e gap (spec §8.3
// rows 12-16, §8.4 rows 17-18; matrix row "artifact-edit").
//
// All four journeys run on ONE DEDICATED authored `flow` DRAFT seeded by
// e2e/_seed/seed-e2e.ts → seedFlowStudioArtifactsFixture. The spec opens it
// DIRECTLY (page.goto /flows/<slug>/<capId>, like flows-authoring.spec.ts) —
// it does NOT fork the shared installed package. (Forking aif-flow-viewer from
// here raced flow-package-viewer.spec.ts under fullyParallel: both defaulted to
// the same `aif-flow-viewer-fork` slug, both probed it free, one lost the
// (project_id,kind,slug) unique → CONFLICT 409. The dedicated draft removes the
// shared-slug contention entirely.) The draft's body carries skills/demo/SKILL.md,
// schemas/review.json, scripts/run.sh and a graph flow.yaml with two
// presentation-positioned nodes (implement → review); its revision `manifest`
// declares `compat.engine_min`, so the editor's Graph tab is available
// (journeys 3 + 4 need the canvas).
//
// Entry is the single page.goto (the editor); every step after is CLICK/drag.
// Journeys are sequenced so an earlier mutation never invalidates a later
// assertion: 1 (artifact-edit, persists + reloads) → 2 (schema builder, read
// only on the reloaded editor) → typed-edge on the pristine canvas → live
// yaml→graph LAST (it reseeds/remounts the canvas, so it runs after the edge
// journey it would otherwise disturb).
import { readFileSync } from "node:fs";

import { test, expect, type Page } from "@playwright/test";

import { browserStatePath } from "./_seed/state";
import { chooseSelectOption, expectSelectedOption } from "./_seed/select-field";

type FlowStudioArtifactsFixture = {
  projectSlug: string;
  capId: string;
  implementNode: string;
  reviewNode: string;
};

function loadFixture(
  key: "flowStudioArtifacts" | "flowStudioWait" = "flowStudioArtifacts",
): FlowStudioArtifactsFixture {
  const all = JSON.parse(
    readFileSync(browserStatePath("auth/fixtures.json"), "utf8"),
  ) as {
    byKey: Record<typeof key, FlowStudioArtifactsFixture>;
  };

  return all.byKey[key];
}

test("E2E-UIB-20 W10 edits a bounded condition on a new wait node", async ({
  page,
}) => {
  const fixture = loadFixture("flowStudioWait");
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
  const canvas = page
    .getByRole("main")
    .getByTestId("flow-graph-editor");
  const sourceSelector = `.react-flow__node[data-id="${source}"] .react-flow__handle-right`;
  const targetSelector = `.react-flow__node[data-id="${target}"] .react-flow__handle-left`;
  const sourceHandle = canvas.locator(sourceSelector);
  const targetHandle = canvas.locator(targetSelector);

  await canvas.scrollIntoViewIfNeeded();
  await expect(sourceHandle).toBeVisible();
  await expect(targetHandle).toBeVisible();
  await sourceHandle.scrollIntoViewIfNeeded();

  const measured: { centers?: { x: number; y: number }[] } = {};

  await expect.poll(async () => {
    measured.centers = await canvas.evaluate((element, selectors) => {
      return selectors.flatMap((selector) => {
        const rect = element.querySelector(selector)?.getBoundingClientRect();

        if (!rect || !rect.width || !rect.height) return [];
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;

        return x > 0 && x < window.innerWidth && y > 0 && y < window.innerHeight
          ? [{ x, y }]
          : [];
      });
    }, [sourceSelector, targetSelector]);

    return measured.centers.length;
  }).toBe(2);
  const [from, to] = measured.centers ?? [];

  if (!from || !to) throw new Error("Flow connection handles were not measured");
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
}) => {
  const fx = loadFixture();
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
