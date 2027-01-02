// ADR-181 D4 (RED 7): publish pushes the internal branch under a PUBLIC name.
// Real git (bare remote + parent clone + run worktree) and real Postgres; only
// the session and the project-role check are stubbed. Every assertion reads an
// OUTCOME — the bare remote's refs, the worktree's git config, the workspace row —
// never the push argv.

import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { ProjectDeliveryPolicyRestrictions } from "@/lib/runs/delivery-policy";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { createTask } from "@/lib/services/tasks";
import { retryDigest } from "@/lib/agents/retry-digest";
import { publicationRepositoryDigest, pushBranch } from "@/lib/worktree/remotes";
import { MaisterError } from "@/lib/errors";
import {
  artifactInstances,
  projectMembers,
  projects,
  runs,
  scratchRuns,
  taskExternalSources,
  tasks,
  users,
  workspaces,
} from "@/lib/db/schema";
import { deliverRunIfAutoReady } from "@/lib/runs/auto-delivery";
import { promoteRun } from "@/lib/runs/promote";
import { loadGitState } from "@/lib/workbench-git/read-model";
import { openPullRequest } from "@/lib/workbench-git/service";
import { poll } from "@/test-support/durable-workers-ledger";
import { operationalContractFixture } from "@/test-support/operational-agent";
import { expectWebPostReceipt } from "@/test-support/web-api-contract";
import {
  addIgnoredNestedCheckout,
  addRunWorktree,
  advanceRemoteBranch,
  commitFile,
  gitConfigValue,
  gitIn,
  initRepoWithBareRemote,
  remoteHead,
  type BareRemoteRepo,
} from "@/test-support/git-remote-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  clearWorkbenchGitTables,
  seedWorkbenchRun,
  type WorkbenchRunSeed,
  workspaceRow,
} from "@/test-support/workbench-git-seed";

const remoteBranchHeadRef = vi.hoisted(() => ({
  impl: null as
    | null
    | ((
        ...args: Parameters<
          typeof import("@/lib/worktree/remotes").remoteBranchHead
        >
      ) => ReturnType<
        typeof import("@/lib/worktree/remotes").remoteBranchHead
      >),
  fn: vi.fn(
    (
      ...args: Parameters<
        typeof import("@/lib/worktree/remotes").remoteBranchHead
      >
    ) => {
      if (!remoteBranchHeadRef.impl) {
        throw new Error("remoteBranchHead actual implementation not loaded");
      }

      return remoteBranchHeadRef.impl(...args);
    },
  ),
}));

vi.mock("@/lib/worktree/remotes", async (orig) => {
  const actual = await orig<typeof import("@/lib/worktree/remotes")>();

  remoteBranchHeadRef.impl = actual.remoteBranchHead;

  return { ...actual, remoteBranchHead: remoteBranchHeadRef.fn };
});

vi.mock("@/lib/worktree", async (orig) => {
  const actual = await orig<typeof import("@/lib/worktree")>();

  remoteBranchHeadRef.impl ??= actual.remoteBranchHead;

  return { ...actual, remoteBranchHead: remoteBranchHeadRef.fn };
});

let db: StartedPostgresTestDb["db"];

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", async (orig) => ({
  ...(await orig<typeof import("@/lib/authz")>()),
  requireActiveSession: vi.fn(async () => ({ id: "user-1" })),
  requireProjectAction: vi.fn(async () => undefined),
  requireProjectActionForUser: vi.fn(async () => undefined),
}));

const { remoteBranchHead } = await import("@/lib/worktree");
const { exportWorkbenchBranch } =
  await import("@/lib/workbench-lifecycle/service");

let testDatabase: StartedPostgresTestDb;
let root: string;
let repo: BareRemoteRepo;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "workbench_git_publish_test",
  });
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  await clearWorkbenchGitTables(testDatabase.pool);
  await db
    .insert(users)
    .values({
      id: "user-1",
      email: "user-1@example.invalid",
      role: "admin",
      mustChangePassword: false,
    })
    .onConflictDoNothing();
  root = await mkdtemp(join(tmpdir(), "wg-publish-"));
  repo = await initRepoWithBareRemote(root);
  vi.mocked(remoteBranchHead).mockClear();
});

afterEach(async () => {
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
});

async function seeded(
  opts: { taskTitle?: string; status?: WorkbenchRunSeed["status"] } = {},
) {
  const branch = `maister/task-${Math.random().toString(36).slice(2)}/attempt-2`;
  const worktree = await addRunWorktree(root, repo.parent, branch);
  const seed = await seedWorkbenchRun(db, {
    parentRepoPath: repo.parent,
    worktreePath: worktree,
    branch,
    baseCommit: repo.baseSha,
    status: opts.status ?? "Failed",
    taskKey: "ABC",
    task: { number: 12, title: opts.taskTitle ?? "Fix login redirect" },
  });

  return { ...seed, branch, worktree };
}

function publish(
  runId: string,
  over: { branchName?: string | null; expectedHead?: string } = {},
) {
  const common = {
    remote: "origin",
    branchName: over.branchName ?? null,
    snapshotDirty: false,
    commitMessage: null,
  };

  // A force is always bound to the head the operator confirmed replacing.
  return exportWorkbenchBranch(
    runId,
    over.expectedHead !== undefined
      ? { ...common, force: true, expectedHead: over.expectedHead }
      : common,
  );
}

async function seedParkedScratch() {
  const branch = "maister/private-scratch";
  const worktree = await addRunWorktree(root, repo.parent, branch);
  const run = await seedWorkbenchRun(db, {
    parentRepoPath: repo.parent,
    worktreePath: worktree,
    branch,
    baseCommit: repo.baseSha,
    status: "Failed",
    runKind: "scratch",
    task: null,
    scratch: { createdByUserId: "user-1" },
  });

  await commitFile(worktree, "private.txt", "private", "Add private notes");

  return run;
}

async function retainPrivateScratchContext(runId: string): Promise<void> {
  await db
    .update(scratchRuns)
    .set({ visibility: "private", personalMemoryProtectedAt: new Date() })
    .where(eq(scratchRuns.runId, runId));
}

it("blocks Git delivery of a Scratch that retained private memory", async () => {
  const run = await seedParkedScratch();
  const lifecycle = await import("@/lib/workbench-lifecycle/service");
  const git = await import("@/lib/workbench-git/service");
  const { finalizeParkedPullRequest } = await import("@/lib/runs/promote");
  const ctx = {
    sessionUser: { id: "user-1" },
    authorize: async () => undefined,
  };

  await retainPrivateScratchContext(run.runId);
  const state = await loadGitState({
    runId: run.runId,
    viewerUserId: "user-1",
    origin: "http://localhost:3000",
  });

  for (const id of ["exportBranch", "openPr", "finalizePr"])
    expect(state.actions).toContainEqual({
      id,
      enabled: false,
      disabledReason: "scratch-personal-memory-protected",
    });
  const before = await gitIn(repo.remote, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
  ]);

  for (const action of [
    () => publish(run.runId, { branchName: "protected-scratch" }),
    () =>
      lifecycle.createWorkbenchHandoffBranch(run.runId, {
        remote: "origin",
        handoffBranch: "protected-handoff",
      }),
    () =>
      git.openPullRequest(run.runId, {}, { origin: "http://localhost:3000" }),
    () => git.finalizePullRequestRun(run.runId, {}),
    () =>
      finalizeParkedPullRequest({
        runId: run.runId,
        ctx,
        db,
      }),
  ])
    await expect(action()).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "scratch_personal_memory_protected" },
    });

  expect(
    await gitIn(repo.remote, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
    ]),
  ).toBe(before);
  expect(await workspaceRow(db, run.workspaceId)).toMatchObject({
    publishedBranch: null,
    prUrl: null,
    promotionState: "none",
    lifecycleOperationState: "none",
  });
});

it("rechecks a Scratch protection change after the branch publication claim", async () => {
  const run = await seedParkedScratch();

  vi.mocked(remoteBranchHead).mockImplementationOnce(async () => {
    expect(await workspaceRow(db, run.workspaceId)).toMatchObject({
      lifecycleOperationName: "exportBranch",
      lifecycleOperationState: "claiming",
    });
    await retainPrivateScratchContext(run.runId);

    return null;
  });

  await expect(
    publish(run.runId, { branchName: "late-protection" }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "scratch_personal_memory_protected" },
  });
  expect(await remoteHead(repo.remote, "late-protection")).toBeNull();
  expect(await workspaceRow(db, run.workspaceId)).toMatchObject({
    publishedBranch: null,
    lifecycleOperationState: "failed",
  });
});

async function seedBranchDelivery() {
  const run = await seeded({ status: "Review" });
  const userId = `user-${run.runId}`;

  await db
    .insert(users)
    .values({
      id: userId,
      email: `${userId}@example.invalid`,
      accountStatus: "active",
      mustChangePassword: false,
    });
  await db
    .insert(projectMembers)
    .values({ projectId: run.projectId, userId, role: "member" });
  await db
    .update(runs)
    .set({
      createdByUserId: userId,
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        trigger: "auto_on_ready",
        push: "on_success",
        targetBranch: "main",
      },
    })
    .where(eq(runs.id, run.runId));

  return {
    ...run,
    retry: () =>
      promoteRun(
        run.runId,
        {},
        {
          sessionUser: { id: userId },
          authorize: async () => undefined,
        },
        db,
      ),
  };
}

describe("publish branch delivery", () => {
  const branch = "feature/ABC-12-fix-login-redirect";

  it("changes only the reviewed remote ref on creation, update and rejected lease", async () => {
    const run = await seeded({ status: "Review" });
    const refs = () => gitIn(repo.remote, ["for-each-ref", "--format=%(refname) %(objectname)"]);
    const initial = await refs();
    const head = await gitIn(run.worktree, ["rev-parse", "HEAD"]);
    const request = {
      projectRepoPath: repo.parent, remote: "origin", branch: run.branch, remoteBranch: "assignment",
      repositoryDigest: await publicationRepositoryDigest(repo.parent, "origin"),
    };
    const expected = (commit: string) => `refs/heads/assignment ${commit}\n${initial}`;

    expect(request.repositoryDigest).toBeTruthy();
    await gitIn(repo.parent, ["config", "push.followTags", "true"]);
    await gitIn(repo.parent, ["config", "push.recurseSubmodules", "on-demand"]);
    await gitIn(repo.parent, ["tag", "-a", "unrelated", "-m", "not reviewed", head]);
    await pushBranch({ ...request, sourceCommit: head, force: true, leaseSha: null });
    expect(await refs()).toBe(expected(head));

    const next = await commitFile(run.worktree, "fix.txt", "next", "correction");

    await expect(pushBranch({ ...request, sourceCommit: next, requireExistingLeaseSha: repo.baseSha }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(await refs()).toBe(expected(head));
    await pushBranch({ ...request, sourceCommit: next, requireExistingLeaseSha: head });
    expect(await refs()).toBe(expected(next));
  });

  it.each(["with suffix", "without suffix"])(
    "pins local Git publication %s across an origin change to another bare repository",
    async (direction) => {
      const unsuffixed = repo.remote.slice(0, -4);
      const [approved, other] = direction === "with suffix"
        ? [repo.remote, unsuffixed] : [unsuffixed, repo.remote];
      const pointAt = (path: string) =>
        gitIn(repo.parent, ["remote", "set-url", "origin", pathToFileURL(path).href]);

      await gitIn(root, ["clone", "--bare", repo.remote, unsuffixed]);
      const run = await seeded({ status: "Review" });

      await pointAt(approved);
      await publish(run.runId, { branchName: branch });
      const { branchDelivery } = await workspaceRow(db, run.workspaceId);
      const prior = branchDelivery?.publishedSource;

      if (!prior) throw new Error("Missing initial publication");
      const candidate = await commitFile(run.worktree, "next.txt", "next", "correction");
      const update = {
        projectRepoPath: repo.parent, remote: "origin", branch: run.branch, remoteBranch: branch,
        sourceCommit: candidate, requireExistingLeaseSha: prior.head, repositoryDigest: prior.repositoryDigest,
      };
      const changed = { details: { reason: "repository_identity_mismatch" } };

      await pointAt(other);
      await gitIn(repo.parent, ["push", "origin", `${prior.head}:refs/heads/${branch}`]);
      await expect(pushBranch(update)).rejects.toMatchObject(changed);
      await expect(remoteBranchHead({ ...update, branch })).rejects.toMatchObject(changed);
      expect(await remoteHead(other, branch)).toBe(prior.head);
      expect(await remoteHead(approved, branch)).toBe(prior.head);

      await pointAt(approved);
      // Pre-fix file URL receipts represented both destinations by this same digest.
      await expect(pushBranch({ ...update, repositoryDigest: retryDigest(unsuffixed) }))
        .rejects.toMatchObject(changed);
      await pushBranch(update);
      expect(await remoteHead(approved, branch)).toBe(candidate);
      expect(await remoteHead(other, branch)).toBe(prior.head);
    },
  );

  it("refuses an upstream tracking main before PR promotion can push the protected ref", async () => {
    const run = await seeded({ status: "Review" });

    await commitFile(run.worktree, "work.txt", "unreviewed", "candidate");
    await gitIn(run.worktree, ["branch", "--set-upstream-to=origin/main", run.branch]);
    const adapters = await import("@/lib/workbench-git/pull-request");
    const preflight = vi.spyOn(adapters, "preflightedPrAdapter").mockResolvedValue({
      preflight: async () => undefined,
      createOrUpdatePr: async () => { throw new Error("protected branch was pushed"); },
    });

    try {
      await expect(
        promoteRun(
          run.runId,
          { mode: "pull_request", reviewedTargetCommit: repo.baseSha },
          { sessionUser: { id: "user-1" }, authorize: async () => undefined },
          db,
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "protected_publication_target" },
      });
      expect(await remoteHead(repo.remote, "main")).toBe(repo.baseSha);
      expect((await workspaceRow(db, run.workspaceId)).publishedBranch).toBeNull();
    } finally {
      preflight.mockRestore();
    }
  });

  it("rejects requested, forced and inherited integration branches before Workbench publication", async () => {
    const run = await seeded({ status: "Review" });

    await commitFile(run.worktree, "unreviewed.txt", "blocked", "unreviewed");
    const refusal = { code: "PRECONDITION", details: { reason: "protected_publication_target" } };

    await expect(publish(run.runId, { branchName: "main" })).rejects.toMatchObject(refusal);
    await expect(publish(run.runId, { branchName: "main", expectedHead: repo.baseSha })).rejects.toMatchObject(refusal);
    await gitIn(run.worktree, ["branch", "--set-upstream-to=origin/main", run.branch]);
    await expect(publish(run.runId)).rejects.toMatchObject(refusal);
    expect(await remoteHead(repo.remote, "main")).toBe(repo.baseSha);
    expect((await workspaceRow(db, run.workspaceId)).publishedBranch).toBeNull();
  });

  it("does not mistake a nested branch for the approved remote ref", async () => {
    await gitIn(repo.parent, ["push", "origin", "main:refs/heads/team/cart"]);
    expect(await remoteBranchHead({
      projectRepoPath: repo.parent, remote: "origin", branch: "cart",
    })).toBeNull();
  });

  it("refuses foreign publication requests before parsing and bounds local branch exports", async () => {
    const run = await seeded({ status: "Review" });
    const routes = [
      await import("@/app/api/runs/[runId]/pr/route"),
      await import("@/app/api/runs/[runId]/export-branch/route"),
    ];

    for (const route of routes) {
      for (const origin of [null, "https://other.example"]) {
        const response = await route.POST(
          new Request(`http://localhost/api/runs/${run.runId}`, {
            method: "POST",
            headers: origin ? { origin } : {},
            body: "{",
          }),
          { params: Promise.resolve({ runId: run.runId }) },
        );

        expect(response.status).toBe(403);
      }
    }
    const origin = new URL(process.env.AUTH_URL || "http://localhost").origin;
    const response = await routes[1].POST(
      new Request(`${origin}/api/runs/${run.runId}/export-branch`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ commitMessage: "x".repeat(16 * 1024) }),
      }),
      { params: Promise.resolve({ runId: run.runId }) },
    );
    const body = await response.json();

    expect(response.status).toBe(413);
    expect(body).toMatchObject({ details: { reason: "json_body_too_large" } });
    expectWebPostReceipt("/api/runs/{runId}/export-branch", response, body);
    expect((await workspaceRow(db, run.workspaceId)).publishedBranch).toBeNull();
  });

  it("rechecks a generated closing reference after provider lookup for a retained failed Run", async () => {
    const run = await seeded({ status: "Failed" });
    const taskId = run.taskId;

    if (!taskId) throw new Error("Expected a task-backed Run");
    await commitFile(
      run.worktree,
      "retained.txt",
      "retained",
      "failed attempt",
    );
    await publish(run.runId);
    await db
      .update(projects)
      .set({ provider: "github", repoUrl: "https://github.com/acme/app.git" })
      .where(eq(projects.id, run.projectId));
    await db.insert(taskExternalSources).values({
      id: crypto.randomUUID(),
      projectId: run.projectId,
      taskId,
      sourceKind: "github",
      sourceInstance: "github.com",
      scopeKey: "acme/app",
      externalId: "42",
      externalKey: "#42",
      externalUrl: "https://github.com/acme/app/issues/42",
      origin: "manual",
      createdByActorType: "user",
    });
    const adapters = await import("@/lib/workbench-git/pull-request");
    const preflight = vi
      .spyOn(adapters, "preflightedPrAdapter")
      .mockResolvedValue({
        preflight: async () => undefined,
        createOrUpdatePr: async (request) => {
          expect(request.body).toContain("Closes acme/app#42");
          await db
            .update(tasks)
            .set({ targetRevision: 1, targetSource: "explicit" })
            .where(eq(tasks.id, taskId));
          await request.beforeWrite?.();
          throw new Error(
            "A stale closing reference reached the provider write",
          );
        },
      });

    try {
      await expect(
        openPullRequest(run.runId, {}, { origin: "http://localhost" }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "closing_reference_changed" },
      });
      expect((await workspaceRow(db, run.workspaceId)).prUrl).toBeNull();
    } finally {
      preflight.mockRestore();
    }
  });

  it("refuses a disallowed workbench PR target or strategy before provider preflight", async () => {
    const { POST } = await import("@/app/api/runs/[runId]/pr/route");
    const adapters = await import("@/lib/workbench-git/pull-request");
    const preflight = vi.spyOn(adapters, "preflightedPrAdapter");
    const run = await seeded({ status: "Review" });

    try {
      await commitFile(run.worktree, "pr.txt", "change", "review PR target");
      await publish(run.runId);
      await gitIn(repo.parent, ["branch", "release", "main"]);
      const policies: ProjectDeliveryPolicyRestrictions[] = [
        { allowedTargetBranches: ["main"] },
        { allowedStrategies: ["merge"] },
      ];

      for (const restrictions of policies) {
        await db
          .update(projects)
          .set({ deliveryPolicyRestrictions: restrictions })
          .where(eq(projects.id, run.projectId));
        const response = await POST(
          new Request(`http://localhost/api/runs/${run.runId}/pr`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: new URL(process.env.AUTH_URL || "http://localhost").origin },
            body: JSON.stringify({ targetBranch: "release" }),
          }),
          { params: Promise.resolve({ runId: run.runId }) },
        );

        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({
          details: { reason: "delivery_policy_restricted" },
        });
      }
      expect(preflight).not.toHaveBeenCalled();
      expect((await workspaceRow(db, run.workspaceId)).prUrl).toBeNull();
    } finally {
      preflight.mockRestore();
    }
  });

  it("waits for review evidence and delivers to a Git-only remote", async () => {
    const run = await seedBranchDelivery();
    const noteId = `review-note-${run.runId}`;
    const head = await gitIn(run.worktree, ["rev-parse", "HEAD"]);

    await gitIn(repo.parent, ["remote", "rename", "origin", "delivery"]);
    await db.insert(artifactInstances).values({
      id: noteId,
      runId: run.runId,
      artifactDefId: "review-note",
      kind: "human_note",
      producer: "human",
      locator: { kind: "inline", text: "Approved" },
      requiredFor: ["review"],
      validity: "stale",
    });
    await expect(run.retry()).rejects.toThrow("evidence not ready");
    expect(await remoteHead(repo.remote, branch)).toBeNull();

    await db
      .update(artifactInstances)
      .set({ validity: "current" })
      .where(eq(artifactInstances.id, noteId));
    await deliverRunIfAutoReady(run.runId, db);

    expect(await remoteHead(repo.remote, branch)).toBe(head);
    expect(await remoteHead(repo.remote, "main")).toBe(repo.baseSha);
    expect(await remoteHead(repo.remote, run.branch)).toBeNull();
    expect(await workspaceRow(db, run.workspaceId)).toMatchObject({
      publishedBranch: branch,
      publishedRemote: "delivery",
      promotionState: "done",
      promotionMode: "publish_branch",
      prUrl: null,
    });
    const [delivered] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, run.runId));

    expect(delivered).toMatchObject({ status: "Done", mergeCommitSha: null });
  });

  it("reclaims an interrupted push using its saved destination and preserves later remote commits", async () => {
    const run = await seedBranchDelivery();

    // The remote write landed, but the process stopped before updating the
    // local upstream and before recording delivery.
    await gitIn(repo.parent, [
      "push",
      "origin",
      `refs/heads/${run.branch}:refs/heads/${branch}`,
    ]);
    const remoteCommit = await advanceRemoteBranch(root, repo.remote, branch);

    await db
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionClaimedAt: new Date(0),
        branchDelivery: {
          target: { remote: "origin", remoteBranch: branch },
          error: null,
        },
      })
      .where(eq(workspaces.id, run.workspaceId));
    await db
      .update(projects)
      .set({ publicBranchTemplate: "other/{task_key}" })
      .where(eq(projects.id, run.projectId));

    await expect(run.retry()).rejects.toThrow("git push");
    expect(await remoteHead(repo.remote, branch)).toBe(remoteCommit);
    expect(await remoteHead(repo.remote, "other/ABC-12")).toBeNull();
    expect(await workspaceRow(db, run.workspaceId)).toMatchObject({
      promotionState: "failed",
      publishedBranch: null,
      branchDelivery: {
        target: { remote: "origin", remoteBranch: branch },
        error: expect.stringContaining("git push"),
      },
    });

    await gitIn(run.worktree, ["fetch", "origin"]);
    await gitIn(run.worktree, ["merge", "--ff-only", `origin/${branch}`]);
    await expect(run.retry()).resolves.toMatchObject({
      mode: "publish_branch",
      publication: { remote: "origin", remoteBranch: branch },
    });
    expect(await remoteHead(repo.remote, branch)).toBe(remoteCommit);
    expect(await workspaceRow(db, run.workspaceId)).toMatchObject({
      promotionState: "done",
      publishedBranch: branch,
      branchDelivery: { error: null },
    });
  });
});

type PushRefusal = MaisterError & {
  pushRejected?: string;
  canForce?: boolean;
  remoteHead?: string | null;
  remoteRef?: string;
};

async function refusal(p: Promise<unknown>): Promise<PushRefusal> {
  const err = await p.then(
    () => {
      throw new Error("expected a refusal");
    },
    (e: unknown) => e,
  );

  expect(err).toBeInstanceOf(MaisterError);

  return err as PushRefusal;
}

describe("publish under a public branch name", () => {
  it.each([
    "company",
    "record",
    "project",
    "agent_memory",
    "foreign_context",
    "unknown",
  ] as const)(
    "IT-CBE-06 native %s sources cannot escape through project Git publication",
    async (sourceKind) => {
      const run = await seeded({ status: "Review" });
      const restriction: KnowledgeAccessRestriction =
        sourceKind === "company"
          ? { kind: "company", companyId: "retained-company" }
          : sourceKind === "record"
            ? { kind: "record", recordId: "retained-private-assertion" }
            : sourceKind === "project"
              ? { kind: "project", projectId: run.projectId }
              : sourceKind === "agent_memory"
                ? {
                    kind: "agent_memory",
                    projectId: run.projectId,
                    agentId: "private-role",
                  }
                : { kind: "project_context", projectId: "foreign-project" };

      await testDatabase.pool.query(
        "UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1",
        [
          run.runId,
          JSON.stringify({
            schemaVersion: 1,
            state: sourceKind === "unknown" ? "unknown" : "complete",
            generation: 1,
            restrictions: sourceKind === "unknown" ? [] : [restriction],
          }),
        ],
      );
      const before = await gitIn(repo.remote, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
      ]);

      await expect(publish(run.runId)).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "native_publication_source_policy" },
      });
      expect(
        await gitIn(repo.remote, [
          "for-each-ref",
          "--format=%(refname) %(objectname)",
        ]),
      ).toBe(before);
      expect(
        (await workspaceRow(db, run.workspaceId)).publishedBranch,
      ).toBeNull();
    },
  );

  it("IT-CBE-06 native destination project context retains the existing authorized publish path", async () => {
    const run = await seeded();

    await testDatabase.pool.query(
      "UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1",
      [
        run.runId,
        JSON.stringify({
          schemaVersion: 1,
          state: "complete",
          generation: 1,
          restrictions: [{ kind: "project_context", projectId: run.projectId }],
        }),
      ],
    );
    const result = await publish(run.runId);

    expect(
      await remoteHead(repo.remote, result.publishedBranch),
    ).not.toBeNull();
  });

  it("IT-CBE-06 native private capture fences every repository delivery entry and preserves local cleanup without Brain reads", async () => {
    const run = await seeded({ status: "Review" });

    await commitFile(
      run.worktree,
      "private-diagnostic.txt",
      "Restricted diagnostic conclusion\n",
      "retain diagnostic fixture",
    );
    await testDatabase.pool.query(
      "UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1",
      [
        run.runId,
        JSON.stringify({
          schemaVersion: 1,
          state: "complete",
          generation: 1,
          restrictions: [
            { kind: "record", recordId: "retained-private-assertion" },
          ],
        }),
      ],
    );
    const lifecycle = await import("@/lib/workbench-lifecycle/service");
    const services = await import("@/lib/workbench-git/service");
    const { promoteRun, finalizeParkedPullRequest } =
      await import("@/lib/runs/promote");
    const { syncRunTarget } = await import("@/lib/runs/sync-target");
    const ctx = {
      sessionUser: { id: "user-1" },
      authorize: async () => undefined,
    };
    const before = await gitIn(repo.remote, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
    ]);

    for (const action of [
      () =>
        lifecycle.createWorkbenchHandoffBranch(run.runId, {
          remote: "origin",
          handoffBranch: "restricted-handoff",
        }),
      () =>
        services.openPullRequest(
          run.runId,
          {},
          { origin: "http://localhost:3000" },
        ),
      () => services.finalizePullRequestRun(run.runId, {}),
      () => promoteRun(run.runId, { mode: "local_merge" }, ctx, db),
      () =>
        finalizeParkedPullRequest({
          runId: run.runId,
          ctx,
          db,
        }),
      () =>
        syncRunTarget({
          runId: run.runId,
          actor: { type: "user", id: "user-1" },
          agent: false,
          push: true,
          db,
        }),
    ])
      await expect(action()).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "native_publication_source_policy" },
      });
    expect(
      await gitIn(repo.remote, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
      ]),
    ).toBe(before);
    await testDatabase.pool.query(
      "UPDATE runs SET status='Failed',ended_at=now() WHERE id=$1",
      [run.runId],
    );
    const previousArchivePush = process.env.MAISTER_GC_ARCHIVE_PUSH;
    const previousWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;

    process.env.MAISTER_GC_ARCHIVE_PUSH = "true";
    process.env.MAISTER_WORKTREES_ROOT = root;
    try {
      const archived = await lifecycle.archiveWorkbench(run.runId);

      expect(archived).toMatchObject({
        ok: true,
        workspaceRemoved: true,
        archived: true,
      });
      expect(
        await gitIn(repo.parent, [
          "rev-parse",
          `refs/heads/maister/archive/${run.runId}`,
        ]),
      ).not.toBe("");
      expect(
        await remoteHead(repo.remote, `maister/archive/${run.runId}`),
      ).toBeNull();
    } finally {
      if (previousArchivePush === undefined)
        delete process.env.MAISTER_GC_ARCHIVE_PUSH;
      else process.env.MAISTER_GC_ARCHIVE_PUSH = previousArchivePush;
      if (previousWorktreesRoot === undefined)
        delete process.env.MAISTER_WORKTREES_ROOT;
      else process.env.MAISTER_WORKTREES_ROOT = previousWorktreesRoot;
    }
  });

  it("IT-CBE-06 publication rechecks native source growth after its remote-head wait", async () => {
    const run = await seeded();
    const restriction = { kind: "project_context", projectId: run.projectId };

    await testDatabase.pool.query(
      "UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1",
      [
        run.runId,
        JSON.stringify({
          schemaVersion: 1,
          state: "complete",
          generation: 1,
          restrictions: [restriction],
        }),
      ],
    );
    vi.mocked(remoteBranchHead).mockImplementationOnce(async () => {
      await testDatabase.pool.query(
        "UPDATE runs SET knowledge_access=$2::jsonb WHERE id=$1",
        [
          run.runId,
          JSON.stringify({
            schemaVersion: 1,
            state: "complete",
            generation: 2,
            restrictions: [
              restriction,
              { kind: "record", recordId: "newly-consumed-source" },
            ],
          }),
        ],
      );

      return null;
    });
    await expect(publish(run.runId)).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "native_publication_source_policy" },
    });
    expect(
      await remoteHead(repo.remote, "feature/ABC-12-fix-login-redirect"),
    ).toBeNull();
    expect(
      (await workspaceRow(db, run.workspaceId)).publishedBranch,
    ).toBeNull();
  });

  it("IT-CBE-06 retention GC preserves and removes native restricted work locally with archive push configured", async () => {
    const run = await seeded({ status: "Failed" });

    await commitFile(
      run.worktree,
      "private-diagnostic.txt",
      "Protected diagnostic output\n",
      "retain GC diagnostic fixture",
    );
    await testDatabase.pool.query(
      "UPDATE runs SET ended_at=now()-interval '365 days',knowledge_access=$2::jsonb WHERE id=$1",
      [
        run.runId,
        JSON.stringify({
          schemaVersion: 1,
          state: "unknown",
          generation: 1,
          restrictions: [{ kind: "record", recordId: "deleted-source" }],
        }),
      ],
    );
    await testDatabase.pool.query(
      "UPDATE workspaces SET scheduled_removal_at=now()-interval '1 minute' WHERE id=$1",
      [run.workspaceId],
    );
    const previousArchivePush = process.env.MAISTER_GC_ARCHIVE_PUSH;
    const previousWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;

    process.env.MAISTER_GC_ARCHIVE_PUSH = "true";
    process.env.MAISTER_WORKTREES_ROOT = root;
    try {
      const { runWorkspaceGcSweep } = await import("@/lib/gc/workspace-gc");
      const summary = await runWorkspaceGcSweep({
        db,
        resolveBaseRef: async () => repo.baseSha,
      });

      expect(summary).toMatchObject({
        scanned: 1,
        pruned: 1,
        failed: 0,
        skippedUnpreserved: 0,
      });
      expect(
        (await workspaceRow(db, run.workspaceId)).removedAt,
      ).not.toBeNull();
      expect(
        await gitIn(repo.parent, [
          "rev-parse",
          `refs/heads/maister/archive/${run.runId}`,
        ]),
      ).not.toBe("");
      expect(
        await remoteHead(repo.remote, `maister/archive/${run.runId}`),
      ).toBeNull();
    } finally {
      if (previousArchivePush === undefined)
        delete process.env.MAISTER_GC_ARCHIVE_PUSH;
      else process.env.MAISTER_GC_ARCHIVE_PUSH = previousArchivePush;
      if (previousWorktreesRoot === undefined)
        delete process.env.MAISTER_WORKTREES_ROOT;
      else process.env.MAISTER_WORKTREES_ROOT = previousWorktreesRoot;
    }
  });

  it("IT-OPL-04 refuses operational delivery at service boundaries before any repository or provider mutation", async () => {
    const branch = "maister/operational";
    const worktree = await addRunWorktree(root, repo.parent, branch);
    const seed = await seedWorkbenchRun(db, {
      parentRepoPath: repo.parent,
      worktreePath: worktree,
      branch,
      baseCommit: repo.baseSha,
      status: "Running",
      runKind: "agent",
      agentKind: "operational",
      agentWorkspace: "worktree",
      resultContract: operationalContractFixture(),
    });
    const { finalizeAgentRun } = await import("@/lib/agents/finalization");

    await finalizeAgentRun(seed.runId, "Failed", { db });
    const lifecycle = await import("@/lib/workbench-lifecycle/service");
    const services = await import("@/lib/workbench-git/service");
    const { promoteRun } = await import("@/lib/runs/promote");
    const { syncRunTarget } = await import("@/lib/runs/sync-target");
    const before = await gitIn(repo.remote, [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
    ]);
    const refusal = {
      code: "PRECONDITION",
      details: { reason: "operational_delivery_forbidden" },
    };

    for (const action of [
      () => publish(seed.runId),
      () =>
        lifecycle.snapshotWorkbenchCommit(seed.runId, {
          commitMessage: "Forbidden snapshot",
          allowPausedBudgetRun: true,
        }),
      () =>
        lifecycle.createWorkbenchHandoffBranch(seed.runId, {
          remote: "origin",
          handoffBranch: "forbidden-handoff",
          allowPausedBudgetRun: true,
        }),
      () =>
        services.openPullRequest(
          seed.runId,
          {},
          { origin: "http://localhost:3000" },
        ),
      () => services.finalizePullRequestRun(seed.runId, {}),
      () => services.reattachWorkbench(seed.runId),
      () =>
        promoteRun(
          seed.runId,
          { mode: "local_merge", autoOnReady: true },
          { sessionUser: { id: "user-1" }, authorize: async () => undefined },
          db,
        ),
      () =>
        syncRunTarget({
          runId: seed.runId,
          actor: { type: "user", id: "user-1" },
          db,
        }),
    ])
      await expect(action()).rejects.toMatchObject(refusal);
    expect(
      await gitIn(repo.remote, [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
      ]),
    ).toBe(before);
    expect(
      (await workspaceRow(db, seed.workspaceId)).publishedBranch,
    ).toBeNull();
  });
  it("renders the template, pushes internal:public with an upstream, and records the publication after the push", async () => {
    const run = await seeded();
    const head = await gitIn(run.worktree, ["rev-parse", "HEAD"]);
    const [owner] = await db
      .select({ next: projects.nextTaskNumber })
      .from(projects)
      .where(eq(projects.id, run.projectId));

    expect(owner.next).toBe(13);
    const followUp = await createTask(
      { title: "Follow up", prompt: "Check the redirect" },
      { projectId: run.projectId },
      db,
    );

    expect(followUp).toMatchObject({ taskKey: "ABC", number: 13 });

    const result = await publish(run.runId);

    expect(result).toMatchObject({
      ok: true,
      branch: run.branch,
      publishedBranch: "feature/ABC-12-fix-login-redirect",
      publishedRemote: "origin",
      publishedRef: "origin/feature/ABC-12-fix-login-redirect",
      pushedRef: "origin/feature/ABC-12-fix-login-redirect",
      nameSource: "template",
    });
    // The public name exists on the remote at the worktree HEAD; the internal
    // name was never pushed.
    expect(
      await remoteHead(repo.remote, "feature/ABC-12-fix-login-redirect"),
    ).toBe(head);
    expect(await remoteHead(repo.remote, run.branch)).toBeNull();
    // --set-upstream with a refspec writes the PUBLIC name into the internal
    // branch's merge config.
    expect(
      await gitConfigValue(repo.parent, `branch.${run.branch}.remote`),
    ).toBe("origin");
    expect(
      await gitConfigValue(repo.parent, `branch.${run.branch}.merge`),
    ).toBe("refs/heads/feature/ABC-12-fix-login-redirect");

    const ws = await workspaceRow(db, run.workspaceId);

    expect(ws.publishedBranch).toBe("feature/ABC-12-fix-login-redirect");
    expect(ws.publishedRemote).toBe("origin");
    expect(ws.publishedAt).toBeInstanceOf(Date);
    expect(ws.promotionState).toBe("none");
    const [unchanged] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, run.runId));

    expect(unchanged.status).toBe("Failed");
    // The lease was captured by ls-remote BEFORE the push.
    expect(remoteBranchHead).toHaveBeenCalledWith(
      expect.objectContaining({
        remote: "origin",
        branch: "feature/ABC-12-fix-login-redirect",
      }),
    );
  });

  it("uses an explicit branchName when no upstream fixes the name", async () => {
    const run = await seeded();

    const result = await publish(run.runId, {
      branchName: "feature/hand-picked",
    });

    expect(result.nameSource).toBe("request");
    expect(result.publishedBranch).toBe("feature/hand-picked");
    expect(await remoteHead(repo.remote, "feature/hand-picked")).not.toBeNull();
  });

  it("keeps the upstream's name on the next publish and refuses a different branchName", async () => {
    const run = await seeded();

    await publish(run.runId);

    const refused = await refusal(
      publish(run.runId, { branchName: "feature/another-name" }),
    );

    expect(refused.code).toBe("PRECONDITION");
    expect(refused.details?.reason).toBe("public_name_fixed");
    expect(await remoteHead(repo.remote, "feature/another-name")).toBeNull();

    // A new local commit, then publish with no name: the upstream decides.
    const next = await commitFile(run.worktree, "more.txt", "more\n", "more");
    const again = await publish(run.runId);

    expect(again.nameSource).toBe("upstream");
    expect(
      await remoteHead(repo.remote, "feature/ABC-12-fix-login-redirect"),
    ).toBe(next);
  });

  it("is a no-op push when nothing changed since the last publish", async () => {
    const run = await seeded();

    await publish(run.runId);
    const before = await remoteHead(
      repo.remote,
      "feature/ABC-12-fix-login-redirect",
    );

    expect(before).not.toBeNull();
    await expect(publish(run.runId)).resolves.toMatchObject({ ok: true });
    expect(
      await remoteHead(repo.remote, "feature/ABC-12-fix-login-redirect"),
    ).toBe(before);
  });

  it("refuses a non-fast-forward publish naming the remote head it would replace, and records nothing", async () => {
    const run = await seeded();
    const local = await gitIn(run.worktree, ["rev-parse", "HEAD"]);
    // A prior attempt left the public name at an unrelated head.
    const foreign = await advanceRemoteBranch(
      root,
      repo.remote,
      "feature/ABC-12-fix-login-redirect",
    );

    const refused = await refusal(publish(run.runId));

    expect(refused).toMatchObject({
      code: "CONFLICT",
      pushRejected: "non_fast_forward",
      canForce: true,
      remoteHead: foreign,
      remoteRef: "origin/feature/ABC-12-fix-login-redirect",
    });
    expect(await gitIn(run.worktree, ["rev-parse", "HEAD"])).toBe(local);
    expect(
      await remoteHead(repo.remote, "feature/ABC-12-fix-login-redirect"),
    ).toBe(foreign);
    expect(
      (await workspaceRow(db, run.workspaceId)).publishedBranch,
    ).toBeNull();
  });

  it("overwrites on force exactly the head the operator confirmed", async () => {
    const run = await seeded();
    const local = await gitIn(run.worktree, ["rev-parse", "HEAD"]);

    await advanceRemoteBranch(
      root,
      repo.remote,
      "feature/ABC-12-fix-login-redirect",
    );

    const refused = await refusal(publish(run.runId));
    const result = await publish(run.runId, {
      expectedHead: refused.remoteHead!,
    });

    expect(result.publishedBranch).toBe("feature/ABC-12-fix-login-redirect");
    expect(
      await remoteHead(repo.remote, "feature/ABC-12-fix-login-redirect"),
    ).toBe(local);
  });

  // D4: the confirmation names one head. A remote that moved on after it was
  // shown is someone else's work the operator never saw — the force is refused
  // with the NEW head for a fresh confirmation, never taken by a live re-read.
  it("refuses a confirmed force once the remote moved past the confirmed head, naming the new one", async () => {
    const run = await seeded();
    const local = await gitIn(run.worktree, ["rev-parse", "HEAD"]);

    await advanceRemoteBranch(
      root,
      repo.remote,
      "feature/ABC-12-fix-login-redirect",
    );

    const shown = (await refusal(publish(run.runId))).remoteHead!;
    const newer = await advanceRemoteBranch(
      root,
      repo.remote,
      "feature/ABC-12-fix-login-redirect",
    );
    const refused = await refusal(publish(run.runId, { expectedHead: shown }));

    expect(refused).toMatchObject({
      code: "CONFLICT",
      pushRejected: "non_fast_forward",
      canForce: true,
      remoteHead: newer,
    });
    expect(
      await remoteHead(repo.remote, "feature/ABC-12-fix-login-redirect"),
    ).toBe(newer);
    expect(await gitIn(run.worktree, ["rev-parse", "HEAD"])).toBe(local);
    expect(
      (await workspaceRow(db, run.workspaceId)).publishedBranch,
    ).toBeNull();
  });

  it("refuses a confirmed force whose remote moved between the read and the push, never overwriting the newer head", async () => {
    const run = await seeded();
    const local = await gitIn(run.worktree, ["rev-parse", "HEAD"]);
    const seen = await advanceRemoteBranch(
      root,
      repo.remote,
      "feature/ABC-12-fix-login-redirect",
    );

    // The read answers the confirmed head, THEN someone else pushes before our
    // push lands: only the push's own lease can catch it.
    vi.mocked(remoteBranchHead).mockImplementationOnce(async () => {
      await advanceRemoteBranch(
        root,
        repo.remote,
        "feature/ABC-12-fix-login-redirect",
      );

      return seen;
    });

    const refused = await refusal(publish(run.runId, { expectedHead: seen }));

    expect(refused.code).toBe("CONFLICT");
    expect(refused.pushRejected).toBe("non_fast_forward");
    const remoteNow = await remoteHead(
      repo.remote,
      "feature/ABC-12-fix-login-redirect",
    );

    expect(remoteNow).not.toBe(local);
    expect(remoteNow).not.toBe(seen);
    expect(await gitIn(run.worktree, ["rev-parse", "HEAD"])).toBe(local);
  });

  it("recovers a push that landed before its record was written (crash window)", async () => {
    const run = await seeded();
    const head = await gitIn(run.worktree, ["rev-parse", "HEAD"]);

    // The previous attempt's push succeeded and the process died before the
    // workspace row was written: upstream set, published_* still null.
    await gitIn(repo.parent, [
      "push",
      "-q",
      "--set-upstream",
      "origin",
      `refs/heads/${run.branch}:refs/heads/feature/ABC-12-fix-login-redirect`,
    ]);

    const result = await publish(run.runId);

    expect(result.nameSource).toBe("upstream");
    expect(result.publishedBranch).toBe("feature/ABC-12-fix-login-redirect");
    expect(
      await remoteHead(repo.remote, "feature/ABC-12-fix-login-redirect"),
    ).toBe(head);
    expect((await workspaceRow(db, run.workspaceId)).publishedBranch).toBe(
      "feature/ABC-12-fix-login-redirect",
    );
  });

  it("publishes a task-less run as run-<8hex>", async () => {
    const branch = "maister/agent-x-1a2b3c4d";
    const worktree = await addRunWorktree(root, repo.parent, branch);
    const seed = await seedWorkbenchRun(db, {
      parentRepoPath: repo.parent,
      worktreePath: worktree,
      branch,
      runKind: "agent",
      task: null,
    });

    const result = await publish(seed.runId);

    expect(result.publishedBranch).toBe(
      `feature/run-${seed.runId.slice(0, 8)}`,
    );
  });

  async function preparePrContinuation() {
    const { captureBranchContinuationWitness } =
      await import("@/lib/tasks/launch-continuation");
    const provider = await import("@/lib/workbench-git/pull-request");
    const git = await import("@/lib/worktree");
    const pred = await seeded({ status: "Review" });
    const prior = await commitFile(pred.worktree, "cart.txt", "v1", "cart");
    const remoteBranch = "feature/recover";
    const prUrl = "https://github.com/acme/repo/pull/42";

    await publish(pred.runId, { branchName: remoteBranch });
    await db
      .update(workspaces)
      .set({ prUrl, prNumber: 42, prState: "open", targetBranch: "main" })
      .where(eq(workspaces.id, pred.workspaceId));

    const runId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const branch = "maister/recover-successor";
    const path = join(root, "recovery-worktree");

    await gitIn(repo.parent, ["worktree", "add", "-b", branch, path, prior]);
    const candidate = await commitFile(path, "cart.txt", "v2", "correction");
    const witness = await captureBranchContinuationWitness(db, {
      projectId: pred.projectId,
      predecessorRunId: pred.runId,
      localBranch: branch,
      localDetached: false,
      logicalRunId: runId,
      targetBranch: "main",
    });

    await db.insert(runs).values({
      id: runId,
      projectId: pred.projectId,
      taskId: pred.taskId,
      runKind: "agent",
      flowVersion: "agent",
      status: "Review",
      deliveryPolicySnapshot: {
        strategy: "pull_request", push: "never", trigger: "manual", targetBranch: "main",
      },
    });
    await db.insert(workspaces).values({
      id: workspaceId,
      runId,
      projectId: pred.projectId,
      branch,
      worktreePath: path,
      parentRepoPath: repo.parent,
      baseBranch: "main",
      baseCommit: prior,
      targetBranch: "main",
      branchDelivery: { target: null, error: null, continuationWitness: witness },
    });

    const confirmation = {
      predecessorRunId: pred.runId,
      remote: "origin",
      remoteBranch,
      expectedPriorHead: prior,
      expectedPrNumber: 42,
    };
    const readReview = async () => (await loadGitState({
      db, runId, viewerUserId: "user-1", origin: "http://localhost:3000",
    })).branchContinuation?.reviewedSource ?? undefined;
    const initialReview = await readReview();
    const promote = async (strategy: "pull_request" | "publish_branch", reviewedTargetCommit = repo.baseSha) =>
      promoteRun(
        runId,
        {
          deliveryPolicyOverride: { strategy },
          reviewedTargetCommit,
          reviewedSource: await readReview(),
          confirmExistingBranchUpdate: confirmation,
        },
        { sessionUser: { id: "user-1" }, authorize: async () => undefined },
        db,
      );
    return {
      provider,
      git,
      promote,
      projectId: pred.projectId,
      runId,
      workspaceId,
      prior,
      candidate,
      remoteBranch,
      initialReview,
      confirmation,
      path,
      prUrl,
    };
  }

  it("refuses a continuation when delivery policy changes during the final remote target read", async () => {
    const {
      provider,
      git,
      promote,
      projectId,
      workspaceId,
      prior,
      remoteBranch,
    } = await preparePrContinuation();
    const push = vi.spyOn(git, "pushBranch");
    const readPr = vi
      .spyOn(provider, "readRecordedPullRequest")
      .mockImplementationOnce(async () => {
        vi.mocked(remoteBranchHead).mockImplementationOnce(async (args) => {
          expect(args.branch).toBe("main");
          const head = await remoteBranchHeadRef.impl!(args);

          await db
            .update(projects)
            .set({
              deliveryPolicyRestrictions: { allowedStrategies: ["merge"] },
            })
            .where(eq(projects.id, projectId));
          return head;
        });
        return {
          state: "open",
          headSha: prior,
          baseRef: "refs/heads/main",
          headRef: `refs/heads/${remoteBranch}`,
          isCrossRepository: false,
        };
      });

    try {
      await expect(promote("pull_request")).rejects.toMatchObject({
        details: { reason: "delivery_policy_restricted" },
      });
      expect(push).not.toHaveBeenCalled();
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(prior);
      expect(
        (await workspaceRow(db, workspaceId)).branchDelivery
          ?.continuationReceipt ?? null,
      ).toBeNull();
    } finally {
      push.mockRestore();
      readPr.mockRestore();
    }
  });

  it("rechecks publication policy after waiting to record an existing-branch claim", async () => {
    const { provider, git, promote, projectId, workspaceId, prior, remoteBranch } =
      await preparePrContinuation();
    const push = vi.spyOn(git, "pushBranch");
    const holder = await testDatabase.pool.connect();
    const readPr = vi.spyOn(provider, "readRecordedPullRequest").mockImplementationOnce(async () => {
      vi.mocked(remoteBranchHead).mockImplementationOnce(async (args) => {
        expect(args.branch).toBe("main");
        const head = await remoteBranchHeadRef.impl!(args);

        await holder.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [workspaceId]);
        return head;
      });
      return {
        state: "open", headSha: prior, baseRef: "refs/heads/main",
        headRef: `refs/heads/${remoteBranch}`, isCrossRepository: false,
      };
    });

    try {
      await holder.query("BEGIN");
      const publication = Promise.allSettled([promote("pull_request")]);

      try {
        await poll(async () => {
          await holder.query("SELECT pg_stat_clear_snapshot()");
          const { rows } = await holder.query(
            `SELECT pid FROM pg_stat_activity WHERE datname=current_database()
              AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`,
          );
          return rows[0];
        }, 5000, "continuation waiting on its workspace receipt", 25);
        await db.update(projects).set({
          deliveryPolicyRestrictions: { allowedStrategies: ["merge"] },
        }).where(eq(projects.id, projectId));
      } finally {
        await holder.query("ROLLBACK");
        await publication;
      }
      expect((await publication)[0]).toMatchObject({
        status: "rejected", reason: { details: { reason: "delivery_policy_restricted" } },
      });
      expect(push).not.toHaveBeenCalled();
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(prior);
      expect((await workspaceRow(db, workspaceId)).branchDelivery?.continuationReceipt ?? null).toBeNull();
    } finally {
      holder.release();
      push.mockRestore();
      readPr.mockRestore();
    }
  });

  it("refuses to push a continuation with ignored nested edits", async () => {
    const { provider, git, promote, prior, remoteBranch, path } = await preparePrContinuation();
    const leaf = await addIgnoredNestedCheckout(root, path);
    const head = await gitIn(path, ["rev-parse", "HEAD"]);
    const push = vi.spyOn(git, "pushBranch");
    const pr = {
      state: "open" as const, baseRef: "refs/heads/main",
      headRef: `refs/heads/${remoteBranch}`, isCrossRepository: false,
    };
    const readPr = vi.spyOn(provider, "readRecordedPullRequest")
      .mockResolvedValueOnce({ ...pr, headSha: prior })
      .mockResolvedValue({ ...pr, headSha: head });

    try {
      await writeFile(join(leaf, "tracked.txt"), "unpreserved");
      expect(await gitIn(path, ["status", "--porcelain"])).toBe("");
      await expect(promote("pull_request")).rejects.toMatchObject({ details: { reason: "dirty_worktree" } });
      expect(push).not.toHaveBeenCalled();
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(prior);
      await gitIn(leaf, ["restore", "tracked.txt"]);
      await promote("pull_request");
      expect(push).toHaveBeenCalledOnce();
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(head);
    } finally {
      readPr.mockRestore();
      push.mockRestore();
    }
  });

  it("pins a continuation to the reviewed repository across PR verification, push and readback", async () => {
    const { provider, git, promote, workspaceId, prior, candidate, remoteBranch } = await preparePrContinuation();
    const other = join(root, "substituted.git");
    const setOrigin = (url: string) => gitIn(repo.parent, ["remote", "set-url", "origin", url]);

    await gitIn(root, ["clone", "--bare", repo.remote, other]);
    const readPr = vi.spyOn(provider, "readRecordedPullRequest")
      .mockImplementationOnce(async () => {
        await setOrigin(other);
        return {
          state: "open",
          headSha: prior,
          baseRef: "refs/heads/main",
          headRef: `refs/heads/${remoteBranch}`,
          isCrossRepository: false,
        };
      })
      .mockResolvedValueOnce({
        state: "open",
        headSha: prior,
        baseRef: "refs/heads/main",
        headRef: `refs/heads/${remoteBranch}`,
        isCrossRepository: false,
      })
      .mockResolvedValueOnce({
        state: "open",
        headSha: prior,
        baseRef: "refs/heads/main",
        headRef: `refs/heads/${remoteBranch}`,
        isCrossRepository: false,
      })
      .mockResolvedValue({
        state: "open",
        headSha: candidate,
        baseRef: "refs/heads/main",
        headRef: `refs/heads/${remoteBranch}`,
        isCrossRepository: false,
      });
    const originalPush = git.pushBranch;
    const push = vi.spyOn(git, "pushBranch");
    const changed = { details: { reason: "repository_identity_mismatch" } };

    try {
      await expect(promote("pull_request")).rejects.toMatchObject(changed);
      expect(push).not.toHaveBeenCalled();
      expect(await remoteHead(other, remoteBranch)).toBe(prior);
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(prior);
      expect((await workspaceRow(db, workspaceId)).branchDelivery?.continuationReceipt).toBeUndefined();

      // Repoint after the final target check, immediately before real Git I/O.
      await setOrigin(repo.remote);
      push.mockImplementationOnce(async (args) => {
        await setOrigin(other);
        await originalPush(args);
      });
      await expect(promote("pull_request")).rejects.toMatchObject(changed);
      expect(await remoteHead(other, remoteBranch)).toBe(prior);
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(prior);

      // Give the other repository the same candidate. Its successful readback
      // must never serve as evidence about the reviewed destination.
      await gitIn(repo.parent, ["push", "origin", `${candidate}:refs/heads/${remoteBranch}`]);
      await setOrigin(repo.remote);
      push.mockImplementationOnce(async (args) => {
        await originalPush(args);
        await setOrigin(other);
      });
      await expect(promote("pull_request")).rejects.toMatchObject(changed);
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(candidate);
      expect((await workspaceRow(db, workspaceId)).branchDelivery?.continuationReceipt)
        .toMatchObject({ state: "indeterminate", observedHead: null });
      await setOrigin(repo.remote);
      await promote("pull_request");
      expect(push).toHaveBeenCalledTimes(2);
      expect((await workspaceRow(db, workspaceId)).branchDelivery?.continuationReceipt)
        .toMatchObject({ state: "verified", observedHead: candidate });
    } finally {
      readPr.mockRestore();
      push.mockRestore();
    }
  });

  it("reconciles a pushed continuation after PR lookup fails without pushing twice", async () => {
    const { provider, git, promote, runId, workspaceId, prior, candidate, remoteBranch, initialReview, confirmation, path, prUrl } =
      await preparePrContinuation();

    expect(initialReview?.head).toBe(candidate);
    await expect(promoteRun(runId, {
      deliveryPolicyOverride: { strategy: "pull_request" },
      reviewedTargetCommit: repo.baseSha,
      reviewedSource: { ...initialReview!, head: prior },
      confirmExistingBranchUpdate: confirmation,
    }, { sessionUser: { id: "user-1" }, authorize: async () => undefined }, db)).rejects.toMatchObject({
      details: { reason: "review_source_changed" },
    });
    expect(await remoteHead(repo.remote, remoteBranch)).toBe(prior);
    const push = vi.spyOn(git, "pushBranch").mockImplementationOnce(async () => {
      vi.mocked(remoteBranchHead).mockRejectedValueOnce(new MaisterError("EXECUTOR_UNAVAILABLE", "read unavailable"));
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "transport interrupted");
    });
    const readPr = vi.spyOn(provider, "readRecordedPullRequest")
      .mockResolvedValueOnce({
        state: "open",
        headSha: prior,
        baseRef: "refs/heads/main",
        headRef: `refs/heads/${remoteBranch}`,
        isCrossRepository: false,
      })
      .mockResolvedValueOnce({
        state: "open",
        headSha: prior,
        baseRef: "refs/heads/main",
        headRef: `refs/heads/${remoteBranch}`,
        isCrossRepository: false,
      })
      .mockResolvedValueOnce({
        state: "open",
        headSha: prior,
        baseRef: "refs/heads/main",
        headRef: `refs/heads/${remoteBranch}`,
        isCrossRepository: false,
      })
      .mockRejectedValueOnce(new MaisterError("EXECUTOR_UNAVAILABLE", "provider timeout"))
      .mockResolvedValue({
        state: "open",
        headSha: candidate,
        baseRef: "refs/heads/main",
        headRef: `refs/heads/${remoteBranch}`,
        isCrossRepository: false,
      });

    try {
      await expect(promote("pull_request")).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      const loaded = await loadGitState({
        db, runId, viewerUserId: "user-1", origin: "http://localhost:3000",
      });

      expect(loaded.branchContinuation).toMatchObject({
        hasConflict: false,
        liveRemoteHead: prior,
        receipt: { state: "indeterminate" },
      });
      const newBase = await commitFile(repo.parent, "new-base.txt", "new work", "advance main");

      await gitIn(repo.parent, ["push", "origin", "main"]);
      await expect(promote("pull_request")).rejects.toMatchObject({ details: { reason: "target_drift" } });
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(prior);
      expect(push).toHaveBeenCalledTimes(1);
      expect((await workspaceRow(db, workspaceId)).branchDelivery?.continuationReceipt?.state).toBe("indeterminate");

      await expect(promote("pull_request", newBase)).rejects.toMatchObject({
        details: { reason: "pr_verification_unconfirmed" },
      });
      const pending = await workspaceRow(db, workspaceId);

      expect(pending.branchDelivery?.continuationReceipt).toMatchObject({
        state: "pushed_unverified_pr",
        observedHead: candidate,
        promotionAttemptId: pending.promotionAttemptId,
      });
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(candidate);
      expect(pending.prUrl).toBeNull();

      const state = await loadGitState({
        db, runId, viewerUserId: "user-1", origin: "http://localhost:3000",
      });

      expect(state.branchContinuation).toMatchObject({
        hasConflict: false,
        liveRemoteHead: candidate,
        receipt: { state: "pushed_unverified_pr" },
      });

      await expect(promote("publish_branch")).rejects.toMatchObject({
        details: { reason: "existing_branch_strategy_invalid" },
      });
      // Reconstruct the crash just after the real push, before its post-read.
      // The first takeover cannot reach Git and must preserve the landed effect.
      await db.update(workspaces).set({
        promotionState: "claiming",
        promotionClaimedAt: new Date(0),
        branchDelivery: {
          ...pending.branchDelivery!,
          continuationReceipt: {
            ...pending.branchDelivery!.continuationReceipt!,
            state: "claiming",
            observedHead: null,
            error: null,
          },
        },
      }).where(eq(workspaces.id, workspaceId));
      const fetch = vi.spyOn(git, "fetchRemote").mockRejectedValueOnce(
        new MaisterError("EXECUTOR_UNAVAILABLE", "fetch unavailable"),
      );

      try {
        await expect(promote("pull_request", newBase)).rejects.toMatchObject({
          code: "EXECUTOR_UNAVAILABLE",
        });
      } finally {
        fetch.mockRestore();
      }
      const takeover = await workspaceRow(db, workspaceId);

      expect(takeover.promotionAttemptId).not.toBe(pending.promotionAttemptId);
      expect(takeover.branchDelivery?.continuationReceipt).toMatchObject({
        state: "claiming",
        expectedNewHead: candidate,
        promotionAttemptId: takeover.promotionAttemptId,
      });
      expect((await loadGitState({
        db, runId, viewerUserId: "user-1", origin: "http://localhost:3000",
      })).branchContinuation?.hasConflict).toBe(false);
      const result = await promote("pull_request", newBase);

      expect(result.pullRequestUrl).toBe(prUrl);
      expect(push).toHaveBeenCalledTimes(2);
      expect(readPr).toHaveBeenCalledTimes(5);
      const done = await workspaceRow(db, workspaceId);

      expect(done.promotionState).toBe("done");
      expect(done.publishedBranch).toBe(remoteBranch);
      expect(done.publishedRemote).toBe("origin");
      expect(done.branchDelivery?.publishedSource).toMatchObject({
        remote: "origin",
        branch: remoteBranch,
        head: candidate,
      });
      expect(done.branchDelivery?.continuationReceipt).toMatchObject({
        promotionAttemptId: done.promotionAttemptId,
        state: "verified",
        confirmedPrNumber: 42,
        observedHead: candidate,
      });

      const completedState = await loadGitState({
        db, runId, viewerUserId: "user-1", origin: "http://localhost:3000",
      });

      expect.soft(completedState.actions).toContainEqual(expect.objectContaining({
        id: "exportBranch", enabled: false,
      }));
      await commitFile(path, "cart.txt", "v3", "unreviewed follow-up");
      await expect.soft(publish(runId, { branchName: remoteBranch })).rejects.toMatchObject({
        details: { reason: "existing_branch_confirmation_required" },
      });
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(candidate);
      expect((await workspaceRow(db, workspaceId)).branchDelivery).toEqual(done.branchDelivery);
    } finally {
      readPr.mockRestore();
      push.mockRestore();
    }
  });

  // -------------------------------------------------------------------------
  // ADR-257 / P9 / T44 / XRB-01: Four-way ref separation & attributable receipt
  // -------------------------------------------------------------------------
  it("IT-XRB-01: captures immutable four-ref continuation witness, detached mode, and rejects unattributable or protected destinations", async () => {
    const { captureBranchContinuationWitness } =
      await import("@/lib/tasks/launch-continuation");
    const {
      assertValidBranchContinuationWitness,
      rebindBranchContinuationWitnessLocal,
    } = await import("@/lib/workbench-git/branch-continuation");

    const pred = await seeded({
      taskTitle: "Cart checkout retry",
      status: "Review",
    });
    const commitA = await commitFile(
      pred.worktree,
      "cart.ts",
      "export const cart = 1;\n",
      "Add cart feature",
    );
    const pub = await publish(pred.runId, { branchName: "feature/cart" });

    expect(pub.publishedBranch).toBe("feature/cart");
    expect(await remoteHead(repo.remote, "feature/cart")).toBe(commitA);

    // Attach open PR identity to the predecessor workspace.
    await db
      .update(workspaces)
      .set({
        prUrl: "https://github.com/acme/repo/pull/42",
        prNumber: 42,
        prState: "open",
        targetBranch: "main",
      })
      .where(eq(workspaces.id, pred.workspaceId));

    // 1. Capture witness with four strictly distinct references.
    const previewWitness = await captureBranchContinuationWitness(db, {
      projectId: pred.projectId,
      predecessorRunId: pred.runId,
      localBranch: "maister/return-preview-1",
      localDetached: false,
      logicalRunId: pred.runId,
      targetBranch: "main",
    });

    expect(previewWitness.version).toBe(1);
    expect(previewWitness.preparation).toEqual({
      remote: "origin",
      ref: "refs/heads/feature/cart",
      commitSha: commitA,
    });
    expect(previewWitness.local).toEqual({
      branch: "maister/return-preview-1",
      detached: false,
      logicalRunId: pred.runId,
    });
    expect(previewWitness.published).toEqual({
      remote: "origin",
      branch: "feature/cart",
      ref: "refs/heads/feature/cart",
      expectedPriorHead: commitA,
    });
    expect(previewWitness.target).toMatchObject({
      remote: "origin",
      branch: "main",
      ref: "refs/heads/main",
      expectedTargetCommit: repo.baseSha,
    });
    expect(previewWitness.predecessor).toMatchObject({
      runId: pred.runId,
      workspaceId: pred.workspaceId,
      publicationReceiptKind: "workspace_published",
      publicationGeneration: null,
      pr: {
        url: "https://github.com/acme/repo/pull/42",
        number: 42,
        baseBranch: "main",
        headBranch: "feature/cart",
      },
    });
    expect(assertValidBranchContinuationWitness(previewWitness)).toEqual(
      previewWitness,
    );
    await db.update(workspaces).set({ prNumber: 43 }).where(eq(workspaces.id, pred.workspaceId));
    await expect(captureBranchContinuationWitness(db, {
      projectId: pred.projectId,
      predecessorRunId: pred.runId,
      localBranch: "maister/return-preview-1",
      localDetached: false,
      logicalRunId: pred.runId,
      targetBranch: "main",
    })).rejects.toMatchObject({ details: { reason: "pr_identity_mismatch" } });
    await db.update(workspaces).set({ prNumber: 42 }).where(eq(workspaces.id, pred.workspaceId));

    // 2. Rebind to unique successor local branch and persist on successor
    // workspace WITHOUT synthesizing `publishedBranch`, keeping baseBranch="main".
    const succBranch = "maister/successor-run-99";
    const succWorktree = await addRunWorktree(root, repo.parent, succBranch);
    const succRunId = crypto.randomUUID();
    const succWorkspaceId = crypto.randomUUID();
    const boundLocal = rebindBranchContinuationWitnessLocal(previewWitness, {
      localBranch: succBranch,
      localDetached: false,
      logicalRunId: succRunId,
      protectedBranches: ["main"],
    });

    await db.insert(runs).values({
      id: succRunId,
      projectId: pred.projectId,
      runKind: "agent",
      flowVersion: "agent",
      status: "Review",
    });
    await db.insert(workspaces).values({
      id: succWorkspaceId,
      runId: succRunId,
      projectId: pred.projectId,
      branch: succBranch,
      worktreePath: succWorktree,
      parentRepoPath: repo.parent,
      baseBranch: "main",
      baseCommit: commitA,
      targetBranch: "main",
      branchDelivery: {
        target: null,
        error: null,
        continuationWitness: boundLocal,
      },
    });

    const persistedSucc = await workspaceRow(db, succWorkspaceId);

    expect(persistedSucc.baseBranch).toBe("main");
    expect(persistedSucc.targetBranch).toBe("main");
    expect(persistedSucc.branch).toBe(succBranch);
    expect(persistedSucc.publishedBranch).toBeNull();
    expect(persistedSucc.publishedRemote).toBeNull();
    expect(persistedSucc.publishedAt).toBeNull();
    expect(
      persistedSucc.branchDelivery?.continuationWitness?.witnessDigest,
    ).toBe(boundLocal.witnessDigest);
    expect(
      persistedSucc.branchDelivery?.continuationWitness?.local.logicalRunId,
    ).toBe(succRunId);

    // 3. Addressed detached checkout preserves logical Run ID with local.branch=null.
    const boundDetached = rebindBranchContinuationWitnessLocal(previewWitness, {
      localBranch: null,
      localDetached: true,
      logicalRunId: "addressed-run-100",
      protectedBranches: ["main"],
    });

    expect(boundDetached.local).toEqual({
      branch: null,
      detached: true,
      logicalRunId: "addressed-run-100",
    });

    // 4. Tampered witness digest is rejected.
    await expect(async () =>
      assertValidBranchContinuationWitness({
        ...boundLocal,
        published: { ...boundLocal.published, branch: "feature/tampered" },
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "branch_continuation_witness_invalid" },
    });

    // 5. Local branch colliding with published destination or target is refused.
    await expect(async () =>
      rebindBranchContinuationWitnessLocal(previewWitness, {
        localBranch: "feature/cart",
        localDetached: false,
        logicalRunId: succRunId,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "ref_separation_violated" },
    });

    // 6. Protected base/main/target destination is refused.
    const mainPubRunId = crypto.randomUUID();
    const mainPubWsId = crypto.randomUUID();
    const mainPubBranch = "maister/pred-main-pub";

    await db.insert(runs).values({
      id: mainPubRunId,
      projectId: pred.projectId,
      runKind: "agent",
      flowVersion: "agent",
      status: "Review",
    });
    await db.insert(workspaces).values({
      id: mainPubWsId,
      runId: mainPubRunId,
      projectId: pred.projectId,
      branch: mainPubBranch,
      worktreePath: join(root, "wt-main-pub"),
      parentRepoPath: repo.parent,
      baseBranch: "main",
      baseCommit: repo.baseSha,
      targetBranch: "main",
      publishedBranch: "main",
      publishedRemote: "origin",
      publishedAt: new Date(),
      archivedCommit: repo.baseSha,
    });
    await expect(
      captureBranchContinuationWitness(db, {
        projectId: pred.projectId,
        predecessorRunId: mainPubRunId,
        localBranch: "maister/succ-main-attempt",
        localDetached: false,
        logicalRunId: "succ-main-attempt",
        targetBranch: "main",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "protected_branch_forbidden" },
    });

    // 7. Unattributable legacy publication (publishedBranch set, worktree removed,
    // no archivedCommit, no continuationReceipt, no run_publications) is refused.
    const legacyRunId = crypto.randomUUID();
    const legacyWsId = crypto.randomUUID();

    await db.insert(runs).values({
      id: legacyRunId,
      projectId: pred.projectId,
      runKind: "agent",
      flowVersion: "agent",
      status: "Review",
    });
    await db.insert(workspaces).values({
      id: legacyWsId,
      runId: legacyRunId,
      projectId: pred.projectId,
      branch: "maister/pred-legacy",
      worktreePath: join(root, "wt-legacy-removed"),
      parentRepoPath: repo.parent,
      baseBranch: "main",
      baseCommit: repo.baseSha,
      targetBranch: "main",
      publishedBranch: "feature/cart",
      publishedRemote: "origin",
      publishedAt: new Date(),
      removedAt: new Date(),
      removalKind: "retention_gc",
      preservationOutcome: "not_needed",
      archivedCommit: null,
    });
    await expect(
      captureBranchContinuationWitness(db, {
        projectId: pred.projectId,
        predecessorRunId: legacyRunId,
        localBranch: "maister/succ-legacy",
        localDetached: false,
        logicalRunId: "succ-legacy",
        targetBranch: "main",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "prior_publication_unattributable" },
    });

    // 8. Repository identity mismatch is refused.
    await expect(
      captureBranchContinuationWitness(db, {
        projectId: pred.projectId,
        predecessorRunId: pred.runId,
        localBranch: "maister/succ-fork",
        localDetached: false,
        logicalRunId: "succ-fork",
        targetBranch: "main",
        observedRepositoryIdentity: "https://github.com/fork-owner/other-repo.git",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "repository_identity_mismatch" },
    });

    // 9. Closed PR on predecessor is refused.
    await db
      .update(workspaces)
      .set({ prState: "closed" })
      .where(eq(workspaces.id, pred.workspaceId));
    await expect(
      captureBranchContinuationWitness(db, {
        projectId: pred.projectId,
        predecessorRunId: pred.runId,
        localBranch: "maister/succ-closed-pr",
        localDetached: false,
        logicalRunId: "succ-closed-pr",
        targetBranch: "main",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "pr_not_open" },
    });

    // Reopen PR, then advance remote branch -> prior_head_changed refusal.
    await db
      .update(workspaces)
      .set({ prState: "open" })
      .where(eq(workspaces.id, pred.workspaceId));
    const movedHead = await advanceRemoteBranch(root, repo.remote, "feature/cart");
    await expect(
      captureBranchContinuationWitness(db, {
        projectId: pred.projectId,
        predecessorRunId: pred.runId,
        localBranch: "maister/succ-drifted",
        localDetached: false,
        logicalRunId: "succ-drifted",
        targetBranch: "main",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "prior_head_changed" },
    });

    // A checkout following the newer remote is still not proof that the Run published it.
    await gitIn(pred.worktree, ["fetch", "origin"]);
    await gitIn(pred.worktree, ["merge", "--ff-only", "origin/feature/cart"]);
    await expect(
      captureBranchContinuationWitness(db, {
        projectId: pred.projectId,
        predecessorRunId: pred.runId,
        localBranch: "maister/succ-after-fast-forward",
        localDetached: false,
        logicalRunId: "succ-after-fast-forward",
        targetBranch: "main",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "prior_head_changed", expectedPriorHead: commitA, observedRemoteHead: movedHead },
    });
  });

  it("refuses fork PRs and wrong head-branch PRs on local continuation", async () => {
    const { provider, git, promote, prior, candidate, remoteBranch } =
      await preparePrContinuation();
    const push = vi.spyOn(git, "pushBranch");
    const readPr = vi.spyOn(provider, "readRecordedPullRequest");

    try {
      readPr.mockResolvedValueOnce({
        state: "open",
        headSha: prior,
        baseRef: "refs/heads/main",
        headRef: `refs/heads/${remoteBranch}`,
        isCrossRepository: true,
      });
      await expect(promote("pull_request")).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "pr_head_mismatch" },
      });
      expect(push).not.toHaveBeenCalled();

      readPr.mockResolvedValueOnce({
        state: "open",
        headSha: prior,
        baseRef: "refs/heads/main",
        headRef: "refs/heads/feature/wrong",
        isCrossRepository: false,
      });
      await expect(promote("pull_request")).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "pr_head_mismatch" },
      });
      expect(push).not.toHaveBeenCalled();

      // Post-push wrong head branch must withhold PR confirmation (pushed_unverified_pr).
      readPr
        .mockResolvedValueOnce({
          state: "open",
          headSha: prior,
          baseRef: "refs/heads/main",
          headRef: `refs/heads/${remoteBranch}`,
          isCrossRepository: false,
        })
        .mockResolvedValueOnce({
          state: "open",
          headSha: candidate,
          baseRef: "refs/heads/main",
          headRef: "refs/heads/feature/wrong",
          isCrossRepository: false,
        });
      await expect(promote("pull_request")).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "pr_verification_unconfirmed" },
      });
      expect(await remoteHead(repo.remote, remoteBranch)).toBe(candidate);
    } finally {
      readPr.mockRestore();
      push.mockRestore();
    }
  });

  it("refuses openPullRequest on branch-only cross-run continuations", async () => {
    const { captureBranchContinuationWitness } =
      await import("@/lib/tasks/launch-continuation");
    const { openPullRequest } = await import("@/lib/workbench-git/service");
    const pred = await seeded({ taskTitle: "Branch-only continuation", status: "Review" });

    await commitFile(pred.worktree, "only.txt", "v1", "branch only v1");
    await publish(pred.runId, { branchName: "feature/branch-only-openpr" });
    const witness = await captureBranchContinuationWitness(db, {
      projectId: pred.projectId,
      predecessorRunId: pred.runId,
      localBranch: "maister/branch-only-succ",
      localDetached: false,
      logicalRunId: "branch-only-succ",
      targetBranch: "main",
    });
    const succRunId = crypto.randomUUID();
    const succWsId = crypto.randomUUID();
    const succWt = await addRunWorktree(root, repo.parent, "maister/branch-only-succ");

    await db.insert(runs).values({
      id: succRunId,
      projectId: pred.projectId,
      taskId: pred.taskId,
      runKind: "agent",
      flowVersion: "agent",
      status: "Review",
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
      },
    });
    await db.insert(workspaces).values({
      id: succWsId,
      runId: succRunId,
      projectId: pred.projectId,
      branch: "maister/branch-only-succ",
      worktreePath: succWt,
      parentRepoPath: repo.parent,
      baseBranch: "main",
      baseCommit: repo.baseSha,
      targetBranch: "main",
      publishedBranch: "feature/branch-only-openpr",
      publishedRemote: "origin",
      publishedAt: new Date(),
      branchDelivery: { target: null, error: null, continuationWitness: witness },
    });

    await expect(
      openPullRequest(succRunId, {}, { origin: "http://localhost:3000" }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "existing_branch_strategy_invalid" },
    });
  });
});
