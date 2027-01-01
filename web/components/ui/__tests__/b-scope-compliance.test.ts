import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const MIGRATED_B_SCOPE_FILES: ReadonlySet<string> = new Set([
  "app/(app)/account/page.tsx",
  "app/(app)/account/password/page.tsx",
  "app/(app)/agents/page.tsx",
  "app/(app)/knowledge/memory/page.tsx",
  "app/(app)/knowledge/page.tsx",
  "app/(app)/knowledge/proposals/page.tsx",
  "app/(app)/knowledge/reviews/page.tsx",
  "app/(app)/mcps/page.tsx",
  "app/(app)/projects/[slug]/agents/[agentId]/conversations/[conversationId]/error.tsx",
  "app/(app)/projects/[slug]/agents/[agentId]/conversations/[conversationId]/loading.tsx",
  "app/(app)/projects/[slug]/agents/[agentId]/conversations/[conversationId]/page.tsx",
  "app/(app)/projects/[slug]/agents/[agentId]/error.tsx",
  "app/(app)/projects/[slug]/agents/[agentId]/loading.tsx",
  "app/(app)/projects/[slug]/agents/[agentId]/page.tsx",
  "app/(app)/projects/page.tsx",
  "app/(app)/settings/company-grants/new/page.tsx",
  "app/(app)/settings/company-grants/page.tsx",
  "app/(app)/settings/evaluations/page.tsx",
  "app/(app)/settings/page.tsx",
  "app/(app)/settings/specialists/page.tsx",
  "app/(app)/specialist-assignments/page.tsx",
  "app/(app)/studio/local/page.tsx",
  "app/(app)/studio/packages/[ref]/page.tsx",
  "app/(app)/studio/packages/page.tsx",
  "app/(app)/studio/page.tsx",
  "app/(app)/studio/sources/page.tsx",
  "app/(app)/work/page.tsx",
  "components/account/notifications-panel.tsx",
  "components/account/password-form.tsx",
  "components/account/personal-tokens-panel.tsx",
  "components/account/profile-form.tsx",
  "components/activity/activity-feed.tsx",
  "components/admin/admin-run-schedule-modal.tsx",
  "components/admin/scheduler-brain-index-queue.tsx",
  "components/admin/scheduler-clock-card.tsx",
  "components/admin/scheduler-job-edit-modal.tsx",
  "components/admin/scheduler-singleton-edit-button.tsx",
  "components/admin/scheduler-unified-rows.tsx",
  "components/admin/scheduler-unified-table.tsx",
  "components/admin/user-create-modal.tsx",
  "components/admin/user-edit-modal.tsx",
  "components/admin/users-table.tsx",
  "components/agents/agent-conversation-change-editor.tsx",
  "components/agents/agent-conversation-change-review.tsx",
  "components/agents/agent-conversation-changes.tsx",
  "components/agents/agent-conversation-turn.tsx",
  "components/agents/agent-conversation.tsx",
  "components/agents/agent-conversations.tsx",
  "components/agents/agent-history.tsx",
  "components/agents/agent-incident-card.tsx",
  "components/agents/agent-memory-control.tsx",
  "components/agents/agent-memory-navigation.tsx",
  "components/agents/agent-memory-promotion.tsx",
  "components/agents/agent-memory-redact.tsx",
  "components/agents/agent-retry-batch-control.tsx",
  "components/agents/agent-retry-control.tsx",
  "components/agents/agent-retry-history-selection.tsx",
  "components/agents/agent-work-attempt-row.tsx",
  "components/agents/agent-work-detail.tsx",
  "components/agents/agent-work-filters.tsx",
  "components/agents/agent-work.tsx",
  "components/agents/conversation-answer.tsx",
  "components/agents/conversation-composer.tsx",
  "components/agents/conversation-entry.tsx",
  "components/agents/conversation-evidence-label.tsx",
  "components/agents/conversation-scope-label.tsx",
  "components/agents/human-assessment-form.tsx",
  "components/agents/legacy-memory-reader.tsx",
  "components/agents/project-agent-definition-editor.tsx",
  "components/agents/task-agent-launch-control.tsx",
  "components/agents/task-agent-launch-host-picker.tsx",
  "components/agents/task-agent-launch-preview-panel.tsx",
  "components/agents/task-helper-tracking-control.tsx",
  "components/agents/task-qualification-control.tsx",
  "components/agents/work-comparison.tsx",
  "components/auth/auth-card.tsx",
  "components/auth/change-password-form.tsx",
  "components/automations/automations-panel.tsx",
  "components/board/assignment-actions.tsx",
  "components/board/board-tools.tsx",
  "components/board/evidence-graph.tsx",
  "components/board/hitl-decision-controls.tsx",
  "components/board/hitl/assigned-question-controls.tsx",
  "components/board/hitl/budget-breach-card.tsx",
  "components/board/hitl/consensus-hitl-card.tsx",
  "components/board/hitl/form-field-control.tsx",
  "components/board/hitl/hitl-confirmation-dialogs.tsx",
  "components/board/hitl/hitl-stored-answer-card.tsx",
  "components/board/hitl/hook-trip-card.tsx",
  "components/board/hitl/legacy-run-hitl-response.tsx",
  "components/board/hitl/review-gate-controls.tsx",
  "components/board/launch-ownership-status.tsx",
  "components/board/launch-popover.tsx",
  "components/board/launch/launch-budget-fields.tsx",
  "components/board/launch/launch-packages-section.tsx",
  "components/board/launch/launch-policy-section.tsx",
  "components/board/launch/launch-popover-content.tsx",
  "components/board/launch/launch-runner-section.tsx",
  "components/board/launch/launch-status-and-footer.tsx",
  "components/board/new-task-modal.tsx",
  "components/board/panels/agents-attach-capability-controls.tsx",
  "components/board/panels/agents-attach-config-section.tsx",
  "components/board/panels/agents-attach-edit-modal.tsx",
  "components/board/panels/agents-attach-panel.tsx",
  "components/board/panels/agents-attach-permissions-section.tsx",
  "components/board/panels/agents-attach-schedules-section.tsx",
  "components/board/panels/agents-attach-selected-skills-section.tsx",
  "components/board/panels/agents-attach-task-participation-section.tsx",
  "components/board/panels/agents-attach-tool-authority-section.tsx",
  "components/board/panels/attachment-delivery-controls.tsx",
  "components/board/panels/auto-promotion-lane-modal.tsx",
  "components/board/panels/auto-promotion-settings-control.tsx",
  "components/board/panels/autonomous-completion-settings.tsx",
  "components/board/panels/delivery-policy-settings-control.tsx",
  "components/board/panels/dependency-declarations.tsx",
  "components/board/panels/flow-runner-reconfiguration-control.tsx",
  "components/board/panels/integrations-panel.tsx",
  "components/board/panels/mcp-bind-dialogs.tsx",
  "components/board/panels/mcp-modal.tsx",
  "components/board/panels/mcp-panel.tsx",
  "components/board/panels/project-brain-settings-control.tsx",
  "components/board/panels/project-git-settings-control.tsx",
  "components/board/panels/project-packages-section.tsx",
  "components/board/panels/project-runner-settings-control.tsx",
  "components/board/panels/queue-settings-control.tsx",
  "components/board/panels/repo-fetch-button.tsx",
  "components/board/panels/task-qualification-settings-control.tsx",
  "components/board/run-hitl-response.tsx",
  "components/board/run-takeover-actions.tsx",
  "components/board/task-card-edit-execution-section.tsx",
  "components/board/task-card-edit-policy-fields.tsx",
  "components/board/task-card-editing.tsx",
  "components/board/task-execution-target-field.tsx",
  "components/board/task-inline-editable-field.tsx",
  "components/board/task-launch-hold-control.tsx",
  "components/board/task-launch-intent-status.tsx",
  "components/board/task-queue-controls.tsx",
  "components/board/task-user-clarifications.tsx",
  "components/board/token-actions.tsx",
  "components/brain/brain-memory-search.tsx",
  "components/brain/company-grant-form.tsx",
  "components/brain/company-grant-revoke.tsx",
  "components/brain/knowledge-decision-controls.tsx",
  "components/brain/knowledge-proposal-form.tsx",
  "components/brain/knowledge-view.tsx",
  "components/brain/project-brain-actions.tsx",
  "components/brain/project-brain-panel.tsx",
  "components/chrome/collapsed-rail-flyout.tsx",
  "components/chrome/home-switch.tsx",
  "components/chrome/lang-switch.tsx",
  "components/chrome/left-rail.tsx",
  "components/chrome/rail-collapse.tsx",
  "components/chrome/runner-readiness-popover.tsx",
  "components/chrome/runners-readiness-rail.tsx",
  "components/chrome/scratch-launch-popover.tsx",
  "components/chrome/status-bar.tsx",
  "components/chrome/theme-switch.tsx",
  "components/chrome/user-menu-popover.tsx",
  "components/chrome/user-menu.tsx",
  "components/evaluations/controlled-launch.tsx",
  "components/evaluations/standardization-panel.tsx",
  "components/evaluations/study-lab.tsx",
  "components/evaluations/study-list.tsx",
  "components/flows/artifact-editors/form-schema-builder.tsx",
  "components/flows/artifact-editors/frontmatter-artifact-editor.tsx",
  "components/flows/artifact-editors/mcp-template-editor.tsx",
  "components/flows/authored-cap-lock-shell.tsx",
  "components/flows/edge-connect-modal.tsx",
  "components/flows/editor-validation-summary.tsx",
  "components/flows/flow-editor-tabs.tsx",
  "components/flows/flow-graph-editor.tsx",
  "components/flows/node-form/flow-metadata-form.tsx",
  "components/flows/node-form/gate-form.tsx",
  "components/flows/node-form/node-actor-settings-section.tsx",
  "components/flows/node-form/node-consensus-section.tsx",
  "components/flows/node-form/node-decide-section.tsx",
  "components/flows/node-form/node-hooks-rework-section.tsx",
  "components/flows/node-form/node-io-transitions-section.tsx",
  "components/flows/node-form/node-presentation-section.tsx",
  "components/flows/node-form/node-side-form.tsx",
  "components/flows/node-form/node-target-field.tsx",
  "components/flows/node-form/reference-combobox.tsx",
  "components/flows/node-form/schema-ref-field.tsx",
  "components/flows/node-form/string-list-field.tsx",
  "components/flows/node-form/wait-fields.tsx",
  "components/flows/package-files-editor.tsx",
  "components/flows/package-fork-button.tsx",
  "components/inbox/decision-card.tsx",
  "components/inbox/hitl-card.tsx",
  "components/inbox/hitl-panel.tsx",
  "components/inbox/proposal-reviews.tsx",
  "components/librarian/librarian-memory-dialog.tsx",
  "components/librarian/librarian-panel.tsx",
  "components/librarian/panel/panel-shell.tsx",
  "components/librarian/panel/personal-librarian-dialogs.tsx",
  "components/librarian/panel/personal-librarian-panel.tsx",
  "components/librarian/panel/space-discussion-panel.tsx",
  "components/librarian/panel/space-new-panel.tsx",
  "components/librarian/librarian-question.tsx",
  "components/librarian/librarian-trigger.tsx",
  "components/librarian/librarian-work.tsx",
  "components/portfolio/decisions-summary.tsx",
  "components/portfolio/empty-state.tsx",
  "components/portfolio/inbox-panel.tsx",
  "components/portfolio/new-project-tile.tsx",
  "components/portfolio/project-card.tsx",
  "components/product-workspace/workspace-switch.tsx",
  "components/project/project-members-panel.tsx",
  "components/projects/config-persist-control.tsx",
  "components/projects/config-persist-dialog.tsx",
  "components/projects/new-project-form.tsx",
  "components/runs/auto-promotion-panel.tsx",
  "components/runs/context-usage-meter.tsx",
  "components/runs/delivery-policy-cancel-button.tsx",
  "components/runs/gate-chat-panel.tsx",
  "components/runs/node-interrupt-controls.tsx",
  "components/runs/node-interrupt-trigger.tsx",
  "components/runs/operational-run-result.tsx",
  "components/runs/report-autonomous-reversal.tsx",
  "components/runs/review-panel.tsx",
  "components/runs/run-continuation-actions.tsx",
  "components/runs/run-header-promotion-action.tsx",
  "components/runs/run-header.tsx",
  "components/runs/run-peek-content.tsx",
  "components/runs/run-peek-navigation.tsx",
  "components/runs/run-peek-panel.tsx",
  "components/runs/run-recover-actions.tsx",
  "components/runs/run-timing-detail.tsx",
  "components/runs/run-transcript-history.tsx",
  "components/runs/run-wait-card.tsx",
  "components/automations/automation-rows.tsx",
  "components/schedules/automation-modal/automation-modal-fields.tsx",
  "components/schedules/automation-modal/one-time-schedule-section.tsx",
  "components/schedules/automation-modal/recurring-schedule-fields.tsx",
  "components/schedules/automation-schedule-modal.tsx",
  "components/schedules/cron-schedule-builder.tsx",
  "components/schedules/event-trigger-picker.tsx",
  "components/schedules/one-time-schedule-fields.tsx",
  "components/schedules/schedule-edit-modal.tsx",
  "components/schedules/timezone-combobox.tsx",
  "components/scratch/conversation/scratch-conversation-body.tsx",
  "components/scratch/conversation/scratch-message-attachments.tsx",
  "components/scratch/conversation/scratch-status-banners.tsx",
  "components/scratch/scratch-composer.tsx",
  "components/scratch/scratch-conversation.tsx",
  "components/scratch/scratch-inspector-actions.tsx",
  "components/scratch/launcher/scratch-launcher-icons.tsx",
  "components/scratch/launcher/scratch-prompt-composer-section.tsx",
  "components/scratch/launcher/scratch-runner-capabilities-section.tsx",
  "components/scratch/launcher/scratch-workspace-section.tsx",
  "components/scratch/scratch-launcher.tsx",
  "components/scratch/scratch-permission-panel.tsx",
  "components/settings/acp-runner-modal.tsx",
  "components/settings/acp-runners-panel.tsx",
  "components/settings/agents-panel.tsx",
  "components/settings/brain-settings-panel.tsx",
  "components/settings/evaluations/evaluations-settings.tsx",
  "components/settings/evaluations/judge-panel-modal.tsx",
  "components/settings/evaluations/profile-modal.tsx",
  "components/settings/librarian-settings-card.tsx",
  "components/settings/mcp-server-modal.tsx",
  "components/settings/mcp-servers-panel.tsx",
  "components/settings/model-autocomplete.tsx",
  "components/settings/package-source-modal.tsx",
  "components/settings/package-sources-panel.tsx",
  "components/settings/platform-completion-settings.tsx",
  "components/settings/workspace-integrity-settings-card.tsx",
  "components/social/comment-composer.tsx",
  "components/social/follow-button.tsx",
  "components/social/relations-editor.tsx",
  "components/social/task-agent-actions.tsx",
  "components/social/task-complete-action.tsx",
  "components/tasks/task-discussion-choices.tsx",
  "components/tasks/task-return-action.tsx",
  "components/tasks/task-return-dialog-body.tsx",
  "components/specialist-assignments/assignment-acceptance-form.tsx",
  "components/specialist-assignments/assignment-delivery.tsx",
  "components/specialist-assignments/assignment-form.tsx",
  "components/specialist-assignments/assignment-knowledge.tsx",
  "components/specialist-assignments/assignment-lifecycle.tsx",
  "components/specialist-assignments/assignment-live-refresh.tsx",
  "components/specialist-assignments/assignment-status-pill.tsx",
  "components/specialist-assignments/assignment-work.tsx",
  "components/specialist-assignments/binding-review-form.tsx",
  "components/specialist-assignments/operation-controls.tsx",
  "components/specialist-assignments/stand-inspection-schedule-form.tsx",
  "components/spaces/create-space-modal.tsx",
  "components/spaces/discussion-bind-modal.tsx",
  "components/spaces/discussion-view.tsx",
  "components/spaces/engineering-release-actions.tsx",
  "components/spaces/engineering-release-matrix.tsx",
  "components/spaces/engineering-release-setup.tsx",
  "components/spaces/engineering-space-view.tsx",
  "components/spaces/space-attention-list.tsx",
  "components/spaces/space-manage-panel.tsx",
  "components/spaces/space-origin-bar.tsx",
  "components/spaces/space-overview.tsx",
  "components/spaces/space-proposal-card.tsx",
  "components/spaces/space-review.tsx",
  "components/studio/attach-to-project-button.tsx",
  "components/studio/catalog-import-panel.tsx",
  "components/studio/change-review-dialog.tsx",
  "components/studio/create-flow-dialog.tsx",
  "components/studio/cut-version-dialog.tsx",
  "components/studio/element-fork-button.tsx",
  "components/studio/fork-to-edit-button.tsx",
  "components/studio/import-dialog.tsx",
  "components/studio/local-editor/local-editor-ai-drawer.tsx",
  "components/studio/local-editor/local-editor-dialogs.tsx",
  "components/studio/local-editor/local-editor-header-and-banners.tsx",
  "components/studio/local-editor/local-editor-workspace.tsx",
  "components/studio/local-package-diff-drawer.tsx",
  "components/studio/local-package-editor.tsx",
  "components/studio/local-packages-list.tsx",
  "components/studio/package-composition.tsx",
  "components/studio/package-detail.tsx",
  "components/studio/package-file-navigator.tsx",
  "components/studio/package-manifest-form.tsx",
  "components/studio/packages-list.tsx",
  "components/studio/publish-dialog.tsx",
  "components/studio/studio-ai-tab.tsx",
  "components/studio/upstream-divergence-drawer.tsx",
  "components/studio/upstream-sync-controls.tsx",
  "components/webhooks/deliveries-drawer.tsx",
  "components/webhooks/subscription-modal.tsx",
  "components/webhooks/subscriptions-table.tsx",
  "components/webhooks/webhooks-panel-inner.tsx",
  "components/work/work-table.tsx",
]);

const PRIMITIVE_IMPLEMENTATIONS: ReadonlySet<string> = new Set([
  "components/ui/button.tsx",
  "components/ui/checkbox-field.tsx",
  "components/ui/combobox-field.tsx",
  "components/ui/modal.tsx",
  "components/ui/select-field.tsx",
  "components/ui/search-combobox.tsx",
  "components/ui/text-field.tsx",
]);

type Rule =
  "bare-heroui" | "native-control" | "filled-contrast" | "legacy-overlay";

interface Violation {
  readonly file: string;
  readonly line: number;
  readonly rule: Rule;
  readonly snippet: string;
}

const BARE_HEROUI = new Set([
  "Button",
  "Select",
  "Input",
  "TextArea",
  "Checkbox",
  "Switch",
  "Modal",
  "Chip",
]);
const NATIVE_CHOICE_TYPES: ReadonlySet<string> = new Set(["checkbox", "radio"]);
const NATIVE_CONTROLS = new Set(["button", "select", "textarea"]);
const LEGACY_OVERLAYS = new Set(["useModalFocusTrap", "AutoCloseDetails"]);
const CALL_SITE_EXEMPTIONS: ReadonlySet<string> = new Set([
  // Preserve Studio tree and breadcrumb interactions, including drag/drop.
  "components/studio/package-file-navigator.tsx:455:native-control:<button",
  "components/studio/package-file-navigator.tsx:481:native-control:<button",
  "components/studio/package-file-navigator.tsx:527:native-control:<button",
  "components/studio/package-file-navigator.tsx:647:native-control:<button",
  "components/studio/package-file-navigator.tsx:668:native-control:<button",
  "components/flows/package-files-editor.tsx:307:native-control:<button",
  // Native radio choices keep browser keyboard behavior in the MCP match list.
  "components/board/panels/mcp-bind-dialogs.tsx:168:native-control:<input",
  // Librarian preserves the native draft caret. Rework keeps native radio navigation.
  "components/librarian/panel/personal-librarian-panel.tsx:504:native-control:<textarea",
  "components/librarian/panel/space-discussion-panel.tsx:348:native-control:<textarea",
  "components/librarian/panel/space-new-panel.tsx:263:native-control:<textarea",
  "components/runs/run-continuation-actions.tsx:645:native-control:<input",
  "components/runs/run-continuation-actions.tsx:676:native-control:<input",
  "components/runs/run-continuation-actions.tsx:718:native-control:<input",
  "components/runs/run-continuation-actions.tsx:739:native-control:<input",
  // The mention composer owns caret selection and combobox keyboard events.
  "components/social/comment-composer.tsx:190:native-control:<textarea",
  // The responsive Peek keeps its backdrop outside the focusable controls.
  "components/runs/run-peek-panel.tsx:219:native-control:<button",
  // Run recovery choices retain the native radio group.
  "components/runs/run-recover-actions.tsx:320:native-control:<input",
  "components/runs/run-recover-actions.tsx:330:native-control:<input",
  // The verdict winner is a labelled native radio group.
  "components/evaluations/study-lab.tsx:598:native-control:<input",
  // The card header keeps the native keyboard disclosure; it holds no actions.
  "components/inbox/hitl-card.tsx:196:native-control:<button",
  // DST disambiguation choices retain native radio-group keyboard navigation.
  "components/schedules/one-time-schedule-fields.tsx:393:native-control:<input",
  "components/schedules/one-time-schedule-fields.tsx:409:native-control:<input",
]);

function isNativeChoice(
  node: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
): boolean {
  return node.attributes.properties.some((attribute) => {
    if (!ts.isJsxAttribute(attribute) || attribute.name.getText() !== "type") {
      return false;
    }

    const value = attribute.initializer;

    return (
      value !== undefined &&
      (ts.isStringLiteral(value)
        ? NATIVE_CHOICE_TYPES.has(value.text)
        : ts.isJsxExpression(value) &&
          value.expression !== undefined &&
          ts.isStringLiteralLike(value.expression) &&
          NATIVE_CHOICE_TYPES.has(value.expression.text))
    );
  });
}

function filledWithWhite(value: string): boolean {
  const tokens = value.split(/\s+/u).map((token) => token.split(":").at(-1));

  return (
    tokens.some((token) => /^text-white(?:\/|$)/u.test(token ?? "")) &&
    tokens.some((token) => /^bg-(?:amber|danger)(?:\/|$)/u.test(token ?? ""))
  );
}

function scanUiComplianceViolations(
  source: string,
  relPath: string,
  rules: ReadonlySet<Rule>,
): Violation[] {
  const file = ts.createSourceFile(
    relPath,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const lines = source.split(/\r?\n/u);
  const violations: Violation[] = [];

  function report(node: ts.Node, rule: Rule): void {
    const line =
      file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    const snippet = lines[line - 1].trim();

    if (rules.has(rule))
      violations.push({ file: relPath, line, rule, snippet });
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      const imports = node.importClause?.namedBindings;

      if (
        !node.importClause?.isTypeOnly &&
        imports !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === "@heroui/react"
      ) {
        if (ts.isNamespaceImport(imports)) {
          report(imports, "bare-heroui");
        }
        for (const imported of ts.isNamedImports(imports)
          ? imports.elements
          : []) {
          if (
            !imported.isTypeOnly &&
            BARE_HEROUI.has((imported.propertyName ?? imported.name).text)
          ) {
            report(imported, "bare-heroui");
          }
        }
      }
    }

    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(file);

      if (
        NATIVE_CONTROLS.has(tag) ||
        (tag === "input" && isNativeChoice(node))
      ) {
        report(node, "native-control");
      }
    }

    if (ts.isStringLiteralLike(node) && filledWithWhite(node.text)) {
      report(node, "filled-contrast");
    }

    if (
      ts.isIdentifier(node) &&
      LEGACY_OVERLAYS.has(node.text) &&
      !ts.isJsxClosingElement(node.parent)
    ) {
      report(node, "legacy-overlay");
    }

    ts.forEachChild(node, visit);
  }

  visit(file);

  return violations;
}

const rules: readonly Rule[] = [
  "bare-heroui",
  "filled-contrast",
  "legacy-overlay",
  "native-control",
];

describe("B-scope source compliance", () => {
  it.each([
    ['import { Button } from "@heroui/react";', "bare-heroui"],
    ['import * as UI from "@heroui/react";', "bare-heroui"],
    ['import { Select as Menu } from "@heroui/react";', "bare-heroui"],
    ...["Input", "TextArea", "Checkbox", "Switch", "Modal", "Chip"].map(
      (name): [string, Rule] => [
        "import { " + name + ' } from "@heroui/react";',
        "bare-heroui",
      ],
    ),
    ["<button />", "native-control"],
    ["<select><option /></select>", "native-control"],
    ["<textarea />", "native-control"],
    ['<input id="enabled" type={"checkbox"} />', "native-control"],
    ['<input type="radio" />', "native-control"],
    ['<Button className="bg-amber text-white" />', "filled-contrast"],
    ['const style = "text-white hover:bg-danger/90";', "filled-contrast"],
    ['import { useModalFocusTrap as trap } from "./focus";', "legacy-overlay"],
    ["<AutoCloseDetails />", "legacy-overlay"],
  ] as const)("rejects %s", (source, rule) => {
    expect(
      scanUiComplianceViolations("\n" + source, "mutation.tsx", new Set(rules)),
    ).toEqual([
      expect.objectContaining({ file: "mutation.tsx", line: 2, rule }),
    ]);
  });

  it("allows wrappers, native submission and file data, and contrast-safe classes", () => {
    const source = `
      import { Button } from "@/components/ui/button";
      import { Spinner } from "@heroui/react";
      const controls = <><input type="hidden" /><input type="file" />
        <Button className="bg-amber text-on-amber" />
        <span className="text-white bg-ink" /><span className="bg-danger-soft" />
      </>;
    `;

    expect(
      scanUiComplianceViolations(source, "clean.tsx", new Set(rules)),
    ).toEqual([]);
  });

  it("UT-UIB-01 UT-UIB-22 checks all application UI and requires every narrow exemption to match", () => {
    const files = new Set([
      ...globSync("{app,components}/**/*.{ts,tsx}", {
        exclude: ["**/__tests__/**", "**/*.test.*"],
      }),
      ...MIGRATED_B_SCOPE_FILES,
    ]);
    const findings = [...files].flatMap((file) => {
      const activeRules = new Set<Rule>(["filled-contrast", "legacy-overlay"]);

      if (!PRIMITIVE_IMPLEMENTATIONS.has(file)) activeRules.add("bare-heroui");
      // Legacy native filter forms use their own migration plan.
      if (MIGRATED_B_SCOPE_FILES.has(file)) activeRules.add("native-control");

      return scanUiComplianceViolations(
        readFileSync(resolve(file), "utf8"),
        file,
        activeRules,
      ).map(({ line, rule, snippet }) => `${file}:${line}:${rule}:${snippet}`);
    });
    const allFindings = new Set(findings);
    const stale = [...CALL_SITE_EXEMPTIONS].filter(
      (key) => !allFindings.has(key),
    );
    const unexpected = findings.filter((key) => !CALL_SITE_EXEMPTIONS.has(key));

    expect(stale, "Stale explicit exceptions").toEqual([]);
    expect(unexpected.sort(), "Unapproved controls and styles").toEqual([]);
  });
});
