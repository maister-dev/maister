import type { NativeHost } from "#darwin-host";
import type { Workspace } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { WORKSPACE_PUBLISH_OPERATION } from "../../../runtime/workspace-prepare";
import { bootNativeHost } from "#darwin-host";
import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeRetirement } from "./retirement.mts";

import { POST as archiveWorkbench } from "@/app/api/runs/[runId]/archive/route";
import { POST as dropRunRoute } from "@/app/api/runs/[runId]/drop/route";
import { POST as promoteRun } from "@/app/api/runs/[runId]/promote/route";
import { POST as stopRunRoute } from "@/app/api/runs/[runId]/stop/route";
import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import {
  executionAssignments, executionCommands, executionHosts,
  executionIsolationBindings, flows, projects, runs, runSessionIncarnations,
  taskLaunchIntents, taskLaunchRequests, tasks, workspaces,
} from "@/lib/db/schema";
import {
  ensureAdditionalExecutionDataPlane,
  ensurePrimaryExecutionDataPlane,
} from "@/lib/execution-host/event-plane";
import { pinnedExecutionHostTransport, transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { reserveWorkspaceGitOperation } from "@/lib/execution-host/workspace-checkpoint";
import { readAddressedWorkspaceReviewSnapshot } from "@/lib/execution-host/workspace-review";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import { recoverAddressedAgentStop, recoverAddressedFlowStop } from "@/lib/runs/stop";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { dispatchTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { acceptVersionedInteractiveTaskLaunch, taskLaunchV2Preview } from "@/lib/tasks/launch-v2";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { git } from "@/test-support/git-fixture";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import { installOfflineFlow } from "@/test-support/offline-flow";

// The session supplies identity only. The route authorizes the current user against PostgreSQL.
const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

async function prepareBoardLaunch(
  project: Awaited<ReturnType<typeof seedOfflineAgentProject>>,
  executionHostId: string,
  deliveryPolicy?: StoredDeliveryPolicy,
): Promise<() => Promise<string>> {
  const requestKey = randomUUID();
  const { taskId, selection, runnerId } = project;
  const query = new URLSearchParams({
    taskId,
    ...selection,
    placement: "pinned",
    executionHostId,
    ...(deliveryPolicy
      ? { deliveryPolicy: JSON.stringify(deliveryPolicy) }
      : {}),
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
  return async () => {
    const post = await launch(
      new Request(url, {
        method: "POST",
        headers: {
          Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
          "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
          Origin: "http://localhost",
          "Idempotency-Key": requestKey,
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
  };
}

async function requestBoardLaunch(
  project: Awaited<ReturnType<typeof seedOfflineAgentProject>>,
  executionHostId: string,
  deliveryPolicy?: StoredDeliveryPolicy,
): Promise<string> {
  return (await prepareBoardLaunch(project, executionHostId, deliveryPolicy))();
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
  const requestArchive = () =>
    archiveWorkbench(
      new Request(`http://localhost/api/runs/${runId}/archive`, {
        method: "POST",
      }),
      { params: Promise.resolve({ runId }) },
    );
  let outcome:
    { status: number; body: { code?: string; message?: string } } | undefined;

  await vi.waitUntil(
    async () => {
      const archive = await requestArchive();

      outcome = { status: archive.status, body: await archive.json() };
      return !(
        outcome.status === 409 &&
        outcome.body.code === "CONFLICT" &&
        outcome.body.message === "The Run is being changed by another operation"
      );
    },
    { timeout: 5_000, interval: 100 },
  );

  expect(outcome).toMatchObject({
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

async function withThreeHostNativeBoard(
  databaseName: string,
  verify: (
    input: Readonly<{
      db: Db;
      project: Awaited<ReturnType<typeof seedOfflineAgentProject>>;
      host: NativeHost;
      executionHostId: string;
      runUntilReview: (requestId: string) => Promise<string>;
      controls: readonly NativeHost[];
      workerIds: readonly number[];
      connections: () => number;
      base: string;
    }>,
  ) => Promise<void>,
  onWorkerStarted?: (pid: number) => Promise<void>,
): Promise<void> {
  const controls: NativeHost[] = [];
  const workerIds: number[] = [];
  let connections = 0;
  const listener = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  const controlRoot = await realpath(await mkdtemp("/tmp/ms-controls."));

  try {
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const address = listener.address();

    if (!address || typeof address === "string")
      throw new Error("Missing loopback probe port");
    const observeProcess = promisify(execFile);

    await withNativeBoardHost(
      databaseName,
      seedOfflineAgentProject,
      async ({ db, project, host, executionHostId, runUntilReview }) => {
        session.userId = project.userId;
        const [primary, ineligible] = controls;

        expect(
          new Set(
            [host, primary, ineligible].map(
              ({ capability }) => capability.storeId,
            ),
          ).size,
        ).toBe(3);
        expect(
          new Set(
            [host, primary, ineligible].map(
              ({ capability }) => capability.hostKey,
            ),
          ).size,
        ).toBe(3);

        await writeFile(
          join(project.repo, host.offlineEditPath),
          "original\n",
          { flag: "wx" },
        );
        await git(project.repo, "add", "--", host.offlineEditPath);
        await git(project.repo, "commit", "-qm", "assigned peer fixture");
        const base = await git(project.repo, "rev-parse", "HEAD");

        for (const control of controls) {
          const transport = pinnedExecutionHostTransport({
            url: control.url,
            hostKey: control.capability.hostKey,
          });

          if (!transport.resolveWorkspaceRevision)
            throw new Error("The fixture transport lacks source verification");
          await expect(
            transport.resolveWorkspaceRevision(
              project.projectId,
              "refs/heads/main",
            ),
          ).rejects.toMatchObject({
            code: "PRECONDITION",
            details: { reason: "resource_not_found", httpStatus: 404 },
          });
        }

        // The Board's configured local path has no checkout. Only B can
        // resolve the project ID to an actual repository.
        const managerCheckout = join(
          controlRoot,
          "manager-checkout-unavailable",
        );

        await db
          .update(projects)
          .set({ repoPath: managerCheckout, maisterYamlPath: null })
          .where(eq(projects.id, project.projectId));
        await expect(lstat(managerCheckout)).rejects.toMatchObject({
          code: "ENOENT",
        });

        await verify({
          db,
          project,
          host,
          executionHostId,
          runUntilReview,
          controls,
          workerIds,
          connections: () => connections,
          base,
        });
      },
      {
        observe: {
          loopbackPort: address.port,
          async workerStarted(pid) {
            const { stdout } = await observeProcess("/bin/ps", [
              "-p",
              String(pid),
              "-o",
              "uid=",
            ]);

            expect(stdout.trim()).toMatch(/^\d+$/u);
            workerIds.push(Number(stdout.trim()));
            if (onWorkerStarted) await onWorkerStarted(pid);
          },
        },
        async register(db, project, host) {
          const bootControl = async (name: string): Promise<NativeHost> => {
            const directory = join(controlRoot, name);

            await mkdir(directory, { mode: 0o700 });
            const control = await bootNativeHost(directory, project.runnerId);

            controls.push(control);

            return control;
          };

          vi.stubEnv("MAISTER_WORKSPACE_REPOSITORIES", "{}");
          const primary = await bootControl("control-a");
          const ineligible = await bootControl("control-c");

          vi.stubEnv(
            "MAISTER_WORKSPACE_REPOSITORIES",
            JSON.stringify({ [project.projectId]: project.repo }),
          );
          vi.stubEnv("MAISTER_SUPERVISOR_URL", primary.url);
          vi.stubEnv(
            "MAISTER_SELECTED_EXECUTION_HOST_KEY",
            primary.capability.hostKey,
          );
          const registeredPrimary = await ensurePrimaryExecutionDataPlane({
            db,
            refreshDirectRunners: false,
          });

          expect(registeredPrimary.status).toBe("registered");

          const c = {
            url: ineligible.url,
            hostKey: ineligible.capability.hostKey,
            displayName: "Darwin control C",
            projectIds: [],
            maxConcurrentRuns: 1,
          };
          const registeredControl = await ensureAdditionalExecutionDataPlane(
            c,
            { db, refreshDirectRunners: false },
          );

          expect(registeredControl).toMatchObject({
            status: "unavailable",
            reason: "workspace_protocol_unsupported",
          });

          const b = {
            url: host.url,
            hostKey: host.capability.hostKey,
            displayName: "Darwin assigned peer B",
            projectIds: [project.projectId],
            maxConcurrentRuns: 1,
          };

          vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([b]));

          return ensureAdditionalExecutionDataPlane(b, {
            db,
            refreshDirectRunners: false,
          });
        },
      },
    );
  } finally {
    if (listener.listening)
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    await Promise.all(controls.map((control) => control.stop()));
    await rm(controlRoot, { recursive: true });
  }
}

it("T23 applies one protected Board edit on Darwin peer B with independent A and C controls", async () => {
  await withThreeHostNativeBoard(
    "darwin_assigned_board",
    async ({
      db,
      project,
      host,
      executionHostId,
      runUntilReview,
      controls,
      workerIds,
      connections,
      base,
    }) => {
      const submit = await prepareBoardLaunch(project, executionHostId);
      const requestId = await submit();

      expect(await submit()).toBe(requestId);
      const runId = await runUntilReview(requestId);

      expect(await submit()).toBe(requestId);
      const [workspace] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, runId));

      if (!workspace?.executionWorkspaceId)
        throw new Error("Missing assigned workspace");
      expect(workspace.executionHostId).toBe(executionHostId);
      const checkout = host.checkoutPath(workspace.executionWorkspaceId);

      expect(
        await readFile(join(checkout, host.offlineEditPath), "utf8"),
      ).toBe(host.offlineEdit);
      expect(
        await readFile(join(project.repo, host.offlineEditPath), "utf8"),
      ).toBe("original\n");
      const review = await readAddressedWorkspaceReviewSnapshot({
        db,
        workspace,
        range: { base },
        signal: AbortSignal.timeout(10_000),
      });

      expect(review.files.map(({ path }) => path)).toEqual([
        host.offlineEditPath,
      ]);
      expect(review.patch).toMatch(/^\+Darwin offline ACP edit$/mu);

      expect(
        await db
          .select()
          .from(taskLaunchRequests)
          .where(eq(taskLaunchRequests.projectId, project.projectId)),
      ).toMatchObject([{ id: requestId, state: "accepted" }]);
      expect(
        await db
          .select()
          .from(runs)
          .where(eq(runs.projectId, project.projectId)),
      ).toMatchObject([{ id: runId }]);
      const assignments = await db
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, runId));

      expect(assignments).toMatchObject([{ executionHostId }]);
      const [assignment] = assignments;
      const commands = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, runId));

      expect(
        new Set(commands.map(({ executionHostId }) => executionHostId)),
      ).toEqual(new Set([executionHostId]));
      expect(
        commands.filter(({ kind }) => kind === "session.prompt"),
      ).toMatchObject([{ state: "succeeded", applicationState: "applied" }]);
      expect(host.launches()).toBe(1);
      expect(workerIds).toEqual([process.getuid?.()]);
      expect(connections()).toBe(0);
      for (const control of controls) {
        expect(control.launches()).toBe(0);
        expect(control.processPhases(runId)).toEqual([]);
        expect(await readFile(control.outsideFile, "utf8")).toBe(
          "parent only\n",
        );
      }

      expect(
        commands.filter(({ kind }) => kind === "workspace.release"),
      ).toEqual([]);
      await verifyNativeRetirement(db, host, runId);
      await archiveReviewedCheckout(runId);
      await verifyArchiveSettlement(db, workspace, assignment.id);
      await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
}, 180_000);

async function requestFlowLaunch(
  db: Db,
  root: string,
  project: Awaited<ReturnType<typeof seedOfflineAgentProject>>,
  executionHostId: string,
): Promise<string> {
  const [flow] = await db.select().from(flows).where(eq(flows.projectId, project.projectId));
  const flowId = flow.id;
  await installOfflineFlow(db, root, flowId);
  const placement = { kind: "pinned", executionHostId } as const;
  const preview = await taskLaunchV2Preview(db, project.taskId, { flowId, placement });
  const launch = await acceptVersionedInteractiveTaskLaunch(
    db, await interactiveTaskLaunchPrincipal(), {
      taskId: project.taskId, flowId, placement,
      expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
    }, randomUUID(),
  );

  return launch.requestId;
}

it.each(["agent", "node", "recover_node"] as const)("T24 Web Stop retires the registered protected create before the Darwin gate authorizes ACP (%s)", async (scenario) => {
  const owner = scenario === "agent" ? "agent" : "node";
  const gate = Promise.withResolvers<void>();
  let registered = false;
  const workers: number[] = [];

  await withNativeBoardHost(
    `darwin_board_stop_before_gate_${scenario}`,
    seedOfflineAgentProject,
    async ({ db, root, project, host, executionHostId }) => {
      session.userId = project.userId;
      const requestId = owner === "agent"
        ? await requestBoardLaunch(project, executionHostId)
        : await requestFlowLaunch(db, root, project, executionHostId);

      try {
        await reconcilePendingTaskLaunchSources(db);
        await vi.waitUntil(
          async () => {
            if (registered) return true;
            const recovery = await recoverExecutionCommands({ db, graceMs: 0 });

            expect(recovery.errors).toEqual([]);
            await dispatchTaskLaunchIntent(db, requestId);
            return registered;
          },
          { timeout: 20_000, interval: 150 },
        );
        const [binding] = await db.select().from(executionIsolationBindings);
        const { runId, commandId } = binding;

        if (!runId || !commandId) throw new Error("Missing protected create");
        expect(host.processPhases(runId)).toEqual(["registered"]);
        expect(binding).toMatchObject({ state: "pending", physicalRetiredAt: null });
        if (scenario === "recover_node") {
          // The Web process stopped just after persisting the operator's claim.
          await claimAddressedRunStop(db, runId, project.userId);
          await recoverAddressedFlowStop(db);
          expect(await db.select().from(runs).where(eq(runs.id, runId)))
            .toMatchObject([{ status: "Review" }]);
        } else {
          const response = await stopRunRoute(
            new Request(`http://localhost/api/runs/${runId}/stop`, { method: "POST" }),
            { params: Promise.resolve({ runId }) },
          );

          expect({ status: response.status, body: await response.json() }).toMatchObject({
            status: 200,
            body: {
              ok: true, runId, runStatus: owner === "agent" ? "Abandoned" : "Review",
              supervisorStopped: true,
            },
          });
        }
        gate.resolve();
        const commands = await db.select().from(executionCommands)
          .where(eq(executionCommands.runId, runId));

        expect(commands.filter(({ kind }) => kind === "session.create")).toMatchObject([
          { id: commandId, state: "failed", transportState: "acknowledged",
            createIntent: { owner: { variant: owner } } },
        ]);
        expect(commands.filter(({ kind }) => kind === "session.delete")).toMatchObject([
          { state: "succeeded", targetSessionId: expect.any(String) },
        ]);
        expect(commands.some(({ kind }) => kind === "session.prompt")).toBe(false);
        expect(await db.select().from(executionIsolationBindings)).toMatchObject([
          { id: binding.id, state: "retired", appliedAt: null, physicalRetiredAt: expect.any(Date) },
        ]);
        expect(await db.select().from(executionAssignments)
          .where(eq(executionAssignments.runId, runId))).toMatchObject([{ state: "released" }]);
        expect(host.processPhases(runId)).toEqual(["released"]);
        expect(workers).toEqual([]);
      } finally {
        gate.resolve();
      }
    },
    {
      observe: {
        beforeAuthorize() {
          registered = true;
          return gate.promise;
        },
        async workerStarted(pid) { workers.push(pid); },
      },
    },
  );
}, 180_000);

it("T24 cancels an active Board Run on Darwin peer B and holds its workspace until recovered scope_empty retirement", async () => {
  const workerLive = Promise.withResolvers<number>();
  const releaseWorker = Promise.withResolvers<void>();

  try {
    await withThreeHostNativeBoard(
      "darwin_assigned_board_stop",
      async ({
        db,
        project,
        host,
        executionHostId,
        controls,
        workerIds,
        connections,
      }) => {
        const submit = await prepareBoardLaunch(project, executionHostId);
        const requestId = await submit();

        expect(await submit()).toBe(requestId);
        await reconcilePendingTaskLaunchSources(db);
        const prepared = await dispatchTaskLaunchIntent(db, requestId);

        expect(prepared).toMatchObject({
          state: "run_bound",
          runId: expect.any(String),
        });
        const [intent] = await db
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, requestId));

        if (!intent.runId) throw new Error("Missing bound Run");
        const runId = intent.runId;
        let workerPid: number | undefined;
        const waitWorker = workerLive.promise.then((pid) => {
          workerPid = pid;
        });

        await vi.waitUntil(
          async () => {
            if (workerPid !== undefined) return true;
            const recovery = await recoverExecutionCommands({ db, graceMs: 0 });

            expect(recovery.errors).toEqual([]);
            await dispatchTaskLaunchIntent(db, requestId);

            return workerPid !== undefined;
          },
          { timeout: 20_000, interval: 150 },
        );
        await waitWorker;
        if (workerPid === undefined) throw new Error("Missing worker PID");
        const livePid = workerPid;

        const [workspace] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.runId, runId));

        if (!workspace?.executionWorkspaceId)
          throw new Error("Missing assigned workspace");
        expect(workspace.executionHostId).toBe(executionHostId);
        const checkout = host.checkoutPath(workspace.executionWorkspaceId);

        expect((await lstat(checkout)).isDirectory()).toBe(true);
        expect(host.launches()).toBe(1);
        expect(workerIds).toEqual([process.getuid?.()]);
        expect(connections()).toBe(0);
        for (const control of controls) {
          expect(control.launches()).toBe(0);
          expect(control.processPhases(runId)).toEqual([]);
          expect(await readFile(control.outsideFile, "utf8")).toBe(
            "parent only\n",
          );
        }
        expect(
          await db
            .select()
            .from(executionIsolationBindings)
            .where(eq(executionIsolationBindings.runId, runId)),
        ).toMatchObject([{ state: "pending", physicalRetiredAt: null }]);

        // A peer predating the pending-create address can still finish its
        // admission. Web must retain Stop until it sees the real live session.
        const fetchOriginal = globalThis.fetch;
        let legacyReceipts = 0;
        const legacyPeer = vi.spyOn(globalThis, "fetch")
          .mockImplementation(async (input, init) => {
            const response = await fetchOriginal(input, init);
            const url = new URL(input instanceof Request ? input.url : input);

            if (url.origin !== new URL(host.url).origin ||
                !url.pathname.startsWith("/commands/") || !response.ok) return response;
            const body: unknown = await response.clone().json();

            if (!body || typeof body !== "object" || !("pendingCreate" in body)) return response;
            const { pendingCreate: _omitted, ...legacy } = body;

            legacyReceipts++;
            return Response.json(legacy, { status: response.status });
          });
        const firstStop = await stopRunRoute(
          new Request(`http://localhost/api/runs/${runId}/stop`, {
            method: "POST",
          }),
          { params: Promise.resolve({ runId }) },
        ).then(async (response) => {
          const previous = legacyReceipts;
          await recoverAddressedAgentStop(db);
          expect(legacyReceipts).toBe(previous + 1);
          return response;
        }).finally(() => legacyPeer.mockRestore());

        expect(legacyReceipts).toBeGreaterThan(0);
        expect(await db.select().from(executionCommands)
          .where(eq(executionCommands.kind, "session.delete"))).toEqual([]);
        expect(firstStop.status).toBe(503);
        expect(await firstStop.json()).toMatchObject({
          code: "EXECUTOR_UNAVAILABLE",
          details: { reason: "addressed_stop_pending" },
        });
        expect(
          await db
            .select()
            .from(executionAssignments)
            .where(eq(executionAssignments.runId, runId)),
        ).toMatchObject([
          {
            executionHostId,
            state: "active",
            addressedStopRequestedAt: expect.any(Date),
          },
        ]);

        const blockedDrop = await dropRunRoute(
          new Request(`http://localhost/api/runs/${runId}/drop`, {
            method: "POST",
          }),
          { params: Promise.resolve({ runId }) },
        );

        expect(blockedDrop.status).toBe(409);
        expect((await lstat(checkout)).isDirectory()).toBe(true);

        releaseWorker.resolve();

        await vi.waitUntil(
          async () => {
            const [binding] = await db
              .select()
              .from(executionIsolationBindings)
              .where(eq(executionIsolationBindings.runId, runId));
            const [incarnation] = await db
              .select()
              .from(runSessionIncarnations)
              .where(eq(runSessionIncarnations.runId, runId));

            return Boolean(
              binding?.state === "applied" &&
                binding.executionId &&
                (incarnation?.state === "active" ||
                  incarnation?.state === "created"),
            );
          },
          { timeout: 15_000, interval: 100 },
        );

        const [appliedBinding] = await db
          .select()
          .from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.runId, runId));

        if (!appliedBinding?.executionId)
          throw new Error("Missing applied isolation binding");
        expect(host.phase(appliedBinding.executionId)).toBe("applied");
        expect(
          await readFile(join(checkout, host.offlineEditPath), "utf8"),
        ).toBe("original\n");
        const midRunCommands = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.runId, runId));

        expect(
          midRunCommands.filter(
            ({ kind, attempts }) => kind === "session.prompt" && attempts > 0,
          ),
        ).toEqual([]);

        const dropBeforeRetirement = await dropRunRoute(
          new Request(`http://localhost/api/runs/${runId}/drop`, {
            method: "POST",
          }),
          { params: Promise.resolve({ runId }) },
        );

        expect(dropBeforeRetirement.status).toBe(409);
        expect((await lstat(checkout)).isDirectory()).toBe(true);

        const secondStop = await stopRunRoute(
          new Request(`http://localhost/api/runs/${runId}/stop`, {
            method: "POST",
          }),
          { params: Promise.resolve({ runId }) },
        );

        expect({
          status: secondStop.status,
          body: await secondStop.json(),
        }).toMatchObject({
          status: 200,
          body: {
            ok: true,
            runId,
            runStatus: "Abandoned",
            supervisorStopped: true,
          },
        });
        expect(() => process.kill(livePid, 0)).toThrow(
          expect.objectContaining({ code: "ESRCH" }),
        );
        await expect
          .poll(() => host.processPhases(runId), { timeout: 8_000 })
          .toEqual(["released"]);
        expect(host.retirementKind(appliedBinding.executionId)).toBe(
          "scope_empty",
        );

        const [createCommand] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, appliedBinding.commandId!));

        if (!createCommand) throw new Error("Missing session.create command");
        let withholdProof = true;
        const receiptSpy = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(async (input, init) => {
            const response = await fetchOriginal(input, init);
            const url = new URL(input instanceof Request ? input.url : input);

            if (
              !withholdProof ||
              url.origin !== new URL(host.url).origin ||
              url.pathname !== `/commands/${createCommand.id}` ||
              !response.ok
            )
              return response;
            const body: unknown = await response.clone().json();

            if (
              !body ||
              typeof body !== "object" ||
              !("isolationRetirement" in body)
            )
              return response;
            const { isolationRetirement: _omitted, ...withoutProof } =
              body as Record<string, unknown>;

            return Response.json(withoutProof, { status: response.status });
          });

        let nextRetryAt: Date | null = null;
        try {
          await recoverExecutionCommands({ db });
          const [heldBinding] = await db
            .select()
            .from(executionIsolationBindings)
            .where(eq(executionIsolationBindings.id, appliedBinding.id));

          expect(heldBinding).toMatchObject({
            state: "held",
            holdReason: "scope_unverified",
            physicalRetiredAt: null,
            retirementDigest: null,
          });
          expect((await lstat(checkout)).isDirectory()).toBe(true);
          nextRetryAt = heldBinding.nextRetryAt;

          withholdProof = false;
        } finally {
          receiptSpy.mockRestore();
        }

        const retryAt = nextRetryAt ?? new Date(Date.now() + 6_000);

        expect(
          await recoverExecutionCommands({ db, now: () => retryAt }),
        ).toMatchObject({
          folded: 1,
          redelivered: 0,
          errors: [],
        });
        expect(
          await recoverExecutionCommands({ db, now: () => retryAt }),
        ).toMatchObject({
          folded: 0,
          redelivered: 0,
          errors: [],
        });

        const [retiredBinding] = await db
          .select()
          .from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, appliedBinding.id));

        expect(retiredBinding).toMatchObject({
          state: "retired",
          executionId: appliedBinding.executionId,
          retirementKind: "scope_empty",
          retirementDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
          physicalRetiredAt: expect.any(Date),
          holdReason: null,
          nextRetryAt: null,
        });
        expect(host.phase(appliedBinding.executionId)).toBe("retired");

        const requestDrop = () =>
          dropRunRoute(
            new Request(`http://localhost/api/runs/${runId}/drop`, {
              method: "POST",
            }),
            { params: Promise.resolve({ runId }) },
          );
        let dropAfterRetirement:
          | { status: number; body: { code?: string; message?: string } }
          | undefined;

        await vi.waitUntil(
          async () => {
            const response = await requestDrop();

            dropAfterRetirement = {
              status: response.status,
              body: await response.json(),
            };
            return !(
              dropAfterRetirement.status === 409 &&
              dropAfterRetirement.body.code === "CONFLICT" &&
              dropAfterRetirement.body.message ===
                "The Run is being changed by another operation"
            );
          },
          { timeout: 5_000, interval: 100 },
        );

        expect(dropAfterRetirement).toMatchObject({
          status: 200,
          body: {
            ok: true,
            runId,
            operation: "drop",
            runStatus: "Abandoned",
            workspaceRemoved: true,
            idempotent: false,
          },
        });
        const replayDrop = await requestDrop();

        expect({
          status: replayDrop.status,
          body: await replayDrop.json(),
        }).toMatchObject({
          status: 200,
          body: { workspaceRemoved: true, idempotent: true },
        });
        await expect(lstat(checkout)).rejects.toMatchObject({ code: "ENOENT" });
        expect(
          await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.id, workspace.id)),
        ).toMatchObject([
          {
            removalKind: "drop",
            removedAt: expect.any(Date),
          },
        ]);
        expect(
          (await git(project.repo, "worktree", "list", "--porcelain"))
            .split("\n")
            .filter((line) => line.startsWith("worktree ")),
        ).toEqual(["worktree " + project.repo]);
        expect(
          await readFile(join(project.repo, host.offlineEditPath), "utf8"),
        ).toBe("original\n");
        expect(await readFile(host.outsideFile, "utf8")).toBe("parent only\n");
        expect(host.launches()).toBe(1);
        expect(connections()).toBe(0);
        for (const control of controls) {
          expect(control.launches()).toBe(0);
          expect(control.processPhases(runId)).toEqual([]);
          expect(await readFile(control.outsideFile, "utf8")).toBe(
            "parent only\n",
          );
        }
      },
      async (pid) => {
        workerLive.resolve(pid);
        await releaseWorker.promise;
      },
    );
  } finally {
    releaseWorker.resolve();
  }
}, 180_000);
