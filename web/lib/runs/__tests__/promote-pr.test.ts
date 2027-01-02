import type { SQL } from "drizzle-orm";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  createAssignment,
  ensureUserActor,
  findActiveAssignmentForRun,
  systemCloseActiveAssignmentsForRun,
} from "@/lib/assignments/service";
import {
  projects as projectsTable,
  runs as runsTable,
  scratchRuns as scratchRunsTable,
  taskExternalSources as taskExternalSourcesTable,
  taskLaunchIntents as taskLaunchIntentsTable,
  taskLaunchRequests as taskLaunchRequestsTable,
  tasks as tasksTable,
  workspaces as workspacesTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { retryDigest } from "@/lib/agents/retry-digest";
import { assertEvidenceReady } from "@/lib/flows/graph/evidence-readiness";
import { getPrState, selectPrAdapter } from "@/lib/runs/pr-adapter";
import {
  assertPushKeepsPublication,
  PublicationDivergedError,
} from "@/lib/runs/publication-guard";
import {
  branchExists,
  headCommit,
  inspectDeliveryBase,
  promoteLocalMerge,
  pushBranch,
  remoteBranchHead,
  resolveBaseCommit,
  resolveBaseRef,
  setBranchUpstream,
  squashRunBranch,
} from "@/lib/worktree";
import { remoteBranchHead as publishedBranchHead } from "@/lib/worktree/remotes";
import {
  executeScratchPublicationQuery,
  type ScratchPublicationFixtureRow,
} from "@/test-support/scratch-publication-query";

// =============================================================================
// M18 Phase 3 — RED until `promoteRun`'s `pull_request` branch lands (it throws
// CONFIG "lands in Phase 3" today), `pushBranch` is added to worktree.ts, and
// `pr-adapter.ts` exists.
//
// UNIT test reusing the Phase-2 promote-service fake-DB harness. The PROVIDER
// boundary is mocked at the SERVICE seam:
//   * `pushBranch` (new worktree helper) → spy
//   * `selectPrAdapter(...).createOrUpdatePr(...)` → spy returning {url, number}
// so neither a real `gh`/`glab` nor a real Gitea `fetch` is touched here. (The
// adapter's own exec/fetch boundary is proven in pr-adapter.test.ts; live
// provider calls are manual-verification only — plan T3.5, "no silent caps".)
//
// ---- PINNED CONTRACT the Implementor builds (promoteRun pull_request branch):
//   preflight(provider) → pushBranch({projectRepoPath, remote, branch}) →
//   selectPrAdapter(provider, ctx).createOrUpdatePr({...}) → finalize stores
//   pr_url/pr_number, run → Done, records the PR artifact.
//   Idempotent by stored workspace.pr_url (set → the adapter UPDATES; no dup).
//   Failure classification (assert BOTH code AND route status via
//   httpStatusForCode — that mapping is pinned in route-status.test.ts):
//     remote unset / generic provider / CLI missing → PRECONDITION → 409
//     push rejected at runtime / PR-API 5xx → EXECUTOR_UNAVAILABLE → 503,
//       run stays Review, NO pr_url written.
// =============================================================================

type Row = Record<string, unknown>;
type Tables = {
  runs: Row[];
  scratch_runs: ScratchPublicationFixtureRow[];
  workspaces: Row[];
  projects: Row[];
  // ADR-181 D5: the public name's `{task_key}` / `{slug}` come from the task.
  tasks: Row[];
  // ADR-207: the task's binding feeds the PR body's closing reference.
  task_external_sources: Row[];
  task_launch_intents: Row[];
  task_launch_requests: Row[];
};

function emptyTables(): Tables {
  return {
    runs: [],
    scratch_runs: [],
    workspaces: [],
    projects: [],
    tasks: [],
    task_external_sources: [],
    task_launch_intents: [],
    task_launch_requests: [],
  };
}

const dbState: { tables: Tables } = { tables: emptyTables() };

function tableOf(t: unknown): keyof Tables {
  if (t === runsTable) return "runs";
  if (t === scratchRunsTable) return "scratch_runs";
  if (t === workspacesTable) return "workspaces";
  if (t === projectsTable) return "projects";
  if (t === tasksTable) return "tasks";
  if (t === taskExternalSourcesTable) return "task_external_sources";
  if (t === taskLaunchIntentsTable) return "task_launch_intents";
  if (t === taskLaunchRequestsTable) return "task_launch_requests";
  throw new Error("unknown table");
}

function selectChain() {
  const result = (table: unknown) => dbState.tables[tableOf(table)];

  return {
    from: (table: unknown) => {
      const orderedResult = {
        limit: async (_n: number) => result(table),
        then: (resolve: (rows: Row[]) => unknown) => resolve(result(table)),
      };
      const whereResult = {
        for: async (_mode: string) => result(table),
        orderBy: (..._cols: unknown[]) => orderedResult,
        limit: async (_n: number) => result(table),
        then: (resolve: (rows: Row[]) => unknown) => resolve(result(table)),
      };

      return {
        innerJoin: (other: unknown) => ({
          where: async () => result(other),
        }),
        where: (_pred?: unknown) => whereResult,
      };
    },
  };
}

function updateChain(table: unknown) {
  return {
    set: (vals: Row) => ({
      // Awaitable as-is, and `.returning()` for a CAS writer (ADR-181's
      // `recordPublished` counts the rows its fence matched).
      where: (_pred?: unknown) => {
        const rows = dbState.tables[tableOf(table)];

        for (const row of rows) {
          Object.assign(row, vals);
        }

        return Object.assign(Promise.resolve(undefined), {
          returning: async () => rows.map((row) => ({ id: row.id })),
        });
      },
    }),
  };
}

const fakeDb: Record<string, unknown> = {
  select: selectChain,
  update: updateChain,
  insert: () => ({ values: async () => undefined }),
  execute: async (query: SQL) =>
    executeScratchPublicationQuery(query, dbState.tables.scratch_runs),
  transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
    fn(fakeDb),
};

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

// Pins the finalize-tx run.promoted/run.done emit pair — a dropped emit in
// promote.ts must fail here (the outbox row itself is integration-tested in
// lib/webhooks/__tests__).
const emitWebhookEventMock = vi.fn();

vi.mock("@/lib/webhooks/outbox", () => ({
  emitWebhookEvent: (...args: unknown[]) => emitWebhookEventMock(...args),
}));

// `pushBranch` + `selectPrAdapter` are the NEW seams. The createOrUpdatePr spy
// is shared so tests can inspect / reconfigure it.
const createOrUpdatePr = vi.fn(async () => ({
  reused: true,
  url: "https://github.com/org/repo/pull/77",
  number: 77,
}));
const preflight = vi.fn(async () => undefined);

// The provider's view of a recorded PR. The default is an open PR at the
// run's head, so a re-promote reads as it did before any PR was merged.
const OPEN_AT_HEAD = {
  kind: "state" as const,
  state: "open" as const,
  mergedAt: null,
  mergeCommitSha: null,
  baseRef: "refs/heads/main",
  hasConflicts: false,
  headSha: "source-head-000",
};

// The provider resolves from the project. Publication verifies the pushed
// ref through the remote helpers directly, after the pre-push lease check.
vi.mock("@/lib/repo-source", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repo-source")>()),
  readRemoteOrigin: async () => null,
}));

vi.mock("@/lib/worktree/remotes", () => ({
  publicationRepositoryDigest: async () => retryDigest("github.com/org/repo"),
  remoteBranchHead: vi.fn(async () => "source-head-000"),
}));

vi.mock("@/lib/runs/pr-adapter", () => ({
  selectPrAdapter: vi.fn(() => ({ preflight, createOrUpdatePr })),
  getPrState: vi.fn(async () => OPEN_AT_HEAD),
}));

vi.mock("@/lib/worktree", () => ({
  branchExists: vi.fn(async () => true),
  currentBranchName: vi.fn(async () => dbState.tables.workspaces[0]?.branch),
  deliveryCommitStats: vi.fn(async () => ({
    files: 0,
    additions: 0,
    deletions: 0,
  })),
  findTargetMergeByRunId: vi.fn(async () => null),
  fetchRemote: vi.fn(async () => undefined),
  headCommit: vi.fn(async () => "source-head-000"),
  inspectDeliveryBase: vi.fn(async () => ({
    base: "actual-base",
    alreadyInTarget: false,
  })),
  // ADR-181 D4: no upstream yet → the template names the PR branch; no remote
  // head yet → the lease expects the ref absent.
  branchUpstream: vi.fn(async () => null),
  setBranchUpstream: vi.fn(async () => undefined),
  remoteBranchHead: vi.fn(async () => null),
  promoteLocalMerge: vi.fn(async () => "merged00"),
  promoteRebaseMerge: vi.fn(async () => "rebased00"),
  pushBranch: vi.fn(async () => undefined),
  resolveBaseCommit: vi.fn(async () => "tip00000"),
  resolveBaseRef: vi.fn(async () => "actual-base"),
  squashRunBranch: vi.fn(async () => ({ squashed: false, collapsed: 0 })),
}));

// ADR-181 (C): the guard's own git behaviour is proven against real git in the
// sync suite; here only its wiring into the squash PR promotion is observed.
vi.mock("@/lib/runs/publication-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runs/publication-guard")>()),
  assertPushKeepsPublication: vi.fn(async () => undefined),
}));

vi.mock("@/lib/flows/graph/evidence-readiness", () => ({
  assertEvidenceReady: vi.fn(async () => ({ ready: true, reasons: [] })),
}));

vi.mock("@/lib/flows/graph/artifact-store", () => ({
  recordArtifact: vi.fn(async () => undefined),
}));

vi.mock("@/lib/assignments/service", () => ({
  createAssignment: vi.fn(async () => ({ id: "assignment-1" })),
  ensureUserActor: vi.fn(async () => ({ id: "actor-1" })),
  findActiveAssignmentForRun: vi.fn(async () => null),
  systemCloseActiveAssignmentsForRun: vi.fn(async () => []),
}));

vi.mock("@/lib/instance-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-config")>()),
  gcAgeDays: () => 7,
  runtimeRoot: () => "/tmp/maister",
  worktreesRoot: () => "/tmp/maister/worktrees",
  promotionClaimTimeoutSeconds: () => 300,
}));

const sessionUser = { id: "user-1", name: "User One", email: "u1@test.com" };
const authorize = vi.fn(async (_projectId: string) => undefined);

function ctx() {
  return { sessionUser, authorize };
}

function seedGithubFlowRun(
  overrides: Partial<{
    prUrl: string | null;
    prNumber: number | null;
    promotionState: string;
    provider: string;
    repoUrl: string | null;
  }> = {},
): string {
  const runId = "run-pr-promote";

  dbState.tables.runs.push({
    id: runId,
    runKind: "flow",
    projectId: "project-1",
    taskId: "task-1",
    status: "Review",
    acpSessionId: "acp-1",
    currentStepId: "review-node",
    endedAt: null,
  });
  dbState.tables.tasks.push({
    id: "task-1",
    number: 5,
    title: "Ship it",
    targetRevision: 0,
  });
  dbState.tables.projects.push({
    id: "project-1",
    slug: "demo",
    taskKey: "DEMO",
    mainBranch: "main",
    provider: overrides.provider ?? "github",
    repoUrl:
      overrides.repoUrl === undefined
        ? "https://github.com/org/repo.git"
        : overrides.repoUrl,
  });
  dbState.tables.workspaces.push({
    id: "workspace-1",
    runId,
    projectId: "project-1",
    branch: "maister/flow-1",
    worktreePath: "/wt/flow-1",
    parentRepoPath: "/repos/demo",
    removedAt: null,
    baseBranch: "main",
    baseCommit: "base0000",
    targetBranch: "main",
    promotionMode: "pull_request",
    promotionState: overrides.promotionState ?? "none",
    promotionAttemptId: null,
    promotionClaimedAt: null,
    promotionOwnerUserId: null,
    prUrl: overrides.prUrl ?? null,
    prNumber: overrides.prNumber ?? null,
    promotedAt: null,
    scheduledRemovalAt: null,
  });

  return runId;
}

async function callPromote(runId: string, input: Record<string, unknown>) {
  const { promoteRun } = await import("../promote");

  return promoteRun(runId, input as never, ctx() as never);
}

async function expectMaisterCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ code });
}

beforeEach(() => {
  dbState.tables = emptyTables();
  vi.mocked(branchExists).mockReset().mockResolvedValue(true);
  vi.mocked(headCommit).mockReset().mockResolvedValue("source-head-000");
  vi.mocked(promoteLocalMerge).mockReset().mockResolvedValue("merged00");
  vi.mocked(pushBranch).mockReset().mockResolvedValue(undefined);
  vi.mocked(remoteBranchHead).mockReset().mockResolvedValue(null);
  vi.mocked(publishedBranchHead)
    .mockReset()
    .mockResolvedValue("source-head-000");
  vi.mocked(assertPushKeepsPublication)
    .mockReset()
    .mockResolvedValue(undefined);
  vi.mocked(resolveBaseCommit).mockReset().mockResolvedValue("tip00000");
  vi.mocked(resolveBaseRef).mockReset().mockResolvedValue("actual-base");
  vi.mocked(inspectDeliveryBase)
    .mockReset()
    .mockResolvedValue({ base: "actual-base", alreadyInTarget: false });
  vi.mocked(squashRunBranch)
    .mockReset()
    .mockResolvedValue({ squashed: false, collapsed: 0 });
  vi.mocked(assertEvidenceReady)
    .mockReset()
    .mockResolvedValue({ ready: true, reasons: [] });
  vi.mocked(selectPrAdapter)
    .mockReset()
    .mockReturnValue({ preflight, createOrUpdatePr } as never);
  preflight.mockReset().mockResolvedValue(undefined);
  vi.mocked(getPrState).mockReset().mockResolvedValue(OPEN_AT_HEAD);
  createOrUpdatePr.mockReset().mockResolvedValue({
    reused: true,
    url: "https://github.com/org/repo/pull/77",
    number: 77,
  });
  vi.mocked(createAssignment)
    .mockReset()
    .mockResolvedValue({ id: "assignment-1" } as never);
  vi.mocked(ensureUserActor)
    .mockReset()
    .mockResolvedValue({ id: "actor-1" } as never);
  vi.mocked(findActiveAssignmentForRun).mockReset().mockResolvedValue(null);
  vi.mocked(systemCloseActiveAssignmentsForRun)
    .mockReset()
    .mockResolvedValue([]);
  authorize.mockReset().mockResolvedValue(undefined);
  emitWebhookEventMock.mockClear();
});

// =============================================================================
// happy path — github → preflight → push → createOrUpdatePr → finalize
// =============================================================================

describe("promoteRun — pull_request happy path (github)", () => {
  it("preflights, pushes the branch, creates the PR, persists pr_url/pr_number, run → Done", async () => {
    const runId = seedGithubFlowRun();

    const res = (await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    })) as {
      ok: boolean;
      mode: string;
      pullRequestUrl: string | null;
      prNumber?: number | null;
    };

    expect(res.ok).toBe(true);
    expect(res.mode).toBe("pull_request");
    expect(res.pullRequestUrl).toBe("https://github.com/org/repo/pull/77");
    expect(res.prNumber).toBe(77);

    // Provider dispatch ran against the project's provider.
    expect(selectPrAdapter).toHaveBeenCalledWith("github", expect.anything());
    expect(preflight).toHaveBeenCalledTimes(1);

    // Branch pushed before the PR is opened — under its PUBLIC name (ADR-181
    // D4), with an upstream so a later panel publish keeps the same name.
    expect(pushBranch).toHaveBeenCalledWith({
      projectRepoPath: "/repos/demo",
      remote: "origin",
      branch: "maister/flow-1",
      remoteBranch: "feature/DEMO-5-ship-it",
      repositoryDigest: retryDigest("github.com/org/repo"),
      sourceCommit: "source-head-000",
    });
    expect(dbState.tables.workspaces[0]).toMatchObject({
      publishedBranch: "feature/DEMO-5-ship-it",
      publishedRemote: "origin",
    });
    expect(publishedBranchHead).toHaveBeenCalledWith({
      projectRepoPath: "/repos/demo",
      remote: "origin",
      branch: "feature/DEMO-5-ship-it",
      repositoryDigest: retryDigest("github.com/org/repo"),
    });
    expect(setBranchUpstream).toHaveBeenCalledWith("/repos/demo", "maister/flow-1", {
      remote: "origin", branch: "feature/DEMO-5-ship-it",
    });
    const pushOrder = vi.mocked(pushBranch).mock.invocationCallOrder[0];
    const verifiedOrder =
      vi.mocked(publishedBranchHead).mock.invocationCallOrder[0];
    const prOrder = createOrUpdatePr.mock.invocationCallOrder[0];

    expect(pushOrder).toBeLessThan(verifiedOrder);
    expect(verifiedOrder).toBeLessThan(prOrder);

    // createOrUpdatePr received the source/target branches — the PR head is
    // the public name the push created. A promotion opens a ready PR (ADR-181
    // D11: the panel's Open PR is where a draft is asked for).
    expect(createOrUpdatePr).toHaveBeenCalledWith(
      expect.objectContaining({
        repoPath: "/repos/demo",
        providerRepository: "github.com/org/repo",
        expectedHead: "source-head-000",
        sourceBranch: "feature/DEMO-5-ship-it",
        targetBranch: "main",
        draft: false,
      }),
    );

    // local_merge was NOT used for a PR-mode promotion.
    expect(promoteLocalMerge).not.toHaveBeenCalled();

    // Finalize: run Done, pr_url/pr_number persisted on the workspace.
    expect(dbState.tables.runs[0].status).toBe("Done");
    expect(dbState.tables.runs[0]).toMatchObject({
      promotedHeadSha: "source-head-000",
      mergeCommitSha: null,
      diffStat: null,
    });
    expect(dbState.tables.workspaces[0].promotionState).toBe("done");
    expect(dbState.tables.workspaces[0].prUrl).toBe(
      "https://github.com/org/repo/pull/77",
    );
    expect(dbState.tables.workspaces[0].prNumber).toBe(77);
    expect(systemCloseActiveAssignmentsForRun).toHaveBeenCalled();

    // The finalize tx emits exactly run.promoted then run.done.
    expect(
      emitWebhookEventMock.mock.calls.map(
        (c) => (c[0] as { type: string }).type,
      ),
    ).toEqual(["run.promoted", "run.done"]);
    expect(emitWebhookEventMock.mock.calls[0][0]).toMatchObject({
      type: "run.promoted",
      data: {
        mode: "pull_request",
        target: "main",
        pullRequestUrl: "https://github.com/org/repo/pull/77",
      },
    });
  });

  // C8 (ADR-207): the generated body closes the bound GitHub issue on the
  // project's own host, and only when the Run resolves the task.
  it.each([
    ["resolving", undefined, true],
    ["partial", false, false],
  ])(
    "a %s Run's PR body and the bound issue's closing reference",
    async (_name, resolvesTask, closes) => {
      const runId = seedGithubFlowRun();

      dbState.tables.runs[0].deliveryPolicySnapshot = {
        strategy: "pull_request",
        push: "on_success",
        trigger: "manual",
        targetBranch: "main",
        ...(resolvesTask === undefined ? {} : { resolvesTask }),
      };
      dbState.tables.task_external_sources.push({
        taskId: "task-1",
        kind: "github",
        instance: "github.com",
        scope: "org/repo",
        externalId: "I_7",
        externalKey: "#7",
        url: "https://github.com/org/repo/issues/7",
      });

      await callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      });

      const body = (
        createOrUpdatePr.mock.calls[0] as unknown as [{ body: string }]
      )[0].body;

      expect(body.endsWith("\n\nCloses org/repo#7")).toBe(closes);
    },
  );

  it("records a PR artifact carrying pr_url/pr_number in its payload", async () => {
    const runId = seedGithubFlowRun();
    const { recordArtifact } = await import("@/lib/flows/graph/artifact-store");

    await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    });

    expect(recordArtifact).toHaveBeenCalled();
    const payloadArg = vi.mocked(recordArtifact).mock.calls.at(-1)?.[0];
    const serialized = JSON.stringify(payloadArg);

    // The PR url/number is captured in the recorded artifact (no new kind — Q3).
    expect(serialized).toContain("https://github.com/org/repo/pull/77");
  });
});

// =============================================================================
// ADR-181 D13 (RED 22): a scratch run promotes through a PR — the same publish
// and open cores, onto its locked target, and the scratch dialog settles Done.
// =============================================================================

function seedGithubScratchRun(): string {
  const runId = "run-scratch-pr";

  dbState.tables.runs.push({
    id: runId,
    runKind: "scratch",
    projectId: "project-1",
    taskId: null,
    status: "Review",
    acpSessionId: "acp-2",
    currentStepId: "scratch-dialog",
    endedAt: null,
  });
  dbState.tables.scratch_runs.push({
    runId,
    projectId: "project-1",
    baseBranch: "main",
    baseCommit: "abc1234",
    targetBranch: null,
    dialogStatus: "Review",
    supervisorSessionId: "sup-1",
    updatedAt: null,
    createdByUserId: "user-1",
    visibility: "project",
    personalMemoryProtectedAt: null,
  });
  dbState.tables.projects.push({
    id: "project-1",
    slug: "demo",
    taskKey: "DEMO",
    mainBranch: "main",
    provider: "github",
    repoUrl: "https://github.com/org/repo.git",
  });
  dbState.tables.workspaces.push({
    id: "workspace-2",
    runId,
    projectId: "project-1",
    branch: "scratch/demo",
    worktreePath: "/wt/scratch-demo",
    parentRepoPath: "/repos/demo",
    removedAt: null,
    baseBranch: "main",
    baseCommit: "abc1234",
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
    promotionAttemptId: null,
    promotionClaimedAt: null,
    promotionOwnerUserId: null,
    prUrl: null,
    prNumber: null,
    promotedAt: null,
    scheduledRemovalAt: null,
  });

  return runId;
}

describe("promoteRun — scratch pull_request (ADR-181 D13)", () => {
  it("publishes under the public name, opens the PR onto the locked target, and settles the dialog Done", async () => {
    const runId = seedGithubScratchRun();
    // A task-less run's `{task_key}` falls back to its run id.
    const publicBranch = `feature/run-${runId.slice(0, 8)}`;

    const res = await callPromote(runId, { mode: "pull_request" });

    expect(res).toMatchObject({
      ok: true,
      mode: "pull_request",
      pullRequestUrl: "https://github.com/org/repo/pull/77",
      prNumber: 77,
    });
    expect(assertEvidenceReady).toHaveBeenCalledWith(
      runId,
      "merge",
      expect.anything(),
    );
    expect(pushBranch).toHaveBeenCalledWith({
      projectRepoPath: "/repos/demo",
      remote: "origin",
      branch: "scratch/demo",
      remoteBranch: publicBranch,
      repositoryDigest: retryDigest("github.com/org/repo"),
      sourceCommit: "source-head-000",
    });
    expect(createOrUpdatePr).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceBranch: publicBranch,
        targetBranch: "main",
        draft: false,
      }),
    );
    expect(promoteLocalMerge).not.toHaveBeenCalled();
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "Done",
      targetBranch: "main",
      supervisorSessionId: null,
    });
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Done",
      promotedHeadSha: "source-head-000",
      mergeCommitSha: null,
    });
    expect(dbState.tables.workspaces[0]).toMatchObject({
      promotionState: "done",
      prUrl: "https://github.com/org/repo/pull/77",
      prNumber: 77,
      publishedBranch: publicBranch,
      publishedRemote: "origin",
    });
    expect(
      emitWebhookEventMock.mock.calls.map(
        (c) => (c[0] as { type: string }).type,
      ),
    ).toEqual(["run.promoted", "run.done"]);
  });

  it("refuses a scratch PR onto a target other than the locked one before any push", async () => {
    const runId = seedGithubScratchRun();

    await expectMaisterCode(
      callPromote(runId, { mode: "pull_request", targetBranch: "release" }),
      "PRECONDITION",
    );

    expect(pushBranch).not.toHaveBeenCalled();
    expect(createOrUpdatePr).not.toHaveBeenCalled();
  });
});

// =============================================================================
// a recorded PR the provider reports merged — it IS the delivery
// =============================================================================

// The PR was merged on the provider before the run was promoted or finalized.
// Squashing or pushing now would rewrite a branch the provider already merged,
// and the adapters find only open PRs, so a second PR would be attempted. The
// merged PR is finalized as it stands, when it carries the run's head.
describe("promoteRun — a recorded PR the provider reports merged", () => {
  const MERGED_AT_HEAD = {
    ...OPEN_AT_HEAD,
    state: "merged" as const,
    mergedAt: "2026-09-26T08:00:00Z",
    mergeCommitSha: "m".repeat(40),
  };

  it("finalizes it as it stands: no squash, no push, no new PR", async () => {
    const runId = seedGithubFlowRun({
      prUrl: "https://github.com/org/repo/pull/77",
      prNumber: 77,
    });

    dbState.tables.runs[0].executionPolicy = { preset: "unattended" };
    vi.mocked(getPrState).mockResolvedValue(MERGED_AT_HEAD);

    await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    });

    expect(squashRunBranch).not.toHaveBeenCalled();
    expect(pushBranch).not.toHaveBeenCalled();
    expect(createOrUpdatePr).not.toHaveBeenCalled();
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Done",
      promotedHeadSha: "source-head-000",
    });
    expect(dbState.tables.workspaces[0]).toMatchObject({
      promotionState: "done",
      prUrl: "https://github.com/org/repo/pull/77",
      prNumber: 77,
    });
  });

  it("refuses, rewriting nothing, when the worktree moved past the merged head", async () => {
    const runId = seedGithubFlowRun({
      prUrl: "https://github.com/org/repo/pull/77",
      prNumber: 77,
    });

    vi.mocked(getPrState).mockResolvedValue({
      ...MERGED_AT_HEAD,
      headSha: "older-head-00",
    });

    await expect(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "merged_pr_behind" },
    });
    expect(pushBranch).not.toHaveBeenCalled();
    expect(createOrUpdatePr).not.toHaveBeenCalled();
    expect(dbState.tables.runs[0].status).toBe("Review");
    expect(dbState.tables.workspaces[0].promotionState).toBe("failed");
  });

  // The scan saw it merged and the provider cannot be asked now: pushing again
  // is the one thing that must not happen, so the retry waits for the provider.
  it("pushes nothing when the scan saw the PR merged and the provider cannot be read", async () => {
    const runId = seedGithubFlowRun({
      prUrl: "https://github.com/org/repo/pull/77",
      prNumber: 77,
    });

    dbState.tables.workspaces[0].prState = "merged";
    vi.mocked(getPrState).mockResolvedValue({
      kind: "skip",
      transient: true,
      reason: "gh CLI not available",
    });

    await expectMaisterCode(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
      "EXECUTOR_UNAVAILABLE",
    );
    expect(pushBranch).not.toHaveBeenCalled();
    expect(createOrUpdatePr).not.toHaveBeenCalled();
    expect(dbState.tables.runs[0].status).toBe("Review");
    expect(dbState.tables.workspaces[0].promotionState).toBe("claiming");
  });

  // No scan tracks a scratch PR, so only the provider can say it was merged.
  it("finalizes a scratch run's merged PR the same way, settling the dialog", async () => {
    const runId = seedGithubScratchRun();

    Object.assign(dbState.tables.workspaces[0], {
      prUrl: "https://github.com/org/repo/pull/77",
      prNumber: 77,
    });
    vi.mocked(getPrState).mockResolvedValue(MERGED_AT_HEAD);

    await callPromote(runId, { mode: "pull_request" });

    expect(pushBranch).not.toHaveBeenCalled();
    expect(createOrUpdatePr).not.toHaveBeenCalled();
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Done");
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Done",
      promotedHeadSha: "source-head-000",
    });
  });
});

// =============================================================================
// idempotent re-promote — workspace.pr_url already set → adapter UPDATES, no dup
// =============================================================================

describe("promoteRun — idempotent re-promote (pr_url already set)", () => {
  it("re-promote with a stored pr_url calls createOrUpdatePr (UPDATE path), never creating a second PR", async () => {
    // A prior attempt stored the PR, but the run is still Review (e.g. a
    // transient finalize hiccup), so the user re-promotes.
    const runId = seedGithubFlowRun({
      prUrl: "https://github.com/org/repo/pull/77",
      prNumber: 77,
    });

    // The adapter's createOrUpdatePr is idempotent: it detects the existing PR
    // (via the provider query inside the adapter) and updates, returning the
    // SAME url/number.
    createOrUpdatePr.mockResolvedValueOnce({
      reused: true,
      url: "https://github.com/org/repo/pull/77",
      number: 77,
    });

    const res = (await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    })) as { ok: boolean; prNumber?: number | null };

    expect(res.ok).toBe(true);
    expect(res.prNumber).toBe(77);
    // Exactly one createOrUpdatePr call — a single PR, updated not duplicated.
    expect(createOrUpdatePr).toHaveBeenCalledTimes(1);
    expect(dbState.tables.workspaces[0].prUrl).toBe(
      "https://github.com/org/repo/pull/77",
    );
    expect(dbState.tables.runs[0].status).toBe("Done");
  });
});

// =============================================================================
// crash-window — PR exists upstream, pr_url unset, claim stale → re-promote
// detects via the provider query and UPDATES (single PR), finalizes Done.
// =============================================================================

describe("promoteRun — crash-window (PR upstream, pr_url unset, stale claim)", () => {
  it("re-promote of a stale claim detects the upstream PR and updates without duplicating, finalizing Done", async () => {
    // Stale `claiming` claim past the timeout (300s mock): a prior attempt
    // pushed + created the PR but crashed before storing pr_url.
    const runId = seedGithubFlowRun({
      promotionState: "claiming",
      prUrl: null,
    });

    dbState.tables.workspaces[0].promotionClaimedAt = new Date(
      Date.now() - 10 * 60_000,
    );
    dbState.tables.workspaces[0].promotionAttemptId = "crashed-token";

    // The adapter's createOrUpdatePr finds the existing PR (provider query) and
    // returns it — no duplicate create.
    createOrUpdatePr.mockResolvedValueOnce({
      reused: true,
      url: "https://github.com/org/repo/pull/77",
      number: 77,
    });

    const res = (await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    })) as { ok: boolean; prNumber?: number | null };

    expect(res.ok).toBe(true);
    expect(createOrUpdatePr).toHaveBeenCalledTimes(1);
    expect(dbState.tables.runs[0].status).toBe("Done");
    expect(dbState.tables.workspaces[0].prUrl).toBe(
      "https://github.com/org/repo/pull/77",
    );
    // The reclaim re-minted the attempt token (not the crashed one).
    expect(dbState.tables.workspaces[0].promotionAttemptId).not.toBe(
      "crashed-token",
    );
  });
});

// =============================================================================
// retryable-vs-config split — assert the CODE here; the status mapping
// (PRECONDITION→409, EXECUTOR_UNAVAILABLE→503) is pinned in route-status.test.ts.
// =============================================================================

describe("promoteRun — config failures → PRECONDITION (409), no pr_url, stays Review", () => {
  it("releases the claim before changing the branch when GitHub credentials are missing", async () => {
    const runId = seedGithubFlowRun();

    dbState.tables.runs[0].executionPolicy = { preset: "unattended" };
    preflight.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "GitHub CLI needs credentials", {
        details: { reason: "github_auth_required" },
      }),
    );

    await expect(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "github_auth_required" },
    });
    expect(squashRunBranch).not.toHaveBeenCalled();
    expect(pushBranch).not.toHaveBeenCalled();
    expect(createOrUpdatePr).not.toHaveBeenCalled();
    expect(dbState.tables.workspaces[0].promotionState).toBe("failed");
  });

  it("remote unset → PRECONDITION (no push, no PR, no pr_url)", async () => {
    const runId = seedGithubFlowRun({ repoUrl: null });

    // The remote being unconfigured surfaces as a preflight PRECONDITION.
    preflight.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "remote not configured"),
    );

    await expectMaisterCode(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
      "PRECONDITION",
    );

    expect(pushBranch).not.toHaveBeenCalled();
    expect(createOrUpdatePr).not.toHaveBeenCalled();
    expect(dbState.tables.runs[0].status).toBe("Review");
    expect(dbState.tables.workspaces[0].prUrl).toBeNull();
  });

  it("generic provider → PRECONDITION (PR mode unsupported)", async () => {
    const runId = seedGithubFlowRun({ provider: "generic", repoUrl: null });

    // selectPrAdapter throws for a generic provider.
    vi.mocked(selectPrAdapter).mockImplementationOnce(() => {
      throw new MaisterError(
        "PRECONDITION",
        "PR mode unsupported for provider",
      );
    });

    await expectMaisterCode(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
      "PRECONDITION",
    );

    expect(pushBranch).not.toHaveBeenCalled();
    expect(dbState.tables.runs[0].status).toBe("Review");
  });
});

describe("promoteRun — transient failures → EXECUTOR_UNAVAILABLE (503), no pr_url, stays Review", () => {
  it("push rejected at runtime → EXECUTOR_UNAVAILABLE, run stays Review, no pr_url", async () => {
    const runId = seedGithubFlowRun();

    vi.mocked(pushBranch).mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "push rejected (retryable)"),
    );

    await expectMaisterCode(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
      "EXECUTOR_UNAVAILABLE",
    );

    expect(createOrUpdatePr).not.toHaveBeenCalled();
    expect(dbState.tables.runs[0].status).toBe("Review");
    expect(dbState.tables.workspaces[0].prUrl).toBeNull();
    // The durable claim is NOT marked done; a same-attempt retry / stale reclaim
    // can resume (transient leaves promotion_state='claiming' per §3.2).
    expect(dbState.tables.workspaces[0].promotionState).not.toBe("done");
  });

  it("PR-API 5xx → EXECUTOR_UNAVAILABLE, run stays Review, no pr_url", async () => {
    const runId = seedGithubFlowRun();

    createOrUpdatePr.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "PR API 503 (retryable)"),
    );

    await expectMaisterCode(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
      "EXECUTOR_UNAVAILABLE",
    );

    expect(pushBranch).toHaveBeenCalledTimes(1);
    expect(createOrUpdatePr).toHaveBeenCalledTimes(1);
    expect(dbState.tables.runs[0].status).toBe("Review");
    expect(dbState.tables.workspaces[0].prUrl).toBeNull();
    expect(dbState.tables.workspaces[0].promotionState).not.toBe("done");
  });
});

// =============================================================================
// C2 squash-on-promote applies to PR mode — the squash runs pre-push and the PR
// branch is force-updated (--force-with-lease) whenever the commit policy
// squashes. The force decision is RETRY-STABLE (derived from the immutable
// policy, not the per-attempt squash result), so a reclaim after a transient
// push failure still force-updates the already-rewritten branch.
// =============================================================================

describe("promoteRun — pull_request + commits=squash_rework (C2)", () => {
  it("skips squash, push, and PR mutation when the changes are already in target", async () => {
    const runId = seedGithubFlowRun();

    dbState.tables.runs[0].executionPolicy = { preset: "unattended" };
    vi.mocked(inspectDeliveryBase).mockResolvedValueOnce({
      base: "actual-base",
      alreadyInTarget: true,
    });

    await expect(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "already_in_target" },
    });
    expect(squashRunBranch).not.toHaveBeenCalled();
    expect(pushBranch).not.toHaveBeenCalled();
    expect(createOrUpdatePr).not.toHaveBeenCalled();
    expect(dbState.tables.workspaces[0].promotionState).toBe("failed");
  });

  it("refuses to push a rewritten head whose base changed", async () => {
    const runId = seedGithubFlowRun();

    dbState.tables.runs[0].executionPolicy = { preset: "unattended" };
    vi.mocked(resolveBaseRef).mockResolvedValueOnce("old-launch-base");

    await expect(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "publication_base_changed" },
    });
    expect(pushBranch).not.toHaveBeenCalled();
  });

  it("squashes base..HEAD before the push and force-updates the PR branch", async () => {
    const runId = seedGithubFlowRun();

    // unattended preset → commits=squash_rework.
    dbState.tables.runs[0].executionPolicy = { preset: "unattended" };
    vi.mocked(squashRunBranch).mockResolvedValueOnce({
      squashed: true,
      collapsed: 3,
    });

    const res = (await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    })) as { ok: boolean };

    // History collapsed against the actual merge base, BEFORE the push.
    expect(squashRunBranch).toHaveBeenCalledWith(
      expect.objectContaining({
        worktreePath: "/wt/flow-1",
        baseCommit: "actual-base",
      }),
    );
    const squashOrder = vi.mocked(squashRunBranch).mock.invocationCallOrder[0];
    const pushOrder = vi.mocked(pushBranch).mock.invocationCallOrder[0];

    expect(squashOrder).toBeLessThan(pushOrder);

    // A rewrite happened → the (possibly already-pushed) PR branch is forced.
    expect(pushBranch).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: "maister/flow-1",
        force: true,
        // ADR-181 D4: an explicit lease read BEFORE the push (the remote ref
        // is absent here, so the lease expects it absent).
        leaseSha: null,
      }),
    );
    expect(res.ok).toBe(true);
    expect(dbState.tables.runs[0].status).toBe("Done");
  });

  // ADR-181 (C): the forced PR update would drop commits only the PR branch
  // has, so the guard runs BEFORE the squash rewrites anything, keeps the
  // target's commits, and the push leases exactly the head it checked — one
  // read, no second look.
  it("asks the publication guard before the squash, and leases exactly the head it checked", async () => {
    const runId = seedGithubFlowRun();
    const head = "f".repeat(40);

    dbState.tables.runs[0].executionPolicy = { preset: "unattended" };
    vi.mocked(remoteBranchHead).mockResolvedValue(head);
    vi.mocked(squashRunBranch).mockResolvedValueOnce({
      squashed: true,
      collapsed: 2,
    });

    await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    });

    expect(assertPushKeepsPublication).toHaveBeenCalledWith(
      expect.objectContaining({
        localBranch: "maister/flow-1",
        remote: "origin",
        remoteHead: head,
        keptRefs: ["main", "refs/remotes/origin/main"],
      }),
    );
    const guardOrder = vi.mocked(assertPushKeepsPublication).mock
      .invocationCallOrder[0];
    const squashOrder = vi.mocked(squashRunBranch).mock.invocationCallOrder[0];

    expect(guardOrder).toBeLessThan(squashOrder);
    expect(remoteBranchHead).toHaveBeenCalledTimes(1);
    expect(pushBranch).toHaveBeenCalledWith(
      expect.objectContaining({ force: true, leaseSha: head }),
    );
  });

  it("rewrites nothing and releases the claim when the guard refuses", async () => {
    const runId = seedGithubFlowRun();

    dbState.tables.runs[0].executionPolicy = { preset: "unattended" };
    vi.mocked(remoteBranchHead).mockResolvedValue("f".repeat(40));
    vi.mocked(assertPushKeepsPublication).mockRejectedValueOnce(
      new PublicationDivergedError({
        remoteHead: "f".repeat(40),
        remoteRef: "origin/feature/DEMO-5-ship-it",
        remoteOnlyCommits: 1,
      }),
    );

    await expect(
      callPromote(runId, {
        mode: "pull_request",
        reviewedTargetCommit: "tip00000",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "publication_diverged" },
    });
    expect(squashRunBranch).not.toHaveBeenCalled();
    expect(pushBranch).not.toHaveBeenCalled();
    expect(dbState.tables.workspaces[0].promotionState).toBe("failed");
  });

  it("asks nothing for a promotion that does not force (keep_all)", async () => {
    const runId = seedGithubFlowRun();

    await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    });

    expect(assertPushKeepsPublication).not.toHaveBeenCalled();
  });

  it("still force-pushes when this attempt's squash is a no-op under a squash policy (retry-stable)", async () => {
    // A prior attempt already squashed; this attempt's squash is a ≤1-commit
    // no-op. The force decision is policy-derived, so it MUST stay true — a
    // result-derived decision would drop force and risk a non-fast-forward.
    const runId = seedGithubFlowRun();

    dbState.tables.runs[0].executionPolicy = { preset: "unattended" };
    vi.mocked(squashRunBranch).mockResolvedValueOnce({
      squashed: false,
      collapsed: 0,
      reason: "no-commits",
    });

    await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    });

    expect(pushBranch).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "maister/flow-1", force: true }),
    );
  });

  it("never force-pushes for a non-squash policy (keep_all → plain push)", async () => {
    const runId = seedGithubFlowRun();

    // No executionPolicy → keep_all → squashRunBranch never called, no force.
    await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    });

    expect(squashRunBranch).not.toHaveBeenCalled();

    const pushArg = vi.mocked(pushBranch).mock.calls[0][0] as {
      force?: boolean;
    };

    expect(pushArg.force).toBeUndefined();
  });

  it("reclaim after a transient push failure still force-pushes the squashed branch (Codex regression)", async () => {
    // The exact retry hazard: attempt 1 squashes + pushes, push throws
    // EXECUTOR_UNAVAILABLE (claim LEFT claiming, remote not updated). The claim
    // goes stale; a reclaim re-mints the attempt, the squash is now a no-op
    // (branch already rewritten), and the PR push MUST still force-update the
    // remote (which may hold the old unsquashed history) — no non-fast-forward.
    const runId = seedGithubFlowRun({
      promotionState: "claiming",
      prUrl: null,
    });

    dbState.tables.runs[0].executionPolicy = { preset: "unattended" };
    // Stale claim (past the 300s mock timeout) from the crashed first attempt.
    dbState.tables.workspaces[0].promotionClaimedAt = new Date(
      Date.now() - 10 * 60_000,
    );
    dbState.tables.workspaces[0].promotionAttemptId = "crashed-token";
    // The reclaim's squash is a no-op — attempt 1 already rewrote base..HEAD.
    vi.mocked(squashRunBranch).mockResolvedValueOnce({
      squashed: false,
      collapsed: 0,
      reason: "no-commits",
    });

    const res = (await callPromote(runId, {
      mode: "pull_request",
      reviewedTargetCommit: "tip00000",
    })) as { ok: boolean };

    expect(pushBranch).toHaveBeenCalledWith(
      expect.objectContaining({ branch: "maister/flow-1", force: true }),
    );
    expect(res.ok).toBe(true);
    expect(dbState.tables.runs[0].status).toBe("Done");
  });
});
