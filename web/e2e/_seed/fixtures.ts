import type { RunRecords } from "./run-fixtures";
import type { ReviewRecords } from "./review-fixtures";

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
const platformAgents = z.object({
  projectId: z.string().uuid(),
  projectSlug: z.string().min(1),
  scheduled: z.object({
    projectId: z.string().uuid(),
    projectSlug: z.string().min(1),
  }),
  helperAgentId: z.string().min(1),
  auditorAgentId: z.string().min(1),
  coderAgentId: z.string().min(1),
  coderLinkId: z.string().uuid(),
  manualTaskId: z.string().uuid(),
  manualTaskNumber: z.number().int().positive(),
  boundTaskId: z.string().uuid(),
  boundTaskNumber: z.number().int().positive(),
  agentBodyMarker: z.string().min(1),
  agentsRoot: z.string().min(1),
  // Quarantine dirties its own repo while a bound Flow needs a clean parent.
  quarantine: z.object({
    projectId: z.string().uuid(),
    projectSlug: z.string().min(1),
    repoPath: z.string().min(1),
    taskId: z.string().uuid(),
    taskNumber: z.number().int().positive(),
  }),
});

export type E2EPlatformAgentsFixture = z.infer<typeof platformAgents>;

const flowViewer = z.object({
  projectSlug: z.string().min(1),
  flowRefId: z.string().min(1),
  revisionId: z.string().uuid(),
  implementNode: z.string().min(1),
  reviewNode: z.string().min(1),
  sampleFilePath: z.string().min(1),
});

export type FlowViewerFixtureRecord = z.infer<typeof flowViewer>;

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

const registration = z.object({
  repoPath: z.string().min(1),
  duplicateRepoPath: z.string().min(1),
  expectedSlug: z.string().min(1),
  duplicateSlug: z.string().min(1),
});

export type E2ERegistrationFixture = z.infer<typeof registration>;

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

// ADR-136: a terminal agent run whose active question remains actionable in
// Inbox. The source run must stay terminal to cover the rule that makes this
// HITL different from ordinary NeedsInput flow gates.
const humanAsk = z.object({
  projectSlug: z.string().min(1),
  taskId: z.string().uuid(),
  hitlRequestId: z.string().uuid(),
  question: z.string().min(1),
});

export type E2EHumanAskFixture = z.infer<typeof humanAsk>;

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
const label = z.string().min(1);
const workTable = z.object({
  alphaSlug: label,
  alphaName: label,
  betaSlug: label,
  betaName: label,
  alphaKeyRef: label,
  alphaExecutingKeyRef: label,
  betaKeyRef: label,
  member: user,
});
const activityFeed = z.object({
  projectSlug: label,
  projectName: label,
  member: user,
  unreadKeyRefs: z.array(label).min(1),
  seenKeyRefs: z.array(label).min(1),
  flaggedKeyRef: label,
  decisions: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
});
const desk = z.object({ nobody: user });

export type E2EWorkTableFixture = z.infer<typeof workTable>;
export type E2EActivityFeedFixture = z.infer<typeof activityFeed>;
export type E2EDeskFixture = z.infer<typeof desk>;

export function loadWorkTable(): E2EWorkTableFixture {
  return workTable.parse(readBrowserFixtureRecord("workTable"));
}
export function loadActivityFeed(): E2EActivityFeedFixture {
  return activityFeed.parse(readBrowserFixtureRecord("activityFeed"));
}
export function loadDesk(): E2EDeskFixture {
  return desk.parse(readBrowserFixtureRecord("desk"));
}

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

export type BrowserRecords = ReviewRecords &
  RunRecords & {
    socialBoard: E2EProjectFixture;
    mentions: E2EProjectFixture;
    board: E2EProjectFixture;
    productLaunch: E2EProjectFixture;
    productBoardDeferral: E2EProjectFixture;
    productArtifactReview: E2EProjectFixture;
    scratch: E2EProjectFixture;
    scratchDetail: { scratchRunId: string };
    registration: E2ERegistrationFixture;
    flowViewer: FlowViewerFixtureRecord;
    m16: E2EM16Fixture;
    m22: E2EM22Fixture;
    m43Cutover: z.infer<typeof cutover>;
    platformAgents: E2EPlatformAgentsFixture;
    orchestrator: E2EOrchestratorFixture;
    // ADR-163: the flow-target delegation project.
    orchestratorFlow: E2EOrchestratorFixture;
    // ADR-165: the depth-2 recursive-harness project.
    rah: E2ERahFixture;
    executionHost: E2EExecutionHostFixture;
    humanAsk: E2EHumanAskFixture;
    workTable: E2EWorkTableFixture;
    activityFeed: E2EActivityFeedFixture;
    desk: E2EDeskFixture;
    spaces: E2ESpacesFixture;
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
const reviewBoard = scheduleBoard.extend({
  runnerId: z.string().min(1),
  runId: z.string().uuid(),
});
const scratchProject = scratchFixtures.shape.byKey.shape.scratch.extend({
  repoPath: z.string().min(1),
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

const envelope = z.object({ byKey: z.record(z.string(), z.unknown()) });

export function readBrowserFixtureRecord(key: string): unknown {
  const record = envelope.parse(readBrowserFixtureData()).byKey[key];

  if (!record) throw new Error(`Missing browser fixture: ${key}`);

  return record;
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

export function loadReviewBoard(): z.infer<typeof reviewBoard> {
  return reviewBoard.parse(readBrowserFixtureRecord("board"));
}

export function loadScratchProject(): z.infer<typeof scratchProject> {
  return scratchProject.parse(readBrowserFixtureRecord("scratch"));
}

export function loadPlatformAgents(): E2EPlatformAgentsFixture {
  return platformAgents.parse(readBrowserFixtureRecord("platformAgents"));
}

export function loadFlowViewer(): FlowViewerFixtureRecord {
  return flowViewer.parse(readBrowserFixtureRecord("flowViewer"));
}

export function loadRegistration(): E2ERegistrationFixture {
  return registration.parse(readBrowserFixtureRecord("registration"));
}

export function loadMember(): E2EUserFixture {
  return memberBase.parse(readBrowserFixtureData()).users.member;
}

export function loadHumanAsk(): E2EHumanAskFixture {
  return humanAsk.parse(readBrowserFixtureRecord("humanAsk"));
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

export function loadSocialBoard(): z.infer<typeof project> {
  return project.parse(readBrowserFixtureRecord("socialBoard"));
}

export function loadMentions(): z.infer<typeof project> {
  return project.parse(readBrowserFixtureRecord("mentions"));
}

export function loadProductLaunch(): z.infer<typeof scratchProject> {
  return scratchProject.parse(readBrowserFixtureRecord("productLaunch"));
}

export function loadProductBoardDeferral(): z.infer<typeof project> {
  return project.parse(readBrowserFixtureRecord("productBoardDeferral"));
}

const artifactReview = project.extend({ runId: z.string().uuid() });

export function loadProductArtifactReview(): z.infer<typeof artifactReview> {
  return artifactReview.parse(
    readBrowserFixtureRecord("productArtifactReview"),
  );
}
