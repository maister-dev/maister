// These are collecting projects and files, including specialist browser
// projects that reuse a spec. Only Playwright decides which cases run.
// Declare transitive dependencies, including SQL and Git state, before provisioning.
const profiles = {
  "authed/active-workspaces.spec.ts": { seed: "base", reads: [] },
  "authed/activity-feed.spec.ts": { seed: "selected", reads: ["activityFeed"] },
  "authed/admin-execution-host.spec.ts": {
    seed: "selected",
    reads: ["m11a", "scratch"],
  },
  "authed/admin-scheduler.spec.ts": { seed: "base", reads: [] },
  "authed/admin-users.spec.ts": { seed: "base", reads: [] },
  "authed/adr160-rework-claim.spec.ts": { seed: "selected", reads: ["adr160"] },
  "authed/adr161-node-interrupt.spec.ts": {
    seed: "selected",
    reads: ["adr161"],
  },
  "authed/agent-mentions.spec.ts": { seed: "selected", reads: ["mentions"] },
  "authed/auto-promotion.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/budget-breach-fork.spec.ts": {
    seed: "selected",
    reads: ["budgetFork"],
  },
  "authed/capability-enforcement.spec.ts": {
    seed: "selected",
    reads: ["capabilityEnforcement"],
  },
  "authed/child-run-peek.spec.ts": { seed: "selected", reads: ["m11a", "m22"] },
  "authed/clipboard-image-paste.spec.ts": {
    seed: "selected",
    reads: ["scratch"],
  },
  "authed/company-brain.spec.ts": {
    seed: "selected",
    reads: ["m11a", "platformAgents"],
  },
  "authed/consensus-resolution.spec.ts": { seed: "base", reads: [] },
  // Desk projects the admin's actual cross-project decisions and stage panels.
  "authed/desk.spec.ts": {
    seed: "selected",
    reads: ["desk", "workTable", "m11a", "m19", "m27"],
  },
  "authed/evaluation-lab.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/execution-host-contract.spec.ts": {
    seed: "selected",
    reads: ["executionHost", "board"],
  },
  "authed-isolation-inspector/protected-run-inspector.spec.ts": {
    seed: "base",
    reads: [],
  },
  "authed/flow-editor.spec.ts": { seed: "base", reads: [] },
  "authed/flow-package-viewer.spec.ts": {
    seed: "selected",
    reads: ["flowViewer"],
  },
  "authed/flow-studio-artifacts.spec.ts": { seed: "base", reads: [] },
  "authed/flow-target-delegation.spec.ts": {
    seed: "selected",
    reads: ["orchestratorFlow"],
  },
  "authed/flow-waits.spec.ts": { seed: "base", reads: [] },
  "authed/flows-authoring.spec.ts": { seed: "base", reads: [] },
  "authed/forked-package-loop.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/gate-chat.spec.ts": { seed: "selected", reads: ["gateChat"] },
  "authed/i18n-client-messages.spec.ts": {
    seed: "selected",
    reads: ["m11a", "m23", "spaces"],
  },
  "authed/inbox.spec.ts": {
    seed: "selected",
    reads: ["humanAsk", "reviewDiffScopes"],
  },
  "authed/librarian-panel.spec.ts": { seed: "base", reads: [] },
  "authed/m11a-review-rework.spec.ts": { seed: "selected", reads: ["rework"] },
  "authed/m11b-takeover.spec.ts": { seed: "selected", reads: ["m11b"] },
  "authed/m11c-settings-enforcement.spec.ts": {
    seed: "selected",
    reads: ["m11cVisible", "m11cRefuse"],
  },
  "authed/m12-evidence-graph.spec.ts": { seed: "selected", reads: ["m12"] },
  "authed/m13-assignments.spec.ts": { seed: "base", reads: [] },
  "authed/m15-readiness.spec.ts": { seed: "selected", reads: ["m15"] },
  "authed/m16-external-operations.spec.ts": {
    seed: "selected",
    reads: ["m16"],
  },
  "authed/m17-hitl-hybrid.spec.ts": { seed: "selected", reads: ["m17"] },
  "authed/m18-branch-promotion.spec.ts": { seed: "selected", reads: ["m18"] },
  "authed/m19-reconcile-gc.spec.ts": { seed: "selected", reads: ["m19"] },
  "authed/m22-workbench.spec.ts": { seed: "selected", reads: ["m22"] },
  "authed/m23-observatory.spec.ts": { seed: "selected", reads: ["m23"] },
  "authed/m27-flow-editor.spec.ts": { seed: "base", reads: [] },
  "authed/m27-platform-mcp.spec.ts": { seed: "base", reads: [] },
  "authed/m27-workbench-lifecycle.spec.ts": {
    seed: "selected",
    reads: ["m27"],
  },
  "authed/m38-decide-routing.spec.ts": { seed: "selected", reads: ["m38"] },
  "authed/m40-guardrail-hooks.spec.ts": { seed: "selected", reads: ["m40"] },
  "authed/m43-cutover-history.spec.ts": {
    seed: "selected",
    reads: ["m22", "m43Cutover"],
  },
  "authed/mcp-hub.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/mcps.spec.ts": { seed: "base", reads: [] },
  "authed/memory-knowledge-foundation.spec.ts": {
    seed: "selected",
    reads: ["m22", "platformAgents"],
  },
  "authed/model-suggestions.spec.ts": { seed: "base", reads: [] },
  "authed/multi-run-cost-policy.spec.ts": {
    seed: "selected",
    reads: ["board"],
  },
  "authed/observatory-cost-breakdown.spec.ts": {
    seed: "selected",
    reads: ["board"],
  },
  "authed/orchestrator-loop.spec.ts": {
    seed: "selected",
    reads: ["orchestrator"],
  },
  "authed/outbound-webhooks.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/output-repair-rework.spec.ts": { seed: "base", reads: [] },
  "authed/package-management.spec.ts": {
    seed: "selected",
    reads: ["board", "m22"],
  },
  "authed/plan-review-decisions.spec.ts": { seed: "base", reads: [] },
  "authed/platform-acp-runners.spec.ts": {
    seed: "selected",
    reads: ["board", "scratch"],
  },
  "authed/platform-agents-activity.spec.ts": { seed: "base", reads: [] },
  "authed/platform-agents-conversations.spec.ts": { seed: "base", reads: [] },
  "authed/platform-agents-conversations-changes.spec.ts": {
    seed: "base",
    reads: [],
  },
  "authed/platform-agents-binding.spec.ts": {
    seed: "selected",
    reads: ["platformAgents"],
  },
  "authed/platform-agents-launch.spec.ts": {
    seed: "selected",
    reads: ["platformAgents"],
  },
  "authed/platform-agents-memory.spec.ts": { seed: "base", reads: [] },
  "authed/platform-agents-operational.spec.ts": { seed: "base", reads: [] },
  "authed/platform-agents-page.spec.ts": { seed: "base", reads: [] },
  "authed/platform-agents-quarantine.spec.ts": {
    seed: "selected",
    reads: ["platformAgents"],
  },
  "authed/platform-agents-remote-operational.spec.ts": {
    seed: "base",
    reads: [],
  },
  "authed/platform-agents-team.spec.ts": { seed: "base", reads: [] },
  "authed/portfolio-board.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/pr-reopen.spec.ts": { seed: "selected", reads: ["prReopen"] },
  "authed/product-artifact-review.spec.ts": {
    seed: "selected",
    reads: ["productArtifactReview", "scratchDetail"],
  },
  "authed/product-workspace.spec.ts": {
    seed: "selected",
    reads: [
      "board",
      "desk",
      "productBoardDeferral",
      "productLaunch",
      "scratch",
      "spaces",
    ],
  },
  "authed/project-automations.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/project-members.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/project-onboarding.spec.ts": { seed: "base", reads: [] },
  "authed/project-registration.spec.ts": {
    seed: "selected",
    reads: ["registration"],
  },
  "authed/push-notifications.spec.ts": { seed: "base", reads: [] },
  "authed/r1-structured-ask.spec.ts": {
    seed: "selected",
    reads: ["users", "m22", "scratchDetail"],
  },
  "authed/recursive-harness.spec.ts": { seed: "selected", reads: ["rah"] },
  "authed/review-comments.spec.ts": {
    seed: "selected",
    reads: ["reviewComments"],
  },
  "authed/review-diff-scopes.spec.ts": {
    seed: "selected",
    reads: ["reviewDiffScopes"],
  },
  "authed/run-schedules.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/run-sync.spec.ts": { seed: "selected", reads: ["runSync"] },
  "authed/run-task-context.spec.ts": { seed: "selected", reads: ["m22"] },
  "authed/run-transcript-history.spec.ts": { seed: "selected", reads: ["m22"] },
  "authed/scratch-composer.spec.ts": { seed: "selected", reads: ["scratch"] },
  "authed/scratch-detail.spec.ts": {
    seed: "selected",
    reads: ["users", "scratch", "scratchDetail"],
  },
  "authed/scratch-launch.spec.ts": { seed: "selected", reads: ["scratch"] },
  "authed/social-board.spec.ts": { seed: "selected", reads: ["socialBoard"] },
  "authed/spaces-delivery.spec.ts": { seed: "spaces", reads: ["spaces"] },
  "authed/specialist-assignments.spec.ts": {
    seed: "selected",
    reads: ["board"],
  },
  "authed/studio-ai-assistant.spec.ts": { seed: "base", reads: [] },
  "authed/studio-diff.spec.ts": { seed: "base", reads: [] },
  "authed/studio-import.spec.ts": { seed: "base", reads: [] },
  "authed/studio-local-edit.spec.ts": {
    seed: "selected",
    reads: ["board", "scratch"],
  },
  "authed/studio-package-viewer.spec.ts": { seed: "base", reads: [] },
  "authed/studio.spec.ts": { seed: "base", reads: [] },
  "authed/task-clarification.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/task-detail-states.spec.ts": { seed: "selected", reads: ["board"] },
  "authed/task-edit-fields-scroll.spec.ts": {
    seed: "selected",
    reads: ["board"],
  },
  "authed/task-launch-assigned-pins.spec.ts": { seed: "base", reads: [] },
  "authed/task-launch-gating.spec.ts": { seed: "base", reads: [] },
  "authed/task-launch-routing-queue.spec.ts": { seed: "base", reads: [] },
  "authed/work-table.spec.ts": { seed: "selected", reads: ["workTable"] },
  "authed/workbench-git.spec.ts": { seed: "selected", reads: ["workbenchGit"] },
  "chromium/auth-lifecycle.spec.ts": { seed: "base", reads: [] },
  "chromium/auth.spec.ts": { seed: "base", reads: [] },
  "chromium/i18n-theme.spec.ts": { seed: "base", reads: [] },
  "chromium/oidc-sso.spec.ts": { seed: "base", reads: [] },
  "execution-ab/execution-ab-content.spec.ts": {
    seed: "selected",
    reads: ["scratch", "m11a"],
  },
  "execution-ab/execution-ab-agent-conversations.spec.ts": {
    seed: "base",
    reads: [],
  },
  "execution-ab/execution-ab-agent-reflection.spec.ts": {
    seed: "base",
    reads: [],
  },
  "execution-ab/execution-ab-workspace-integrity.spec.ts": {
    seed: "base",
    reads: [],
  },
  "flow-chromium/child-run-peek.spec.ts": { seed: "selected", reads: ["m22"] },
  "flow-chromium/m15-readiness.spec.ts": { seed: "selected", reads: ["m15"] },
  "flow-chromium/m22-workbench.spec.ts": { seed: "selected", reads: ["m22"] },
  "flow-chromium/output-repair-rework.spec.ts": { seed: "base", reads: [] },
  "flow-firefox/child-run-peek.spec.ts": { seed: "selected", reads: ["m22"] },
  "flow-firefox/m15-readiness.spec.ts": { seed: "selected", reads: ["m15"] },
  "flow-firefox/m22-workbench.spec.ts": { seed: "selected", reads: ["m22"] },
  "flow-firefox/output-repair-rework.spec.ts": { seed: "base", reads: [] },
  "knowledge-firefox/company-brain.spec.ts": {
    seed: "selected",
    reads: ["m11a", "platformAgents"],
  },
  "knowledge-firefox/inbox.spec.ts": {
    seed: "selected",
    reads: ["humanAsk", "reviewDiffScopes"],
  },
  "knowledge-firefox/memory-knowledge-foundation.spec.ts": {
    seed: "selected",
    reads: ["m22", "platformAgents"],
  },
  "knowledge-firefox/platform-agents-memory.spec.ts": {
    seed: "base",
    reads: [],
  },
  "knowledge-firefox/scratch-detail.spec.ts": {
    seed: "selected",
    reads: ["users", "scratch", "scratchDetail"],
  },
  "librarian/librarian-acceptance.spec.ts": {
    seed: "selected",
    reads: ["board", "m22"],
  },
  "librarian/librarian-live.spec.ts": {
    seed: "selected",
    reads: ["users", "board"],
  },
  "librarian/spaces-live.spec.ts": { seed: "base", reads: [] },
  "live-supervisor/live-company-brain-specialists.spec.ts": {
    seed: "native",
    reads: ["scratch"],
  },
  "live-supervisor/live-execution-host.spec.ts": {
    seed: "selected",
    reads: ["scratch"],
  },
  "live-supervisor/live-r3-media.spec.ts": {
    seed: "selected",
    reads: ["scratch"],
  },
  "live-supervisor/live-remote-operational.spec.ts": {
    seed: "base",
    reads: [],
  },
  "live-supervisor/live-stand-specialists.spec.ts": {
    seed: "native",
    reads: ["scratch"],
  },
  "product-firefox/product-artifact-review.spec.ts": {
    seed: "selected",
    reads: ["productArtifactReview", "scratchDetail"],
  },
  "product-firefox/product-workspace.spec.ts": {
    seed: "selected",
    reads: ["board", "desk", "productBoardDeferral", "scratch", "spaces"],
  },
  "product-firefox/run-transcript-history.spec.ts": {
    seed: "selected",
    reads: ["m22"],
  },
  "product-firefox/spaces-delivery.spec.ts": {
    seed: "spaces",
    reads: ["spaces"],
  },
  "studio-delivery/flow-node-question.spec.ts": { seed: "base", reads: [] },
  "studio-delivery/studio-catalog-delivery.spec.ts": {
    seed: "base",
    reads: [],
  },
} as const;

type Profile = (typeof profiles)[keyof typeof profiles];
export type SelectedBrowserSet = Extract<
  Profile,
  { seed: "selected" | "spaces" }
>["reads"][number];

const byOwner: ReadonlyMap<string, Profile> = new Map(Object.entries(profiles));

export function defaultBrowserOwners(): string[] {
  return [...byOwner.keys()].filter(
    (owner) =>
      owner.startsWith("authed/") ||
      owner.startsWith("authed-isolation-inspector/") ||
      owner.startsWith("chromium/"),
  );
}

export function browserFixtureProfile(owner: string): Profile {
  const profile = byOwner.get(owner);

  if (!profile) throw new Error(`Unmapped Playwright fixture owner: ${owner}`);

  return profile;
}
