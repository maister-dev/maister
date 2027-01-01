import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { PATCH as patchSettings } from "@/app/api/projects/[slug]/settings/route";
import {
  filterDisclosableRunIds,
  readableKnowledgeRunIds,
} from "@/lib/brain/knowledge-run-disclosure";
import {
  projects,
  runs,
  taskLaunchIntents,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { deliverRunIfAutoReady } from "@/lib/runs/auto-delivery";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { loadGitState } from "@/lib/workbench-git/read-model";
import { exportWorkbenchBranch } from "@/lib/workbench-lifecycle/git-ops";
import { seedAcceptedQualificationFixture } from "@/test-support/accepted-qualification";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { raceInLockOrder } from "@/test-support/fault-barriers";
import { commitFile, gitIn, remoteHead } from "@/test-support/git-remote-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  seedTaskLaunchFixture,
  type TaskLaunchFixture,
} from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import { verifyExistingPrCorrection } from "./existing-pr-correction";
import {
  prepareCorrectionSource as prepareCorrectionSourceForCtx,
  prepareFreshCorrection as prepareFreshCorrectionForCtx,
  seedCorrectionAgent as seedCorrectionAgentForCtx,
  seedPrimaryAgentRunForReturnTest as seedPrimaryAgentRunForReturnTestForCtx,
  setupContinuationFlowManifest,
  type LaunchContinuationContext,
} from "./helpers/launch-continuation-fixtures";

let database: StartedPostgresTestDb;
let fixture: TaskLaunchFixture;
let root: string;
let number = 0;
let hostFixture: Awaited<ReturnType<typeof fakeExecutionHosts>>;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async () => ({ id: fixture.userId, role: "admin" }),
    requireProjectAction: (
      projectId: string,
      action: import("@/lib/authz").ProjectAction,
    ) => actual.requireProjectActionForUser(fixture.userId, projectId, action),
  };
});
vi.mock("@/lib/supervisor-client", async (original) => ({
  ...(await original<typeof import("@/lib/supervisor-client")>()),
  checkSupervisorHealth: async () => ({ kind: "available" }),
  listSessions: async () => [],
}));

function ctx(): LaunchContinuationContext {
  return {
    database,
    fixture,
    root,
    hostFixture,
    nextNumber: () => ++number,
  };
}

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_launch_return_branch_continuation",
  });
  root = await mkdtempReal("task-launch-return-branch-continuation-");
  fixture = await seedTaskLaunchFixture(database, root);
  hostFixture = await fakeExecutionHosts(database.db);
  vi.stubEnv("MAISTER_WORKTREES_ROOT", path.join(root, "worktrees"));
  vi.stubEnv("MAISTER_RUNTIME_ROOT", path.join(root, "runtime"));
  await setupContinuationFlowManifest(database, fixture);
}, 180_000);

afterAll(async () => {
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const seedPrimaryAgentRunForReturnTest = (
  args: Parameters<typeof seedPrimaryAgentRunForReturnTestForCtx>[1],
) => seedPrimaryAgentRunForReturnTestForCtx(ctx(), args);
const seedCorrectionAgent = (runnerOverrideId?: string | null) =>
  seedCorrectionAgentForCtx(ctx(), runnerOverrideId);
const prepareCorrectionSource = () => prepareCorrectionSourceForCtx(ctx());
const prepareFreshCorrection = () => prepareFreshCorrectionForCtx(ctx());

it.each(["settings", "return"])(
  "serializes returning preserved work and a project settings PATCH (%s first)",
  async (first) => {
    const { submit, taskId, headSha } = await prepareCorrectionSource();

    // Model a qualified, armed task so PATCH and handoff both write it.
    await seedAcceptedQualificationFixture(database.db, fixture.projectId, taskId, {
      target: "main", sha: headSha, identity: "return-settings-test",
      rationale: "Qualified before the agent entered Review.", reference: "main@" + headSha,
    });
    // A task barrier waits for the actual writers, past earlier access checks.
    await database.db.update(tasks).set({ launchMode: "auto", launchArmedAt: new Date() })
      .where(eq(tasks.id, taskId));
    const [{ slug }] = await database.db.select({ slug: projects.slug }).from(projects)
      .where(eq(projects.id, fixture.projectId));
    const settings = async () => {
      const response = await patchSettings(new NextRequest("http://localhost/api/projects/" + slug + "/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: new URL(process.env.AUTH_URL || "http://localhost").origin },
        body: JSON.stringify({ taskQueueSettings: null }),
      }), { params: Promise.resolve({ slug }) });

      expect(response.status).toBe(200);
    };
    const results = await raceInLockOrder<unknown>(
      database.pool, "SELECT 1 FROM tasks WHERE id=$1 FOR UPDATE", [taskId],
      first === "settings" ? [settings, submit] : [submit, settings],
    );

    expect(results).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
    const intents = await database.db.select({ state: taskLaunchIntents.state }).from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, taskId));

    expect(intents).toHaveLength(2);
    expect(intents).toContainEqual({ state: "queued" });
    const [task] = await database.db.select({ launchMode: tasks.launchMode }).from(tasks)
      .where(eq(tasks.id, taskId));

    expect(task.launchMode).toBeNull();
  }, 60_000,
);

it("binds an interrupted correction to its reviewed commit and settles a verified alternate after a collision", async () => {
  const { defaultWorkbenchLifecycleDeps } = await import("@/lib/workbench-lifecycle/deps");
  const { promoteRun } = await import("@/lib/runs/promote");
  const { succRunId, succWorkspace, remote, state, candidate, preservedSha } = await prepareFreshCorrection();
  const original = state.suggestedPublicBranch!;
  const publish = {
    remote: "origin", branchName: "review/custom", snapshotDirty: false, commitMessage: null,
  };
  const promote = () => promoteRun(
    succRunId, {}, { sessionUser: { id: fixture.userId }, authorize: async () => undefined }, database.db,
  );
  const reload = () => loadGitState({
    db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
  });

  try {
    await gitIn(fixture.repo, ["push", "origin", `${preservedSha}:refs/heads/${original}`]);
    await expect(promote()).rejects.toMatchObject({ details: { reason: "fresh_branch_required" } });
    const [collision] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

    expect(collision.branchDelivery?.target).toBeNull();
    expect(collision.branchDelivery?.pendingCreation).toBeUndefined();
    // Losing the same name after promotion preflight must also release the
    // pinned destination. The competing writer can even use our exact head.
    await gitIn(remote, ["update-ref", "-d", `refs/heads/${original}`, preservedSha]);
    const git = await import("@/lib/worktree");
    const push = git.pushBranch;
    const race = vi.spyOn(git, "pushBranch").mockImplementationOnce(async (args) => {
      await gitIn(fixture.repo, ["push", "origin", `${candidate}:refs/heads/${original}`]);
      return push(args);
    });

    try {
      await expect(promote()).rejects.toMatchObject({ details: { reason: "fresh_branch_required" } });
      expect(race).toHaveBeenCalledOnce();
      const [refused] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

      expect(refused.publishedBranch).toBeNull();
      expect(refused.branchDelivery?.target).toBeNull();
      expect(refused.branchDelivery?.pendingCreation).toBeUndefined();
      expect(await remoteHead(remote, original)).toBe(candidate);
      await gitIn(remote, ["update-ref", `refs/heads/${original}`, preservedSha, candidate]);
    } finally {
      race.mockRestore();
    }
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish,
      publicationReview: state.publicationReviews?.[0]?.token,
      deps: {
        ...defaultWorkbenchLifecycleDeps(),
        pushBranch: async () => { throw new Error("connection lost before push"); },
      },
    })).rejects.toThrow("connection lost before push");
    expect(await remoteHead(remote, publish.branchName)).toBeNull();

    // A tab opened before this attempt still shows the generated destination
    // and omits branchName. Even the same commit cannot authorize a new push.
    const stale = { details: { reason: "review_source_changed" } };
    const pending = (await reload()).pendingCreation;

    await expect(exportWorkbenchBranch(succRunId, { ...publish, branchName: null }))
      .rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, publish)).rejects.toMatchObject(stale);
    expect(await remoteHead(remote, original)).toBe(preservedSha);
    expect(await remoteHead(remote, publish.branchName)).toBeNull();
    expect((await reload()).pendingCreation).toEqual(pending);

    const changed = await commitFile(succWorkspace.worktreePath!, "change.txt", "more", "Further correction");
    const display = await reload();

    expect(display.suggestedPublicBranch).toBe(publish.branchName);
    expect(display.pendingCreation).toMatchObject({
      remote: "origin", branch: publish.branchName, head: candidate,
    });
    const attemptId = display.pendingCreation!.attemptId;

    await expect(exportWorkbenchBranch(succRunId, { ...publish, branchName: null }))
      .rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, reviewedCreation: { attemptId, head: candidate },
    })).rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, reviewedCreation: { attemptId: randomUUID(), head: changed },
    })).rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, branchName: "review/other",
    })).rejects.toMatchObject(stale);
    expect((await reload()).pendingCreation).toEqual(display.pendingCreation);
    expect(await remoteHead(remote, publish.branchName)).toBeNull();
    expect(await remoteHead(remote, "review/other")).toBeNull();

    const other = path.join(root, "other.git");

    await gitIn(root, ["init", "--bare", "-b", "main", other]);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", other]);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, reviewedCreation: { attemptId, head: changed },
    })).rejects.toMatchObject({ details: { reason: "repository_identity_mismatch" } });
    expect(await remoteHead(other, publish.branchName)).toBeNull();
    await gitIn(fixture.repo, ["remote", "set-url", "origin", remote]);

    const { POST } = await import("@/app/api/runs/[runId]/export-branch/route");
    const origin = new URL(process.env.AUTH_URL || "http://localhost").origin;
    const result = await POST(new Request(`${origin}/api/runs/${succRunId}/export-branch`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ ...publish, reviewedCreation: { attemptId, head: changed } }),
    }), { params: Promise.resolve({ runId: succRunId }) });

    expect(result.status, await result.clone().text()).toBe(200);
    expect(await result.json()).toMatchObject({ publishedBranch: display.suggestedPublicBranch });
    expect(await remoteHead(remote, publish.branchName)).toBe(changed);
    // Older writers retained the collision target even after the verified export.
    await database.db.update(workspaces).set({
      branchDelivery: sql`${workspaces.branchDelivery} || ${JSON.stringify({
        target: { remote: "origin", remoteBranch: original },
      })}::jsonb`,
    }).where(eq(workspaces.id, succWorkspace.id));
    await promote();
    expect(await remoteHead(remote, original)).toBe(preservedSha);
    expect(await remoteHead(remote, publish.branchName)).toBe(changed);
    const [settled] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

    expect(settled).toMatchObject({ promotionState: "done", publishedBranch: publish.branchName });
    expect(settled.branchDelivery?.target).toEqual({ remote: "origin", remoteBranch: publish.branchName });
    expect(settled.branchDelivery?.pendingCreation).toBeUndefined();
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("reconciles a landed Workbench creation without another push or confirmation", async () => {
  const { defaultWorkbenchLifecycleDeps } = await import("@/lib/workbench-lifecycle/deps");
  const { succRunId, remote, state, candidate } = await prepareFreshCorrection();
  const publish = {
    remote: "origin", branchName: "review/landed", snapshotDirty: false, commitMessage: null,
  };
  const deps = defaultWorkbenchLifecycleDeps();

  try {
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish,
      publicationReview: state.publicationReviews?.[0]?.token,
      deps: {
        ...deps,
        recordPublished: async () => { throw new Error("interrupted after push"); },
      },
    })).rejects.toThrow("interrupted after push");
    expect(await remoteHead(remote, publish.branchName)).toBe(candidate);

    const result = await exportWorkbenchBranch(succRunId, {
      ...publish,
      branchName: null,
      deps: {
        ...deps,
        pushBranch: async () => { throw new Error("unexpected second push"); },
      },
    });

    expect(result.publishedBranch).toBe(publish.branchName);
    expect(await remoteHead(remote, publish.branchName)).toBe(candidate);
    expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBeNull();
    const [settled] = await database.db.select().from(workspaces).where(eq(workspaces.runId, succRunId));

    expect(settled.branchDelivery?.pendingCreation).toBeUndefined();
    expect(settled.branchDelivery?.publishedSource).toMatchObject({
      branch: publish.branchName, head: candidate, remote: publish.remote,
    });
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it.each([
  { effect: "creation", recovery: "Review" },
  { effect: "update", recovery: "Workbench" },
] as const)("records the landed correction $effect before $recovery can publish a newer checkout", async ({ effect, recovery }) => {
  const { defaultWorkbenchLifecycleDeps } = await import("@/lib/workbench-lifecycle/deps");
  const { promoteRun } = await import("@/lib/runs/promote");
  const { succRunId, succWorkspace, remote, candidate } = await prepareFreshCorrection();
  const branch = "review/recovered";
  const ref = `refs/heads/${branch}`;
  const deps = defaultWorkbenchLifecycleDeps();
  const readWorkspace = async () => {
    const [workspace] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

    return workspace;
  };
  const currentRequest = async () => {
    const state = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });

    return {
      remote: "origin", branchName: branch, snapshotDirty: false, commitMessage: null,
      ...(state.pendingCreation
        ? { reviewedCreation: { attemptId: state.pendingCreation.attemptId, head: state.head! } }
        : { publicationReview: state.publicationReviews?.[0]?.token }),
    };
  };
  const promote = () => promoteRun(
    succRunId, {}, { sessionUser: { id: fixture.userId }, authorize: async () => undefined }, database.db,
  );

  try {
    let landed = candidate;

    if (effect === "update") {
      await exportWorkbenchBranch(succRunId, await currentRequest());
      landed = await commitFile(succWorkspace.worktreePath!, "update.txt", "update", "Update correction");
    }
    await expect(exportWorkbenchBranch(succRunId, {
      ...await currentRequest(),
      deps: {
        ...deps,
        recordPublished: async () => { throw new Error("interrupted after push"); },
      },
    })).rejects.toThrow("interrupted after push");
    expect(await remoteHead(remote, branch)).toBe(landed);

    if (effect === "creation") {
      // A failed older promotion can retain its target even after the
      // operator reviews an alternate destination in Workbench.
      await database.db.update(workspaces).set({
        branchDelivery: sql`${workspaces.branchDelivery} || ${JSON.stringify({
          target: { remote: "origin", remoteBranch: "review/obsolete" },
        })}::jsonb`,
      }).where(eq(workspaces.id, succWorkspace.id));
    }
    const next = await commitFile(succWorkspace.worktreePath!, "next.txt", "next", "New private commit");
    const recover = async () => recovery === "Review"
      ? promote()
      : exportWorkbenchBranch(succRunId, await currentRequest());

    // A different actor advanced the ref, even to the current checkout.
    // Only the persisted candidate may settle this interrupted attempt.
    await gitIn(fixture.repo, ["push", "origin", `${next}:${ref}`]);
    await expect(recover()).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: effect === "creation" ? "fresh_branch_required" : "prior_head_changed" },
    });
    expect((await readWorkspace()).branchDelivery?.publishedSource?.head).toBe(effect === "creation" ? undefined : candidate);
    await gitIn(remote, ["update-ref", ref, landed, next]);

    await expect(recover()).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "review_source_changed" },
    });
    const recovered = await readWorkspace();

    expect(recovered.branchDelivery?.publishedSource).toMatchObject({ remote: "origin", branch, head: landed });
    expect(recovered.branchDelivery?.pendingCreation).toBeUndefined();
    expect(recovered.branchDelivery?.pendingUpdate).toBeUndefined();
    expect(await remoteHead(remote, branch)).toBe(landed);
    await recover();
    expect(await remoteHead(remote, branch)).toBe(next);
    expect(await remoteHead(remote, "review/obsolete")).toBeNull();
    expect((await readWorkspace()).branchDelivery?.publishedSource?.head).toBe(next);
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("IT-DAC-09: reconstructs preserved snapshot worktree in isolation, blocks unavailable preservation, and enforces cycle-safe predecessor disclosure", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const { AGENT_TASK_CONTRACT_SHA256 } = await import("@/lib/run-results/agent-task-schema");
  const { previewAgentTaskReturn, submitAgentTaskReturn } = await import("@/lib/tasks/return-for-corrections");
  const {
    authorizeRunKnowledgeDisclosure,
    authorizeRunsKnowledgeDisclosure,
  } = await import("@/lib/brain/knowledge-run-disclosure");
  const { agentMemoryInjections, projectMembers, users } = await import("@/lib/db/schema");
  const {
    succRunId, succWorkspace, predRunId, taskId, predecessorBranch, candidate, remote, state,
    pkgInstallId, pkgName, devLinkId, devAgentId, headSha, preservedSha, principal, contract,
  } = await prepareFreshCorrection();

  try {
    await expect(exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: predecessorBranch, snapshotDirty: false,
      publicationReview: state.publicationReviews?.[0]?.token,
      commitMessage: null, force: true, expectedHead: preservedSha,
    })).rejects.toMatchObject({ code: "CONFLICT" });
    // A pre-existing equal SHA is not a receipt for this Run.
    await gitIn(fixture.repo, ["push", "origin", `${candidate}:refs/heads/feature/unowned`]);
    await expect(exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: "feature/unowned", snapshotDirty: false,
      publicationReview: state.publicationReviews?.[0]?.token,
      commitMessage: null, force: false,
    })).rejects.toMatchObject({ details: { reason: "fresh_branch_required" } });

    const publication = await import("@/lib/workbench-git/publication");
    const { promoteRun } = await import("@/lib/runs/promote");
    const git = await import("@/lib/worktree");
    const push = vi.spyOn(git, "pushBranch");
    const interruption = vi.spyOn(publication, "verifyPublishedSource")
      .mockRejectedValueOnce(new Error("interrupted after Git created the ref"));
    const retryDelivery = () => promoteRun(
      succRunId, {}, { sessionUser: { id: fixture.userId }, authorize: async () => undefined }, database.db,
    );

    try {
      await deliverRunIfAutoReady(succRunId, database.db);
      expect(await remoteHead(remote, predecessorBranch)).toBe(preservedSha);
      expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBe(candidate);
      const [interrupted] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

      expect(interrupted.publishedBranch).toBeNull();
      expect(interrupted.branchDelivery?.pendingCreation).toMatchObject({
        attemptId: interrupted.promotionAttemptId, kind: "promotion",
        branch: state.suggestedPublicBranch, remote: "origin", head: candidate,
      });
      await expect(exportWorkbenchBranch(succRunId, {
        remote: "origin", branchName: "review/redirect", snapshotDirty: false, commitMessage: null,
        reviewedCreation: { attemptId: interrupted.promotionAttemptId!, head: candidate },
      })).rejects.toMatchObject({ details: { reason: "public_name_fixed" } });
      expect(await remoteHead(remote, "review/redirect")).toBeNull();
      expect(push).toHaveBeenCalledOnce();
      // An unrelated advance after the interruption must not be credited to this attempt.
      const competing = await commitFile(fixture.repo, "competitor.txt", "competing edit", "Competing publication");
      const publicRef = `refs/heads/${state.suggestedPublicBranch}`;

      await gitIn(fixture.repo, ["push", "origin", `+${competing}:${publicRef}`]);
      await expect(retryDelivery()).rejects.toMatchObject({ details: { reason: "fresh_branch_required" } });
      expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBe(competing);
      await gitIn(remote, ["update-ref", publicRef, candidate, competing]);
      await database.db.update(workspaces).set({
        promotionState: "claiming", promotionClaimedAt: new Date(0),
      }).where(eq(workspaces.id, succWorkspace.id));
      await retryDelivery();
      expect(push).toHaveBeenCalledOnce();
      const [recovered] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

      expect(recovered.branchDelivery?.pendingCreation).toBeUndefined();
      expect(recovered).toMatchObject({
        promotionState: "done", publishedBranch: state.suggestedPublicBranch,
        branchDelivery: { publishedSource: { head: candidate } },
      });
    } finally {
      interruption.mockRestore();
      push.mockRestore();
    }
    const settled = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });
    const retry = await exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: settled.suggestedPublicBranch,
      publicationReview: settled.publicationReviews?.[0]?.token,
      snapshotDirty: false, commitMessage: null, force: false,
    });

    expect(retry.publishedBranch).toBe(state.suggestedPublicBranch);
    await verifyExistingPrCorrection(fixture, succRunId, taskId, retry.publishedBranch, remote);
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }

  // 1b. Deleting the preserved rescue ref before preparation MUST hold with seed_preservation_unavailable (never fall back to main).
  const missingSeedTaskId = randomUUID();
  const missingSeedTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: missingSeedTaskId,
    projectId: fixture.projectId,
    number: missingSeedTaskNum,
    title: "Lost preservation",
    prompt: "Prompt",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: lostSeedPredId } = await seedPrimaryAgentRunForReturnTest({
    taskId: missingSeedTaskId,
    taskNumber: missingSeedTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  const lostRescueRef = `refs/maister/rescue/${lostSeedPredId}/1`;

  await execFileAsync("git", ["update-ref", lostRescueRef, preservedSha], {
    cwd: fixture.repo,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: lostSeedPredId,
    projectId: fixture.projectId,
    branch: `maister/${lostSeedPredId}`,
    worktreePath: path.join(root, `wt-lost-${lostSeedPredId.slice(0, 8)}`),
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    archivedBranch: lostRescueRef,
    archivedCommit: preservedSha,
    archivedAt: new Date(),
    preservationOutcome: "snapshot_created",
    removalKind: "archive",
    removedAt: new Date(),
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
  });
  const lostPreview = await previewAgentTaskReturn(database.db, principal, {
    runId: lostSeedPredId,
    instructions: "Continue from rescue ref",
  });
  const lostSubmitted = await submitAgentTaskReturn(
    database.db,
    principal,
    {
      runId: lostSeedPredId,
      expectedPreviewDigest: lostPreview.previewDigest,
      expectedTaskRevision: lostPreview.taskRevision,
      expectedTargetRevision: lostPreview.targetRevision,
      instructions: "Continue from rescue ref",
    },
    randomUUID(),
  );

  await execFileAsync("git", ["update-ref", "-d", lostRescueRef], {
    cwd: fixture.repo,
  });
  const lostPrepared = await prepareTaskLaunchIntent(
    database.db,
    lostSubmitted.receipt.intentId,
  );

  expect(lostPrepared.state).toBe("held");
  expect(lostPrepared.runId).toBeNull();
  expect(lostPrepared.reason).toBe("seed_preservation_unavailable");
  const [lostIntent] = await database.db
    .select({ reason: taskLaunchIntents.reason })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, lostSubmitted.receipt.intentId));

  expect(lostIntent.reason).toBe("seed_preservation_unavailable");

  // 2. Predecessor disclosure propagation (single & batched) + cycle/missing-lineage fail-closed.
  const outsiderId = randomUUID();

  await database.db.insert(users).values({
    id: outsiderId,
    email: `outsider-dac09-${outsiderId.slice(0, 6)}@test.local`,
    role: "viewer",
    accountStatus: "active",
  });
  await database.db.insert(projectMembers).values({
    projectId: fixture.projectId,
    userId: outsiderId,
    role: "viewer",
  });
  const { agentMemoryVaults } = await import("@/lib/db/schema");
  const vaultId = randomUUID();

  await database.db.insert(agentMemoryVaults).values({
    id: vaultId,
    agentId: devAgentId,
    projectId: fixture.projectId,
  });
  await database.db.insert(agentMemoryInjections).values({
    id: randomUUID(),
    runId: predRunId,
    vaultId,
    sessionKey: `sess-${predRunId}`,
    protocolVersion: "v1",
    protocolSha256: "a".repeat(64),
    tree: { paths: [], truncated: false, references: [] },
    descriptorDigest: "b".repeat(64),
    renderedChars: 64,
    applicationState: "applied",
    applicationReceiptId: randomUUID(),
  });

  // Viewer lacks project_context access for predecessor vault -> BOTH single & batched disclosure refuse fail-closed on successor Run!
  await expect(
    database.db.transaction((tx) =>
      authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: outsiderId },
        succRunId,
      ),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });

  await expect(
    database.db.transaction((tx) =>
      authorizeRunsKnowledgeDisclosure(
        tx,
        { kind: "user", userId: outsiderId },
        [succRunId],
      ),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });

  // Active admin/member passes disclosure cleanly.
  await expect(
    database.db.transaction((tx) =>
      authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: fixture.userId },
        succRunId,
      ),
    ),
  ).resolves.toBeDefined();

  // Both activity and Inbox projections inherit the predecessor's restrictions
  // even when the successor has no native knowledge capture of its own.
  const outsider = { kind: "user" as const, userId: outsiderId };
  const member = { kind: "user" as const, userId: fixture.userId };
  const checkSuccessorVisibility = async (): Promise<void> => {
    for (const filter of [filterDisclosableRunIds, readableKnowledgeRunIds]) {
      expect(await filter(database.db, outsider, [succRunId])).toEqual(new Set());
      expect(await filter(database.db, member, [succRunId])).toEqual(
        new Set([succRunId]),
      );
    }
  };

  await checkSuccessorVisibility();
  await database.db.update(runs).set({
    knowledgeAccess: {
      schemaVersion: 1, state: "complete", generation: 1, restrictions: [],
    },
  }).where(eq(runs.id, succRunId));
  await checkSuccessorVisibility();

  // Missing predecessor lineage in execution_witness fails closed (never leaks unverified lineage).
  const danglingTaskId = randomUUID();
  const danglingTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: danglingTaskId,
    projectId: fixture.projectId,
    number: danglingTaskNum,
    title: "Dangling lineage",
    prompt: "Prompt",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: danglingRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId: danglingTaskId,
    taskNumber: danglingTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
    predecessorRunId: "missing-predecessor-run-id",
  });
  await expect(
    database.db.transaction((tx) =>
      authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: fixture.userId },
        danglingRunId,
      ),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });

  // Self-cycle in execution_witness->>'predecessorRunId' terminates boundedly and fails closed!
  const cycleTaskId = randomUUID();
  const cycleTaskNum = ++number;
  const selfCycleRunId = randomUUID();

  await insertAssignedTask(database.db, {
    id: cycleTaskId,
    projectId: fixture.projectId,
    number: cycleTaskNum,
    title: "Cycle lineage",
    prompt: "Prompt",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  await seedPrimaryAgentRunForReturnTest({
    runId: selfCycleRunId,
    taskId: cycleTaskId,
    taskNumber: cycleTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
    predecessorRunId: selfCycleRunId,
  });
  await expect(
    database.db.transaction((tx) =>
      authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: fixture.userId },
        selfCycleRunId,
      ),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });
}, 60_000);

it("rejects stale Workbench correction previews after template, checkout or publication changes", async () => {
  const { succRunId, succWorkspace, remote, state, candidate } = await prepareFreshCorrection();
  const [project] = await database.db.select().from(projects).where(eq(projects.id, fixture.projectId));
  const publish = {
    remote: "origin", branchName: state.suggestedPublicBranch, snapshotDirty: false, commitMessage: null,
    publicationReview: state.publicationReviews?.[0]?.token,
  };
  const stale = { code: "CONFLICT", details: { reason: "review_source_changed" } };

  try {
    await database.db.update(projects).set({ publicBranchTemplate: "changed/{task_key}-{slug}" })
      .where(eq(projects.id, fixture.projectId));
    await expect(exportWorkbenchBranch(succRunId, publish)).rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, branchName: null, publicationReview: undefined,
    })).rejects.toMatchObject(stale);
    const changed = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });

    expect(changed.suggestedPublicBranch).not.toBe(state.suggestedPublicBranch);
    expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBeNull();
    expect(await remoteHead(remote, changed.suggestedPublicBranch!)).toBeNull();
    await database.db.update(projects).set({ publicBranchTemplate: project.publicBranchTemplate })
      .where(eq(projects.id, fixture.projectId));
    const otherBranch = "review/from-other-tab";
    const { POST } = await import("@/app/api/runs/[runId]/export-branch/route");
    const origin = new URL(process.env.AUTH_URL || "http://localhost").origin;
    const published = await POST(new Request(`${origin}/api/runs/${succRunId}/export-branch`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ ...publish, branchName: otherBranch }),
    }), { params: Promise.resolve({ runId: succRunId }) });

    expect(published.status, await published.clone().text()).toBe(200);
    expect(await published.json()).toMatchObject({ publishedBranch: otherBranch });
    await expect(exportWorkbenchBranch(succRunId, { ...publish, branchName: otherBranch }))
      .rejects.toMatchObject(stale);
    const current = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });

    await commitFile(succWorkspace.worktreePath!, "after.txt", "new", "Further correction");
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, branchName: otherBranch, publicationReview: current.publicationReviews?.[0]?.token,
    })).rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, branchName: null, publicationReview: undefined,
    })).rejects.toMatchObject(stale);
    expect(await remoteHead(remote, otherBranch)).toBe(candidate);
    expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBeNull();
  } finally {
    await database.db.update(projects).set({ publicBranchTemplate: project.publicBranchTemplate })
      .where(eq(projects.id, fixture.projectId));
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("pins a verified correction update to its recorded repository and head after a private advance", async () => {
  const { promoteRun } = await import("@/lib/runs/promote");
  const { succRunId, succWorkspace, remote, state, candidate, preservedSha, headSha } = await prepareFreshCorrection();
  const branch = "review/custom";
  const other = path.join(root, randomUUID() + ".git");
  const promote = () => promoteRun(
    succRunId, {}, { sessionUser: { id: fixture.userId }, authorize: async () => undefined }, database.db,
  );

  try {
    await exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: branch, snapshotDirty: false, commitMessage: null,
      publicationReview: state.publicationReviews?.[0]?.token,
    });
    const changed = await commitFile(succWorkspace.worktreePath!, "after.txt", "new", "Further correction");

    await gitIn(root, ["init", "--bare", "-b", "main", other]);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", other]);
    await gitIn(fixture.repo, ["push", "origin", `${headSha}:refs/heads/main`, `${candidate}:refs/heads/${branch}`]);
    await expect(promote()).rejects.toMatchObject({ details: { reason: "repository_identity_mismatch" } });
    expect(await remoteHead(other, branch)).toBe(candidate);
    expect(await remoteHead(remote, branch)).toBe(candidate);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", remote]);
    await gitIn(remote, ["update-ref", `refs/heads/${branch}`, preservedSha, candidate]);
    await expect(promote()).rejects.toMatchObject({ details: { reason: "prior_head_changed" } });
    expect(await remoteHead(remote, branch)).toBe(preservedSha);
    await gitIn(remote, ["update-ref", `refs/heads/${branch}`, candidate, preservedSha]);
    await promote();
    expect(await remoteHead(remote, branch)).toBe(changed);
    expect(await remoteHead(other, branch)).toBe(candidate);
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("binds a correction sync to the verified publication and retains the new lease", async () => {
  const { syncRunTarget } = await import("@/lib/runs/sync-target");
  const { runSyncRecoverySweep } = await import("@/lib/runs/sync-recovery");
  const { succRunId, succWorkspace, remote, state, candidate } = await prepareFreshCorrection();
  const branch = "review/sync";
  const other = path.join(root, randomUUID() + ".git");
  const sync = () => syncRunTarget({
    runId: succRunId, actor: { type: "user", id: fixture.userId }, strategy: "merge",
    admission: "workbench", push: true, agent: false, db: database.db,
  });

  try {
    await exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: branch, snapshotDirty: false, commitMessage: null,
      publicationReview: state.publicationReviews?.[0]?.token,
    });
    await commitFile(fixture.repo, "advance.txt", "target", "Advance target");
    await gitIn(fixture.repo, ["push", "origin", "main"]);
    await gitIn(root, ["clone", "--bare", remote, other]);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", other]);
    await expect(sync()).rejects.toMatchObject({ details: { reason: "repository_identity_mismatch" } });
    expect(await remoteHead(other, branch)).toBe(candidate);
    expect(await remoteHead(remote, branch)).toBe(candidate);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", remote]);
    const [before] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));
    const result = await sync();

    expect(result.pushed).toBe(true);
    const [settled] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));
    const head = await remoteHead(remote, branch);

    expect(head).not.toBe(candidate);
    expect(settled.branchDelivery?.publishedSource).toMatchObject({ branch, head, remote: "origin" });
    expect(await remoteHead(other, branch)).toBe(candidate);

    // Crash after the remote accepted the sync, before the lifecycle transaction settled.
    await database.pool.query(
      `UPDATE workspaces SET lifecycle_operation_name = 'sync', lifecycle_operation_state = 'claiming',
       lifecycle_operation_attempt_id = $1, lifecycle_operation_expected_run_status = 'Review',
       lifecycle_operation_claimed_at = now(), lifecycle_operation_lease_expires_at = now() + interval '10 minutes',
       branch_delivery = $2 WHERE id = $3`, [randomUUID(), before.branchDelivery, succWorkspace.id],
    );
    await database.pool.query("UPDATE run_sync_attempts SET phase = 'pushing', pushed = false WHERE id = $1",
      [result.attemptId]);
    await runSyncRecoverySweep({ db: database.db, executionHosts: hostFixture.hosts });
    const [recovered] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

    expect(recovered.branchDelivery?.publishedSource).toEqual(settled.branchDelivery?.publishedSource);
    expect(recovered.lifecycleOperationState).toBe("none");
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);


it.each(["equal", "different"])("releases a definitively rejected creation so a fresh name can be published (%s head)", async (race) => {
  const { defaultWorkbenchLifecycleDeps } = await import("@/lib/workbench-lifecycle/deps");
  const { succRunId, remote, state, candidate, preservedSha } = await prepareFreshCorrection();
  const deps = defaultWorkbenchLifecycleDeps();
  const branchName = "review/contended";
  const tag = `unrelated-${succRunId}`;
  const competitor = race === "equal" ? candidate : preservedSha;
  const input = {
    remote: "origin", branchName, snapshotDirty: false, commitMessage: null,
    publicationReview: state.publicationReviews?.[0]?.token,
  };

  try {
    await expect(exportWorkbenchBranch(succRunId, {
      ...input,
      deps: {
        ...deps,
        pushBranch: async (args) => {
          await gitIn(fixture.repo, ["push", "origin", competitor + ":refs/heads/" + branchName]);
          await gitIn(fixture.repo, ["tag", "-a", tag, "-m", "not reviewed", candidate]);
          await gitIn(fixture.repo, ["config", "push.followTags", "true"]);

          return deps.pushBranch(args);
        },
      },
    })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await remoteHead(remote, branchName)).toBe(competitor);

    const refreshed = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });

    expect(refreshed.pendingCreation).toBeUndefined();
    await exportWorkbenchBranch(succRunId, {
      ...input, branchName: "review/fresh", publicationReview: refreshed.publicationReviews?.[0]?.token,
    });
    expect(await remoteHead(remote, "review/fresh")).toBe(candidate);
    expect(await gitIn(remote, ["tag", "--list", tag])).toBe("");
  } finally {
    await gitIn(fixture.repo, ["config", "--unset", "push.followTags"]);
    await gitIn(fixture.repo, ["tag", "--delete", tag]);
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("counts clean commits beyond a verified correction without a local tracking ref", async () => {
  const { succRunId, succWorkspace, state, candidate } = await prepareFreshCorrection();
  const reload = () => loadGitState({
    db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
  });

  try {
    await exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: "review/correction", snapshotDirty: false, commitMessage: null,
      publicationReview: state.publicationReviews?.[0]?.token,
    });
    expect((await reload()).unpushedCommits).toBe(0);
    const later = await commitFile(succWorkspace.worktreePath!, "change.txt", "more", "Further correction");

    expect(await reload()).toMatchObject({
      publishedRemoteHead: candidate, publishedTrackingHead: null, head: later,
      dirty: { tracked: 0, untracked: 0 }, unpushedCommits: 1,
    });
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("keeps instructions out of previewDigest but refuses a selected comment edited during handoff", async () => {
  const {
    principal, contract, devLinkId, devAgentId, pkgInstallId, pkgName, headSha, AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent(null);
  const { previewAgentTaskReturn, submitAgentTaskReturn } = await import(
    "@/lib/tasks/return-for-corrections"
  );
  const { taskComments } = await import("@/lib/db/schema");
  const taskId = randomUUID();
  const taskNum = ++number;

  await insertAssignedTask(database.db, {
    id: taskId,
    projectId: fixture.projectId,
    number: taskNum,
    title: "Decision A3 task",
    prompt: "Original prompt",
    status: "Done",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId } = await seedPrimaryAgentRunForReturnTest({
    taskId,
    taskNumber: taskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Done",
    baseCommit: headSha,
    mergeCommitSha: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      resolvesTask: true,
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId,
    projectId: fixture.projectId,
    branch: `maister/${runId}`,
    worktreePath: path.join(root, `wt-gone-${runId.slice(0, 8)}`),
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "done",
    removedAt: new Date(),
    removalKind: "retention_gc",
  });
  const commentId = randomUUID();

  await database.db.insert(taskComments).values({
    id: commentId,
    taskId,
    projectId: fixture.projectId,
    actorType: "user",
    actorId: fixture.userId,
    body: "Original review comment",
  });

  const p1 = await previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId],
    instructions: "Draft 1",
  });
  const p2 = await previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId],
    instructions: "Draft 2 with extra details",
  });

  // Decision A3: previewDigest excludes free-form instructions.
  expect(p2.previewDigest).toBe(p1.previewDigest);
  expect(p2.instructions).toBe("Draft 2 with extra details");

  // Mutate the selected comment AFTER preview/prepare and BEFORE beforeSettlement commits.
  const launch = await import("@/lib/tasks/launch-intent");
  const realPrepare = launch.prepareInteractiveTaskLaunchHandoff;
  const commentSpy = vi
    .spyOn(launch, "prepareInteractiveTaskLaunchHandoff")
    .mockImplementationOnce(async (...args) => {
      const prepared = await realPrepare(...args);

      await database.db
        .update(taskComments)
        .set({ body: "Edited mid-handoff" })
        .where(eq(taskComments.id, commentId));

      return prepared;
    });

  try {
    await expect(
      submitAgentTaskReturn(
        database.db,
        principal,
        {
          runId,
          expectedPreviewDigest: p2.previewDigest,
          expectedTaskRevision: p2.taskRevision,
          expectedTargetRevision: p2.targetRevision,
          feedbackCommentIds: [commentId],
          instructions: "Draft 2 with extra details",
          reopenCompletedTask: true,
        },
        randomUUID(),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "return_preview_changed" },
    });
    expect(commentSpy).toHaveBeenCalledOnce();
  } finally {
    commentSpy.mockRestore();
  }

}, 90_000);

it("refuses a published-only Return if the remote moves after preview and before handoff", async () => {
  const {
    principal, contract, devLinkId, devAgentId, pkgInstallId, pkgName, headSha, AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent(null);
  const { previewAgentTaskReturn, submitAgentTaskReturn } = await import(
    "@/lib/tasks/return-for-corrections"
  );
  const launch = await import("@/lib/tasks/launch-intent");
  const realPrepare = launch.prepareInteractiveTaskLaunchHandoff;
  const remotePath = path.join(root, `remote-pubonly-${randomUUID().slice(0, 8)}.git`);
  const pubBranch = `review/pubonly-${randomUUID().slice(0, 6)}`;

  await gitIn(root, ["init", "--bare", "-b", "main", remotePath]);
  await gitIn(fixture.repo, ["remote", "add", "origin", remotePath]);
  try {
    const pubWt = path.join(root, `wt-pubonly-${randomUUID().slice(0, 8)}`);

    await gitIn(fixture.repo, ["worktree", "add", "-b", `maister/pubonly-${randomUUID().slice(0, 6)}`, pubWt, headSha]);
    const commit1 = await commitFile(pubWt, "pubonly.txt", "v1\n", "Initial published commit");

    await gitIn(fixture.repo, ["push", "origin", `HEAD:refs/heads/main`]);
    await gitIn(pubWt, ["push", "origin", `${commit1}:refs/heads/${pubBranch}`]);
    const commit2 = await commitFile(pubWt, "pubonly.txt", "v2\n", "Remote race commit");

    await gitIn(fixture.repo, ["worktree", "remove", "--force", pubWt]);

    const pubTaskId = randomUUID();
    const pubTaskNum = ++number;

    await insertAssignedTask(database.db, {
      id: pubTaskId,
      projectId: fixture.projectId,
      number: pubTaskNum,
      title: "Published-only verifySeed",
      prompt: "Prompt",
      status: "InFlight",
      revision: 1,
      assignedAgentLinkId: devLinkId,
      targetRevision: 1,
      targetSource: "explicit",
      qualificationInputRevision: 1,
    });
    const { runId: pubRunId } = await seedPrimaryAgentRunForReturnTest({
      taskId: pubTaskId,
      taskNumber: pubTaskNum,
      targetRevision: 1,
      linkId: devLinkId,
      agentId: devAgentId,
      packageInstallId: pkgInstallId,
      packageName: pkgName,
      workspace: "worktree",
      finalStatus: "Review",
      baseCommit: headSha,
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        resolvesTask: false,
        deliveryObligation: "code_delivery",
      },
      contract: contract as unknown as Record<string, unknown>,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
    });
    const pubWsId = randomUUID();

    const { normalizePublicationOrigin } = await import(
      "../../../../runtime/workspace-publication"
    );
    const { retryDigest } = await import("@/lib/agents/retry-digest");
    const canonicalRemote = normalizePublicationOrigin(remotePath)!;

    await database.db.insert(workspaces).values({
      id: pubWsId,
      runId: pubRunId,
      projectId: fixture.projectId,
      branch: `maister/${pubRunId}`,
      worktreePath: path.join(root, `wt-removed-${pubRunId.slice(0, 8)}`),
      parentRepoPath: fixture.repo,
      baseCommit: headSha,
      targetBranch: "main",
      promotionMode: "publish_branch",
      promotionState: "done",
      publishedRemote: "origin",
      publishedBranch: pubBranch,
      publishedAt: new Date(),
      removedAt: new Date(),
      removalKind: "retention_gc",
      branchDelivery: {
        target: { remote: "origin", remoteBranch: pubBranch },
        error: null,
        publishedSource: {
          remote: "origin",
          branch: pubBranch,
          head: commit1,
          repositoryDigest: retryDigest(canonicalRemote),
        },
      },
    });

    const pubPreview = await previewAgentTaskReturn(database.db, principal, {
      runId: pubRunId,
      continueExistingBranch: true,
      instructions: "Continue on remote published branch",
    });

    expect(pubPreview.seedReady).toBe(true);
    expect(pubPreview.preservedSnapshotRef).toBeNull();
    expect(pubPreview.verifiedSeedSha).toBe(commit1);
    expect(pubPreview.branchContinuation).toBeTruthy();

    const remoteSpy = vi
      .spyOn(launch, "prepareInteractiveTaskLaunchHandoff")
      .mockImplementationOnce(async (...args) => {
        const prepared = await realPrepare(...args);

        // Advance remote published branch after preview/prepare, before settlement.
        await gitIn(fixture.repo, ["push", "origin", `${commit2}:refs/heads/${pubBranch}`]);

        return prepared;
      });

    try {
      await expect(
        submitAgentTaskReturn(
          database.db,
          principal,
          {
            runId: pubRunId,
            expectedPreviewDigest: pubPreview.previewDigest,
            expectedTaskRevision: pubPreview.taskRevision,
            expectedTargetRevision: pubPreview.targetRevision,
            continueExistingBranch: true,
            instructions: "Continue on remote published branch",
          },
          randomUUID(),
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "return_preview_changed" },
      });
      expect(remoteSpy).toHaveBeenCalledOnce();
    } finally {
      remoteSpy.mockRestore();
    }
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 90_000);
