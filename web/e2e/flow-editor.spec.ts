// Phase B (T1.7) e2e for the redesigned Flow editor: the 3-pane shell (top bar
// chips + dominant canvas + properties panel), the node-type visual scheme on the
// shared node body, the YAML drawer, and the hideable rail. Each writer owns its draft.
import { expect } from "@playwright/test";

import { test } from "./_seed/editor-draft";

test("flow editor Phase B: top-bar chips, node-type icons, properties, YAML drawer, rail collapse", async ({
  page,
  graphDraft: fx,
}) => {
  await page.goto(`/flows/${fx.projectSlug}/${fx.capId}`);
  const editor = page.getByRole("main");

  // ── Shell + compact top bar ────────────────────────────────────────────────
  await expect(editor.getByTestId("flow-editor-tabs")).toBeVisible();
  await expect(editor.getByTestId("flow-editor-topbar")).toBeVisible();
  await expect(editor.getByTestId("topbar-lifecycle")).toBeVisible();
  await expect(editor.getByTestId("topbar-validation")).toBeVisible();
  await expect(editor.getByTestId("topbar-readiness")).toBeVisible();
  // The seam Save action is wired into the top bar for the manager.
  await expect(editor.getByTestId("topbar-save")).toBeVisible();

  // ── Dominant canvas with the new node-type icon chips (shared FlowNodeBody) ──
  await expect(editor.getByTestId("flow-graph-editor")).toBeVisible({
    timeout: 15_000,
  });
  await expect(editor.getByTestId("node-type-icon").first()).toBeVisible({
    timeout: 15_000,
  });

  // ── Select a node → the right properties panel populates ───────────────────
  await editor.getByTestId("flow-node").first().click();
  await expect(editor.getByTestId("node-side-form")).toBeVisible();

  // ── YAML drawer toggles open over the always-on canvas, then closes ────────
  await editor.getByTestId("flow-tab-yaml").click();
  await expect(editor.getByTestId("flow-yaml-editor")).toBeVisible();
  await editor.getByTestId("flow-tab-graph").click();
  await expect(editor.getByTestId("flow-yaml-editor")).toHaveCount(0);
  await expect(editor.getByTestId("flow-graph-editor")).toBeVisible();

  // ── Hideable rail: collapsing removes the rail content (frees canvas width) ─
  const rail = page.getByRole("complementary", {
    name: "Sections and active workspaces",
  });
  const railToggle = rail.getByTestId("rail-collapse-toggle");

  await expect(railToggle).toBeVisible();
  await expect(rail.getByTestId("rail-content")).toBeVisible();
  await railToggle.click();
  await expect(rail.getByTestId("rail-content")).toHaveCount(0);
  // Re-expanding restores it.
  await railToggle.click();
  await expect(rail.getByTestId("rail-content")).toBeVisible();
});
