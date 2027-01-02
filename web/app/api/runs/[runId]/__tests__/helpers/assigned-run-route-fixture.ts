import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import * as schema from "@/lib/db/schema";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { insertAssignedTask } from "@/test-support/assigned-task";
import {
  seedBoundPrimaryAgentRun,
  withTaskLaunchTransaction,
} from "@/test-support/primary-task-launch";
import { mkdtempReal } from "@/test-support/worktree-test-root";

const exec = promisify(execFile);

export type AssignedRunRouteFixture = {
  root: string;
  repoPath: string;
  projectId: string;
  slug: string;
  memberAId: string;
  memberBId: string;
  viewerId: string;
  outsiderId: string;
  agentId: string;
  packageName: string;
  runnerId: string;
  linkId: string;
  pkgInstallId: string;
  hostId: string;
  headSha: string;
  privateScratchRunId: string;
};

export type SeedAssignedRunRouteFixtureOptions = Readonly<{
  tempPrefix: string;
  packageName: string;
  projectSlug: string;
  projectName: string;
  taskKey: string;
  runnerId: string;
  agentWorkspace: "worktree" | "none";
  agentRiskTier: "standard" | "read_only";
  privateScratchStatus: "Done" | "NeedsInputIdle";
  withExecutionHost?: boolean;
}>;

/**
 * Seed the shared Git repository, package attachment, project members, runner,
 * agent link, and private scratch run used by assigned-run route integration suites.
 */
export async function seedAssignedRunRouteFixture(
  testDatabase: StartedPostgresTestDb,
  opts: SeedAssignedRunRouteFixtureOptions,
): Promise<AssignedRunRouteFixture> {
  const { db } = testDatabase;
  const root = await mkdtempReal(opts.tempPrefix);
  const repoPath = path.join(root, "repo");
  const pkgDir = path.join(root, "pkg");

  await mkdir(repoPath, { recursive: true });
  await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
  await exec("git", ["-C", repoPath, "init", "-q", "-b", "main"]);
  await writeFile(path.join(repoPath, "README.md"), "base\n", "utf8");
  await exec("git", ["-C", repoPath, "add", "README.md"]);
  await exec("git", [
    "-C",
    repoPath,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "init",
  ]);
  const headSha = (
    await exec("git", ["-C", repoPath, "rev-parse", "HEAD"])
  ).stdout.trim();

  await writeFile(
    path.join(pkgDir, "maister-package.yaml"),
    `schemaVersion: 1\nname: ${opts.packageName}\nversion: 1.0.0\n`,
  );
  const agentFile = path.join(pkgDir, "maister-agents", "dev.md");

  await writeFile(
    agentFile,
    `---\nname: Dev\ndescription: Dev agent\nkind: code_delivery\nworkspace: ${opts.agentWorkspace}\nmode: session\ntriggers: [manual]\nrisk_tier: ${opts.agentRiskTier}\nplatform_mcp: false\n---\nDeliver work.\n`,
  );

  const projectId = randomUUID();
  const memberAId = randomUUID();
  const memberBId = randomUUID();
  const viewerId = randomUUID();
  const outsiderId = randomUUID();
  const pkgInstallId = randomUUID();
  const linkId = randomUUID();
  const hostId = opts.withExecutionHost ? randomUUID() : "";
  const agentId = `${opts.packageName}:dev`;

  if (opts.withExecutionHost) {
    await db.insert(schema.executionHosts).values({
      id: hostId,
      hostKey: `eh_local_${hostId.slice(0, 8)}`,
      kind: "local_direct",
      displayName: "Local Assigned Run Host",
      transport: { kind: "local_direct" },
      readiness: "ready",
    });
  }

  await db.insert(schema.users).values(
    [memberAId, memberBId, viewerId, outsiderId].map((id) => ({
      id,
      email: `${id.slice(0, 8)}@example.test`,
      role: "member" as const,
      accountStatus: "active" as const,
      passwordHash: "x",
    })),
  );
  await db.insert(schema.projects).values({
    id: projectId,
    slug: opts.projectSlug,
    name: opts.projectName,
    repoPath,
    mainBranch: "main",
    maisterYamlPath: path.join(repoPath, "maister.yaml"),
    taskKey: opts.taskKey,
  });
  await db.insert(schema.projectMembers).values([
    { projectId, userId: memberAId, role: "member" },
    { projectId, userId: memberBId, role: "member" },
    { projectId, userId: viewerId, role: "viewer" },
  ]);
  await db.insert(schema.platformAcpRunners).values({
    id: opts.runnerId,
    adapter: "claude",
    capabilityAgent: "claude",
    model: "claude-sonnet-4-6",
    provider: { kind: "anthropic" },
    readinessStatus: "Ready",
  });
  await db
    .insert(schema.platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId: opts.runnerId })
    .onConflictDoUpdate({
      target: schema.platformRuntimeSettings.id,
      set: { defaultRunnerId: opts.runnerId },
    });
  await db.insert(schema.packageInstalls).values({
    id: pkgInstallId,
    sourceUrl: `file://${pkgDir}`,
    name: opts.packageName,
    versionLabel: "v1.0.0",
    resolvedRevision: "a".repeat(40),
    manifest: { schemaVersion: 1, name: opts.packageName },
    manifestDigest: "b".repeat(64),
    installedPath: pkgDir,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await db.insert(schema.projectPackageAttachments).values({
    id: randomUUID(),
    projectId,
    packageInstallId: pkgInstallId,
    packageName: opts.packageName,
  });
  await db.insert(schema.agents).values({
    id: agentId,
    packageName: opts.packageName,
    versionLabel: "v1.0.0",
    origin: "git",
    name: "Dev",
    description: "Dev agent",
    workspace: opts.agentWorkspace,
    kind: "code_delivery",
    mode: "session",
    triggers: ["manual"],
    riskTier: opts.agentRiskTier,
    sourcePath: agentFile,
    enabled: true,
  });
  await db.insert(schema.agentProjectLinks).values({
    id: linkId,
    agentId,
    projectId,
    enabled: true,
    taskParticipation: "manual",
  });

  const privateScratchRunId = randomUUID();

  await db.insert(schema.runs).values({
    id: privateScratchRunId,
    projectId,
    runKind: "scratch",
    flowVersion: "scratch",
    status: opts.privateScratchStatus,
    createdByUserId: memberAId,
  });
  await db.insert(schema.scratchRuns).values({
    runId: privateScratchRunId,
    projectId,
    name: "Private scratch",
    initialPrompt: "Secret prompt",
    baseBranch: "main",
    baseCommit: headSha,
    createdByUserId: memberAId,
    visibility: "private",
  });

  return {
    root,
    repoPath,
    projectId,
    slug: opts.projectSlug,
    memberAId,
    memberBId,
    viewerId,
    outsiderId,
    agentId,
    packageName: opts.packageName,
    runnerId: opts.runnerId,
    linkId,
    pkgInstallId,
    hostId,
    headSha,
    privateScratchRunId,
  };
}

export async function seedDeliveredAgentTaskRun(
  testDatabase: StartedPostgresTestDb,
  fx: AssignedRunRouteFixture,
  opts: Readonly<{
    taskNumber: number;
    taskRevision: number;
    title: string;
    commentBody: string;
    digestChar: string;
  }>,
): Promise<{ taskId: string; runId: string; commentId: string }> {
  const { db } = testDatabase;
  const taskId = randomUUID();
  const runId = randomUUID();
  const intentId = randomUUID();
  const commentId = randomUUID();
  const digest = opts.digestChar.repeat(64);
  const contract = buildAgentTaskContract();
  const deliveryPolicySnapshot = {
    strategy: "merge" as const,
    push: "never" as const,
    trigger: "manual" as const,
    targetBranch: "main",
    resolvesTask: true,
    deliveryObligation: "code_delivery" as const,
  };

  await insertAssignedTask(db, {
    id: taskId,
    projectId: fx.projectId,
    number: opts.taskNumber,
    title: opts.title,
    prompt: "Implement feature",
    status: "Done",
    revision: opts.taskRevision,
    assignedAgentLinkId: fx.linkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });

  const inputSnapshot = {
    version: 2,
    projectId: fx.projectId,
    taskId,
    number: opts.taskNumber,
    title: opts.title,
    prompt: "Implement feature",
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const settingsSnapshot = {
    version: 2,
    kind: "agent",
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    packageInstallId: fx.pkgInstallId,
    agentId: fx.agentId,
    definitionSha256: digest,
    workspace: "worktree",
    baseBranch: "main",
    baseCommit: fx.headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    capabilityResolutionDigest: digest,
    resolvedCapabilitySet: null,
    taskSettingsDigest: digest,
    resolutionToken: digest,
    sessions: [
      {
        sessionName: "default",
        runnerId: fx.runnerId,
        runnerSnapshot: {
          id: fx.runnerId,
          adapter: "claude",
          capabilityAgent: "claude",
          model: "claude-sonnet-4-6",
        },
        runnerConfigDigest: digest,
      },
    ],
    autoPromote: false,
    executionPolicy: { preset: "supervised" },
    deliveryPolicy: deliveryPolicySnapshot,
  };
  const worktreePath = path.join(fx.root, `wt-removed-${runId.slice(0, 8)}`);
  const preparationIdentity = {
    version: 2,
    kind: "agent",
    runId,
    taskAttemptNumber: 1,
    workspace: "worktree",
    branch: `maister/${runId}`,
    parentRepoPath: fx.repoPath,
    worktreePath,
    runtimePath: path.join(fx.root, `rt-removed-${runId.slice(0, 8)}`),
    resourceId: digest,
    incarnationId: randomUUID(),
    baseCommit: fx.headSha,
    inputDigest: digest,
    settingsDigest: digest,
  };

  await withTaskLaunchTransaction(testDatabase.pool, async (client) => {
    await seedBoundPrimaryAgentRun(client, {
      intentId,
      userId: fx.memberAId,
      requestKey: `rk-${runId}`,
      taskRevision: opts.taskRevision,
      digest,
      inputSnapshot,
      settingsSnapshot,
      witness: {
        version: 1,
        role: "primary",
        targetKind: "agent",
        flowId: null,
        attachmentId: fx.linkId,
        targetRevision: 1,
        inputRevision: 1,
        attachmentDigest: digest,
        resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
        predecessorRunId: null,
      } as { attachmentId: string | null; inputRevision: number },
      preparationIdentity,
      packageName: fx.packageName,
      contract,
      deliveryPolicySnapshot,
      mergeCommitSha: fx.headSha,
    });
    await client.query(
      `UPDATE runs SET status = 'Done', ended_at = now() WHERE id = $1`,
      [runId],
    );
    await client.query(
      `UPDATE task_launch_intents SET state = 'settled', state_version = 4, terminal_outcome = 'Done' WHERE id = $1`,
      [intentId],
    );
  });

  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId,
    projectId: fx.projectId,
    branch: `maister/${runId}`,
    worktreePath,
    parentRepoPath: fx.repoPath,
    baseCommit: fx.headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "done",
    removedAt: new Date(),
    removalKind: "retention_gc",
  });

  const resultValue = {
    schemaVersion: 1,
    outcome: "complete",
    summary: "Delivered",
    work: { summary: "Done", changedPaths: ["README.md"] },
    verification: { reportedChecks: [] },
    limitations: [],
  };

  await db.insert(schema.runResults).values({
    id: randomUUID(),
    runId,
    revision: 1,
    validity: "valid",
    schemaRef: contract.schemaRef,
    schemaSha256: AGENT_TASK_CONTRACT_SHA256,
    schemaVersion: 1,
    producerKind: "agent_session",
    producerRef: fx.agentId,
    value: resultValue,
    valueBytes: Buffer.byteLength(JSON.stringify(resultValue), "utf8"),
    engineVersion: "3.19.0",
  });
  await db.insert(schema.taskComments).values({
    id: commentId,
    taskId,
    projectId: fx.projectId,
    actorType: "user",
    actorId: fx.memberAId,
    body: opts.commentBody,
  });

  return { taskId, runId, commentId };
}

export async function seedPausedAssignedCheckpointRun(
  testDatabase: StartedPostgresTestDb,
  fx: AssignedRunRouteFixture,
  opts: Readonly<{
    taskNumber: number;
    status?: "NeedsInputIdle" | "Running";
    continuationOutcome?:
      | "skipped"
      | "pending"
      | "queued"
      | "continued"
      | "terminal";
    chosenDisposition?: "record_only" | "new_attempt";
    responded?: boolean;
  }>,
): Promise<{
  taskId: string;
  runId: string;
  hitlRequestId: string;
  assignmentId: string;
}> {
  const { db } = testDatabase;
  const taskId = randomUUID();
  const runId = randomUUID();
  const intentId = randomUUID();
  const hitlRequestId = randomUUID();
  const assignmentId = randomUUID();
  const digest = "c".repeat(64);
  const contract = buildAgentTaskContract();
  const deliveryPolicySnapshot = {
    strategy: "merge" as const,
    push: "never" as const,
    trigger: "manual" as const,
    targetBranch: "main",
    resolvesTask: true,
    deliveryObligation: "non_code_report" as const,
  };

  await insertAssignedTask(db, {
    id: taskId,
    projectId: fx.projectId,
    number: opts.taskNumber,
    title: `Assigned action task ${opts.taskNumber}`,
    prompt: "Implement change",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: fx.linkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });

  const inputSnapshot = {
    version: 2,
    projectId: fx.projectId,
    taskId,
    number: opts.taskNumber,
    title: `Assigned action task ${opts.taskNumber}`,
    prompt: "Implement change",
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const settingsSnapshot = {
    version: 2,
    kind: "agent",
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    packageInstallId: fx.pkgInstallId,
    agentId: fx.agentId,
    definitionSha256: digest,
    workspace: "none",
    baseBranch: "main",
    baseCommit: null,
    targetBranch: "main",
    promotionMode: "local_merge",
    capabilityResolutionDigest: digest,
    resolvedCapabilitySet: null,
    taskSettingsDigest: digest,
    resolutionToken: digest,
    sessions: [
      {
        sessionName: "default",
        runnerId: fx.runnerId,
        runnerSnapshot: {
          id: fx.runnerId,
          adapter: "claude",
          capabilityAgent: "claude",
          model: "claude-sonnet-4-6",
        },
        runnerConfigDigest: digest,
      },
    ],
    autoPromote: false,
    executionPolicy: { preset: "supervised" },
    deliveryPolicy: deliveryPolicySnapshot,
  };
  const preparationIdentity = {
    version: 2,
    kind: "agent",
    runId,
    taskAttemptNumber: 1,
    workspace: "none",
    branch: null,
    parentRepoPath: null,
    worktreePath: path.join(fx.root, `wt-aa-${runId.slice(0, 8)}`),
    runtimePath: path.join(fx.root, `rt-aa-${runId.slice(0, 8)}`),
    resourceId: digest,
    incarnationId: randomUUID(),
    baseCommit: null,
    inputDigest: digest,
    settingsDigest: digest,
  };

  await withTaskLaunchTransaction(testDatabase.pool, async (client) => {
    await seedBoundPrimaryAgentRun(client, {
      intentId,
      userId: fx.memberAId,
      requestKey: `rk-${runId}`,
      taskRevision: 1,
      digest,
      inputSnapshot,
      settingsSnapshot,
      witness: {
        version: 1,
        role: "primary",
        targetKind: "agent",
        flowId: null,
        attachmentId: fx.linkId,
        targetRevision: 1,
        inputRevision: 1,
        attachmentDigest: digest,
        resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
        predecessorRunId: null,
      } as { attachmentId: string | null; inputRevision: number },
      preparationIdentity,
      packageName: fx.packageName,
      contract,
      deliveryPolicySnapshot,
    });
    await client.query(`UPDATE runs SET status = $2 WHERE id = $1`, [
      runId,
      opts.status ?? "NeedsInputIdle",
    ]);
  });

  await db.insert(schema.executionAssignments).values({
    id: assignmentId,
    runId,
    executionHostId: fx.hostId,
    epoch: 1,
    state: "released",
    placementReason: "launch",
    releasedReason: "checkpointed",
    endedAt: new Date(),
  });

  await db.insert(schema.hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "assigned-question-1",
    taskId,
    kind: "agent_question",
    prompt: "Should I proceed?",
    schema: {
      kind: "structured_ask",
      version: 1,
      sections: [
        {
          id: "s1",
          questions: [
            { id: "q1", type: "text", label: "Choice", required: true },
          ],
        },
      ],
      agentPrompt: {
        version: 1,
        assignmentId,
        executionHostId: fx.hostId,
        incarnationId: randomUUID(),
        sessionId: "sess-aa",
        promptId: "prompt-aa",
      },
    },
    activationState: "active",
    reTriggerMode: "agent",
    assignedQuestionVersion: 1,
    assignedQuestionTurnOrdinal: 0,
    assignedQuestionRequestKey: `aq-${hitlRequestId}`,
    assignedQuestionPayloadDigest: "d".repeat(64),
    requestedDisposition: "human_choice",
    ...(opts.responded === false
      ? {
          chosenDisposition: null,
          continuationOutcome: null,
          acceptedId: null,
          answerAcceptedAt: null,
          respondedAt: null,
          response: null,
        }
      : {
          chosenDisposition: opts.chosenDisposition ?? "record_only",
          continuationOutcome: opts.continuationOutcome ?? "skipped",
          acceptedId: randomUUID(),
          answerAcceptedAt: new Date(),
          respondedAt: new Date(),
          response: { answers: { q1: "yes" } },
        }),
  });

  return { taskId, runId, hitlRequestId, assignmentId };
}
