import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeRetirement } from "./retirement.mts";

import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { executionCommands, workspaces } from "@/lib/db/schema";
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

it("T16 sends a board task to the selected Darwin host and reviews its isolated edit", async () => {
  await withNativeBoardHost(
    "darwin_board",
    seedOfflineAgentProject,
    async ({ db, project, host, executionHostId, runUntilReview }) => {
      const { repo, userId } = project;

      session.userId = userId;
      await writeFile(join(repo, host.offlineEditPath), "original\n", {
        flag: "wx",
      });
      await git(repo, "add", "--", host.offlineEditPath);
      await git(repo, "commit", "-qm", "offline fixture");
      const baseCommit = await git(repo, "rev-parse", "HEAD");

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

      if (!workspace.executionWorkspaceId)
        throw new Error("Missing assigned workspace");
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
      expect(
        await readFile(
          join(
            host.checkoutPath(workspace.executionWorkspaceId),
            host.offlineEditPath,
          ),
          "utf8",
        ),
      ).toBe(host.offlineEdit);
      expect(await readFile(join(repo, host.offlineEditPath), "utf8")).toBe(
        "original\n",
      );
      expect(await readFile(host.outsideFile, "utf8")).toBe("parent only\n");
    },
  );
}, 180_000);
