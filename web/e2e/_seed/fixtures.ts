import { readFileSync } from "node:fs";

import { z } from "zod";

import { browserStatePath } from "./state";

export const E2E_PREWORK_FAILURE_RUNNER = "e2e-prework-unavailable";

const user = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  password: z.string().min(1),
  name: z.string().min(1),
});

export type E2EUserFixture = z.infer<typeof user>;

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
export const E2E_WORKER_AGENT = "e2e-orc-pkg:e2e-worker";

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
  launchFlowId: string;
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
const workbench = z.object({
  projectId: z.string().uuid(),
  projectSlug: z.string().min(1),
  repoPath: z.string().min(1),
  runId: z.string().uuid(),
  branch: z.string().min(1),
  currentNode: z.string().min(1),
  succeededNode: z.string().min(1),
  oversizedFile: z.string().min(1),
  reader: user,
  viewerEmail: z.string().email(),
  viewerPassword: z.string().min(1),
});
const cutover = z.object({ runId: z.string().uuid() });

export type E2EM22Fixture = z.infer<typeof workbench>;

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

const namedRecord = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  name: z.string().min(1),
});
const spaces = z.object({
  projAlpha: namedRecord,
  projBeta: namedRecord,
  projExcluded: namedRecord,
  spaceA: namedRecord,
  spaceB: namedRecord,
  spaceEmpty: namedRecord,
  spaceRetired: namedRecord,
  restrictedMember: user,
  globalAdminNoSpace: user,
});

export type E2ESpacesFixture = z.infer<typeof spaces>;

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
    reviewDiffScopes: {
      runId: string;
      hitlRequestId: string;
      worktreePath: string;
    };
    m19: E2EM19Fixture;
    m16: E2EM16Fixture;
    m22: E2EM22Fixture;
    m43Cutover: z.infer<typeof cutover>;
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

export const browserBase = z.object({
  adminEmail: z.string().email(),
  adminPassword: z.string().min(1),
  users: z.object({ admin: user }),
});
const project = z.object({
  projectId: z.string().uuid(),
  projectSlug: z.string().min(1),
});
const coordinator = project.extend({
  workerAgentId: z.string().min(1),
  delegatedFlowRef: z.string().min(1),
});
const recursive = project.extend({
  researchFlowRef: z.string().min(1),
  resultProfile: z.string().min(1),
});
const scratchDetail = z.object({
  projectSlug: z.string().min(1),
  scratchRunId: z.string().uuid(),
});
const memberBase = browserBase.extend({
  users: browserBase.shape.users.extend({ member: user }),
});
const scratchFixtures = memberBase.extend({
  byKey: z.object({ scratch: project.extend({ runnerId: z.string().min(1) }) }),
});
const askFixtures = memberBase.extend({
  byKey: z.object({
    m22: workbench.pick({
      runId: true,
      viewerEmail: true,
      viewerPassword: true,
    }),
    scratchDetail,
  }),
});
const scheduleBoard = project.extend({
  flowId: z.string().uuid(),
  taskId: z.string().uuid(),
});
const externalProject = project.extend({
  flowId: z.string().uuid(),
  launchFlowId: z.string().uuid(),
  runId: z.string().uuid(),
  hitlRequestId: z.string().uuid(),
  gateId: z.string().min(1),
});
const spacesFixtures = browserBase.extend({ byKey: z.object({ spaces }) });

export type BrowserBase = z.infer<typeof browserBase>;
export type SpacesFixtures = z.infer<typeof spacesFixtures>;

export function readBrowserFixtureData(): unknown {
  return JSON.parse(
    readFileSync(browserStatePath("auth/fixtures.json"), "utf8"),
  );
}

export function loadBrowserBase(): BrowserBase {
  return browserBase.parse(readBrowserFixtureData());
}

export function loadSpacesFixtures(): SpacesFixtures {
  return spacesFixtures.parse(readBrowserFixtureData());
}

export function loadWorkbench(): E2EM22Fixture {
  return z
    .object({ byKey: z.object({ m22: workbench }) })
    .parse(readBrowserFixtureData()).byKey.m22;
}

export function loadCutoverHistory(): z.infer<typeof cutover> {
  return z
    .object({ byKey: z.object({ m43Cutover: cutover }) })
    .parse(readBrowserFixtureData()).byKey.m43Cutover;
}

export function loadExecutionProject(): z.infer<typeof project> {
  return z
    .object({ byKey: z.object({ executionHost: project }) })
    .parse(readBrowserFixtureData()).byKey.executionHost;
}

export function loadAgentCoordinator(): z.infer<typeof coordinator> {
  return z
    .object({ byKey: z.object({ orchestrator: coordinator }) })
    .parse(readBrowserFixtureData()).byKey.orchestrator;
}

export function loadFlowCoordinator(): z.infer<typeof coordinator> {
  return z
    .object({ byKey: z.object({ orchestratorFlow: coordinator }) })
    .parse(readBrowserFixtureData()).byKey.orchestratorFlow;
}

export function loadRecursiveProject(): z.infer<typeof recursive> {
  return z
    .object({ byKey: z.object({ rah: recursive }) })
    .parse(readBrowserFixtureData()).byKey.rah;
}

export function loadScheduleBoard(): z.infer<typeof scheduleBoard> {
  return z
    .object({ byKey: z.object({ board: scheduleBoard }) })
    .parse(readBrowserFixtureData()).byKey.board;
}

export function loadExternalProject(): z.infer<typeof externalProject> {
  return z
    .object({ byKey: z.object({ m16: externalProject }) })
    .parse(readBrowserFixtureData()).byKey.m16;
}

export function loadScratchDetailFixture(): z.infer<typeof scratchDetail> {
  return z
    .object({ byKey: z.object({ scratchDetail }) })
    .parse(readBrowserFixtureData()).byKey.scratchDetail;
}

export function loadScratchFixtures(): z.infer<typeof scratchFixtures> {
  return scratchFixtures.parse(readBrowserFixtureData());
}

export function loadAskFixtures(): z.infer<typeof askFixtures> {
  return askFixtures.parse(readBrowserFixtureData());
}

export function loadFixtures(): E2EFixtures {
  return readBrowserFixtureData() as E2EFixtures;
}
