import type { Workspace } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";

import { randomUUID } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeRetirement } from "./retirement.mts";

import { POST as archiveWorkbench } from "@/app/api/runs/[runId]/archive/route";
import { POST as promoteRun } from "@/app/api/runs/[runId]/promote/route";
import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { executionCommands, runs, workspaces } from "@/lib/db/schema";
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
): Promise<string> {
  const { taskId, selection, runnerId } = project;
  const query = new URLSearchParams({
    taskId,
    ...selection,
    placement: "pinned",
    executionHostId,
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
