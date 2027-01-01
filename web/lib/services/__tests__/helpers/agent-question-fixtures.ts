import type { FakeExecutionHost } from "@/test-support/fake-execution-host";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { and, desc, eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect } from "vitest";

import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { agentTaskCompletionPrompt } from "@/lib/agents/launch-contract";
import { recordOwnedAgentPermission } from "@/lib/agents/permission";
import { agentPreparationResourceId } from "@/lib/agents/preparation-resource";
import { admitAgentTurnPrompt } from "@/lib/agents/prompt-owner";
import { listAvailableProjectPackageSkills } from "@/lib/capabilities/selected-skills";
import * as schema from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { setAssignmentWorkspace } from "@/lib/execution-host/assignments";
import { claimDelivering } from "@/lib/execution-host/commands";
import { issueOwnedPrompt } from "@/lib/execution-host/ledger";
import { getPortfolio } from "@/lib/queries/portfolio";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { createOrActivateAgentQuestion } from "@/lib/services/agent-question";
import type { prepareAgentQuestionMedia } from "@/lib/services/agent-question-media";
import { respondToHitl } from "@/lib/services/hitl";
import { confirmAssignedQuestionSuccessorTransfer } from "@/lib/services/hitl/assigned-question-actions";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { canonicalSelectedSkillPins } from "@/lib/tasks/agent-attachment-digest";
import { taskAgentPreparationWorkspace } from "@/lib/tasks/launch-agent-execution";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import {
  acceptInteractiveHelperAgentTaskLaunch,
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { addWorktree } from "@/lib/worktree";
import { seedReviewSkillPins } from "@/test-support/agent-grants";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import { insertDirectPrimaryAgentRun } from "@/test-support/primary-task-launch";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";

export type Seed = {
  projectId: string;
  taskId: string;
  runId: string;
  agentId: string;
  acpSessionId: string;
};

export type AgentQuestionTestContext = {
  testDatabase: StartedPostgresTestDb;
  db: NodePgDatabase<typeof schema>;
  fake: FakeExecutionHost;
  setActiveSessionUserId: (userId: string) => void;
};

export const mediaForm = {
  kind: "structured_ask",
  version: 2,
  sections: [
    {
      title: "Review",
      questions: [
        { id: "correction", type: "file", label: "Correction", required: true },
      ],
    },
  ],
} as const;

export type AssignedSessionOptions = {
  strictTools?: boolean;
  workspace?: "none" | "repo_read" | "worktree";
  dirtyWorktree?: boolean;
  withResumeGrants?: boolean;
  helperQuestion?: string;
  reuse?: {
    launchFix: Awaited<ReturnType<typeof seedTaskLaunchFixture>>;
    agentId: string;
    linkId: string;
    hostId: string;
    hosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"];
    principal: Awaited<ReturnType<typeof interactiveTaskLaunchPrincipal>>;
    tmpRoot: string;
  };
};

export async function seed(
  ctx: AgentQuestionTestContext,
  options: { agentId?: string } = {},
): Promise<Seed> {
  const { db } = ctx;
  const projectId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const agentId = options.agentId ?? `test:${randomUUID().slice(0, 8)}`;
  const acpSessionId = randomUUID();

  await db.insert(schema.projects).values({
    id: projectId,
    slug: `human-ask-${projectId.slice(0, 8)}`,
    name: "Human ask",
    repoPath: `/tmp/${projectId}`,
    taskKey: "ASK",
  });
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Clarify target",
    prompt: "Deploy the service",
  });
  await db
    .insert(schema.agents)
    .values({
      id: agentId,
      packageName: "test",
      versionLabel: "v1",
      origin: "authored",
      name: "Test agent",
      description: "Test agent",
      workspace: "none",
      mode: "session",
      triggers: [],
      riskTier: "standard",
      sourcePath: "/tmp/test-agent.md",
    })
    .onConflictDoNothing({ target: schema.agents.id });
  await db.insert(schema.runs).values({
    id: runId,
    runKind: "agent",
    projectId,
    taskId,
    agentId,
    status: "Running",
    currentStepId: "agent",
    flowVersion: "agent",
    flowRevision: "manual",
    agentWorkspace: "none",
  });
  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    acpSessionId,
    runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
  });

  return { projectId, taskId, runId, agentId, acpSessionId };
}

export function input(seeded: Seed) {
  return {
    projectId: seeded.projectId,
    taskId: seeded.taskId,
    sourceRunId: seeded.runId,
    sourceAgentId: seeded.agentId,
    question: "Which deployment target should be used?",
    schema: {
      schemaVersion: 1,
      fields: [
        {
          name: "target",
          type: "enum" as const,
          required: true,
          options: ["staging", "production"],
        },
      ],
    },
    reTriggerMode: "agent" as const,
  };
}

export async function hostsFor(
  ctx: AgentQuestionTestContext,
  seeded: Pick<Seed, "runId">,
) {
  const { hosts } = await fakeExecutionHosts(ctx.db, {
    fake: ctx.fake,
    runId: seeded.runId,
  });

  return hosts;
}

export function liveSource(
  ctx: AgentQuestionTestContext,
  sessionId: string,
  seeded: Seed,
  acpSessionId: string = seeded.acpSessionId,
): void {
  ctx.fake.sessions.set(sessionId, {
    sessionId,
    runId: seeded.runId,
    stepId: "agent",
    acpSessionId,
    executionWorkspaceId: "ws-source",
    assignmentEpoch: 1,
    createdByCommandId: "seed",
    status: "live",
  });
}

export function deletedSessions(ctx: AgentQuestionTestContext): string[] {
  return ctx.fake
    .callsOf("deleteSession")
    .map((call) => call.args[0] as string);
}

export async function activateQuestion(
  ctx: AgentQuestionTestContext,
  seeded: Seed,
  question = input(seeded).question,
) {
  return await createOrActivateAgentQuestion(
    { ...input(seeded), question },
    { db: ctx.db, executionHosts: await hostsFor(ctx, seeded) },
  );
}

export async function createSiblingQuestion(
  ctx: AgentQuestionTestContext,
  seeded: Seed,
  question: string,
) {
  const runId = randomUUID();
  const acpSessionId = randomUUID();

  await ctx.db.insert(schema.runs).values({
    id: runId,
    runKind: "agent",
    projectId: seeded.projectId,
    taskId: seeded.taskId,
    agentId: seeded.agentId,
    status: "Running",
    currentStepId: "agent",
    flowVersion: "agent",
    flowRevision: "manual",
    agentWorkspace: "none",
  });
  await ctx.db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    acpSessionId,
    runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
  });

  return await activateQuestion(
    ctx,
    { ...seeded, runId, acpSessionId },
    question,
  );
}

export async function seedHumanUser(
  ctx: AgentQuestionTestContext,
  userId: string,
): Promise<void> {
  await ctx.db.insert(schema.users).values({
    id: userId,
    name: "Human responder",
    email: `${userId}@example.test`,
    accountStatus: "active",
  });
}

export async function maxEventId(
  ctx: AgentQuestionTestContext,
): Promise<number> {
  const [row] = await ctx.db
    .select({ id: schema.domainEvents.id })
    .from(schema.domainEvents)
    .orderBy(desc(schema.domainEvents.id))
    .limit(1);

  return row?.id ?? 0;
}

export async function materializeAssignedWorktree(
  ctx: AgentQuestionTestContext,
  runId: string,
) {
  const [workspace] = await ctx.db
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.runId, runId));

  if (
    !workspace?.worktreePath ||
    !workspace.branch ||
    !workspace.parentRepoPath ||
    !workspace.baseCommit
  ) {
    throw new Error("Expected an assigned worktree allocation");
  }
  await addWorktree({
    projectRepoPath: workspace.parentRepoPath,
    worktreePath: workspace.worktreePath,
    branch: workspace.branch,
    startPoint: workspace.baseCommit,
  });

  return { ...workspace, worktreePath: workspace.worktreePath };
}

export async function seedResumeGrants(
  ctx: AgentQuestionTestContext,
  projectId: string,
  linkId: string,
  tmpRoot: string,
  own: {
    pkgName: string;
    pkgDir: string;
    installId: string;
  },
) {
  const { db, testDatabase } = ctx;

  await seedReviewSkillPins(testDatabase, projectId, tmpRoot);
  const ownSkillDir = path.join(own.pkgDir, "skills", "implement");

  await mkdir(ownSkillDir, { recursive: true });
  await writeFile(path.join(ownSkillDir, "SKILL.md"), "# Implement\n");
  await db.insert(schema.capabilityImports).values({
    id: randomUUID(),
    projectId,
    packageInstallId: own.installId,
    capabilityRefId: own.pkgName,
    source: "flow-package",
    versionTag: "v1",
    resolvedRevision: "rev-1",
    manifestDigest: "digest",
    manifest: {},
    installedPath: own.pkgDir,
    setupStatus: "not_required",
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  const pins = canonicalSelectedSkillPins(
    await listAvailableProjectPackageSkills(testDatabase.db, projectId),
  );

  await db
    .update(schema.agentProjectLinks)
    .set({ selectedSkillPins: pins })
    .where(eq(schema.agentProjectLinks.id, linkId));
  for (const ref of ["design", "review"]) {
    await db.insert(schema.capabilityRecords).values({
      id: randomUUID(),
      projectId,
      capabilityRefId: ref,
      kind: "mcp",
      source: "project",
      label: ref,
      agents: ["claude"],
      enforceability: "enforced",
      material: { transport: "http", url: `https://example.test/${ref}` },
    });
  }
  await db
    .insert(schema.agentProjectMcpAdditions)
    .values({ linkId, refId: "design" });
}

export async function seedLiveAssignedSession(
  ctx: AgentQuestionTestContext,
  options: AssignedSessionOptions,
) {
  const { db, testDatabase, fake, setActiveSessionUserId } = ctx;
  const { rm } = await import("node:fs/promises");
  const workspace = options.workspace ?? "worktree";
  const ownsTmp = !options.reuse;
  const tmpRoot = options.reuse?.tmpRoot ?? (await mkdtempReal("dac04-"));
  const worktreesDir = path.join(tmpRoot, "worktrees");
  const runtimeDir = path.join(tmpRoot, "runtime");

  if (ownsTmp) {
    await mkdir(worktreesDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });
  }

  const prevWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  const prevRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;

  if (ownsTmp) {
    process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
    process.env.MAISTER_RUNTIME_ROOT = runtimeDir;
  }

  const cleanup = async () => {
    if (!ownsTmp) return;
    if (prevWorktreesRoot === undefined)
      delete process.env.MAISTER_WORKTREES_ROOT;
    else process.env.MAISTER_WORKTREES_ROOT = prevWorktreesRoot;
    if (prevRuntimeRoot === undefined) delete process.env.MAISTER_RUNTIME_ROOT;
    else process.env.MAISTER_RUNTIME_ROOT = prevRuntimeRoot;
    await rm(tmpRoot, { recursive: true, force: true });
  };

  try {
    let launchFix: Awaited<ReturnType<typeof seedTaskLaunchFixture>>;
    let agentId: string;
    let linkId: string;
    let hostId: string;
    let hosts: Awaited<ReturnType<typeof fakeExecutionHosts>>["hosts"];
    let principal: Awaited<ReturnType<typeof interactiveTaskLaunchPrincipal>>;

    if (options.reuse) {
      ({ launchFix, agentId, linkId, hostId, hosts, principal } =
        options.reuse);
    } else {
      launchFix = await seedTaskLaunchFixture(testDatabase, tmpRoot);
      const pkgName = `dac04-pkg-${randomUUID().slice(0, 6)}`;
      const pkgDir = path.join(tmpRoot, pkgName);
      const devDir = path.join(pkgDir, "maister-agents");
      const devPath = path.join(devDir, "dev.md");

      await mkdir(devDir, { recursive: true });
      await writeFile(
        devPath,
        `---\nname: Assigned Primary Dev\n${options.withResumeGrants ? "capability_profile: {mcps: [review]}\n" : ""}description: delivery\nkind: code_delivery\nworkspace: ${workspace}\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nImplement the task.\n`,
      );
      const installId = randomUUID();

      agentId = `${pkgName}:dev`;
      linkId = randomUUID();
      await testDatabase.pool.query(
        "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local',$2,'v1','rev-1','{}','digest',$3,'Installed','trusted')",
        [installId, pkgName, pkgDir],
      );
      await testDatabase.pool.query(
        "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
        [randomUUID(), launchFix.projectId, installId, pkgName],
      );
      await testDatabase.pool.query(
        "INSERT INTO agents(id,package_name,version_label,origin,name,description,kind,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,$2,'v1','authored','Assigned Primary Dev','delivery','code_delivery',$4,'session','[\"manual\"]','read_only',$3,true)",
        [agentId, pkgName, devPath, workspace],
      );
      await db.insert(schema.agentProjectLinks).values({
        id: linkId,
        projectId: launchFix.projectId,
        agentId,
        enabled: true,
        taskParticipation: "manual",
        ...(options.strictTools && {
          toolAuthorityOverride: {
            allowedTools: ["Read"],
            strictEnforcement: true,
          },
        }),
      });

      if (options.withResumeGrants)
        await seedResumeGrants(ctx, launchFix.projectId, linkId, tmpRoot, {
          pkgName,
          pkgDir,
          installId,
        });
      ({ hostId, hosts } = await fakeExecutionHosts(db, { fake }));
      const [hostRow] = await db
        .select()
        .from(schema.executionHosts)
        .where(eq(schema.executionHosts.id, hostId));

      await db
        .update(schema.executionHosts)
        .set({
          capabilities: {
            ...hostRow.capabilities,
            structuredAskMediaVersion: 2,
            structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
            capabilityEvidence: {
              evidenceVersion: 1,
              sourceMode: "direct",
              bootId: hostRow.lastBootId ?? "fake-boot",
              observedAt: new Date().toISOString(),
            },
          } as never,
        })
        .where(eq(schema.executionHosts.id, hostId));
      setActiveSessionUserId(launchFix.userId);
      principal = await interactiveTaskLaunchPrincipal();
    }

    const taskId = randomUUID();

    await insertAssignedTask(db, {
      id: taskId,
      projectId: launchFix.projectId,
      number: 40 + Math.floor(Math.random() * 10000),
      title: "Assigned primary task with human question",
      prompt: "Implement the requested task safely",
      status: "Backlog",
      assignedAgentLinkId: linkId,
      targetRevision: 1,
      targetSource: "explicit",
    });

    setActiveSessionUserId(launchFix.userId);
    let helper: Awaited<ReturnType<typeof activateQuestion>> | undefined;

    if (options.helperQuestion) {
      const target = { agentId, workspace: "worktree" as const };
      const receipt = await acceptInteractiveHelperAgentTaskLaunch(
        db,
        principal,
        {
          taskId,
          expectedTaskRevision: 0,
          ...target,
          expectedSettingsToken: await taskLaunchSettingsToken(
            db,
            taskId,
            target,
          ),
        },
        randomUUID(),
      );
      const bound = await prepareTaskLaunchIntent(db, receipt.intentId);

      if (!bound.runId) throw new Error("Missing helper Run");
      const runId = bound.runId;
      const acpSessionId = randomUUID();

      await db.transaction(async (tx) => {
        await declareStageDPlacementWriter(tx);
        await tx
          .update(schema.runs)
          .set({ status: "Running", currentStepId: "agent" })
          .where(eq(schema.runs.id, runId));
        await tx
          .update(schema.runSessions)
          .set({ acpSessionId })
          .where(eq(schema.runSessions.runId, runId));
      });
      helper = await activateQuestion(
        ctx,
        {
          projectId: launchFix.projectId,
          taskId,
          agentId,
          runId,
          acpSessionId,
        },
        options.helperQuestion,
      );
    }
    const [task] = await db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, taskId));
    const settingsToken = await taskLaunchSettingsToken(db, taskId);
    const accepted = await acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId,
        expectedTaskRevision: task.revision,
        expectedTargetRevision: 1,
        expectedSettingsToken: settingsToken,
      },
      randomUUID(),
    );
    const prepared = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(prepared.state).toBe("run_bound");
    const runId = prepared.runId!;

    const [boundIntent] = await db
      .select()
      .from(schema.taskLaunchIntents)
      .where(eq(schema.taskLaunchIntents.id, accepted.intentId));
    const [boundRunRow] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));
    const [boundAssignment] = await db
      .select()
      .from(schema.executionAssignments)
      .where(
        eq(schema.executionAssignments.id, boundRunRow.executionAssignmentId!),
      );

    const prepResourceId = await agentPreparationResourceId(
      await taskAgentPreparationWorkspace(db, boundRunRow),
    );

    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      const prepId = randomUUID();
      const prepIncarnation = randomUUID();
      const committedAt = new Date();

      await tx
        .update(schema.runs)
        .set({
          status: "Running",
          currentStepId: "agent",
          operationalIntegrityBaseline: {
            version: 1,
            generation: 1,
            source: [],
            platform: [],
          } as never,
        })
        .where(eq(schema.runs.id, runId));
      await tx.insert(schema.agentPreparationOperations).values({
        id: prepId,
        runId,
        assignmentId: boundAssignment.id,
        assignmentEpoch: boundAssignment.epoch,
        resourceId: prepResourceId,
        incarnation: prepIncarnation,
        phase: "materialized",
        leaseExpiresAt: new Date(Date.now() + 60_000),
        generation: 1,
      });
      await tx
        .update(schema.taskLaunchIntents)
        .set({
          dispatchCommittedAt: committedAt,
          dispatchReceipt: {
            version: 1,
            runId,
            assignmentId: boundAssignment.id,
            assignmentEpoch: boundAssignment.epoch,
            inputDigest: boundIntent.inputDigest,
            settingsDigest: boundIntent.settingsDigest,
            committedAt: committedAt.toISOString(),
            preparation: {
              id: prepId,
              resourceId: prepResourceId,
              incarnation: prepIncarnation,
              generation: 1,
              baselineDigest: "b".repeat(64),
              materializationDigest: "c".repeat(64),
            },
          },
          stateVersion: boundIntent.stateVersion + 1,
          updatedAt: committedAt,
        })
        .where(eq(schema.taskLaunchIntents.id, boundIntent.id));
    });

    const acpSessionId = randomUUID();
    const [existingRunSession] = await db
      .select({ id: schema.runSessions.id })
      .from(schema.runSessions)
      .where(eq(schema.runSessions.runId, runId));
    const runSessionId = existingRunSession?.id ?? randomUUID();
    const sessionId = `sup-primary-${runId.slice(0, 8)}`;

    if (existingRunSession) {
      await db
        .update(schema.runSessions)
        .set({
          executionAssignmentId: boundAssignment.id,
          hostSessionId: sessionId,
          acpSessionId,
          runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
        })
        .where(eq(schema.runSessions.id, runSessionId));
    } else {
      await db.insert(schema.runSessions).values({
        id: runSessionId,
        runId,
        sessionName: "default",
        executionAssignmentId: boundAssignment.id,
        hostSessionId: sessionId,
        acpSessionId,
        runnerSnapshot: testRunnerSnapshot("claude-code", "claude"),
      });
    }

    const existingWorkspace =
      workspace === "worktree"
        ? await materializeAssignedWorktree(ctx, runId)
        : null;

    if (options.dirtyWorktree) {
      if (!existingWorkspace)
        throw new Error("A dirty checkout requires an assigned worktree");
      await writeFile(
        path.join(existingWorkspace.worktreePath, "uncommitted.txt"),
        "dirty-work",
      );
    }

    const incarnationId = randomUUID();
    const commandId = randomUUID();
    const turnId = boundAssignment.id;
    const [assignedRun] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    await db.insert(schema.runSessionIncarnations).values({
      id: incarnationId,
      runId,
      runSessionId,
      executionAssignmentId: boundAssignment.id,
      executionHostId: hostId,
      assignmentEpoch: boundAssignment.epoch,
      hostSessionId: sessionId,
      hostBootId: fake.identity.bootId,
      acpSessionId,
      state: "active",
      origin: "native",
    });

    await db.insert(schema.executionCommands).values({
      id: commandId,
      runId,
      executionHostId: hostId,
      executionAssignmentId: boundAssignment.id,
      assignmentEpoch: boundAssignment.epoch,
      kind: "session.prompt",
      targetSessionId: sessionId,
      state: "accepted",
      maxAttempts: 1,
      logicalOperationKey: `prompt-op-${commandId}`,
      requestSchema: "maister.command.request.v1",
      requestSha256: "a".repeat(64),
      ownerKind: "agent_turn",
      ownerRef: {
        version: 1 as const,
        turnId,
        runId,
        variant: "initial" as const,
        promptOrdinal: 0,
        assignmentId: boundAssignment.id,
        assignmentEpoch: boundAssignment.epoch,
        incarnationId,
        runSessionId,
      },
    });

    await db.insert(schema.agentTurns).values({
      id: turnId,
      runId,
      ordinal: 0,
      variant: "initial",
      logicalKey: "turn-0",
      prompt: agentTaskCompletionPrompt(assignedRun, task.prompt!),
      state: "dispatched",
      executionAssignmentId: boundAssignment.id,
      assignmentEpoch: boundAssignment.epoch,
      runSessionId,
      incarnationId,
      commandId,
    });

    fake.sessions.set(sessionId, {
      sessionId,
      runId,
      stepId: "agent",
      acpSessionId,
      executionWorkspaceId: "ws-source",
      assignmentEpoch: boundAssignment.epoch,
      createdByCommandId: "seed",
      status: "live",
    });

    const seeded: Seed = {
      projectId: launchFix.projectId,
      taskId,
      runId,
      agentId,
      acpSessionId,
    };

    return {
      launchFix,
      seeded,
      helper,
      linkId,
      agentId,
      tmpRoot,
      intentId: accepted.intentId,
      assignmentId: boundAssignment.id,
      hostId,
      hosts,
      commandId,
      incarnationId,
      sessionId,
      boundAssignment,
      principal,
      workspace: existingWorkspace,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export type LiveAssignedSession = Awaited<
  ReturnType<typeof seedLiveAssignedSession>
>;

export async function settlePausedPrompt(
  testCtx: AgentQuestionTestContext,
  sessionCtx: LiveAssignedSession,
  cause?: "outbox_pressure",
) {
  const { db, fake } = testCtx;
  const {
    seeded: { runId },
    commandId,
    hostId,
    boundAssignment,
    sessionId,
    incarnationId,
  } = sessionCtx;
  const [checkpointExit] = await db
    .select()
    .from(schema.executionEvents)
    .where(
      and(
        eq(schema.executionEvents.runId, runId),
        eq(schema.executionEvents.eventType, "session.exited"),
      ),
    )
    .orderBy(desc(schema.executionEvents.id))
    .limit(1);
  const terminalEventId = randomUUID();
  const eventStreamId = checkpointExit?.eventStreamId ?? `stream-${hostId}`;
  if (!checkpointExit?.eventStreamId)
    await db.insert(schema.executionEventStreams).values({
      id: eventStreamId, executionHostId: hostId, streamId: eventStreamId,
    });
  const streamEvents = await db
    .select({ hostSequence: schema.executionEvents.hostSequence })
    .from(schema.executionEvents)
    .where(eq(schema.executionEvents.eventStreamId, eventStreamId));
  const maxSeq = streamEvents.reduce(
    (acc, row) =>
      row.hostSequence !== null && BigInt(row.hostSequence) > acc
        ? BigInt(row.hostSequence)
        : acc,
    1n,
  );
  const nextHostSeq = maxSeq + 1000n;
  const terminalPayload = {
    commandId,
    kind: "session.prompt",
    phase: "rejected",
    status: "failed",
    error: {
      code: "ACP_PROTOCOL",
      message: "session checkpointed",
      details: { reason: "session_checkpointed", cause },
    },
  };
  const terminalJson = JSON.stringify(terminalPayload);
  const terminalSha = createHash("sha256").update(terminalJson).digest("hex");

  await db.insert(schema.executionEvents).values({
    id: terminalEventId,
    source: "host",
    sourceKey: `host:${terminalEventId}`,
    runId,
    executionHostId: hostId,
    executionAssignmentId: boundAssignment.id,
    assignmentEpoch: boundAssignment.epoch,
    runSessionIncarnationId: incarnationId,
    hostBootId: fake.identity.bootId,
    hostSessionId: sessionId,
    eventStreamId,
    hostSequence: nextHostSeq,
    envelopeVersion: 1,
    eventType: "session.command",
    payloadSchema: "maister.session.command.v1",
    payload: terminalPayload,
    payloadSha256: terminalSha,
    payloadBytes: Buffer.byteLength(terminalJson),
    occurredAt: new Date(),
    ingestDisposition: "accepted",
  });
  await db
    .update(schema.executionCommands)
    .set({
      state: "failed",
      terminalEventId,
      terminalEvidenceSha256: terminalSha,
      retiredAt: new Date(),
      completedAt: new Date(),
      lastError: terminalPayload.error,
    })
    .where(eq(schema.executionCommands.id, commandId));

  return { eventStreamId, nextHostSeq };
}

export async function seedParkedAssignedPrimaryQuestion(
  testCtx: AgentQuestionTestContext,
  options: AssignedSessionOptions & {
    requestedDisposition: "resume" | "new_attempt" | "record_only" | "human_choice";
    continuationInstruction?: string;
    structuredAsk?: typeof mediaForm;
  },
) {
  const sessionCtx = await seedLiveAssignedSession(testCtx, options);
  const { seeded, hosts } = sessionCtx;
  const { runId } = seeded;

  try {
    const question = await createOrActivateAgentQuestion(
      {
        ...input(seeded),
        requestKey: `req-${runId.slice(0, 8)}`,
        continuationVersion: 1,
        continuationDisposition: options.requestedDisposition,
        ...(options.continuationInstruction
          ? { continuationInstruction: options.continuationInstruction }
          : {}),
        ...(options.structuredAsk
          ? { schema: options.structuredAsk as never }
          : {}),
      },
      { db: testCtx.db, executionHosts: hosts },
    );

    await settlePausedPrompt(testCtx, sessionCtx);

    return { ...sessionCtx, question };
  } catch (error) {
    await sessionCtx.cleanup();
    throw error;
  }
}

export async function issueResumePrompt(
  testCtx: AgentQuestionTestContext,
  sessionCtx: LiveAssignedSession,
  turn: schema.AgentTurn,
  media?: Awaited<ReturnType<typeof prepareAgentQuestionMedia>>,
) {
  const { db, fake } = testCtx;
  const { runId, acpSessionId } = sessionCtx.seeded;
  const client = await sessionCtx.hosts.forRun(runId);
  const session = `resume-${turn.id}`;
  const incarnationId = randomUUID();

  if (!turn.runSessionId) throw new Error("Missing claimed session");
  const ref = {
    version: 1 as const,
    runId,
    variant: "resume" as const,
    turnId: turn.id,
    promptOrdinal: turn.ordinal,
    assignmentId: client.assignment.id,
    assignmentEpoch: client.assignment.epoch,
    runSessionId: turn.runSessionId,
    incarnationId,
  };

  await db
    .update(schema.runSessionIncarnations)
    .set({ state: "exited", endedAt: new Date() })
    .where(eq(schema.runSessionIncarnations.id, sessionCtx.incarnationId));
  await db
    .update(schema.runSessions)
    .set({ hostSessionId: session, executionAssignmentId: ref.assignmentId })
    .where(eq(schema.runSessions.id, ref.runSessionId));
  await db.insert(schema.runSessionIncarnations).values({
    id: incarnationId,
    runId,
    runSessionId: ref.runSessionId,
    executionAssignmentId: ref.assignmentId,
    assignmentEpoch: ref.assignmentEpoch,
    executionHostId: client.host.id,
    hostSessionId: session,
    hostBootId: fake.identity.bootId,
    acpSessionId,
    state: "active",
    origin: "native",
  });
  const { row } = await issueOwnedPrompt(db, {
    assignment: client.assignment,
    host: client.host,
    targetSessionId: session,
    payload: {
      stepId: "agent",
      prompt: turn.prompt,
      ...(media && {
        contentBlocks: [
          { type: "text" as const, text: turn.prompt },
          ...media.map(({ objectId, name, mimeType }) => ({
            type: "runtime_object" as const,
            objectId,
            name,
            mimeType,
          })),
        ],
      }),
    },
    maxAttempts: 2,
    admitOwner: (tx) => admitAgentTurnPrompt(tx, client, session, turn.id),
  });

  expect((await claimDelivering(db, row.id, 0)).changed).toBe(true);

  return { ref, commandId: row.id };
}

export async function assignedAnswerReader(
  testCtx: AgentQuestionTestContext,
  ownerUserId: string,
  runId: string,
  hitlRequestId: string,
) {
  const reader = await issueUserAccessToken(
    {
      ownerUserId,
      name: "Inspect assigned answer",
      scopes: ["hitl:read"],
    },
    testCtx.db,
  );
  const { GET: readAnswer } = await import(
    "@/app/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/answer/route"
  );

  return async (): Promise<unknown> => {
    const answer = await readAnswer(
      new NextRequest("http://localhost/answer", {
        headers: { authorization: "Bearer " + reader.secret },
      }),
      { params: Promise.resolve({ runId, hitlRequestId }) },
    );

    expect(answer.status).toBe(200);

    return answer.json();
  };
}

export async function portfolioProject(userId: string, projectId: string) {
  const { projects } = await getPortfolio(userId, "admin");

  return projects.find((project) => project.id === projectId);
}

export async function hostQuestionWorkspace(
  testCtx: AgentQuestionTestContext,
  sessionCtx: LiveAssignedSession,
) {
  const { runId } = sessionCtx.seeded;
  const handle = "ws_" + randomUUID().replaceAll("-", "");
  const head = sessionCtx.workspace!.baseCommit!;
  const headRef = `refs/heads/${sessionCtx.workspace!.branch}`;

  await setAssignmentWorkspace(testCtx.db, sessionCtx.assignmentId, handle);
  await testCtx.db
    .update(schema.workspaces)
    .set({
      ownershipKind: "host_owned",
      worktreePath: null,
      parentRepoPath: null,
      executionHostId: sessionCtx.hostId,
      preparationAssignmentId: sessionCtx.assignmentId,
      executionWorkspaceId: handle,
      workspaceGeneration: 1,
      workspaceInputDigest: "a".repeat(64),
    })
    .where(eq(schema.workspaces.runId, runId));

  return {
    runId,
    handle,
    generation: 1,
    baseCommit: head,
    files: [],
    restart: {
      head,
      checkpointHead: head,
      headRef,
      tree: "b".repeat(40),
      indexDigest: "c".repeat(64),
    },
  };
}

export async function addIgnoredSubmodule(
  root: string,
  checkout: string,
): Promise<string> {
  const repo = await initRepo(path.join(root, "child"));

  await writeFile(path.join(repo, "README.md"), "base");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-qm", "base");
  await git(
    checkout,
    "-c",
    "protocol.file.allow=always",
    "submodule",
    "add",
    repo,
    "child",
  );
  await git(checkout, "commit", "-qm", "add child");
  await git(checkout, "config", "submodule.child.ignore", "dirty");

  return path.join(checkout, "child", "README.md");
}

export async function answeredNewAttempt(testCtx: AgentQuestionTestContext) {
  const sessionCtx = await seedParkedAssignedPrimaryQuestion(testCtx, {
    requestedDisposition: "new_attempt",
  });
  const { projectId, runId } = sessionCtx.seeded;
  const { hitlRequestId } = sessionCtx.question;

  try {
    await respondToHitl(
      {
        runId,
        hitlRequestId,
        body: {
          response: { target: "production" },
          chosenDisposition: "new_attempt",
        },
      },
      {
        kind: "user",
        userId: sessionCtx.launchFix.userId,
        label: "Admin",
        preauthorizedProjectId: projectId,
      },
      { db: testCtx.db, executionHosts: sessionCtx.hosts },
    );
    const confirmation = {
      projectId,
      runId,
      hitlRequestId,
      principal: sessionCtx.principal,
      requestKey: randomUUID(),
    };

    return {
      ...sessionCtx,
      confirm: () =>
        confirmAssignedQuestionSuccessorTransfer(testCtx.db, confirmation),
    };
  } catch (error) {
    await sessionCtx.cleanup();
    throw error;
  }
}

export async function requestPrimaryPermission(
  testCtx: AgentQuestionTestContext,
  sessionCtx: LiveAssignedSession,
) {
  const { runId } = sessionCtx.seeded;
  const owner = await sessionCtx.hosts.forRun(runId);

  await testCtx.db
    .update(schema.runSessions)
    .set({ executionAssignmentId: sessionCtx.assignmentId })
    .where(eq(schema.runSessions.runId, runId));
  expect(
    await recordOwnedAgentPermission(testCtx.db, owner, {
      type: "session.permission_request",
      requestId: randomUUID(),
      sessionId: sessionCtx.sessionId,
      monotonicId: 1,
      toolCall: { name: "Bash" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    }),
  ).toBe(true);

  return owner;
}

export async function reachBudgetLimit(
  testCtx: AgentQuestionTestContext,
  runId: string,
): Promise<void> {
  const [metered] = await testCtx.db
    .update(schema.runs)
    .set({
      nextExecutionEventSequence: sql`${schema.runs.nextExecutionEventSequence} + 1`,
      executionPolicy: {
        preset: "supervised",
        overrides: {
          budget: { run: { maxTokens: 500 } },
          onBudgetBreach: "terminate_restorable",
        },
      },
    })
    .where(eq(schema.runs.id, runId))
    .returning();

  await testCtx.db.insert(schema.executionEvents).values({
    id: randomUUID(),
    source: "manager",
    sourceKey: `budget:${runId}`,
    runId,
    eventType: "usage.recorded",
    payloadSchema: "maister.usage.recorded.v1",
    payload: {
      sessionName: "default",
      model: "claude-sonnet-4-6",
      inputTokens: 500,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      resumed: false,
    },
    occurredAt: new Date(),
    receivedAt: new Date(),
    runSequence: metered.nextExecutionEventSequence - 1n,
    ingestDisposition: "accepted",
  });
}

export async function seedUnmeteredPage(
  testCtx: AgentQuestionTestContext,
  sessionCtx: LiveAssignedSession,
  size = 50,
) {
  const { db, testDatabase } = testCtx;
  const { projectId, runnerId, userId } = sessionCtx.launchFix;
  const [project] = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  const blocked = Array.from({ length: size }, (_, index) => ({
    runId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    taskId: randomUUID(),
    number: 20000 + index,
    assignmentId: randomUUID(),
    sessionId: randomUUID(),
    hostSessionId: randomUUID(),
  }));

  for (const { runId, taskId, number } of blocked) {
    await insertAssignedTask(db, {
      id: taskId,
      projectId,
      number,
      title: "Blocked checkout",
      prompt: "Review",
      status: "InFlight",
      assignedAgentLinkId: sessionCtx.linkId,
      targetRevision: 1,
      targetSource: "explicit",
      revision: 1,
    });
    await insertDirectPrimaryAgentRun(testDatabase.pool, {
      status: "Running",
      projectId,
      slug: project.slug,
      taskId,
      taskNumber: number,
      runId,
      targetRevision: 1,
      linkId: sessionCtx.linkId,
      agentId: sessionCtx.agentId,
      runnerId,
      userId,
      workspace: "worktree",
      contract: buildAgentTaskContract(),
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
      deliveryPolicySnapshot: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        deliveryObligation: "code_delivery",
      },
    });
  }

  return blocked;
}
