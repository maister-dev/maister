import type { PrAdapter } from "@/lib/runs/pr-adapter";
import type { TaskLaunchFixture } from "@/test-support/task-launch-admission";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, vi } from "vitest";

import { PATCH } from "@/app/api/runs/[runId]/delivery-policy/route";
import { verifyAcceptedWorktreeCheckout } from "@/lib/agents/session-workspace-prep";
import { requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projects, runResults, runs, taskExternalSources, tasks, workspaces } from "@/lib/db/schema";
import { promoteRun } from "@/lib/runs/promote";
import { completeTaskFromConfirmedMerge } from "@/lib/services/task-completion";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { previewAgentTaskReturn, submitAgentTaskReturn } from "@/lib/tasks/return-for-corrections";
import * as provider from "@/lib/workbench-git/pull-request";
import { loadGitState } from "@/lib/workbench-git/read-model";
import { openPullRequest } from "@/lib/workbench-git/service";
import { commitFile, gitIn, remoteHead } from "@/test-support/git-remote-fixture";

/** Drive one more correction of an already published primary through its original PR. */
export async function verifyExistingPrCorrection(
  fixture: TaskLaunchFixture,
  predecessorId: string,
  taskId: string,
  branch: string,
  remote: string,
): Promise<void> {
  const db = getDb();
  const [project] = await db.select().from(projects).where(eq(projects.id, fixture.projectId));
  const origin = new URL(process.env.AUTH_URL || "http://localhost").origin;
  const issue = "acme/repo#103";
  const authored = "Keep the reviewer’s release notes.";
  const pr = { number: 42, url: "https://github.com/acme/repo/pull/42", reused: false };
  const writePr = vi.fn<PrAdapter["createOrUpdatePr"]>().mockResolvedValue(pr);
  const preflight = vi.spyOn(provider, "preflightedPrAdapter").mockResolvedValue({
    preflight: async () => undefined,
    createOrUpdatePr: writePr,
  });
  const readPr = vi.spyOn(provider, "readRecordedPullRequest").mockImplementation(async ({ prNumber }) => {
    expect(prNumber).toBe(pr.number);
    const headSha = await remoteHead(remote, branch);

    if (!headSha) throw new Error("The PR branch no longer exists");
    return {
      state: "open",
      baseRef: "refs/heads/main",
      headRef: `refs/heads/${branch}`,
      headSha,
      isCrossRepository: false,
    };
  });

  try {
    await db.insert(taskExternalSources).values({
      id: randomUUID(), projectId: project.id, taskId,
      sourceKind: "github", sourceInstance: "github.com", scopeKey: "acme/repo",
      externalId: "103", externalKey: "#103", externalUrl: "https://github.com/acme/repo/issues/103",
      origin: "manual", createdByActorType: "user",
    });
    // Give the provider boundary its GitHub identity for generating the body.
    // The actual Git destination and the continuation's identity stay local.
    await db.update(projects).set({ provider: "github", repoUrl: "https://github.com/acme/repo.git" })
      .where(eq(projects.id, project.id));
    try {
      const open = () => openPullRequest(predecessorId, {
        body: authored, closingReference: `Closes ${issue}`, targetBranch: "main",
      }, { origin });
      const other = `${remote}-mirror.git`;
      const setOrigin = (url: string) => gitIn(fixture.repo, ["remote", "set-url", "origin", url]);
      const mismatch = { details: { reason: "repository_identity_mismatch" } };

      await gitIn(fixture.repo, ["clone", "--bare", remote, other]);
      await setOrigin(other);
      await expect(open()).rejects.toMatchObject(mismatch);
      expect(preflight).not.toHaveBeenCalled();
      await setOrigin(remote);
      writePr.mockImplementationOnce(async (request) => {
        await request.beforeWrite?.();
        await setOrigin(other);
        return pr;
      });
      await expect(open()).rejects.toMatchObject(mismatch);
      const [unattached] = await db.select().from(workspaces).where(eq(workspaces.runId, predecessorId));
      const source = unattached.branchDelivery?.publishedSource;

      expect(unattached.prUrl).toBeNull();
      expect(source).toMatchObject({ branch, head: await remoteHead(remote, branch) });
      expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ repositoryDigest: source?.repositoryDigest }));
      expect(writePr.mock.calls[0][0]).toMatchObject({ expectedHead: source?.head, sourceBranch: branch });
      await setOrigin(remote);
      writePr.mockClear();
      await open();
    } finally {
      await db.update(projects).set({ provider: project.provider, repoUrl: project.repoUrl })
        .where(eq(projects.id, project.id));
    }
    const principal = await interactiveTaskLaunchPrincipal();
    const input = {
      runId: predecessorId,
      instructions: "Update the open pull request",
      continueExistingBranch: true,
    };
    const preview = await previewAgentTaskReturn(db, principal, input);

    expect(preview).toMatchObject({ seedReady: true, existingBranchOption: { prNumber: pr.number } });
    if (!preview.verifiedSeedSha) throw new Error("Missing published correction seed");
    const handoff = await submitAgentTaskReturn(db, principal, {
      ...input,
      expectedPreviewDigest: preview.previewDigest,
      expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision,
      reopenCompletedTask: preview.reopenRequired,
    }, randomUUID());
    const { runId } = await prepareTaskLaunchIntent(db, handoff.receipt.intentId);

    if (!runId) throw new Error("The assigned PR correction did not bind");
    const [successor] = await db.select().from(runs).where(eq(runs.id, runId));
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
    const [result] = await db.select().from(runResults).where(eq(runResults.runId, predecessorId));

    if (!workspace.worktreePath) throw new Error("Missing assigned correction worktree");
    await verifyAcceptedWorktreeCheckout({
      db, project, runId, cwd: workspace.worktreePath,
      run: {
        ...successor, acpSessionId: null, runnerSnapshot: null, runnerId: fixture.runnerId,
        capabilityAgent: "claude", runnerResolutionTier: null,
      },
      retryRecipe: null, preparation: null, preparationCommit: null,
    });
    const candidate = await commitFile(workspace.worktreePath, "review.txt", "reviewed", "Address PR feedback");
    await db.insert(runResults).values({ ...result, id: randomUUID(), runId });
    await db.update(runs).set({ status: "Review", reviewEnteredAt: new Date() }).where(eq(runs.id, runId));

    const response = await PATCH(new NextRequest(`${origin}/api/runs/${runId}/delivery-policy`, {
      method: "PATCH", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ action: "set_task_resolution", resolvesTask: false }),
    }), { params: Promise.resolve({ runId }) });

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ details: { reason: "delivery_already_started" } });
    const state = await loadGitState({ db, runId, viewerUserId: fixture.userId, origin });

    expect(state.taskResolution).toEqual({ resolvesTask: true, frozen: true });
    await promoteRun(runId, {
      reviewedTargetCommit: state.targetHead ?? undefined,
      reviewedSource: state.branchContinuation?.reviewedSource ?? undefined,
      confirmExistingBranchUpdate: {
        predecessorRunId: predecessorId, remote: "origin", remoteBranch: branch,
        expectedPriorHead: preview.verifiedSeedSha, expectedPrNumber: pr.number,
      },
    }, {
      sessionUser: { id: fixture.userId },
      authorize: async (projectId) => {
        await requireProjectAction(projectId, "promoteRun");
      },
    }, db);
    expect(await remoteHead(remote, branch)).toBe(candidate);
    expect(writePr).toHaveBeenCalledOnce();
    expect(writePr.mock.calls[0][0]).toMatchObject({ sourceBranch: branch, body: `${authored}\n\nCloses ${issue}` });

    await db.update(workspaces).set({ prState: "merged", prMergedAt: new Date() }).where(eq(workspaces.runId, runId));
    expect(await db.transaction((tx) => completeTaskFromConfirmedMerge(taskId, runId, tx)))
      .toEqual({ kind: "apply", runId });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));

    expect(task.status).toBe("Done");
  } finally {
    readPr.mockRestore();
    preflight.mockRestore();
  }
}
