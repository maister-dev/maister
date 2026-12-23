import type { NativeHost } from "#darwin-host";
import type { Db } from "@/lib/execution-host/db";
import type { taskLaunchV2Preview } from "@/lib/tasks/launch-v2";

import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { and, asc, eq, isNull, ne } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import {
  WORKSPACE_GIT_CHECKPOINT_PREFIX,
  WORKSPACE_RESTORE_OPERATION,
} from "../../../runtime/workspace-prepare";
import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeRetirement } from "./retirement.mts";

import { POST as previewRoute } from "@/app/api/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview/route";
import { POST as respondRoute } from "@/app/api/runs/[runId]/hitl/[hitlRequestId]/respond/route";
import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { flowYamlV1Schema } from "@/lib/config.schema";
import {
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  flowRevisions,
  flowRunnerRemaps,
  flows,
  hitlRequests,
  nodeAttempts,
  reviewComments,
  runs,
  runSessionIncarnations,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import * as workspacePreparation from "@/lib/execution-host/workspace-preparation";
import { runAddressedGitOperation } from "@/lib/flows/addressed-workload";
import { manifestDigest } from "@/lib/flows/digest";
import * as supervisor from "@/lib/supervisor-client";
import { dispatchTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import {
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import * as worktree from "@/lib/worktree";
import { git } from "@/test-support/git-fixture";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

async function installHitlReworkFlow(
  db: Db,
  root: string,
  projectId: string,
  runnerId: string,
  opts: Readonly<{
    slug: string;
    engineMin: string;
    workspacePolicies: ("keep" | "rewind-to-node-checkpoint" | "fresh-attempt")[];
  }>,
): Promise<string> {
  const flowId = randomUUID();
  const revisionId = randomUUID();
  const taskId = randomUUID();
  const installedPath = join(root, `flow-${opts.slug}`);
  const manifest = flowYamlV1Schema.parse({
    schemaVersion: 1,
    name: `Darwin HITL Rework ${opts.slug}`,
    compat: { engine_min: opts.engineMin },
    ambient_memory_enabled: false,
    sessions: { default: { runner: { capability_agent: "codex" } } },
    nodes: [
      {
        id: "implement",
        type: "ai_coding",
        session: "default",
        settings: { workspaceAccess: "write", mcps: [] },
        action: { prompt: "Implement change for {{ review_comments }}" },
        transitions: { success: "review" },
      },
      {
        id: "review",
        type: "human",
        finish: {
          human: {
            decisions: ["approve", "rework"],
            commentsVar: "review_comments",
          },
        },
        rework: {
          allowedTargets: ["implement"],
          workspacePolicies: opts.workspacePolicies,
          maxLoops: 3,
          commentsVar: "review_comments",
        },
        transitions: { approve: "done", rework: "implement" },
      },
    ],
  });
  const digest = manifestDigest(manifest);
  const common = {
    flowRefId: flowId,
    source: "local",
    installedPath,
    manifest,
    schemaVersion: 1,
  };

  await mkdir(installedPath, { mode: 0o700 });
  await writeFile(join(installedPath, "flow.yaml"), JSON.stringify(manifest), {
    flag: "wx",
  });
  await db.insert(flowRevisions).values({
    ...common,
    id: revisionId,
    versionLabel: "v1",
    resolvedRevision: digest,
    manifestDigest: digest,
    engineMin: opts.engineMin,
    setupStatus: "not_required",
    packageStatus: "Installed",
    execTrust: "trusted",
  });
  await db.insert(flows).values({
    ...common,
    id: flowId,
    projectId,
    version: "v1",
    revision: digest,
    enabledRevisionId: revisionId,
    enablementState: "Enabled",
    trustStatus: "trusted",
  });
  await db.insert(flowRunnerRemaps).values({
    id: randomUUID(),
    projectId,
    flowRevisionId: revisionId,
    slotKey: "session:default",
    mappedRunnerId: runnerId,
    status: "Mapped",
  });
  await db.insert(tasks).values({
    id: taskId,
    projectId,
    number: Math.floor(Math.random() * 10_000) + 10,
    title: `Protected HITL Rework ${opts.slug}`,
    prompt: "Edit offline-edit.txt and undergo review.",
    flowId,
    runnerId,
  });

  return taskId;
}

async function requestProtectedLaunch(
  taskId: string,
  executionHostId: string,
): Promise<string> {
  const base = "http://localhost/api/task-launch-intents";
  const query = new URLSearchParams({
    taskId,
    placement: "pinned",
    executionHostId,
  });
  const response = await options(
    new Request(base + "/options?" + query, {
      headers: { Accept: TASK_LAUNCH_V2_MEDIA_TYPE },
    }),
  );
  const preview: Awaited<ReturnType<typeof taskLaunchV2Preview>> =
    await response.json();

  expect({ status: response.status, preview }).toMatchObject({
    status: 200,
    preview: {
      placement: { kind: "pinned", executionHostId },
      isolation: {
        slots: [{ slotKey: "default", class: "isolated", eligible: true }],
      },
    },
  });
  const accepted = await launch(
    new Request(base, {
      method: "POST",
      headers: {
        Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
        "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
        Origin: "http://localhost",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        taskId,
        placement: preview.placement,
        expectedTaskRevision: preview.taskRevision,
        expectedSettingsToken: preview.settingsToken,
      }),
    }),
  );
  const receipt = await accepted.json();

  expect({ status: accepted.status, receipt }).toMatchObject({
    status: 202,
    receipt: { requestId: expect.any(String) },
  });

  return taskLaunchV2ReceiptSchema.parse(receipt).requestId;
}

async function launchUntilOpenReview(
  db: Db,
  requestId: string,
  repo: string,
  userId: string,
  executionHostId: string,
): Promise<{ runId: string; hitlRequestId: string }> {
  const baseCommit = await git(repo, "rev-parse", "HEAD");

  await reconcilePendingTaskLaunchSources(db);
  const [request] = await db
    .select()
    .from(taskLaunchRequests)
    .where(eq(taskLaunchRequests.id, requestId));

  expect(request).toMatchObject({
    state: "accepted",
    principalId: userId,
    isolationCaptureVersion: 1,
    sourceWitness: { commit: baseCommit, hostId: executionHostId },
  });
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

  await vi.waitUntil(
    async () => {
      const [run] = await db
        .select({ status: runs.status, step: runs.currentStepId })
        .from(runs)
        .where(eq(runs.id, runId));

      if (run.status === "Pending") {
        await dispatchTaskLaunchIntent(db, requestId);

        return false;
      }
      if (run.status === "Failed" || run.status === "Crashed")
        throw new Error(`Run terminated early with status=${run.status}`);

      return run.status === "NeedsInput" && run.step === "review";
    },
    { timeout: 25_000, interval: 150 },
  );

  const [hitl] = await db
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        eq(hitlRequests.stepId, "review"),
        isNull(hitlRequests.respondedAt),
      ),
    );

  if (!hitl) throw new Error("Missing open review HITL request");

  return { runId, hitlRequestId: hitl.id };
}

async function waitForNextOpenReview(
  db: Db,
  runId: string,
  previousHitlId: string,
): Promise<string> {
  let nextHitlId: string | undefined;

  await vi.waitUntil(
    async () => {
      const [run] = await db
        .select({ status: runs.status, step: runs.currentStepId })
        .from(runs)
        .where(eq(runs.id, runId));

      if (run.status === "Failed" || run.status === "Crashed")
        throw new Error(`Run failed during rework with status=${run.status}`);
      if (run.status !== "NeedsInput" || run.step !== "review") return false;
      const open = await db
        .select({ id: hitlRequests.id })
        .from(hitlRequests)
        .where(
          and(
            eq(hitlRequests.runId, runId),
            eq(hitlRequests.stepId, "review"),
            isNull(hitlRequests.respondedAt),
          ),
        );
      const next = open.find((row) => row.id !== previousHitlId);

      if (!next) return false;
      nextHitlId = next.id;

      return true;
    },
    { timeout: 25_000, interval: 150 },
  );

  if (!nextHitlId) throw new Error("Missing second review HITL request");

  return nextHitlId;
}

async function approveAndWaitForReview(
  db: Db,
  runId: string,
  hitlRequestId: string,
): Promise<void> {
  const res = await respondRoute(
    new NextRequest(
      `http://localhost/api/runs/${runId}/hitl/${hitlRequestId}/respond`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ response: { decision: "approve" } }),
      },
    ),
    { params: Promise.resolve({ runId, hitlRequestId }) },
  );

  expect(res.status).toBe(200);
  await vi.waitUntil(
    async () => {
      const [run] = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      if (run.status === "Failed" || run.status === "Crashed")
        throw new Error(`Run failed after approve: ${run.status}`);

      return run.status === "Review";
    },
    { timeout: 20_000, interval: 100 },
  );
}

async function callPreviewRoute(
  runId: string,
  hitlRequestId: string,
  response: Record<string, unknown>,
) {
  return previewRoute(
    new NextRequest(
      `http://localhost/api/runs/${runId}/hitl/${hitlRequestId}/review-feedback-preview`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ response }),
      },
    ),
    { params: Promise.resolve({ runId, hitlRequestId }) },
  );
}

async function callRespondRoute(
  runId: string,
  hitlRequestId: string,
  body: Record<string, unknown>,
) {
  return respondRoute(
    new NextRequest(
      `http://localhost/api/runs/${runId}/hitl/${hitlRequestId}/respond`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
    { params: Promise.resolve({ runId, hitlRequestId }) },
  );
}

async function seedBaselineOfflineEdit(
  repo: string,
  offlineEditPath: string,
): Promise<void> {
  await writeFile(join(repo, offlineEditPath), "original\n", { flag: "wx" });
  await git(repo, "add", "--", offlineEditPath);
  await git(repo, "commit", "-qm", "Seed baseline offline edit");
}

it("T34 rejects stale confirmationFingerprint before inspecting workspace dirtiness and replays authorized HITL rework across preview drift with a real Darwin native supervisor", async () => {
  await withNativeBoardHost(
    "darwin_hitl_rework_replay",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId }) => {
      session.userId = project.userId;
      await seedBaselineOfflineEdit(project.repo, host.offlineEditPath);
      const taskId = await installHitlReworkFlow(
        db,
        root,
        project.projectId,
        project.runnerId,
        {
          slug: "replay-drift",
          engineMin: "3.18.0",
          workspacePolicies: ["keep", "rewind-to-node-checkpoint", "fresh-attempt"],
        },
      );
      const requestId = await requestProtectedLaunch(taskId, executionHostId);
      const { runId, hitlRequestId } = await launchUntilOpenReview(
        db,
        requestId,
        project.repo,
        project.userId,
        executionHostId,
      );

      const [ws] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, runId));

      if (!ws?.executionWorkspaceId)
        throw new Error("Missing host-owned workspace handle");
      const checkout = host.checkoutPath(ws.executionWorkspaceId);

      // Leave uncommitted dirt in the host-owned checkout to ensure stale
      // confirmationFingerprint fails BEFORE any dirtiness inspection runs.
      await writeFile(join(checkout, "dirty-uncommitted.txt"), "dirty\n");

      const baseDecision = {
        decision: "rework",
        comments: "Fix the offline edit cleanly",
        workspacePolicy: "rewind-to-node-checkpoint",
        sessionPolicy: "new_session",
      };
      const previewRes = await callPreviewRoute(
        runId,
        hitlRequestId,
        baseDecision,
      );

      expect(previewRes.status).toBe(200);
      const preview = (await previewRes.json()) as {
        reviewSource: { fingerprint: string };
        feedback: { fingerprint: string };
        confirmationFingerprint: string;
        reworkTargets: Array<{
          targetNodeId: string;
          hasVerifiedCheckpoint: boolean;
        }>;
      };

      expect(preview.confirmationFingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(preview.reworkTargets[0]).toMatchObject({
        targetNodeId: "implement",
        hasVerifiedCheckpoint: true,
      });

      const addressedStatusSpy = vi.spyOn(
        workspacePreparation,
        "readAddressedWorkspaceStatus",
      );
      const porcelainSpy = vi.spyOn(worktree, "statusPorcelain");

      try {
        const staleRes = await callRespondRoute(runId, hitlRequestId, {
          response: {
            ...baseDecision,
            confirmationFingerprint: "0".repeat(64),
          },
          reviewSourceFingerprint: preview.reviewSource.fingerprint,
          reviewFeedbackFingerprint: preview.feedback.fingerprint,
        });

        expect(staleRes.status).toBe(409);
        await expect(staleRes.json()).resolves.toMatchObject({
          code: "CONFLICT",
          details: { reason: "stale_review_preview_fingerprint" },
        });
        expect(addressedStatusSpy).not.toHaveBeenCalled();
        expect(porcelainSpy).not.toHaveBeenCalled();
      } finally {
        addressedStatusSpy.mockRestore();
        porcelainSpy.mockRestore();
      }

      expect(
        await db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, runId),
              eq(executionCommands.kind, "workspace.restore"),
            ),
          ),
      ).toEqual([]);

      // Authorize the rework decision with the valid preview fingerprints.
      const validPayload = {
        response: {
          ...baseDecision,
          confirmationFingerprint: preview.confirmationFingerprint,
        },
        reviewSourceFingerprint: preview.reviewSource.fingerprint,
        reviewFeedbackFingerprint: preview.feedback.fingerprint,
      };
      const ok1 = await callRespondRoute(runId, hitlRequestId, validPayload);

      expect(ok1.status).toBe(200);
      await expect(ok1.json()).resolves.toMatchObject({
        ok: true,
        workspacePolicy: "rewind-to-node-checkpoint",
        sessionPolicy: "new_session",
      });

      // Wait for the rework attempt to complete into the second review gate
      // and induce both workspace and review-thread preview drift.
      const secondHitlId = await waitForNextOpenReview(db, runId, hitlRequestId);

      await writeFile(join(checkout, "post-auth-drift.txt"), "drifted\n");
      await db.insert(reviewComments).values({
        id: randomUUID(),
        runId,
        hitlRequestId,
        nodeId: "review",
        gateAttempt: 1,
        authorUserId: project.userId,
        authorLabel: "Reviewer",
        filePath: host.offlineEditPath,
        side: "new",
        line: 1,
        lineContent: "Darwin offline ACP edit",
        body: "Post-authorization drift comment",
        status: "open",
      });

      const [storedAfterFirst] = await db
        .select({
          respondedAt: hitlRequests.respondedAt,
          response: hitlRequests.response,
        })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, hitlRequestId));
      const restoresBeforeReplay = await db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.kind, "workspace.restore"),
          ),
        );

      expect(restoresBeforeReplay).toHaveLength(1);

      // Same-payload replay after authorization and preview drift returns 200
      // with zero duplicate restores or new attempts.
      const replayWithOriginalFingerprints = await callRespondRoute(
        runId,
        hitlRequestId,
        validPayload,
      );

      expect(replayWithOriginalFingerprints.status).toBe(200);
      await expect(replayWithOriginalFingerprints.json()).resolves.toMatchObject({
        ok: true,
        workspacePolicy: "rewind-to-node-checkpoint",
        sessionPolicy: "new_session",
      });

      const replayWithoutFingerprints = await callRespondRoute(
        runId,
        hitlRequestId,
        { response: baseDecision },
      );

      expect(replayWithoutFingerprints.status).toBe(200);

      const [storedAfterReplay] = await db
        .select({
          respondedAt: hitlRequests.respondedAt,
          response: hitlRequests.response,
        })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, hitlRequestId));

      expect(storedAfterReplay).toEqual(storedAfterFirst);
      expect(
        await db
          .select({ id: executionCommands.id })
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, runId),
              eq(executionCommands.kind, "workspace.restore"),
            ),
          ),
      ).toEqual(restoresBeforeReplay);

      await approveAndWaitForReview(db, runId, secondHitlId);
      const creates = await db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.kind, "session.create"),
          ),
        )
        .orderBy(asc(executionCommands.createdAt));

      expect(creates).toHaveLength(2);
      await verifyNativeRetirement(db, host, runId, [creates[0].id]);
    },
  );
}, 180_000);

it("T34 applies rewind-to-node-checkpoint omitted sessionPolicy legacy resume below 3.18.0 and new_session from 3.18.0 with a real Darwin native supervisor", async () => {
  // Part A: Below engine_min 3.18.0 -> omitted sessionPolicy retains legacy resume.
  await withNativeBoardHost(
    "darwin_hitl_rewind_legacy",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId }) => {
      session.userId = project.userId;
      await seedBaselineOfflineEdit(project.repo, host.offlineEditPath);
      const taskId = await installHitlReworkFlow(
        db,
        root,
        project.projectId,
        project.runnerId,
        {
          slug: "rewind-legacy",
          engineMin: "1.4.0",
          workspacePolicies: ["keep", "rewind-to-node-checkpoint"],
        },
      );
      const requestId = await requestProtectedLaunch(taskId, executionHostId);

      const { runId, hitlRequestId } = await launchUntilOpenReview(
        db,
        requestId,
        project.repo,
        project.userId,
        executionHostId,
      );

      const omittedSessionResponse = {
        decision: "rework",
        comments: "Legacy rewind without explicit sessionPolicy",
        workspacePolicy: "rewind-to-node-checkpoint",
      };
      const prevRes = await callPreviewRoute(
        runId,
        hitlRequestId,
        omittedSessionResponse,
      );

      expect(prevRes.status).toBe(200);
      const prev = (await prevRes.json()) as {
        reviewSource: { fingerprint: string };
        feedback: { fingerprint: string };
        confirmationFingerprint: string;
      };

      const res = await callRespondRoute(runId, hitlRequestId, {
        response: {
          ...omittedSessionResponse,
          confirmationFingerprint: prev.confirmationFingerprint,
        },
        reviewSourceFingerprint: prev.reviewSource.fingerprint,
        reviewFeedbackFingerprint: prev.feedback.fingerprint,
      });

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({
        ok: true,
        sessionPolicy: null,
        workspacePolicy: "rewind-to-node-checkpoint",
      });

      const secondHitlId = await waitForNextOpenReview(
        db,
        runId,
        hitlRequestId,
      );

      await approveAndWaitForReview(db, runId, secondHitlId);

      const incarnations = await db
        .select({
          acpId: runSessionIncarnations.acpSessionId,
          hostId: runSessionIncarnations.hostSessionId,
        })
        .from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.runId, runId))
        .orderBy(asc(runSessionIncarnations.createdAt));

      expect(incarnations).toHaveLength(2);
      expect(incarnations[0].acpId).toEqual(expect.any(String));
      expect(incarnations[1].acpId).toBe(incarnations[0].acpId);
      expect(incarnations[1].hostId).not.toBe(incarnations[0].hostId);

      const creates = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.kind, "session.create"),
          ),
        )
        .orderBy(asc(executionCommands.createdAt));

      expect(creates).toHaveLength(2);
      expect(
        readCreateIntent(creates[1], host.capability.hostKey).envelope.payload
          .resumeSessionId,
      ).toBe(incarnations[0].acpId);

      const firstHome = join(
        root,
        "homes",
        creates[0].id,
        "home",
        "codex",
        "session.fixture",
      );

      expect(await readFile(firstHome, "utf8")).toBe(incarnations[0].acpId);
      await verifyNativeRetirement(db, host, runId, [creates[0].id]);
    },
  );

  // Part B: From engine_min 3.18.0 -> omitted sessionPolicy defaults to new_session.
  await withNativeBoardHost(
    "darwin_hitl_rewind_modern",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId }) => {
      session.userId = project.userId;
      await seedBaselineOfflineEdit(project.repo, host.offlineEditPath);
      const taskId = await installHitlReworkFlow(
        db,
        root,
        project.projectId,
        project.runnerId,
        {
          slug: "rewind-modern",
          engineMin: "3.18.0",
          workspacePolicies: ["keep", "rewind-to-node-checkpoint"],
        },
      );
      const requestId = await requestProtectedLaunch(taskId, executionHostId);
      const { runId, hitlRequestId } = await launchUntilOpenReview(
        db,
        requestId,
        project.repo,
        project.userId,
        executionHostId,
      );

      const omittedSessionResponse = {
        decision: "rework",
        comments: "Modern 3.18.0 rewind without explicit sessionPolicy",
        workspacePolicy: "rewind-to-node-checkpoint",
      };
      const prevRes = await callPreviewRoute(
        runId,
        hitlRequestId,
        omittedSessionResponse,
      );

      expect(prevRes.status).toBe(200);
      const prev = (await prevRes.json()) as {
        reviewSource: { fingerprint: string };
        feedback: { fingerprint: string };
        confirmationFingerprint: string;
      };

      const res = await callRespondRoute(runId, hitlRequestId, {
        response: {
          ...omittedSessionResponse,
          confirmationFingerprint: prev.confirmationFingerprint,
        },
        reviewSourceFingerprint: prev.reviewSource.fingerprint,
        reviewFeedbackFingerprint: prev.feedback.fingerprint,
      });

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({
        ok: true,
        sessionPolicy: null,
        workspacePolicy: "rewind-to-node-checkpoint",
      });

      const secondHitlId = await waitForNextOpenReview(db, runId, hitlRequestId);

      await approveAndWaitForReview(db, runId, secondHitlId);

      const incarnations = await db
        .select({
          acpId: runSessionIncarnations.acpSessionId,
          hostId: runSessionIncarnations.hostSessionId,
        })
        .from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.runId, runId))
        .orderBy(asc(runSessionIncarnations.createdAt));

      expect(incarnations).toHaveLength(2);
      expect(incarnations[0].acpId).toEqual(expect.any(String));
      expect(incarnations[1].acpId).toEqual(expect.any(String));
      expect(incarnations[1].acpId).not.toBe(incarnations[0].acpId);

      const creates = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.kind, "session.create"),
          ),
        )
        .orderBy(asc(executionCommands.createdAt));

      expect(creates).toHaveLength(2);
      expect(
        readCreateIntent(creates[1], host.capability.hostKey).envelope.payload
          .resumeSessionId,
      ).toBeUndefined();
      await verifyNativeRetirement(db, host, runId, [creates[0].id]);
    },
  );
}, 240_000);

it("T34 requires verified scope_empty retirement before fresh-attempt checkpoint restore, workspace revalidation, and new isolated session launch", async () => {
  await withNativeBoardHost(
    "darwin_hitl_fresh_attempt",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId }) => {
      session.userId = project.userId;
      await seedBaselineOfflineEdit(project.repo, host.offlineEditPath);
      const taskId = await installHitlReworkFlow(
        db,
        root,
        project.projectId,
        project.runnerId,
        {
          slug: "fresh-attempt",
          engineMin: "3.18.0",
          workspacePolicies: ["keep", "rewind-to-node-checkpoint", "fresh-attempt"],
        },
      );
      const requestId = await requestProtectedLaunch(taskId, executionHostId);

      // Intercept the first session's checkpointSessionEnveloped call while its isolated
      // scope is still live (applied) to prove an unretired scope blocks restore.
      const realCheckpointSession = supervisor.checkpointSessionEnveloped;
      let blockedRestoreId: string | undefined;
      const checkpointSpy = vi
        .spyOn(supervisor, "checkpointSessionEnveloped")
        .mockImplementationOnce(async (sessionId, envelope, ...rest) => {
          const [ws] = await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.projectId, project.projectId));
          const [checkpointCmd] = await db
            .select()
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.runId, ws.runId),
                eq(executionCommands.kind, "workspace.checkpoint"),
              ),
            );
          const [assignment] = await db
            .select()
            .from(executionAssignments)
            .where(eq(executionAssignments.runId, ws.runId));
          const [selectedHost] = await db
            .select()
            .from(executionHosts)
            .where(eq(executionHosts.id, assignment.executionHostId));
          const wire = transportForExecutionHost(selectedHost);
          const checkout = host.checkoutPath(ws.executionWorkspaceId!);

          expect(
            await db
              .select({ state: executionIsolationBindings.state })
              .from(executionIsolationBindings)
              .where(eq(executionIsolationBindings.runId, ws.runId)),
          ).toMatchObject([{ state: "applied" }]);

          await expect(
            runAddressedGitOperation(
              db,
              {
                runId: ws.runId,
                assignmentId: assignment.id,
                kind: "workspace.restore",
                operationKey: "unretired-scope-check",
                checkpointId: checkpointCmd.id,
                policy: "fresh-attempt",
              },
              AbortSignal.timeout(10_000),
            ),
          ).rejects.toMatchObject({
            code: "CHECKPOINT",
            details: { reason: "workspace_checkpoint_unknown" },
          });

          const [blockedCmd] = await db
            .select()
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.runId, ws.runId),
                eq(executionCommands.kind, "workspace.restore"),
              ),
            );

          expect(blockedCmd).toMatchObject({
            state: "failed",
            lastError: {
              code: "PRECONDITION",
              details: { reason: "workspace_writer_active" },
            },
          });
          blockedRestoreId = blockedCmd.id;
          const rejectedReceipt =
            await wire.getWorkspaceCommandReceipt!(blockedCmd.id);

          expect(rejectedReceipt).toMatchObject({
            phase: "rejected",
            refusal: {
              code: "PRECONDITION",
              details: { reason: "workspace_writer_active" },
            },
          });
          // Checkout still retains attempt 1's edit because restore was blocked.
          expect(
            await readFile(join(checkout, host.offlineEditPath), "utf8"),
          ).toBe(host.offlineEdit);

          return realCheckpointSession(sessionId, envelope, ...rest);
        });

      const observedCreateStates: {
        offlineEditBeforeCreate2: string | null;
        extraExistsBeforeCreate2: boolean | null;
      } = {
        offlineEditBeforeCreate2: null,
        extraExistsBeforeCreate2: null,
      };
      const realCreateSession = supervisor.createSessionEnveloped;
      let createCount = 0;
      let extraFilePath = "";
      const createSpy = vi
        .spyOn(supervisor, "createSessionEnveloped")
        .mockImplementation(async (envelope, ...rest) => {
          createCount++;
          if (createCount === 2 && extraFilePath) {
            observedCreateStates.offlineEditBeforeCreate2 = await readFile(
              join(extraFilePath, "..", host.offlineEditPath),
              "utf8",
            );
            observedCreateStates.extraExistsBeforeCreate2 = await stat(
              extraFilePath,
            )
              .then(() => true)
              .catch(() => false);
          }

          return realCreateSession(envelope, ...rest);
        });

      try {
        const { runId, hitlRequestId } = await launchUntilOpenReview(
          db,
          requestId,
          project.repo,
          project.userId,
          executionHostId,
        );

        expect(blockedRestoreId).toEqual(expect.any(String));

        const [ws] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.runId, runId));

        if (!ws?.executionWorkspaceId)
          throw new Error("Missing host-owned workspace handle");
        const checkout = host.checkoutPath(ws.executionWorkspaceId);

        extraFilePath = join(checkout, "extra-untracked.txt");
        await writeFile(extraFilePath, "remove on fresh-attempt\n");

        // Attempt 1's isolated scope must already be physically retired (scope_empty)
        // on the Darwin supervisor before review-feedback-preview / respond / restore.
        const [firstBinding] = await db
          .select()
          .from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.runId, runId));

        expect(firstBinding).toMatchObject({
          ownerKind: "acp_session",
          state: "applied",
        });
        if (!firstBinding.executionId)
          throw new Error("Missing first scope executionId");
        expect(host.phase(firstBinding.executionId)).toBe("retired");
        expect(host.retirementKind(firstBinding.executionId)).toBe(
          "scope_empty",
        );

        const [attempt1] = await db
          .select()
          .from(nodeAttempts)
          .where(
            and(
              eq(nodeAttempts.runId, runId),
              eq(nodeAttempts.nodeId, "implement"),
            ),
          );

        expect(attempt1.checkpointRef).toMatch(
          new RegExp(`^${WORKSPACE_GIT_CHECKPOINT_PREFIX}`),
        );

        // Stale decision cannot trigger restore.
        const freshDecision = {
          decision: "rework",
          comments: "Full rework required",
          workspacePolicy: "fresh-attempt",
        };
        const previewRes = await callPreviewRoute(
          runId,
          hitlRequestId,
          freshDecision,
        );

        expect(previewRes.status).toBe(200);
        const preview = (await previewRes.json()) as {
          reviewSource: { fingerprint: string };
          feedback: { fingerprint: string };
          confirmationFingerprint: string;
          reworkTargets: Array<{
            targetNodeId: string;
            defaultSessionPolicyByWorkspace: Record<string, string>;
            sessionLocked: boolean;
            hasVerifiedCheckpoint: boolean;
          }>;
        };

        expect(preview.reworkTargets[0]).toMatchObject({
          targetNodeId: "implement",
          sessionLocked: true,
          hasVerifiedCheckpoint: true,
          defaultSessionPolicyByWorkspace: {
            "fresh-attempt": "new_session",
          },
        });

        const staleRes = await callRespondRoute(runId, hitlRequestId, {
          response: {
            ...freshDecision,
            sessionPolicy: "new_session",
            confirmationFingerprint: "f".repeat(64),
          },
          reviewSourceFingerprint: preview.reviewSource.fingerprint,
          reviewFeedbackFingerprint: preview.feedback.fingerprint,
        });

        expect(staleRes.status).toBe(409);
        expect(
          await db
            .select()
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.runId, runId),
                eq(executionCommands.kind, "workspace.restore"),
                ne(executionCommands.id, blockedRestoreId!),
              ),
            ),
        ).toEqual([]);
        expect(
          await readFile(join(checkout, host.offlineEditPath), "utf8"),
        ).toBe(host.offlineEdit);

        // Submit valid fresh-attempt decision.
        const validRes = await callRespondRoute(runId, hitlRequestId, {
          response: {
            ...freshDecision,
            sessionPolicy: "new_session",
            confirmationFingerprint: preview.confirmationFingerprint,
          },
          reviewSourceFingerprint: preview.reviewSource.fingerprint,
          reviewFeedbackFingerprint: preview.feedback.fingerprint,
        });

        expect(validRes.status).toBe(200);
        await expect(validRes.json()).resolves.toMatchObject({
          ok: true,
          workspacePolicy: "fresh-attempt",
          sessionPolicy: "new_session",
        });

        const secondHitlId = await waitForNextOpenReview(
          db,
          runId,
          hitlRequestId,
        );

        // Verified workspace restoration happened after scope_empty retirement
        // and BEFORE the second isolated session launched.
        expect(observedCreateStates).toEqual({
          offlineEditBeforeCreate2: "original\n",
          extraExistsBeforeCreate2: false,
        });

        const [restoreCmd] = await db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, runId),
              eq(executionCommands.kind, "workspace.restore"),
              ne(executionCommands.id, blockedRestoreId!),
            ),
          );

        expect(restoreCmd).toMatchObject({
          state: "succeeded",
          payload: {
            generation: ws.workspaceGeneration,
            policy: "fresh-attempt",
          },
          result: {
            generation: ws.workspaceGeneration,
            baseTree: expect.any(String),
            resultingTree: expect.any(String),
          },
        });
        expect(restoreCmd.result?.resultingTree).toBe(
          restoreCmd.result?.baseTree,
        );

        const [selectedHost] = await db
          .select()
          .from(executionHosts)
          .where(eq(executionHosts.id, restoreCmd.executionHostId));
        const wire = transportForExecutionHost(selectedHost);
        const restoreReceipt = await wire.getWorkspaceCommandReceipt!(
          restoreCmd.id,
        );

        expect(restoreReceipt).toMatchObject({
          phase: "completed",
          operationId: WORKSPACE_RESTORE_OPERATION,
          commandId: restoreCmd.id,
          result: {
            resultingTree: restoreCmd.result?.baseTree,
          },
        });

        // Verify the first scope's folded retirement timestamp precedes restore
        // and the second isolated session launched under applied policy.
        const bindings = await db
          .select()
          .from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.runId, runId))
          .orderBy(asc(executionIsolationBindings.appliedAt));

        expect(bindings).toHaveLength(2);
        const [b1, b2] = bindings;

        expect(b1).toMatchObject({
          id: firstBinding.id,
          state: "retired",
          retirementKind: "scope_empty",
        });
        if (!b1.physicalRetiredAt)
          throw new Error("Missing first scope physicalRetiredAt");
        expect(b1.physicalRetiredAt.getTime()).toBeLessThanOrEqual(
          restoreCmd.createdAt.getTime(),
        );

        expect(b2.executionId).not.toBe(b1.executionId);
        expect(b2.commandId).not.toBe(b1.commandId);
        expect(b2.appliedAt).toEqual(expect.any(Date));
        if (!restoreCmd.completedAt || !b2.appliedAt)
          throw new Error("Missing restore completion or second appliedAt");
        expect(restoreCmd.completedAt.getTime()).toBeLessThanOrEqual(
          b2.appliedAt.getTime(),
        );

        const secondCreateReceipt = await wire.getCommandReceipt(b2.commandId!);

        expect(secondCreateReceipt).toMatchObject({
          commandId: b2.commandId,
          evidenceV2: {
            receiptVersion: 2,
            terminal: {
              result: {
                isolationApplied: {
                  executionId: b2.executionId,
                  policyDigest: b2.policyDigest,
                  authorityDigest: b2.authorityDigest,
                },
              },
            },
          },
        });

        const incarnations = await db
          .select()
          .from(runSessionIncarnations)
          .where(eq(runSessionIncarnations.runId, runId))
          .orderBy(asc(runSessionIncarnations.createdAt));

        expect(incarnations).toHaveLength(2);
        expect(incarnations[1].acpSessionId).not.toBe(
          incarnations[0].acpSessionId,
        );

        // Second attempt re-edited offline-edit.txt inside its fresh isolated session.
        expect(
          await readFile(join(checkout, host.offlineEditPath), "utf8"),
        ).toBe(host.offlineEdit);

        await approveAndWaitForReview(db, runId, secondHitlId);
        await verifyNativeRetirement(db, host, runId, [b1.commandId!]);
      } finally {
        checkpointSpy.mockRestore();
        createSpy.mockRestore();
      }
    },
  );
}, 180_000);
