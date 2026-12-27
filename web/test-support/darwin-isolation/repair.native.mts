import type { NativeHost } from "#darwin-host";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { taskLaunchV2Preview } from "@/lib/tasks/launch-v2";
import type {
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../../runtime/workspace-output-verification";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { and, asc, eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import {
  WORKSPACE_CHECKPOINT_OPERATION,
  WORKSPACE_GIT_CHECKPOINT_PREFIX,
} from "../../../runtime/workspace-prepare";
import {
  readWorkspaceOutputVerificationRequest,
  workspaceOutputVerificationRequestDigest,
} from "../../../runtime/workspace-output-verification";
import { withNativeBoardHost } from "./board-host.mts";
import { readCheckpointSuccessors, runWithCheckpoint } from "./checkpoint.mts";
import { withRepairWorkerProcesses } from "./repair-worker-process.mts";
import { verifyNativeRetirement } from "./retirement.mts";

import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { flowYamlV1Schema } from "@/lib/config.schema";
import {
  artifactInstances,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  flowRevisions,
  flowRunnerRemaps,
  flows,
  gateResults,
  nodeAttempts,
  runs,
  runSessionIncarnations,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";
import {
  WorkspaceOutputVerificationResponseSchema,
  WorkspaceWorkloadResultSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import { outputVerificationCommandId } from "@/lib/execution-host/workspace-output-verification-control";
import { gateWorkloadDeclarationId } from "@/lib/flows/addressed-workload-input";
import { manifestDigest } from "@/lib/flows/digest";
import { resolveArtifactContent } from "@/lib/flows/graph/artifact-content";
import * as supervisor from "@/lib/supervisor-client";
import {
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { git } from "@/test-support/git-fixture";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

type RepairRequest = Readonly<{
  prompt: string;
  onSessionUnavailable: "fail" | "new_session";
  requiresRepositoryChange?: true;
  setupScript?: string;
  requirements?: readonly { name: string; probe: string }[];
  prefix?: readonly {
    id: string;
    type: "cli" | "check";
    action: { command: string };
    pre_finish?: {
      gates: readonly { id: string; kind: "command_check"; command: string }[];
    };
    transitions: { success: string };
  }[];
}>;
const deferEdit: RepairRequest = {
  prompt: "defer-offline-edit. Create offline-edit.txt.",
  onSessionUnavailable: "fail",
};

async function installRepairFlow(
  db: Db,
  root: string,
  projectId: string,
  runnerId: string,
  path: string,
  request: RepairRequest,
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
    requirements: request.requirements,
    ...(request.setupScript ? { setup: "setup.sh" } : {}),
    sessions: { default: { runner: { capability_agent: "codex" } } },
    nodes: [
      ...(request.prefix ?? []),
      {
        id: "author",
        type: "ai_coding",
        session: "default",
        settings: { workspaceAccess: "write", mcps: [] },
        action: { prompt: request.prompt },
        output: {
          ...(request.requiresRepositoryChange
            ? { changes: { required: true, paths: [path] } }
            : {}),
          produces: [
            {
              id: "offline-edit",
              kind: "generic_file",
              path,
              allow_empty: false,
            },
          ],
          repair: {
            enabled: true,
            max_turns: 1,
            on_session_unavailable: request.onSessionUnavailable,
          },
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
  if (request.setupScript)
    await writeFile(join(installedPath, "setup.sh"), request.setupScript, { flag: "wx", mode: 0o700 });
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
    setupStatus: request.setupScript ? "done" : "not_required",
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

type CorrectionMode = "live_reuse" | "session_resume" | "fresh_fallback";

/** The native worker derives its ACP ID from the HOME marker's device and inode. */
async function verifyRepairOwners(
  db: Db,
  runId: string,
  root: string,
  sessionMode: CorrectionMode,
): Promise<void> {
  const binding = executionIsolationBindings;
  const owners = await db.select({
    commandId: binding.commandId,
    executionId: binding.executionId,
    acpId: runSessionIncarnations.acpSessionId,
    hostId: binding.executionHostId,
    handle: binding.workspaceHandle,
    generation: binding.workspaceGeneration,
    assignmentId: binding.assignmentId,
  })
    .from(binding)
    .innerJoin(runSessionIncarnations, eq(runSessionIncarnations.id, binding.incarnationId))
    .where(and(eq(binding.runId, runId), eq(binding.ownerKind, "acp_session")))
    .orderBy(asc(runSessionIncarnations.createdAt));
  expect(owners).toHaveLength(sessionMode === "live_reuse" ? 1 : 2);
  const [workspace] = await db.select({
    hostId: workspaces.executionHostId,
    handle: workspaces.executionWorkspaceId,
    generation: workspaces.workspaceGeneration,
    assignmentId: runs.executionAssignmentId,
  }).from(workspaces).innerJoin(runs, eq(runs.id, workspaces.runId))
    .where(eq(workspaces.runId, runId));
  expect(workspace.handle).toEqual(expect.any(String));
  expect(workspace.assignmentId).toEqual(expect.any(String));
  expect(new Set(owners.map(({ executionId }) => executionId)).size).toBe(owners.length);
  for (const owner of owners) {
    expect(owner).toMatchObject({
      ...workspace,
      executionId: expect.any(String), acpId: expect.any(String),
    });
    const homeOwner = sessionMode === "fresh_fallback" ? owner : owners[0];
    if (!homeOwner.commandId) throw new Error("Missing creator of the protected session HOME");
    const directory = join(root, "homes", homeOwner.commandId, "home", "codex");
    expect(await readFile(join(directory, "session.fixture"), "utf8")).toBe(owner.acpId);
  }
}

async function verifyCorrection(
  db: Db,
  host: NativeHost,
  runId: string,
  projectId: string,
  root: string,
  expected: Readonly<{
    sessionMode: CorrectionMode;
    promptOrdinal: number;
    originalChangeMissing?: true;
  }>,
): Promise<{
  first: string | null;
  second: string | null;
  nodeAttemptId: string;
  commands: Pick<ExecutionCommand, "id" | "ownerRef">[];
}> {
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
      deficiencies: [
        ...(expected.originalChangeMissing ? [{ code: "changes_missing" }] : []),
        { code: "file_missing", artifactId: "offline-edit" },
      ],
    },
    rounds: [
      {
        round: 1,
        sessionMode: expected.sessionMode,
        promptOrdinal: expected.promptOrdinal,
        outcome: "repaired",
      },
    ],
  });
  expect(attempt.outputRepairSnapshot?.pendingVerification).toBeNull();
  await verifyRepairOwners(db, runId, root, expected.sessionMode);
  const prompts = await db
    .select({
      id: executionCommands.id,
      target: executionCommands.targetSessionId,
      ownerRef: executionCommands.ownerRef,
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
    [0, expected.promptOrdinal].map((promptOrdinal) => ({
      ownerRef: { nodeAttemptId: attempt.id, promptOrdinal },
      state: "succeeded",
      application: "applied",
      target: expect.any(String),
    })),
  );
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
    ["verify", expected.promptOrdinal, "sealed"],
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

  return {
    first: prompts[0].target,
    second: prompts[1].target,
    nodeAttemptId: attempt.id,
    commands: prompts,
  };
}

async function seedProjectCheck(repo: string, root: string): Promise<void> {
  const sibling = join(root, "sibling", "private.txt");
  await mkdir(join(root, "sibling"), { mode: 0o700 });
  await writeFile(sibling, "outside\n", { flag: "wx", mode: 0o600 });
  expect(await readFile(sibling, "utf8")).toBe("outside\n");
  const script = [
    'test "$( < command-output )" = generated || exit 91',
    `if { read -r value < ${JSON.stringify(sibling)}; } 2>read-error; then exit 92; fi`,
    'case "$( < read-error )" in',
    '  *"private.txt: Operation not permitted"|*"private.txt: Permission denied") printf denied >&2 ;;',
    "  *) exit 93 ;;",
    "esac",
    "printf verified",
  ].join("\n");
  await writeFile(join(repo, "test-project.sh"), script, { flag: "wx" });
  await git(repo, "add", "test-project.sh");
  await git(repo, "commit", "-qm", "Add offline project check");
}

async function withRepairAttempt(
  request: RepairRequest,
  verify: (input: {
    db: Db;
    host: NativeHost;
    projectId: string;
    root: string;
    run: () => Promise<string>;
  }) => Promise<void>,
): Promise<void> {
  await withNativeBoardHost(
    "darwin_repair",
    seedTaskLaunchFixture,
    async ({ db, root, project, host, executionHostId, runUntilReview }) => {
      const { userId, projectId, runnerId } = project;

      session.userId = userId;
      if (request.prefix?.length) await seedProjectCheck(project.repo, root);
      const taskId = await installRepairFlow(
        db,
        root,
        projectId,
        runnerId,
        host.offlineEditPath,
        request,
      );
      const requestId = await requestRepair(taskId, executionHostId);

      await verify({
        db,
        host,
        root,
        projectId,
        run: () => runUntilReview(requestId),
      });
    },
  );
}

it("T30 retires sealed Flow setup before author admission without exporting setup files", async () => {
  await withRepairAttempt({
    prompt: "Create offline-edit.txt.",
    onSessionUnavailable: "fail",
    setupScript: "set -eu\ntest -f flow.yaml\nprintf protected > private-install\n",
  }, async ({ db, root, run }) => {
    const runId = await run();
    const commands = await db.select().from(executionCommands)
      .where(and(eq(executionCommands.runId, runId), eq(executionCommands.kind, "workspace.run")));
    expect(commands).toMatchObject([{
      state: "succeeded",
      payload: { workload: "setup", declarationId: "flow:setup" },
      result: { exitCode: 0, outputState: "sealed", objects: [] },
    }]);
    const bindings = await db.select().from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.runId, runId));
    const setup = bindings.find(row => row.commandId === commands[0].id);
    const author = bindings.find(row => row.ownerKind === "acp_session");
    expect(setup).toMatchObject({ ownerKind: "workspace_command", state: "retired" });
    if (!author?.appliedAt || !setup?.physicalRetiredAt) throw new Error("Missing ordered setup evidence");
    expect(setup.physicalRetiredAt.getTime()).toBeLessThanOrEqual(author.appliedAt.getTime());
    await expect(readFile(join(root, "repair", "private-install"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("IT-ISO-09 T29 retires the probe, CLI, check and project gate before the Darwin Flow session", async () => {
  await withRepairAttempt({
    prompt: "Create offline-edit.txt.",
    onSessionUnavailable: "fail",
    requirements: [{ name: "Offline Bash", probe: "test -n \"$BASH_VERSION\"" }],
    prefix: [
      {
        id: "generate", type: "cli",
        action: { command: "printf generated > command-output && printf 'prepared'" },
        transitions: { success: "verify" },
      },
      {
        id: "verify", type: "check",
        action: { command: "test -s command-output" },
        pre_finish: {
          gates: [{ id: "project-test", kind: "command_check", command: "source ./test-project.sh" }],
        },
        transitions: { success: "author" },
      },
    ],
  }, async ({ db, host, root, run }) => {
    const runId = await run();
    const commands = await db.select().from(executionCommands)
      .where(and(eq(executionCommands.runId, runId), eq(executionCommands.kind, "workspace.run")))
      .orderBy(asc(executionCommands.createdAt));
    expect(commands.map(({ payload }) => payload.workload)).toEqual(["requirementProbe", "cli", "check", "check"]);
    expect(commands[3].payload.declarationId).toBe(gateWorkloadDeclarationId("verify", "project-test"));
    expect(await db.select().from(gateResults).where(eq(gateResults.runId, runId))).toMatchObject([{
      gateId: "project-test", status: "passed", verdict: { verdict: "pass", reasons: ["verified"] },
    }]);
    expect(await readFile(join(root, "sibling", "private.txt"), "utf8")).toBe("outside\n");
    const gate = commands[3];
    const references = WorkspaceWorkloadResultSchema.shape.objects.parse(gate.result?.objects);
    const streams = new Map<string, string>();
    for (const { objectId, sha256 } of references) {
      const { object, content } = await readRuntimeObjectContent({ db, runId, objectId });
      expect(object).toMatchObject({
        executionHostId: gate.executionHostId, executionAssignmentId: gate.executionAssignmentId,
        sha256, sizeBytes: BigInt(content.bytes.length),
      });
      expect(createHash("sha256").update(content.bytes).digest("hex")).toBe(sha256);
      if (object.mimeType === "text/plain")
        streams.set(object.logicalName, new TextDecoder().decode(content.bytes));
    }
    expect(Object.fromEntries(streams)).toEqual({
      "workload-stdout.txt": "verified", "workload-stderr.txt": "denied",
    });
    const bindings = await db.select().from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.runId, runId));
    expect(bindings).toHaveLength(5);
    const sessionBinding = bindings.find((row) => row.ownerKind === "acp_session");
    if (!sessionBinding?.appliedAt) throw new Error("Missing applied author session");
    for (const command of commands) {
      expect(command).toMatchObject({
        state: "succeeded",
        result: { exitCode: 0, outputState: "sealed" },
        payload: { isolationIntent: {
          owner: { kind: "workspace_command", commandId: command.id, runId },
        } },
      });
      const binding = bindings.find((row) => row.commandId === command.id);
      expect(binding).toMatchObject({
        ownerKind: "workspace_command",
        state: "retired",
        appliedAt: expect.any(Date),
        retirementKind: "scope_empty",
        workspaceHandle: sessionBinding.workspaceHandle,
      });
      if (!binding?.executionId || !binding.physicalRetiredAt)
        throw new Error("Missing physical workspace command retirement");
      expect(host.retirementKind(binding.executionId)).toBe("scope_empty");
      expect(binding.physicalRetiredAt.getTime()).toBeLessThanOrEqual(sessionBinding.appliedAt.getTime());
    }
    expect(host.launches()).toBe(1);
  });
});

async function verifyPreAttemptGitCheckpoint(
  db: Db,
  host: NativeHost,
  nodeAttemptId: string,
): Promise<void> {
  const [attempt] = await db
    .select({ runId: nodeAttempts.runId, assignmentId: nodeAttempts.executionAssignmentId,
      checkpointRef: nodeAttempts.checkpointRef })
    .from(nodeAttempts)
    .where(eq(nodeAttempts.id, nodeAttemptId));
  const { runId } = attempt;
  const [workspace] = await db.select({
    handle: workspaces.executionWorkspaceId,
    generation: workspaces.workspaceGeneration,
    hostId: workspaces.executionHostId,
    baseCommit: workspaces.baseCommit,
  }).from(workspaces)
    .where(eq(workspaces.runId, runId));
  const commands = await db.select().from(executionCommands)
    .where(eq(executionCommands.runId, runId))
    .orderBy(asc(executionCommands.createdAt));
  const { handle, generation, baseCommit } = workspace;

  if (!handle || !generation || !baseCommit) throw new Error("Missing prepared checkout");
  const checkpoints = commands.filter(({ kind }) => kind === "workspace.checkpoint");

  expect(checkpoints).toHaveLength(1);
  const [checkpoint] = checkpoints;
  const create = commands.find(({ kind }) => kind === "session.create");

  if (!create || !checkpoint.completedAt) throw new Error("Missing settled checkpoint or initial create");
  expect(checkpoint).toMatchObject({
    state: "succeeded",
    executionAssignmentId: attempt.assignmentId,
    executionHostId: workspace.hostId,
    assignmentEpoch: create.assignmentEpoch,
    targetSessionId: handle,
  });
  expect(checkpoint.completedAt.getTime()).toBeLessThanOrEqual(create.createdAt.getTime());
  expect(attempt.checkpointRef).toBe(WORKSPACE_GIT_CHECKPOINT_PREFIX + checkpoint.id);
  expect(commands.filter(({ kind }) => kind === "workspace.restore")).toEqual([]);
  const [selectedHost] = await db.select().from(executionHosts)
    .where(eq(executionHosts.id, checkpoint.executionHostId));

  expect(selectedHost.hostKey).toBe(host.capability.hostKey);
  const { getWorkspaceCommandReceipt } = transportForExecutionHost(selectedHost);

  if (!getWorkspaceCommandReceipt) throw new Error("Missing workspace receipt transport");
  const receipt = await getWorkspaceCommandReceipt(checkpoint.id);
  const checkout = host.checkoutPath(handle);
  const tree = await git(checkout, "rev-parse", baseCommit + "^{tree}");
  const result = { generation, checkpointId: checkpoint.id, tree, baseTree: tree };

  expect(checkpoint.result).toMatchObject(result);
  expect(receipt).toMatchObject({
    phase: "completed",
    commandId: checkpoint.id,
    operationId: WORKSPACE_CHECKPOINT_OPERATION,
    target: { kind: "workspace", handle, generation },
    eventId: checkpoint.result?.eventId,
    outcomeSha256: checkpoint.result?.outcomeSha256,
    owner: {
      runId,
      hostKey: selectedHost.hostKey,
      assignmentId: checkpoint.executionAssignmentId,
      assignmentEpoch: checkpoint.assignmentEpoch,
    },
    result,
  });
  const prefix = `refs/maister/owned-checkpoints/${handle}/${generation}`;
  const snapshot = `${prefix}/${checkpoint.id}`;

  expect(await git(checkout, "for-each-ref", "--format=%(refname)", prefix)).toBe(snapshot);
  expect(await git(checkout, "rev-parse", snapshot + "^1")).toBe(baseCommit);
  expect(await git(checkout, "rev-parse", snapshot + "^{tree}")).toBe(tree);
  expect(await git(checkout, "rev-parse", "HEAD")).toBe(baseCommit);
}

async function runWithLostVerificationReply(
  db: Db,
  host: NativeHost,
  run: (observeReplay: (path: string, body: string, response: unknown) => void) => Promise<string>,
  loss: Readonly<{
    promptOrdinal: number;
    status: "missing" | "sealed";
    count: number;
    beforeFirstDrop?: (handle: string) => Promise<void>;
  }>,
): Promise<string> {
  const fetchOriginal = globalThis.fetch;
  const hostOrigin = new URL(host.url).origin;
  const observed: {
    handle: string;
    request: WorkspaceOutputVerificationRequest;
    response: WorkspaceOutputVerificationResponse;
  }[] = [];
  let pending: NonNullable<
    (typeof nodeAttempts.$inferSelect)["outputRepairSnapshot"]
  >["pendingVerification"];
  const fault = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const response = await fetchOriginal(input, init);
      const url = new URL(input instanceof Request ? input.url : input);
      const match = /^\/v1\/workspaces\/([^/]+)\/output-verifications$/u.exec(
        url.pathname,
      );

      if (
        url.origin !== hostOrigin ||
        !match ||
        init?.method !== "POST" ||
        typeof init.body !== "string" ||
        !response.ok
      )
        return response;
      const request = readWorkspaceOutputVerificationRequest(JSON.parse(init.body));

      if (
        request?.payload.mode !== "verify" ||
        request.payload.promptOrdinal !== loss.promptOrdinal
      )
        return response;
      const handle = decodeURIComponent(match[1]);
      const body = WorkspaceOutputVerificationResponseSchema.parse(
        await response.clone().json(),
      );

      observed.push({ handle, request, response: body });
      if (
        observed.length > loss.count ||
        body.entries[0]?.status !== loss.status
      )
        return response;
      if (observed.length === 1) {
        const [attempt] = await db
          .select({ snapshot: nodeAttempts.outputRepairSnapshot })
          .from(nodeAttempts)
          .where(eq(nodeAttempts.id, request.payload.nodeAttemptId));

        pending = attempt?.snapshot?.pendingVerification;
        await loss.beforeFirstDrop?.(handle);
      }
      throw new TypeError("fixture dropped the output-verification reply");
    });

  try {
    const completed = await run((path, body, response) => {
      const match = /^\/v1\/workspaces\/([^/]+)\/output-verifications$/u.exec(path);
      const request = readWorkspaceOutputVerificationRequest(JSON.parse(body));
      if (match && request?.payload.mode === "verify" &&
          request.payload.promptOrdinal === loss.promptOrdinal)
        observed.push({
          handle: decodeURIComponent(match[1]),
          request,
          response: WorkspaceOutputVerificationResponseSchema.parse(response),
        });
    }).then(
      (runId) => ({ runId }),
      (error: unknown) => ({ error }),
    );
    const [dropped, ...replays] = observed;

    expect(dropped?.response).toMatchObject({
      replayed: false,
      entries: [{ id: "offline-edit", status: loss.status }],
    });
    const { commandId, payload } = dropped.request;

    expect(commandId).toBe(outputVerificationCommandId(payload));
    expect(pending).toMatchObject({
      commandId,
      mode: "verify",
      promptOrdinal: loss.promptOrdinal,
      requestDigest: workspaceOutputVerificationRequestDigest(
        dropped.handle,
        dropped.request,
      ),
    });
    expect(host.outputVerification(commandId)).toEqual(dropped.response);
    if ("error" in completed)
      throw new Error("Run did not recover its pending output verification", {
        cause: completed.error,
      });
    expect(observed).toHaveLength(loss.count + 1);
    for (const replayed of replays)
      expect(replayed).toEqual({
        ...dropped,
        response: { ...dropped.response, replayed: true },
      });

    return completed.runId;
  } finally {
    fault.mockRestore();
  }
}

it("IT-EDGE-ISO-19 T16 recovers a lost sealed verification reply on the same protected Darwin Flow attempt", async () => {
  await withRepairAttempt(
    deferEdit,
    async ({ db, host, projectId, root, run }) => {
      const sentPrompts = vi.spyOn(supervisor, "startPromptEnveloped");

      try {
        const runId = await runWithLostVerificationReply(db, host, run, {
          promptOrdinal: 1,
          status: "sealed",
          count: 1,
          // Distinguish replay of the immutable seal from rereading the checkout.
          beforeFirstDrop: (handle) =>
            writeFile(
              join(host.checkoutPath(handle), host.offlineEditPath),
              "unsealed edit\n",
            ),
        });
        const prompts = await verifyCorrection(db, host, runId, projectId, root, {
          sessionMode: "live_reuse",
          promptOrdinal: 1,
        });
        const incarnations = await db
          .select()
          .from(runSessionIncarnations)
          .where(eq(runSessionIncarnations.runId, runId));
        const [incarnation] = incarnations;

        expect(host.launches()).toBe(1);
        expect(incarnations).toHaveLength(1);
        expect(incarnation.acpSessionId).toEqual(expect.any(String));
        expect([prompts.first, prompts.second]).toEqual([
          incarnation.hostSessionId,
          incarnation.hostSessionId,
        ]);
        expect(prompts.commands.map((row) => row.ownerRef)).toMatchObject(
          [0, 1].map((promptOrdinal) => ({
            incarnationId: incarnation.id,
            runSessionId: incarnation.runSessionId,
            nodeAttemptId: prompts.nodeAttemptId,
            promptOrdinal,
          })),
        );
        expect(
          sentPrompts.mock.calls.map(([target, envelope]) => [target, envelope.command.id]),
        ).toEqual(prompts.commands.map(({ id }) => [incarnation.hostSessionId, id]));
        await verifyNativeRetirement(db, host, runId);
      } finally {
        sentPrompts.mockRestore();
      }
    },
  );
}, 180_000);

it("T16 resumes verification of an original missing file without retiring the protected session", async () => {
  await withRepairAttempt(deferEdit, async ({ db, host, projectId, root, run }) => {
    const sentPrompts = vi.spyOn(supervisor, "startPromptEnveloped");
    const childPrompts: { workerPid: number; command: [string, string] }[] = [];
    const replayWorkers: number[] = [];
    const resume = async (
      observeReplay: (path: string, body: string, response: unknown) => void,
    ) => {
      const original = await vi.waitUntil(
        async () => {
          const [row] = await db
            .select({
              run: runs,
              attempt: nodeAttempts,
              incarnation: runSessionIncarnations,
            })
            .from(runs)
            .innerJoin(nodeAttempts, eq(nodeAttempts.runId, runs.id))
            .innerJoin(
              runSessionIncarnations,
              eq(runSessionIncarnations.runId, runs.id),
            );
          const pending = row?.attempt.outputRepairSnapshot?.pendingVerification;

          return row?.run.status === "Running" &&
            row.run.flowDriverToken === null &&
            pending?.mode === "verify" &&
            pending.promptOrdinal === 0
            ? row
            : false;
        },
        { timeout: 15_000, interval: 50 },
      );

      expect(original.attempt.actionCompletion).toMatchObject({
        commandId: expect.any(String),
        promptOrdinal: 0,
      });
      // The create ACK permits prompt reuse before session.created is projected.
      expect(ADMISSIBLE_PROMPT_INCARNATION_STATES).toContain(original.incarnation.state);
      expect(original.incarnation.endedAt).toBeNull();
      expect(original.incarnation.acpSessionId).toEqual(expect.any(String));
      expect(host.processPhases(original.run.id)).toEqual(["registered"]);
      expect(sentPrompts.mock.calls.map(([target, envelope]) => [target, envelope.command.id]))
        .toEqual([[original.incarnation.hostSessionId, original.attempt.actionCompletion?.commandId]]);
      await withRepairWorkerProcesses((traffic, workerPid) => {
        if (traffic.kind === "verification") {
          const request = readWorkspaceOutputVerificationRequest(JSON.parse(traffic.body));
          const response = WorkspaceOutputVerificationResponseSchema.parse(traffic.response);
          if (
            request?.commandId ===
              original.attempt.outputRepairSnapshot?.pendingVerification?.commandId &&
            response.replayed
          )
            replayWorkers.push(workerPid);
          observeReplay(traffic.path, traffic.body, response);
        } else {
          const target = traffic.path.split("/").at(-2);
          if (!target) throw new Error("Missing host prompt session");
          childPrompts.push({
            workerPid,
            command: [decodeURIComponent(target), JSON.parse(traffic.body).command.id],
          });
        }
      }, async () => {
        await vi.waitFor(
          async () => {
            const [resumed] = await db
              .select({ status: runs.status })
              .from(runs)
              .where(eq(runs.id, original.run.id));

            expect(resumed?.status).toBe("Review");
          },
          { timeout: 15_000, interval: 100 },
        );
      });

      return original;
    };

    try {
      let original: Awaited<ReturnType<typeof resume>> | undefined;
      const runId = await runWithLostVerificationReply(
        db,
        host,
        async (observeReplay) => {
          const [reviewed, recovered] = await Promise.allSettled([
            run(),
            resume(observeReplay),
          ]);

          if (reviewed.status === "rejected" && recovered.status === "rejected")
            throw new AggregateError(
              [reviewed.reason, recovered.reason],
              "Run and verification recovery both failed",
            );
          if (reviewed.status === "rejected") throw reviewed.reason;
          if (recovered.status === "rejected") throw recovered.reason;
          original = recovered.value;

          return reviewed.value;
        },
        { count: 2, promptOrdinal: 0, status: "missing" },
      );
      if (!original) throw new Error("Missing recovered attempt");
      const corrected = await verifyCorrection(db, host, runId, projectId, root, {
        sessionMode: "live_reuse",
        promptOrdinal: 1,
      });
      const { incarnation: owner, attempt } = original;

      expect(runId).toBe(original.run.id);
      expect(corrected.nodeAttemptId).toBe(original.attempt.id);
      expect(host.launches()).toBe(1);
      expect([corrected.first, corrected.second]).toEqual([
        owner.hostSessionId,
        owner.hostSessionId,
      ]);
      expect(corrected.commands.map(({ ownerRef }) => ownerRef)).toMatchObject(
        [0, 1].map((promptOrdinal) => ({
          incarnationId: owner.id,
          runSessionId: owner.runSessionId,
          nodeAttemptId: attempt.id,
          promptOrdinal,
        })),
      );
      expect(corrected.commands[0].id).toBe(
        original.attempt.actionCompletion?.commandId,
      );
      expect(
        [
          ...sentPrompts.mock.calls.map(([target, envelope]) => [target, envelope.command.id]),
          ...childPrompts.map(({ command }) => command),
        ],
      ).toEqual(corrected.commands.map(({ id }) => [owner.hostSessionId, id]));
      expect(childPrompts).toHaveLength(1);
      expect(childPrompts[0].command).toEqual([
        owner.hostSessionId,
        corrected.commands[1].id,
      ]);
      expect(replayWorkers).toEqual([childPrompts[0].workerPid]);
      await verifyNativeRetirement(db, host, runId);
    } finally {
      sentPrompts.mockRestore();
    }
  });
}, 180_000);

it("T16 resumes a checkpointed protected Darwin Flow to repair its missing file", async () => {
  await withRepairAttempt(
    {
      ...deferEdit,
      requiresRepositoryChange: true,
    },
    async ({ db, host, projectId, root, run }) => {
      const runId = await runWithCheckpoint(db, host, run);
      const prompts = await verifyCorrection(db, host, runId, projectId, root, {
        sessionMode: "session_resume",
        promptOrdinal: 1,
        originalChangeMissing: true,
      });

      expect(prompts.second).not.toBe(prompts.first);
      const { first, second, creates } = await readCheckpointSuccessors(
        db,
        host,
        runId,
        prompts.nodeAttemptId,
      );

      expect([first.hostId, second.hostId]).toEqual([
        prompts.first,
        prompts.second,
      ]);
      expect(second.acpId).toBe(first.acpId);
      expect(creates).toMatchObject([
        {
          state: "succeeded",
          resume: undefined,
        },
        {
          state: "succeeded",
          resume: first.acpId,
        },
      ]);
      await verifyPreAttemptGitCheckpoint(db, host, prompts.nodeAttemptId);
      await verifyNativeRetirement(db, host, runId, [creates[0].id]);
    },
  );
}, 180_000);

it("T16 repairs in a fresh protected Darwin session only after an explicit resume refusal", async () => {
  await withRepairAttempt(
    {
      prompt: "refuse-offline-resume. " + deferEdit.prompt,
      onSessionUnavailable: "new_session",
    },
    async ({ db, host, projectId, root, run }) => {
      const runId = await runWithCheckpoint(db, host, run);
      const prompts = await verifyCorrection(db, host, runId, projectId, root, {
        sessionMode: "fresh_fallback",
        promptOrdinal: 2,
      });
      const { first, second, creates } = await readCheckpointSuccessors(
        db,
        host,
        runId,
        prompts.nodeAttemptId,
      );

      expect([first.hostId, second.hostId]).toEqual([
        prompts.first,
        prompts.second,
      ]);
      expect(second.acpId).not.toBe(first.acpId);
      expect(creates).toMatchObject([
        { state: "succeeded", resume: undefined },
        { state: "failed", resume: first.acpId },
        { state: "succeeded", resume: undefined },
      ]);
      await verifyNativeRetirement(db, host, runId, [
        creates[0].id,
        creates[1].id,
      ]);
    },
  );
}, 180_000);

it("T37 recovers the repair after the verification worker is killed", async () => {
  await withRepairAttempt(deferEdit, async ({ db, host, projectId, root, run }) => {
    const recover = async (
      observeReplay: (path: string, body: string, response: unknown) => void,
    ) => {
      const original = await vi.waitUntil(async () => {
        const [row] = await db
          .select({ run: runs, attempt: nodeAttempts, incarnation: runSessionIncarnations })
          .from(runs)
          .innerJoin(nodeAttempts, eq(nodeAttempts.runId, runs.id))
          .innerJoin(runSessionIncarnations, eq(runSessionIncarnations.runId, runs.id));
        return row?.run.status === "Running" &&
          row.run.flowDriverToken === null &&
          row.attempt.outputRepairSnapshot?.pendingVerification?.promptOrdinal === 0
          ? row : false;
      }, { timeout: 15_000, interval: 50 });
      const pending = original.attempt.outputRepairSnapshot?.pendingVerification;
      if (!pending) throw new Error("Missing pending original verification");
      const verifications: {
        pid: number;
        paused: boolean;
        body: string;
        response: WorkspaceOutputVerificationResponse;
      }[] = [];
      const corrections: { pid: number; id: string }[] = [];

      await withRepairWorkerProcesses((traffic, pid) => {
        if (traffic.kind === "prompt") {
          corrections.push({ pid, id: JSON.parse(traffic.body).command.id });
          return;
        }
        const request = readWorkspaceOutputVerificationRequest(JSON.parse(traffic.body));
        if (request?.commandId !== pending.commandId) return;
        verifications.push({
          pid,
          paused: traffic.paused === true,
          body: traffic.body,
          response: WorkspaceOutputVerificationResponseSchema.parse(traffic.response),
        });
        if (!traffic.paused) observeReplay(traffic.path, traffic.body, traffic.response);
      }, async (workers) => {
        const captured = await vi.waitUntil(() => verifications[0], { timeout: 10_000 });
        expect(captured.paused).toBe(true);
        const receipt = WorkspaceOutputVerificationResponseSchema.parse(
          host.outputVerification(pending.commandId),
        );
        expect(captured.response).toEqual({ ...receipt, replayed: true });
        expect(corrections).toEqual([]);
        const [claim] = await db.select().from(runs).where(eq(runs.id, original.run.id));
        expect(claim.flowDriverLeaseExpiresAt?.getTime()).toBeGreaterThan(Date.now());
        const token = claim.flowDriverToken;
        if (!token) throw new Error("Verification worker did not own the driver lease");
        const [attempt] = await db.select().from(nodeAttempts).where(eq(nodeAttempts.id, original.attempt.id));
        expect(attempt.outputRepairSnapshot?.pendingVerification).toEqual(pending);
        await workers.killPaused(captured.pid);
        // Advance only the abandoned lease in this disposable database.
        const aged = await db.update(runs)
          .set({ flowDriverLeaseExpiresAt: new Date(0) })
          .where(and(eq(runs.id, original.run.id), eq(runs.flowDriverToken, token)))
          .returning({ token: runs.flowDriverToken });
        expect(aged).toEqual([{ token }]);
        workers.startSuccessor();
        await vi.waitUntil(async () => {
          const [row] = await db.select({ status: runs.status }).from(runs)
            .where(eq(runs.id, original.run.id));
          return row?.status === "Review";
        }, { timeout: 10_000 });
      }, { suspendVerification: pending.commandId });

      const [captured, replayed] = verifications;
      expect(verifications).toHaveLength(2);
      expect(replayed).toEqual({
        pid: expect.any(Number),
        paused: false,
        body: captured.body,
        response: captured.response,
      });
      expect(replayed.pid).not.toBe(captured.pid);
      return { original, replayed, corrections };
    };
    const completed = Promise.withResolvers<Awaited<ReturnType<typeof recover>>>();
    const runId = await runWithLostVerificationReply(db, host, async (observeReplay) => {
      const [reviewed, recovered] = await Promise.allSettled([run(), recover(observeReplay)]);
      if (recovered.status === "rejected") throw recovered.reason;
      if (reviewed.status === "rejected") throw reviewed.reason;
      completed.resolve(recovered.value);
      return reviewed.value;
    }, { count: 2, promptOrdinal: 0, status: "missing" });
    const { original, replayed, corrections } = await completed.promise;
    const corrected = await verifyCorrection(db, host, runId, projectId, root, {
      sessionMode: "live_reuse",
      promptOrdinal: 1,
    });

    expect(runId).toBe(original.run.id);
    expect(corrections).toEqual([{ pid: replayed.pid, id: corrected.commands[1].id }]);
    expect(corrected.nodeAttemptId).toBe(original.attempt.id);
    expect(corrected.commands.map(({ ownerRef }) => ownerRef)).toMatchObject(
      [0, 1].map((promptOrdinal) => ({
        incarnationId: original.incarnation.id,
        nodeAttemptId: original.attempt.id,
        promptOrdinal,
      })),
    );
    expect([corrected.first, corrected.second]).toEqual(
      Array(2).fill(original.incarnation.hostSessionId),
    );
    expect(host.launches()).toBe(1);
    await verifyNativeRetirement(db, host, runId);
  });
}, 180_000);
