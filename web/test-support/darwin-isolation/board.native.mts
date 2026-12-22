import type { Workspace } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";

import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { WORKSPACE_PUBLISH_OPERATION } from "../../../runtime/workspace-prepare";
import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeRetirement } from "./retirement.mts";

import { POST as archiveWorkbench } from "@/app/api/runs/[runId]/archive/route";
import { POST as promoteRun } from "@/app/api/runs/[runId]/promote/route";
import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { executionCommands, executionHosts, runs, tasks, workspaces } from "@/lib/db/schema";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { reserveWorkspaceGitOperation } from "@/lib/execution-host/workspace-checkpoint";
import { readAddressedWorkspaceReviewSnapshot } from "@/lib/execution-host/workspace-review";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { git } from "@/test-support/git-fixture";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";

// The session supplies identity only. The route authorizes the current user against PostgreSQL.
const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

async function requestBoardLaunch(
  project: Awaited<ReturnType<typeof seedOfflineAgentProject>>,
  executionHostId: string,
  deliveryPolicy?: StoredDeliveryPolicy,
): Promise<string> {
  const { taskId, selection, runnerId } = project;
  const query = new URLSearchParams({
    taskId,
    ...selection,
    placement: "pinned",
    executionHostId,
    ...(deliveryPolicy ? { deliveryPolicy: JSON.stringify(deliveryPolicy) } : {}),
  });
  const url = "http://localhost/api/task-launch-intents";
  const response = await options(
    new Request(url + "/options?" + query, {
      headers: {
        Accept: TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE + ", application/json",
      },
    }),
  );
  const preview: TaskLaunchOptionsSnapshot = await response.json();
  const placement = { kind: "pinned", executionHostId };

  expect({ status: response.status, preview }).toMatchObject({
    status: 200,
    preview: {
      taskId,
      placementV2: placement,
      target: {
        kind: "agent",
        agentId: selection.agentId,
        runnerIds: [runnerId],
        workspace: "worktree",
      },
      isolation: { slots: [{ class: "isolated", eligible: true }] },
    },
  });
  const post = await launch(
    new Request(url, {
      method: "POST",
      headers: {
        Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
        "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
        Origin: "http://localhost",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        taskId,
        ...selection,
        placement,
        ...(deliveryPolicy ? { deliveryPolicy } : {}),
        expectedTaskRevision: preview.taskRevision,
        expectedSettingsToken: preview.settingsToken,
      }),
    }),
  );

  expect(post.status).toBe(202);
  const receipt = taskLaunchV2ReceiptSchema.parse(await post.json());

  return receipt.requestId;
}

async function verifyReviewRefusals(
  db: Db,
  runId: string,
  assignmentId: string,
  reviewed: Readonly<{ head: string; fingerprint: string; target: string }>,
): Promise<void> {
  await expect(
    reserveWorkspaceGitOperation(db, {
      kind: "workspace.checkpoint",
      runId,
      assignmentId,
      operationKey: "board-review-checkpoint",
    }),
  ).rejects.toMatchObject({
    code: "CHECKPOINT",
    details: { reason: "workspace_checkpoint_unknown" },
  });
  const promotion = await promoteRun(
    new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode: "local_merge",
        deliveryPolicyOverride: { push: "never" },
        reviewedSource: { head: reviewed.head, fingerprint: reviewed.fingerprint },
        reviewedTargetCommit: reviewed.target,
      }),
    }),
    { params: Promise.resolve({ runId }) },
  );

  expect({ status: promotion.status, body: await promotion.json() }).toMatchObject({
    status: 409,
    body: {
      code: "PRECONDITION",
      details: { reason: "workspace_protocol_unsupported" },
    },
  });
}

async function archiveReviewedCheckout(runId: string): Promise<void> {
  const requestArchive = () => archiveWorkbench(
    new Request(`http://localhost/api/runs/${runId}/archive`, { method: "POST" }),
    { params: Promise.resolve({ runId }) },
  );
  const archive = await requestArchive();

  expect({ status: archive.status, body: await archive.json() }).toMatchObject({
    status: 200,
    body: {
      operation: "archive",
      runStatus: "Review",
      snapshotted: true,
      workspaceRemoved: true,
      idempotent: false,
    },
  });
  const replay = await requestArchive();

  expect({ status: replay.status, body: await replay.json() }).toMatchObject({
    status: 200,
    body: { workspaceRemoved: true, idempotent: true },
  });
}

async function verifyArchiveSettlement(
  db: Db,
  workspace: Workspace,
  assignmentId: string,
): Promise<Readonly<{ retainedCommit: string; retainedRef: string }>> {
  const { executionWorkspaceId: handle, workspaceGeneration: generation } = workspace;
  const commands = await db.select().from(executionCommands)
    .where(eq(executionCommands.runId, workspace.runId));
  const dispositionOwner = {
    state: "succeeded",
    executionHostId: workspace.executionHostId,
    executionAssignmentId: assignmentId,
    targetSessionId: handle,
  };
  const preservations = commands.filter(({ kind }) => kind === "workspace.preserve");
  const releases = commands.filter(({ kind }) => kind === "workspace.release");

  expect(commands.filter(({ kind }) =>
    kind === "workspace.checkpoint" || kind === "workspace.publish",
  )).toEqual([]);
  expect(preservations).toMatchObject([dispositionOwner]);
  expect(releases).toMatchObject([dispositionOwner]);
  const [preservation] = preservations;
  const { retainedCommit, retainedRef, proof, claimId, quiescenceId, fence } =
    preservation.result ?? {};

  if (typeof retainedCommit !== "string" || typeof retainedRef !== "string")
    throw new Error("Missing trusted archive commit and ref");
  expect(preservation.result).toMatchObject({
    handle, generation, dispositionId: preservation.id, disposition: "archive",
    proof: expect.stringMatching(/^[a-f0-9]{64}$/u),
  });
  expect(releases[0].result).toMatchObject({
    handle, generation, claimId, fence, quiescenceId, proof,
    dispositionId: preservation.id,
    disposition: "archive",
    removed: true,
    gitRegistration: "removed",
  });
  const [removed] = await db.select().from(workspaces)
    .where(eq(workspaces.id, workspace.id));

  expect(removed).toMatchObject({
    removalKind: "archive",
    archivedCommit: retainedCommit,
    removedAt: expect.any(Date),
  });

  return { retainedCommit, retainedRef };
}

it("T16 reviews an isolated board edit on the selected Darwin host and archives its exact checkout", async () => {
  await withNativeBoardHost(
    "darwin_board",
    seedOfflineAgentProject,
    async ({ db, root, project, host, executionHostId, runUntilReview }) => {
      const { repo, userId } = project;

      session.userId = userId;
      await writeFile(join(repo, host.offlineEditPath), "original\n", {
        flag: "wx",
      });
      await git(repo, "add", "--", host.offlineEditPath);
      await git(repo, "commit", "-qm", "offline fixture");
      const baseCommit = await git(repo, "rev-parse", "HEAD");
      const baseRefs = await git(repo, "show-ref");

      const requestId = await requestBoardLaunch(project, executionHostId);
      const runId = await runUntilReview(requestId);
      const commands = await db
        .select({
          kind: executionCommands.kind,
          state: executionCommands.state,
          applicationState: executionCommands.applicationState,
        })
        .from(executionCommands)
        .where(eq(executionCommands.runId, runId));

      for (const kind of [
        "workspace.prepare",
        "workspace.materialize",
        "session.create",
      ] as const)
        expect(
          commands.filter((row) => row.kind === kind),
          kind,
        ).toMatchObject([{ state: "succeeded" }]);
      expect(
        commands.filter((row) => row.kind === "session.prompt"),
      ).toMatchObject([{ state: "succeeded", applicationState: "applied" }]);
      // The host can retire the process before the prompt owner observes the terminal event.
      const deletions = commands.filter((row) => row.kind === "session.delete");

      if (deletions.length)
        expect(deletions).toMatchObject([{ state: "succeeded" }]);

      await verifyNativeRetirement(db, host, runId);
      const [workspace] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, runId));

      if (!workspace.executionWorkspaceId || !workspace.workspaceGeneration)
        throw new Error("Missing assigned workspace");
      expect(workspace.executionHostId).toBe(executionHostId);
      const checkout = host.checkoutPath(workspace.executionWorkspaceId);
      const review = await readAddressedWorkspaceReviewSnapshot({
        db,
        workspace,
        range: { base: baseCommit },
        signal: AbortSignal.timeout(10_000),
      });

      expect(review.files.map((file) => file.path)).toEqual([
        host.offlineEditPath,
      ]);
      expect(review.patch).toMatch(/^\+Darwin offline ACP edit$/mu);
      expect(await readFile(join(checkout, host.offlineEditPath), "utf8")).toBe(
        host.offlineEdit,
      );

      const [{ executionAssignmentId: assignmentId }] = await db
        .select({ executionAssignmentId: runs.executionAssignmentId })
        .from(runs)
        .where(eq(runs.id, runId));

      if (!assignmentId) throw new Error("Missing original assignment");
      const archiveRepository = dirname(
        await git(
          checkout,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ),
      );
      const sibling = join(root, "sibling");
      const siblingEdit = "sibling change\n";

      await git(archiveRepository, "worktree", "add", "--detach", sibling, baseCommit);
      await writeFile(join(sibling, host.offlineEditPath), siblingEdit);

      await verifyReviewRefusals(db, runId, assignmentId, {
        head: await git(checkout, "rev-parse", "HEAD"),
        fingerprint: "sha256:" + review.sha256,
        target: baseCommit,
      });
      await archiveReviewedCheckout(runId);
      const { retainedCommit, retainedRef } = await verifyArchiveSettlement(
        db, workspace, assignmentId,
      );

      expect(await git(archiveRepository, "rev-parse", retainedRef)).toBe(
        retainedCommit,
      );
      expect(await git(archiveRepository, "rev-parse", retainedCommit + "^1")).toBe(
        baseCommit,
      );
      expect(await git(archiveRepository, "rev-parse", retainedCommit + "^{tree}")).toBe(
        review.worktreeTree,
      );
      await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
      const registrations = (await git(archiveRepository, "worktree", "list", "--porcelain"))
        .split("\n").filter((line) => line.startsWith("worktree "));

      expect(registrations.sort()).toEqual(
        [archiveRepository, sibling].sort().map((path) => "worktree " + path),
      );
      expect(await git(sibling, "rev-parse", "HEAD")).toBe(baseCommit);
      expect(await readFile(join(sibling, host.offlineEditPath), "utf8")).toBe(siblingEdit);
      expect(await git(repo, "show-ref")).toBe(baseRefs);
      expect(await readFile(join(repo, host.offlineEditPath), "utf8")).toBe(
        "original\n",
      );
      expect(await readFile(host.outsideFile, "utf8")).toBe("parent only\n");
    },
  );
}, 180_000);

async function verifyLocalPublicationCheckout(
  root: string,
  checkout: string,
  repo: string,
): Promise<void> {
  const managed = join(root, ".maister", "managed-workspaces");
  const cacheGit = await git(
    checkout, "rev-parse", "--path-format=absolute", "--git-common-dir",
  );

  expect(dirname(checkout)).toBe(join(managed, "runs"));
  expect(await realpath(checkout)).toBe(checkout);
  expect(dirname(dirname(cacheGit))).toBe(join(managed, "repositories"));
  expect(await realpath(cacheGit)).toBe(cacheGit);
  expect(await git(checkout, "remote", "get-url", "--all", "origin")).toBe(repo);
  expect(await git(checkout, "remote", "get-url", "--push", "--all", "origin")).toBe(repo);
  expect(await git(checkout, "status", "--porcelain")).toBe("");
}

it("T16 publishes reviewed protected source to one approved local branch", async () => {
  await withNativeBoardHost(
    "darwin_board_publication",
    seedOfflineAgentProject,
    async ({ db, root, project, host, executionHostId, runUntilReview }) => {
      const { repo, userId, projectId, taskId } = project;
      const targetBranch = "fixture-delivery";
      const targetRef = `refs/heads/${targetBranch}`;
      const deliveryPolicy: StoredDeliveryPolicy = {
        strategy: "merge", push: "on_success", trigger: "manual", targetBranch,
      };

      session.userId = userId;
      expect(repo).toBe(join(root, "repo"));
      expect(await realpath(repo)).toBe(repo);
      expect(await realpath(join(repo, ".git"))).toBe(join(repo, ".git"));
      expect(await git(repo, "remote")).toBe("");
      const priorTarget = await git(repo, "rev-parse", "HEAD");

      await git(repo, "branch", targetBranch, priorTarget);
      await writeFile(join(repo, host.offlineEditPath), "reviewed source\n", { flag: "wx" });
      await git(repo, "add", "--", host.offlineEditPath);
      await git(repo, "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture source to review");
      const head = await git(repo, "rev-parse", "HEAD");
      const refsBefore = (await git(repo, "show-ref")).split("\n");

      await db.update(tasks).set({ prompt: "defer-offline-edit. Review the committed source." })
        .where(eq(tasks.id, taskId));
      const requestId = await requestBoardLaunch(project, executionHostId, deliveryPolicy);
      const runId = await runUntilReview(requestId);

      await verifyNativeRetirement(db, host, runId);
      const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
      const { executionWorkspaceId: handle, workspaceGeneration: generation } = workspace;

      if (!handle || !generation) throw new Error("Missing retained publication checkout");
      expect(workspace).toMatchObject({ ownershipKind: "host_owned", executionHostId, baseCommit: head });
      const checkout = host.checkoutPath(handle);

      await verifyLocalPublicationCheckout(root, checkout, repo);
      const source = await readAddressedWorkspaceReviewSnapshot({
        db, workspace, range: { base: head }, signal: AbortSignal.timeout(10_000),
      });

      expect(source).toMatchObject({ baseCommit: head, files: [] });
      const send = () => promoteRun(
        new NextRequest(`http://localhost/api/runs/${runId}/promote`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            reviewedSource: { head, fingerprint: "sha256:" + source.sha256 },
            reviewedTargetCommit: priorTarget,
          }),
        }),
        { params: Promise.resolve({ runId }) },
      );
      const response = await send();
      const body = await response.json();

      expect({ status: response.status, body }).toMatchObject({
        status: 200,
        body: { commit: expect.stringMatching(/^[a-f0-9]{40}$/u) },
      });
      const observedTarget = await git(repo, "rev-parse", targetRef);

      expect(observedTarget).not.toBe(priorTarget);
      expect(body.commit).toBe(observedTarget);
      expect(await git(repo, "rev-list", "--parents", "-n", "1", targetRef)).toBe(
        `${observedTarget} ${priorTarget} ${head}`,
      );
      expect(await git(repo, "rev-parse", `${targetRef}^{tree}`)).toBe(source.worktreeTree);
      const replay = await send();

      expect({ status: replay.status, body: await replay.json() }).toEqual({ status: 200, body });
      expect(await git(repo, "reflog", "show", "--format=%H", targetRef)).toBe(`${observedTarget}\n${priorTarget}`);
      expect((await git(repo, "show-ref")).split("\n")).toEqual(
        refsBefore.map((ref) => ref === `${priorTarget} ${targetRef}` ? `${observedTarget} ${targetRef}` : ref),
      );
      expect(await git(repo, "remote")).toBe("");
      expect(await git(checkout, "rev-parse", "HEAD")).toBe(head);
      expect(await git(checkout, "status", "--porcelain")).toBe("");
      const [run] = await db.select().from(runs).where(eq(runs.id, runId));
      const commands = await db.select().from(executionCommands)
        .where(eq(executionCommands.runId, runId));
      const publications = commands.filter(({ kind }) => kind === "workspace.publish");

      expect(run).toMatchObject({
        status: "Done", promotedHeadSha: observedTarget, deliveryPolicySnapshot: deliveryPolicy,
      });
      expect(publications).toMatchObject([{
        state: "succeeded",
        executionAssignmentId: run.executionAssignmentId,
        executionHostId,
        targetSessionId: handle,
        payload: {
          generation,
          reviewDigest: source.sha256,
          expected: { head, remoteId: projectId, targetRef, priorTarget },
          integration: "merge",
          publication: "promote",
        },
      }]);
      const [publication] = publications;
      const [selectedHost] = await db.select().from(executionHosts)
        .where(eq(executionHosts.id, executionHostId));
      const { getWorkspaceCommandReceipt } = transportForExecutionHost(selectedHost);

      if (!getWorkspaceCommandReceipt) throw new Error("Missing workspace receipt transport");
      const receipt = await getWorkspaceCommandReceipt(publication.id);

      expect(receipt).toMatchObject({
        commandId: publication.id,
        phase: "completed",
        operationId: WORKSPACE_PUBLISH_OPERATION,
        eventId: publication.result?.eventId,
        outcomeSha256: publication.result?.outcomeSha256,
        owner: {
          kind: "workspaceOperation",
          hostKey: host.capability.hostKey,
          workspaceHandle: handle,
          workspaceGeneration: generation,
          claimId: publication.payload.claimId,
          fence: publication.payload.fence,
        },
        target: { kind: "workspace", handle, generation },
        result: {
          publication: "promote",
          git: { generation, head, priorTarget, observedTarget },
        },
      });
    },
  );
}, 180_000);
