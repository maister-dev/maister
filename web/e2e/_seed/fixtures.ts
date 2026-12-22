import { readFileSync } from "node:fs";

import { browserStatePath } from "./state";

export const E2E_PREWORK_FAILURE_RUNNER = "e2e-prework-unavailable";

export type E2EUserFixture = {
  id: string;
  email: string;
  password: string;
  name: string;
};

export type E2EProjectFixture = {
  projectId: string;
  projectSlug: string;
  repoPath: string;
  runnerId: string;
  flowId: string;
  taskId?: string;
  runId?: string;
  hitlRequestId?: string;
  worktreePath?: string;
  branch?: string;
};

// M34 platform-agents fixture (ADR-089): manual launch, flow binding,
// repo_read quarantine.
export type E2EPlatformAgentsFixture = E2EProjectFixture & {
  scheduled: { projectId: string; projectSlug: string };
  helperAgentId: string;
  auditorAgentId: string;
  manualTaskId: string;
  manualTaskNumber: number;
  boundTaskId: string;
  boundTaskNumber: number;
  agentBodyMarker: string;
  agentsRoot: string;
  quarantine: {
    projectId: string;
    projectSlug: string;
    repoPath: string;
    taskId: string;
    taskNumber: number;
  };
};

// M37 (ADR-098) orchestrator-loop fixture: a launchable orchestrator flow + its
// delegate-target worker agent.
export const E2E_ORCHESTRATOR_SLUG = "e2e-orchestrator";

export type E2EOrchestratorFixture = E2EProjectFixture & {
  workerAgentId: string;
  // ADR-163: the in-repo flow ref the orchestrator delegates a FLOW child to.
  delegatedFlowRef: string;
  taskNumber: number;
  agentsRoot: string;
};

// ADR-165: the depth-2 recursive-harness project — a root coordinator, the
// research flow it delegates to, and the profile name its agent grandchildren
// are delegated under.
export type E2ERahFixture = E2EProjectFixture & {
  taskNumber: number;
  researchFlowRef: string;
  resultProfile: string;
};

// ADR-166 (T6.2): a launchable single-`ai_coding` flow whose session the test
// supervisor drives through a permission request (the execution-host contract
// spec). The slug is what the test supervisor keys the scenario on.
export const E2E_EXECUTION_HOST_SLUG = "e2e-execution-host";

export type E2EExecutionHostFixture = E2EProjectFixture & {
  taskNumber: number;
};

// ADR-181 T4.1: a Failed run on a project with a bare-remote origin and the
// fake `gh` provider — commit, publish, open a PR, finalize.
export type E2EWorkbenchGitFixture = {
  projectSlug: string;
  runId: string;
  taskKey: string;
  publicBranch: string;
  worktreePath: string;
  remotePath: string;
};

export type E2ERegistrationFixture = {
  repoPath: string;
  duplicateRepoPath: string;
  expectedSlug: string;
  duplicateSlug: string;
};

// M16 Phase 8: external-operations API fixture. ONE project carrying both:
//   • a LAUNCHABLE Backlog task (full on-disk git repo + enabled flow revision)
//     so the token-authed task-create + run-launch reach a real 201/202; and
//   • a review run parked at a `review` human node whose pre_finish declares a
//     BLOCKING external_check gate seeded `pending` (gate_results) — the vehicle
//     for the readiness / gate-report / re-stale / evidence steps with no agent.
export type E2EM16Fixture = E2EProjectFixture & {
  // The launchable Backlog task (token-auth task-create + run-launch targets).
  launchTaskId: string;
  // The seeded parked-review run + its external_check gate.
  runId: string;
  hitlRequestId: string;
  gateId: string;
};

// M17 Phase 7: HITL hybrid-surface e2e fixture. Two projects carrying:
//   • Project 1: a NeedsInput run with a human_review HITL (criticality: high)
//   • Project 2: a NeedsInput run with a human_review HITL (criticality: medium, on_reject schema)
// Exercises cross-project inbox, code-review handoff, and criticality badges.
export type E2EM17Fixture = {
  project1Slug: string;
  project1Id: string;
  project1RunId: string;
  project1HitlId: string;
  project1Branch: string;
  project2Slug: string;
  project2Id: string;
  project2RunId: string;
  project2HitlId: string;
  project2Branch: string;
};

export type E2EPlanReviewFixture = {
  projectSlug: string;
  runId: string;
  taskTitle: string;
};

export type E2EM23Fixture = {
  projectId: string;
  projectSlug: string;
  flowId: string;
  nodeId: string;
  scratchRunId: string;
  noCacheProjectSlug: string;
  // ADR-178 overview coverage.
  deliveredRunId: string;
  prOpenRunId: string;
  resultOnlyRunId: string;
  failedRunId: string;
  abandonedRunId: string;
  crashedRunId: string;
  platformScratchRunId: string;
  thirdTaskId: string;
};

// M38 (ADR-103) decide/on_mismatch routing fixture: two launchable all-cli
// projects — `route` (from:output routing → fixit, not designit; reaches
// Review) and `mismatch` (malformed output, no on_mismatch → Failed). Each
// carries the Backlog task title the board Launch targets + the repo path the
// spec reads `<worktree>/.maister/run.json` under.
type E2EM38Case = {
  projectSlug: string;
  taskTitle: string;
  taskId: string;
  repoPath: string;
};

export type E2EM38Fixture = {
  route: E2EM38Case;
  mismatch: E2EM38Case;
  // A DRAFT authored flow whose `classify` node declares output.result +
  // decide, opened in the Studio graph editor to assert the Routing panel.
  studio: { projectSlug: string; capId: string; nodeLabel: string };
};

// M40 (ADR-108) guardrail-hooks fixture: one project with two NeedsInput flow
// runs each parked on a seeded `hook_trip` HITL — a `repetition` trip (render +
// abort) and a `no_progress` trip (resume route).
export type E2EM40Fixture = {
  projectSlug: string;
  projectId: string;
  repetitionRunId: string;
  repetitionHitlId: string;
  repetitionTaskTitle: string;
  noProgressRunId: string;
  noProgressHitlId: string;
  noProgressTaskTitle: string;
};

export type E2EBudgetForkFixture = {
  projectSlug: string;
  projectId: string;
  runId: string;
  hitlRequestId: string;
  taskTitle: string;
};

// ADR-136: a terminal agent run whose active question remains actionable in
// Inbox. The source run must stay terminal to cover the rule that makes this
// HITL different from ordinary NeedsInput flow gates.
export type E2EHumanAskFixture = {
  projectSlug: string;
  taskId: string;
  hitlRequestId: string;
  question: string;
};

// ADR-130 capability-enforcement fixture: one NeedsInput flow run whose
// `implement` node declares `enforcement.tools: "strict"` (→ "Enforced" verdict
// on the settings panel), parked on a seeded `capability_guard` hook_trip.
export type E2ECapabilityEnforcementFixture = {
  projectSlug: string;
  projectId: string;
  runId: string;
  hitlId: string;
  taskTitle: string;
  nodeId: string;
};

// M19 Phase 5: reconcile + GC UI fixture. One project carrying:
//   • a Crashed flow run with an acpSessionId checkpoint + an ai_coding current
//     node → recoverable: true (run-detail crashed section + board Crashed col);
//   • two terminal Abandoned runs whose workspaces have a staggered
//     scheduled_removal_at — one inside the warning window, one already due —
//     for the left-rail TTL badge (ttlState warning / due).
export type E2EM19Fixture = {
  projectId: string;
  projectSlug: string;
  repoPath: string;
  // The recoverable Crashed flow run (run-detail + board Crashed column).
  crashedRunId: string;
  crashedBranch: string;
  // Abandoned run whose workspace removal is inside the warning window.
  warningRunId: string;
  warningBranch: string;
  // Abandoned run whose workspace removal deadline is already past (due).
  dueRunId: string;
  dueBranch: string;
};

// M22 Phase 6: workbench fixture. ONE project with a REAL repo (tracked files +
// an oversized blob + a committed run-branch diff) and a flow run parked at
// Running with current_step_id = the `implement` node. Carries the seeded VIEWER
// credentials to prove the readRepoFiles member-gate (viewer → 403).
export type E2EM22Fixture = {
  projectSlug: string;
  repoPath: string;
  runId: string;
  branch: string;
  currentNode: string;
  succeededNode: string;
  oversizedFile: string;
  reader: { email: string; password: string };
  viewerEmail: string;
  viewerPassword: string;
};

// T3.4 (`E2E-STG-09`): two projects sharing the cross-project /work table, and
// a member who belongs to exactly one of them — so the spec can assert both a
// grant and a denial in the same run.
export type E2EWorkTableFixture = {
  alphaSlug: string;
  alphaName: string;
  betaSlug: string;
  betaName: string;
  // A `Ready` task (never launched) in the project the member belongs to.
  alphaKeyRef: string;
  // An `Executing` task in the same project — the stage filter needs two.
  alphaExecutingKeyRef: string;
  // A task in the project the member must NOT see.
  betaKeyRef: string;
  member: E2EUserFixture;
};

export type E2EActivityFeedFixture = {
  projectSlug: string;
  projectName: string;
  member: E2EUserFixture;
  // The task the seeded activity rows hang off — the same one on both sides of
  // the divider, so a spec asserts on POSITION, not on which task moved.
  unreadKeyRefs: string[];
  seenKeyRefs: string[];
  // The reader's ONE decision: a flagged Backlog task, no run required.
  flaggedKeyRef: string;
  decisions: number;
  unread: number;
};

// T6.4 (`E2E-EDGE-NAV-01`): a member of no project at all, so the Desk's empty
// state is reachable on a database that always has projects.
export type E2EDeskFixture = {
  nobody: E2EUserFixture;
};

export type E2ESpacesFixture = {
  projAlpha: { id: string; slug: string; name: string };
  projBeta: { id: string; slug: string; name: string };
  projExcluded: { id: string; slug: string; name: string };
  spaceA: { id: string; slug: string; name: string };
  spaceB: { id: string; slug: string; name: string };
  spaceEmpty: { id: string; slug: string; name: string };
  spaceRetired: { id: string; slug: string; name: string };
  restrictedMember: E2EUserFixture;
  globalAdminNoSpace: E2EUserFixture;
};

export type E2EFixtures = {
  adminEmail: string;
  adminPassword: string;
  runId: string;
  hitlRequestId: string;
  projectSlug: string;
  branch: string;
  users: {
    admin: E2EUserFixture;
    mustChange: E2EUserFixture;
    mustChangeI18n: E2EUserFixture;
    pending: E2EUserFixture;
    disabled: E2EUserFixture;
    member: E2EUserFixture;
    editTarget: E2EUserFixture;
    deletable: E2EUserFixture;
    memberCandidate: E2EUserFixture;
  };
  byKey: {
    m11a: E2EProjectFixture;
    m11b: E2EProjectFixture;
    // ADR-141: Review run behind its target / Done run with a conflicted PR.
    runSync: E2EProjectFixture;
    prReopen: E2EProjectFixture;
    workbenchGit: E2EWorkbenchGitFixture;
    board: E2EProjectFixture;
    productBoardDeferral: E2EProjectFixture;
    productArtifactReview: E2EProjectFixture;
    scratch: E2EProjectFixture;
    scratchDetail: { scratchRunId: string };
    registration: E2ERegistrationFixture;
    m17: E2EM17Fixture;
    planReview: E2EPlanReviewFixture;
    reviewDiffScopes: {
      runId: string;
      hitlRequestId: string;
      worktreePath: string;
    };
    m19: E2EM19Fixture;
    m16: E2EM16Fixture;
    m22: E2EM22Fixture;
    m23: E2EM23Fixture;
    platformAgents: E2EPlatformAgentsFixture;
    orchestrator: E2EOrchestratorFixture;
    // ADR-163: the flow-target delegation project.
    orchestratorFlow: E2EOrchestratorFixture;
    // ADR-165: the depth-2 recursive-harness project.
    rah: E2ERahFixture;
    executionHost: E2EExecutionHostFixture;
    m38: E2EM38Fixture;
    m40: E2EM40Fixture;
    budgetFork: E2EBudgetForkFixture;
    humanAsk: E2EHumanAskFixture;
    capabilityEnforcement: E2ECapabilityEnforcementFixture;
    workTable: E2EWorkTableFixture;
    activityFeed: E2EActivityFeedFixture;
    desk: E2EDeskFixture;
    spaces: E2ESpacesFixture;
  };
};

export type BrowserBase = Pick<E2EFixtures, "adminEmail" | "adminPassword"> & {
  users: Pick<E2EFixtures["users"], "admin">;
};

export function loadBrowserBase(): BrowserBase {
  const base: BrowserBase = JSON.parse(
    readFileSync(browserStatePath("auth/fixtures.json"), "utf8"),
  );

  if (!base.users?.admin?.id || !base.adminEmail || !base.adminPassword)
    throw new Error("Missing seeded browser admin");

  return base;
}

export type SpacesFixtures = BrowserBase & {
  byKey: Pick<E2EFixtures["byKey"], "spaces">;
};

export function loadSpacesFixtures(): SpacesFixtures {
  const fixtures: SpacesFixtures = JSON.parse(
    readFileSync(browserStatePath("auth/fixtures.json"), "utf8"),
  );

  if (
    !fixtures.users?.admin?.id ||
    !fixtures.adminEmail ||
    !fixtures.byKey?.spaces?.spaceA?.id
  )
    throw new Error("Spaces requires seeded admin and Space records");

  return fixtures;
}

export function loadFixtures(): E2EFixtures {
  return JSON.parse(
    readFileSync(browserStatePath("auth/fixtures.json"), "utf8"),
  ) as E2EFixtures;
}
