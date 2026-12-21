import type { NativeHost } from "#darwin-host";
import type { Db } from "@/lib/execution-host/db";
import type { taskLaunchV2Preview } from "@/lib/tasks/launch-v2";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { and, asc, eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeRetirement } from "./retirement.mts";

import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { flowYamlV1Schema } from "@/lib/config.schema";
import {
  artifactInstances,
  executionCommands,
  flowRevisions,
  flowRunnerRemaps,
  flows,
  nodeAttempts,
  tasks,
} from "@/lib/db/schema";
import { outputVerificationCommandId } from "@/lib/execution-host/workspace-output-verification-control";
import { manifestDigest } from "@/lib/flows/digest";
import { resolveArtifactContent } from "@/lib/flows/graph/artifact-content";
import {
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

async function installRepairFlow(
  db: Db,
  root: string,
  projectId: string,
  runnerId: string,
  path: string,
): Promise<string> {
  const flowId = randomUUID();
  const revisionId = randomUUID();
  const taskId = randomUUID();
  const installedPath = join(root, "repair");
  const manifest = flowYamlV1Schema.parse({
    schemaVersion: 1,
    name: "Darwin offline repair",
    compat: { engine_min: "3.18.0" },
    ambient_memory_enabled: false,
    sessions: { default: { runner: { capability_agent: "codex" } } },
    nodes: [
      {
        id: "author",
        type: "ai_coding",
        session: "default",
        settings: { workspaceAccess: "write", mcps: [] },
        action: { prompt: "defer-offline-edit. Create offline-edit.txt." },
        output: {
          produces: [
            {
              id: "offline-edit",
              kind: "generic_file",
              path,
              allow_empty: false,
            },
          ],
          repair: { enabled: true, max_turns: 1 },
        },
        transitions: { success: "done" },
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
    engineMin: "3.18.0",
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
    number: 1,
    title: "Offline corrective turn",
    prompt: "Create offline-edit.txt.",
    flowId,
    runnerId,
  });

  return taskId;
}

async function requestRepair(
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

async function verifyCorrection(
  db: Db,
  host: NativeHost,
  runId: string,
  projectId: string,
  root: string,
): Promise<void> {
  const attempts = await db
    .select()
    .from(nodeAttempts)
    .where(eq(nodeAttempts.runId, runId));

  expect(attempts).toHaveLength(1);
  const [attempt] = attempts;

  expect(attempt.outputRepair).toMatchObject({
    status: "repaired",
    usedTurns: 1,
    originalFailure: {
      deficiencies: [{ code: "file_missing", artifactId: "offline-edit" }],
    },
    rounds: [
      {
        round: 1,
        promptOrdinal: 1,
        sessionMode: "live_reuse",
        outcome: "repaired",
      },
    ],
  });
  const prompts = await db
    .select({
      target: executionCommands.targetSessionId,
      owner: executionCommands.ownerRef,
      state: executionCommands.state,
      application: executionCommands.applicationState,
    })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.prompt"),
      ),
    )
    .orderBy(asc(executionCommands.createdAt));

  expect(prompts).toMatchObject(
    [0, 1].map((promptOrdinal) => ({
      owner: { nodeAttemptId: attempt.id, promptOrdinal },
      state: "succeeded",
      application: "applied",
      target: expect.any(String),
    })),
  );
  expect(prompts[1].target).toBe(prompts[0].target);
  const artifacts = await db
    .select()
    .from(artifactInstances)
    .where(
      and(
        eq(artifactInstances.runId, runId),
        eq(artifactInstances.artifactDefId, "offline-edit"),
      ),
    );

  expect(artifacts).toHaveLength(1);
  const [artifact] = artifacts;

  expect(artifact.validity).toBe("current");
  if (artifact.locator.kind !== "execution-object")
    throw new Error("Missing corrected execution object");
  for (const [mode, promptOrdinal, status] of [
    ["baseline", 0, "missing"],
    ["verify", 0, "missing"],
    ["verify", 1, "sealed"],
  ] as const) {
    const commandId = outputVerificationCommandId({
      nodeAttemptId: attempt.id,
      mode,
      promptOrdinal,
    });

    expect(host.outputVerification(commandId)).toMatchObject({
      commandId,
      mode,
      entries: [
        {
          id: "offline-edit",
          path: host.offlineEditPath,
          status,
          ...(status === "sealed"
            ? {
                objectId: artifact.locator.objectId,
                sha256: createHash("sha256")
                  .update(host.offlineEdit)
                  .digest("hex"),
              }
            : {}),
        },
      ],
    });
  }
  expect(
    await resolveArtifactContent(artifact, {
      db,
      runId,
      projectSlug: projectId,
      runtimeRoot: join(root, "runtime"),
      worktreePath: undefined,
    }),
  ).toEqual({ kind: "text", text: host.offlineEdit });
}

it("T16 repairs a missing declared file on the same protected Darwin Flow attempt", async () => {
  await withNativeBoardHost(
    "darwin_repair",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId, runUntilReview }) => {
      const { userId, projectId, runnerId } = project;

      session.userId = userId;
      const taskId = await installRepairFlow(
        db,
        root,
        projectId,
        runnerId,
        host.offlineEditPath,
      );
      const requestId = await requestRepair(taskId, executionHostId);
      const runId = await runUntilReview(requestId);

      await verifyCorrection(db, host, runId, projectId, root);
      await verifyNativeRetirement(db, host, runId);
    },
  );
}, 180_000);
