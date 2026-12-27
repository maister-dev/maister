import type { Db } from "@/lib/execution-host/db";
import type { CreateSessionPayload } from "@/lib/execution-host/contracts";
import type { TaskLaunchSettingsV2Snapshot } from "@/lib/tasks/launch-types";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { admitAgentGenerationTurn } from "@/lib/agents/generation-turn";
import { reserveCompanyAgentRun } from "@/lib/agents/company-agent-launch";
import { reserveAddressedCompanyWorkspace } from "@/lib/agents/company-remote-workspace";
import { agentFacadeMcpServerForRun } from "@/lib/agents/launch";
import { retryDigest } from "@/lib/agents/retry-guards";
import {
  issueAgentRunToken,
  issueCompanyAgentRunToken,
  issueFlowQuestionNodeToken,
  retainCompanyAgentSessionCredential,
} from "@/lib/agents/tokens";
import { flowYamlV1Schema } from "@/lib/config.schema";
import { closeDb } from "@/lib/db/client";
import {
  agentProjectLinks,
  agents,
  companies,
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  executionRuntimeObjects,
  flowRevisions,
  flows,
  hitlRequests,
  mediaPublications,
  nodeAttempts,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  packageInstalls,
  platformAcpRunners,
  platformRuntimeSettings,
  projectPackageAttachments,
  projectTokens,
  projects,
  runs,
  runSessions,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
  workspaces,
  workspaceInputCaptures,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { isMaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { readQualifiedIsolationCapability } from "@/lib/execution-host/capability-evidence";
import { storeCreateIntent } from "@/lib/execution-host/create-intent";
import { redactPayload } from "@/lib/execution-host/redact";
import {
  assertCurrentSessionIsolation,
  buildOfflineSessionIntent,
  persistSessionIsolation,
  readOfflineAdmission,
} from "@/lib/execution-host/session-isolation";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";
import { readWorkspaceAdmission } from "@/lib/execution-host/workspace-isolation";
import { offlineAgentIsolationDecision } from "@/lib/execution-isolation/agent-authority";
import {
  effectiveOfflineFlowSessionName,
  offlineWorkspaceDecision,
  rereadTaskFlowIsolationAuthority,
  resolveFlowNodePlatformMcp,
  resolveOfflineFlowAuthority,
} from "@/lib/execution-isolation/flow-authority";
import { resolveTaskLaunchCapabilities } from "@/lib/tasks/launch-capabilities";
import {
  matchesCompanyFacade,
  matchesFlowNodeAskFacade,
  ownsCompanyFacadeToken,
  ownsFlowNodeFacadeToken,
} from "@/lib/execution-isolation/project-facade";
import { manifestDigest } from "@/lib/flows/digest";
import { pinStructuredAskAuthorMedia } from "@/lib/services/structured-ask-media";
import {
  primeResolverForTests,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";
import { attachFakeCanonicalEventSink, createFakeExecutionHost } from "@/test-support/fake-execution-host";
import { makeIsolationApplied, makeV2CreateReceipt } from "@/test-support/isolation-create-receipt";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { admitNodePrompt } from "@/lib/flows/graph/node-prompt-owner";
import { markResumed } from "@/lib/runs/state-transitions";
import { parseScopedHumanAsk } from "@/lib/services/agent-question-contract";
import { activateFlowNodeQuestionOnHostEvents, requestFlowNodeQuestion } from "@/lib/services/flow-node-question";
import { answerFlowNodeQuestion, currentFlowNodeAnswer } from "@/lib/services/flow-node-answer";
import {
  captureTaskLaunchFlowAssetsFromRevision,
  prepareTaskLaunchFlowAssets,
} from "@/lib/tasks/launch-flow-assets";
import { taskIsolationWitness } from "@/lib/tasks/launch-isolation-capture";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { seedProjectFacadeAgentProject } from "@/test-support/offline-agent-admission";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { ownedTempDirectory } from "@/test-support/worktree-test-root";
import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
} from "@/test-support/pg-container";
import { seedCompanySpecialistPackage } from "@/test-support/remote-company";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

import { parseIsolationIntent } from "../../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../../runtime/isolation-access-policy";

let template: PostgresTestDbTemplate;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "isolation_mcp_postgres",
  });
}, 180_000);

afterAll(() => template?.stop());

async function startMcpCase(prefix: string) {
  const { database, resources } = await startIsolationDatabaseCase(template);
  const root = await ownedTempDirectory(resources, prefix);
  const db: Db = database.db;

  resources.defer(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("DB_URL", database.databaseUrl);
  resources.defer(closeDb);

  return { database, db, root };
}

async function seedProtectedAskFlow() {
  const { database, db, root } = await startMcpCase("ms-iso08-flow.");

  try {
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
    const fixture = await seedProjectFacadeAgentProject(database, root);
    const storeId = randomUUID();
    const bootId = randomUUID();
    const hostKey = "eh_" + "a".repeat(32);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    const seededHost = await seedLocalHost(database.db, { hostKey, bootId });
    const [taskRow] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId));
    const [projectFlow] = await db
      .select()
      .from(flows)
      .where(eq(flows.projectId, fixture.projectId))
      .limit(1);

    if (!projectFlow?.enabledRevisionId)
      throw new Error("Expected seeded project flow");

    const manifest = flowYamlV1Schema.parse({
      schemaVersion: 1,
      name: "Ask v2 isolated flow",
      compat: { engine_min: "3.18.0" },
      ambient_memory_enabled: false,
      sessions: { default: { runner: { capability_agent: "codex" } } },
      nodes: [
        {
          id: "ask_human",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Request human clarification via scoped Ask v2." },
          settings: {
            workspaceAccess: "write",
            agent: fixture.agentId,
            mcps: [],
          },
          output: {
            produces: [{ id: "edit", kind: "generic_file", path: "edit.txt" }],
            repair: { enabled: true, max_turns: 2 },
          },
        },
      ],
    });

    await writeFile(
      join(projectFlow.installedPath, "flow.yaml"),
      JSON.stringify(manifest),
    );
    const [revision] = await db
      .update(flowRevisions)
      .set({ manifest, manifestDigest: manifestDigest(manifest) })
      .where(eq(flowRevisions.id, projectFlow.enabledRevisionId))
      .returning();

    await db.update(platformRuntimeSettings).set({
      isolationAdmissionState: "active",
      isolationRevision: 1n,
      isolationPolicy: { mcpIds: ["maister"] },
    });
    await db
      .update(projects)
      .set({
        isolationRevision: 1n,
        isolationPolicy: { required: true, network: "none" },
      })
      .where(eq(projects.id, fixture.projectId));
    const [runnerRow] = await db
      .update(platformAcpRunners)
      .set({
        provider: { kind: "openai" },
        env: {},
        permissionPolicy: "default",
        readinessStatus: "Ready",
      })
      .where(eq(platformAcpRunners.id, fixture.runnerId))
      .returning();
    const runner = snapshotRunner(runnerCatalogEntry(runnerRow));

    await db
      .update(platformRuntimeSettings)
      .set({ defaultRunnerId: runner.id })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const observedAt = new Date().toISOString();
    const [updatedHost] = await db
      .update(executionHosts)
      .set({
        capabilities: {
          workspaceProtocol: [1],
          structuredAskMediaVersion: 2,
          structuredAskFileRunners: [`codex:${runner.model}`],
          dataPlane: {
            version: "execution-host-data-plane.v1",
            eventStream: true,
            asyncPrompt: true,
            runtimeObjects: true,
            limits: { maxEventBytes: 1048576, maxObjectBytes: 26214400, maxReplayBatch: 500 },
          },
          directProjectRunners: {
            checkedAt: observedAt,
            revisions: { [runner.id]: projectRunnerRevision(runnerRow) },
          },
          capabilityEvidence: {
            evidenceVersion: 1,
            sourceMode: "direct",
            storeId,
            bootId,
            observedAt,
          },
          isolation: {
            version: 1,
            hostKey,
            storeId,
            bootId,
            build: "fixture",
            os: "darwin",
            osVersion: "26.6.2",
            arch: "arm64",
            driver: "darwin_seatbelt",
            driverVersion: "1",
            profiles: [
              {
                workloadClass: "acp_session",
                workspace: "worktree",
                network: "none",
                hardLimits: [],
                projectRunMcp: true,
              },
            ],
          },
        },
      })
      .where(eq(executionHosts.id, seededHost.id))
      .returning();
    const qualifiedIsolation = readQualifiedIsolationCapability(
      updatedHost,
      null,
    );

    if (!qualifiedIsolation)
      throw new Error("Expected qualified isolation capability");

    const flowAssets = await captureTaskLaunchFlowAssetsFromRevision(revision);
    const executionPolicy = { preset: "supervised" } as const;
    const resolvedCapabilitySet = {
      flowRevisionId: revision.id,
      flowOrigin: "authored",
      capabilities: [],
      mcps: [],
    } as const satisfies NonNullable<
      TaskLaunchSettingsV2Snapshot["resolvedCapabilitySet"]
    >;

    // Plain Flow node without explicit platform_mcp grant cannot acquire maister MCP or agent setting.
    expect(
      resolveOfflineFlowAuthority({
        projectId: fixture.projectId,
        flowId: projectFlow.id,
        revision,
        manifest,
        flowAssets,
        runner,
        sessionName: "default",
        resolvedCapabilitySet,
        executionPolicy,
      }),
    ).toBeNull();

    // Explicit platform_mcp + Ask v2 grant admits scoped flow-node authority.
    const authority = resolveOfflineFlowAuthority({
      projectId: fixture.projectId,
      flowId: projectFlow.id,
      revision,
      manifest,
      flowAssets,
      runner,
      sessionName: "default",
      resolvedCapabilitySet,
      executionPolicy,
      platformMcp: { enabled: true, askVersion: "2", agentId: fixture.agentId },
    });

    if (!authority)
      throw new Error("Expected admitted flow-node Ask v2 authority");
    expect(authority.authority.grants.mcpIds).toEqual(["maister"]);

    const settings = await readRunnerIsolationSettings(
      { projectId: fixture.projectId, runnerIds: [runner.id] },
      db,
    );
    const slot = offlineAgentIsolationDecision(settings, {
      slotKey: "default",
      runner,
      workspace: "worktree",
      authorization: authority,
      executionPolicy,
    });

    if (!slot?.required) throw new Error("Expected isolated flow slot");

    const runId = randomUUID();
    const requestId = randomUUID();
    const assignmentId = asAssignmentId(randomUUID());
    const attemptId = randomUUID();
    const commandId = asCommandId(randomUUID());
    const workspaceHandle = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );
    const issuedAt = new Date();
    const capabilityDigest = qualifiedIsolation.digest;
    const webOrigin = "https://maister.invalid";

    vi.stubEnv("MAISTER_API_BASE_URL", webOrigin);
    const incarnationId = randomUUID();
    const { provider: _provider, env: _env, ...runnerSnapshot } = runner;

    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      const launchOwner = {
        id: requestId,
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        principalKind: "session_user" as const,
        principalId: fixture.userId,
        operation: "launch" as const,
        requestKey: requestId,
        reservationLane: "ordinary" as const,
        payloadDigest: "c".repeat(64),
      };

      await tx.insert(taskLaunchRequests).values({
        ...launchOwner,
        state: "pending_source",
        stateVersion: 1n,
        policyVersion: 2,
        policyKind: "pinned",
        policyHostId: seededHost.id,
        requestedAt: issuedAt,
        sourceDeadline: new Date(issuedAt.getTime() + 60_000),
        isolationCaptureVersion: 1,
        requestWitness: {
          metadataToken: "m".repeat(64),
          sourceRevision: "1",
          isolation: taskIsolationWitness({ slots: [slot], workspace: null }),
        },
      });
      await tx
        .update(taskLaunchRequests)
        .set({
          state: "accepted",
          stateVersion: 2n,
          sourceWitness: {
            commit: "a".repeat(40),
            hostId: seededHost.id,
            sourceRevision: "1",
            binding: null,
          },
        })
        .where(eq(taskLaunchRequests.id, requestId));
      await tx.insert(taskLaunchIntents).values({
        ...launchOwner,
        isolationCaptureVersion: 1,
        actorUserId: fixture.userId,
        launchSource: "api",
        basis: { kind: "manual", userId: fixture.userId },
        taskRevision: taskRow.revision,
        inputRevision: taskRow.qualificationInputRevision,
        inputDigest: "d".repeat(64),
        settingsDigest: "e".repeat(64),
        requestedExecutionHostId: seededHost.id,
        effectiveExecutionHostId: seededHost.id,
        executionHostProvenance: "explicit",
        executionHostEligibilityRevision: "f".repeat(64),
        inputSnapshot: {
          version: 2,
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          number: taskRow.number,
          title: taskRow.title,
          prompt: taskRow.prompt,
          statementRevision: null,
          sourceVersion: null,
          target: "main",
          deliveryTarget: "main",
          clarifications: [],
        },
        settingsSnapshot: {
          version: 2,
          kind: "flow",
          workspace: "worktree",
          flowId: projectFlow.id,
          flowRefId: projectFlow.flowRefId,
          flowRevisionId: revision.id,
          flowAssets,
          isolationWorkspaceDecision: null,
          packageInstallId: null,
          agentId: null,
          definitionSha256: null,
          sessions: [
            {
              sessionName: "default",
              runnerId: runner.id,
              runnerSnapshot,
              runnerConfigDigest: retryDigest(runner),
              isolationDecision: slot,
            },
          ],
          baseBranch: "main",
          baseCommit: "a".repeat(40),
          targetBranch: "main",
          autoPromote: true,
          promotionMode: "local_merge",
          deliveryPolicy: {
            strategy: "merge",
            push: "never",
            trigger: "manual",
            targetBranch: "main",
          },
          executionPolicy,
          taskSettingsDigest: "a".repeat(64),
          resolutionToken: "a".repeat(64),
          capabilityResolutionDigest: "a".repeat(64),
          resolvedCapabilitySet,
        },
        dueAt: issuedAt,
      });
      await tx
        .update(taskLaunchIntents)
        .set({
          state: "preparing",
          stateVersion: 2,
          effectiveExecutionHostId: seededHost.id,
          leaseToken: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + 30_000),
          preparationPhase: "reserved",
          preparationIdentity: {
            version: 3,
            runId,
            taskAttemptNumber: 1,
            executionHostId: seededHost.id,
            branch: "main",
            parentRepoPath: null,
            worktreePath: null,
            resourceId: "a".repeat(64),
            incarnationId,
            baseCommit: "a".repeat(40),
            inputDigest: "d".repeat(64),
            settingsDigest: "e".repeat(64),
          },
        })
        .where(eq(taskLaunchIntents.id, requestId));
    });
    const [preparingIntent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, requestId));

    await prepareTaskLaunchFlowAssets(
      db,
      preparingIntent as Parameters<typeof prepareTaskLaunchFlowAssets>[1],
      { runId, incarnationId },
    );
    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      for (const nextPhase of [
        "checkout_ready",
        "materializing",
        "materialized",
      ] as const) {
        await tx
          .update(taskLaunchIntents)
          .set({ preparationPhase: nextPhase })
          .where(eq(taskLaunchIntents.id, requestId));
      }
      await tx.insert(runs).values({
        id: runId,
        createdByUserId: fixture.userId,
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        taskLaunchIntentId: requestId,
        runKind: "flow",
        flowId: projectFlow.id,
        flowRevisionId: revision.id,
        currentStepId: "ask_human",
        executionDataPlaneMode: "canonical_events_v1",
        status: "Pending",
        flowVersion: revision.resolvedRevision,
        isolationCaptureVersion: 1,
        executionPolicy,
        resolvedCapabilitySet,
        taskAdmissionCheckedAt: issuedAt,
        taskAdmissionSnapshot: {
          version: 2,
          policyVersion: 2,
          mode: "manual",
          basis: "manual",
          intentId: requestId,
          inputRevision: taskRow.qualificationInputRevision,
          evidenceTarget: "main",
          evidenceSha: "a".repeat(40),
          qualificationId: null,
          qualificationRevision: null,
          parent: null,
        },
      });
      await tx.insert(executionAssignments).values({
        id: assignmentId,
        runId,
        epoch: 1,
        executionHostId: seededHost.id,
        state: "active",
        placementReason: "launch",
        executionWorkspaceId: workspaceHandle,
      });
      await tx
        .update(runs)
        .set({ executionAssignmentId: assignmentId })
        .where(eq(runs.id, runId));
      const workspaceId = randomUUID();

      await tx.insert(workspaces).values({
        id: workspaceId,
        projectId: fixture.projectId,
        runId,
        branch: "main",
        baseCommit: "a".repeat(40),
        executionHostId: seededHost.id,
        preparationAssignmentId: assignmentId,
        workspaceGeneration: 1,
        workspaceInputDigest: "a".repeat(64),
        ownershipKind: "host_owned",
      });
      await tx.insert(workspaceInputCaptures).values({
        workspaceId, files: [], contentDigest: "a".repeat(64), originUserId: fixture.userId,
      });
      await tx.update(workspaces).set({ executionWorkspaceId: workspaceHandle })
        .where(eq(workspaces.id, workspaceId));
      await tx.insert(executionCommands).values({
        id: randomUUID(), runId, executionAssignmentId: assignmentId,
        executionHostId: seededHost.id, assignmentEpoch: 1,
        kind: "workspace.materialize", targetSessionId: workspaceHandle,
        state: "succeeded", maxAttempts: 3, completedAt: issuedAt,
        payload: { generation: 1, manifestDigest: "a".repeat(64), objects: [] },
        result: { generation: 1, inputGeneration: 1, manifestDigest: "a".repeat(64) },
      });
      await tx.update(workspaces).set({ workspaceMaterializationGeneration: 1 })
        .where(eq(workspaces.id, workspaceId));
      await tx.insert(runSessions).values({
        id: randomUUID(), runId, sessionName: "default", runnerId: runner.id, runnerSnapshot: runner,
      });
      await tx
        .update(taskLaunchIntents)
        .set({
          state: "run_bound",
          stateVersion: 3,
          preparationPhase: "run_bound",
          runId,
          originalRunId: runId,
          leaseToken: null,
          leaseExpiresAt: null,
        })
        .where(eq(taskLaunchIntents.id, requestId));
      await tx
        .update(taskLaunchIntents)
        .set({
          stateVersion: 4,
          dispatchCommittedAt: issuedAt,
          dispatchReceipt: {
            version: 1,
            runId,
            assignmentId,
            assignmentEpoch: 1,
            inputDigest: "d".repeat(64),
            settingsDigest: "e".repeat(64),
            committedAt: issuedAt.toISOString(),
          },
        })
        .where(eq(taskLaunchIntents.id, requestId));
      await tx
        .update(runs)
        .set({ status: "Running" })
        .where(eq(runs.id, runId));
      await tx.insert(nodeAttempts).values({
        id: attemptId,
        runId,
        nodeId: "ask_human",
        executionAssignmentId: assignmentId,
        nodeType: "ai_coding",
        attempt: 1,
        status: "Running",
      });
    });

    return {
      db, fixture, storeId, bootId, hostKey, seededHost: updatedHost, qualifiedIsolation,
      runner, executionPolicy, slot, runId, requestId, assignmentId, attemptId, commandId,
      workspaceHandle, issuedAt, capabilityDigest, webOrigin, authority,
    };
  } catch (error) {
    resetResolverForTests();
    throw error;
  }
}

it("IT-ISO-08 enforces flow-node Ask v2 scoped MCP and refuses project-run credential borrowing", async () => {
  const {
    db, fixture, storeId, bootId, hostKey, seededHost, runner,
    executionPolicy, slot, runId, requestId, assignmentId, attemptId, commandId,
    workspaceHandle, issuedAt, capabilityDigest, webOrigin, authority,
  } = await seedProtectedAskFlow();

  try {
    const agentRunId = randomUUID();

    await db.insert(runs).values({
      id: agentRunId,
      createdByUserId: fixture.userId,
      projectId: fixture.projectId,
      runKind: "agent",
      agentId: fixture.agentId,
      agentKind: "code_delivery",
      agentWorkspace: "worktree",
      status: "Running",
      flowVersion: "fixture",
      isolationCaptureVersion: 1,
      isolationDecisions: { slots: [slot], workspace: null },
      executionPolicy,
    });

    const flowToken = await issueFlowQuestionNodeToken({
      projectId: fixture.projectId,
      runId,
      nodeAttemptId: attemptId,
      agentId: fixture.agentId,
      assignmentId,
      promptOrdinal: 1,
      db,
    });
    const borrowedAgentToken = await issueAgentRunToken({
      agentId: fixture.agentId,
      projectId: fixture.projectId,
      runId: agentRunId,
      db,
    });

    const makeRequest = (
      overrides?: Partial<CreateSessionPayload>,
      envOverrides?: Record<string, string>,
    ): CreateSessionPayload => ({
      executionWorkspaceId: workspaceHandle,
      sessionName: "default",
      stepId: "ask_human",
      nodeAttemptId: attemptId,
      agentKind: "code_delivery",
      executor: runnerExecutorInput(runner),
      runner: runnerSupervisorInput({ snapshot: runner }),
      mcpServers: [
        {
          name: "maister",
          platformOrigin: "maister_facade",
          transport: "stdio",
          env: {
            MAISTER_API_BASE_URL: webOrigin,
            MAISTER_PROJECT_TOKEN: flowToken.secret,
            MAISTER_MCP_TOOLSET: "flow-node",
            MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
            MAISTER_SCOPED_ASK_VERSION: "2",
            ...envOverrides,
          },
        },
      ],
      ...overrides,
    });

    const validRequest = makeRequest();

    expect(matchesFlowNodeAskFacade(validRequest.mcpServers ?? [], webOrigin)).toBe(
      true,
    );
    expect(
      await ownsFlowNodeFacadeToken(
        db,
        {
          runId,
          projectId: fixture.projectId,
          nodeAttemptId: attemptId,
          assignmentId,
          promptOrdinal: 1,
        },
        flowToken.secret,
      ),
    ).toBe(true);

    // Borrowing an agent_run token or changing attempt/ordinal must fail ownership verification.
    expect(
      await ownsFlowNodeFacadeToken(
        db,
        {
          runId,
          projectId: fixture.projectId,
          nodeAttemptId: attemptId,
          assignmentId,
          promptOrdinal: 1,
        },
        borrowedAgentToken.secret,
      ),
    ).toBe(false);
    expect(
      await ownsFlowNodeFacadeToken(
        db,
        {
          runId,
          projectId: fixture.projectId,
          nodeAttemptId: randomUUID(),
          assignmentId,
          promptOrdinal: 1,
        },
        flowToken.secret,
      ),
    ).toBe(false);
    expect(
      await ownsFlowNodeFacadeToken(
        db,
        {
          runId,
          projectId: fixture.projectId,
          nodeAttemptId: attemptId,
          assignmentId,
          promptOrdinal: 2,
        },
        flowToken.secret,
      ),
    ).toBe(false);

    const admission = {
      webOrigin,
      source: { kind: "flow" as const, stepId: "ask_human" },
      slot,
      runner,
      target: {
        hostKey,
        storeId,
        bootId,
        capabilityDigest,
        workspace: { id: workspaceHandle, generation: 1 },
      },
      authorityDigest: authority.authority.authorityDigest,
      fence: {
        assignmentId,
        assignmentEpoch: 1,
        runId,
        hostKey,
      },
    };
    const flowOwner = {
      variant: "node" as const,
      nodeAttemptId: attemptId,
      promptOrdinal: 1,
    };
    const intent = buildOfflineSessionIntent({
      ...admission,
      owner: flowOwner,
      commandId,
      issuedAt,
      request: validRequest,
    });

    // Flow node attempting project-run toolset or agent owner variant is refused.
    expect(() =>
      buildOfflineSessionIntent({
        ...admission,
        owner: flowOwner,
        commandId,
        issuedAt,
        request: makeRequest(undefined, { MAISTER_MCP_TOOLSET: "project-run" }),
      }),
    ).toThrow(/isolation owner/);
    expect(() =>
      buildOfflineSessionIntent({
        ...admission,
        owner: { variant: "agent", turnId: randomUUID(), promptOrdinal: 0 },
        commandId,
        issuedAt,
        request: validRequest,
      }),
    ).toThrow(/isolation owner/);

    // Checkpoint/reread requires explicit verified platformMcp (no circular trust on cached policy.mcpIds).
    // P1-09: canonical authority resolution resolves the pinned author agent's
    // platform_mcp automatically without requiring callers (such as workspace-isolation)
    // to re-supply platformMcp; a mismatched explicit agentId still returns null.
    const autoResolved = await rereadTaskFlowIsolationAuthority(db, {
      kind: "task_intent",
      id: requestId,
    });

    expect(autoResolved?.authority.authorityDigest).toBe(
      authority.authority.authorityDigest,
    );
    expect(autoResolved?.authority.grants.mcpIds).toEqual(["maister"]);
    expect(
      await rereadTaskFlowIsolationAuthority(
        db,
        { kind: "task_intent", id: requestId },
        { platformMcp: { enabled: true, askVersion: "2", agentId: "missing:agent" } },
      ),
    ).toBeNull();
    const reread = await rereadTaskFlowIsolationAuthority(
      db,
      { kind: "task_intent", id: requestId },
      { platformMcp: { enabled: true, askVersion: "2", agentId: fixture.agentId } },
    );

    expect(reread?.authority.authorityDigest).toBe(
      authority.authority.authorityDigest,
    );
    expect(reread?.authority.grants.mcpIds).toEqual(["maister"]);

    const persistedPayload: CreateSessionPayload & {
      isolationIntent: typeof intent;
    } = {
      ...validRequest,
      isolationIntent: intent,
    };
    const createIntent = storeCreateIntent({
      envelope: {
        command: {
          id: commandId,
          issuedAt: issuedAt.toISOString(),
          kind: "session.create",
        },
        fence: admission.fence,
        payload: persistedPayload,
      },
      owner: flowOwner,
      generation: 0,
      sessionFallback: false,
      supersedesCommandId: null,
    });
    const [assignmentRow] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, assignmentId));

    // Seed genuine flow-node Ask v2 command + binding and verify checkpoint continuity passes.
    const [goodCommand] = await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(executionCommands)
        .values({
          id: commandId,
          executionAssignmentId: assignmentId,
          runId,
          assignmentEpoch: 1,
          executionHostId: seededHost.id,
          kind: "session.create",
          payload: redactPayload("session.create", persistedPayload),
          createIntent,
          state: "queued",
          attempts: 0,
          maxAttempts: 1,
          createdAt: issuedAt,
        })
        .returning();

      await persistSessionIsolation(tx, inserted);

      return [inserted];
    });

    await expect(
      assertCurrentSessionIsolation(
        db,
        assignmentRow,
        goodCommand,
        persistedPayload,
      ),
    ).resolves.toBeUndefined();

    // Seed an active command + pending binding with borrowed token -> must fail assertCurrentSessionIsolation.
    const badCommandId = asCommandId(randomUUID());
    const badOwner = {
      variant: "node" as const,
      nodeAttemptId: attemptId,
      promptOrdinal: 2,
    };
    const badRequest = makeRequest(undefined, {
      MAISTER_PROJECT_TOKEN: borrowedAgentToken.secret,
    });
    const badIntent = buildOfflineSessionIntent({
      ...admission,
      owner: badOwner,
      commandId: badCommandId,
      issuedAt,
      request: badRequest,
    });
    const badPayload: CreateSessionPayload & {
      isolationIntent: typeof badIntent;
    } = {
      ...badRequest,
      isolationIntent: badIntent,
    };
    const badCreateIntent = storeCreateIntent({
      envelope: {
        command: {
          id: badCommandId,
          issuedAt: issuedAt.toISOString(),
          kind: "session.create",
        },
        fence: admission.fence,
        payload: badPayload,
      },
      owner: badOwner,
      generation: 0,
      sessionFallback: false,
      supersedesCommandId: null,
    });
    const [badCommand] = await db.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(executionCommands)
        .values({
          id: badCommandId,
          executionAssignmentId: assignmentId,
          runId,
          assignmentEpoch: 1,
          executionHostId: seededHost.id,
          kind: "session.create",
          payload: redactPayload("session.create", badPayload),
          createIntent: badCreateIntent,
          state: "queued",
          attempts: 0,
          maxAttempts: 1,
          createdAt: issuedAt,
        })
        .returning();

      await persistSessionIsolation(tx, inserted);

      return [inserted];
    });

    await expect(
      assertCurrentSessionIsolation(db, assignmentRow, badCommand, badPayload),
    ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
    expect(persistedPayload.nodeAttemptId).toBe(attemptId);
    expect(createIntent.owner).toMatchObject({
      variant: "node",
      nodeAttemptId: attemptId,
      promptOrdinal: 1,
    });
    expect(persistedPayload.mcpServers?.[0]?.env).toMatchObject({
      MAISTER_MCP_TOOLSET: "flow-node",
      MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
      MAISTER_SCOPED_ASK_VERSION: "2",
    });
  } finally {
    resetResolverForTests();
  }
}, 120_000);

it("IT-ISO-08 checkpoints an isolated Ask, authorizes the answer on a new epoch and delivers it once", async () => {
  const {
    db,
    fixture,
    storeId,
    bootId,
    hostKey,
    seededHost,
    runner,
    runId,
    assignmentId,
    attemptId,
    workspaceHandle,
    webOrigin,
    qualifiedIsolation,
  } = await seedProtectedAskFlow();
  const fake = createFakeExecutionHost({ hostKey, bootId, storeId });
  const pending = Promise.withResolvers<{
    stopReason: "end_turn";
    meta: null;
  }>();
  const executionId = randomUUID();

  fake.setPromptBehavior(() => pending.promise);
  primeResolverForTests(seededHost);
  await attachFakeCanonicalEventSink(db, fake, seededHost.id);
  const createSession = vi.fn<typeof fake.transport.createSession>(
    async (request) => {
      const sessionId = randomUUID();
      const acpSessionId = request.payload.resumeSessionId ?? randomUUID();

      fake.sessions.set(sessionId, {
        sessionId,
        acpSessionId,
        runId,
        nodeAttemptId: attemptId,
        stepId: "ask_human",
        status: "live",
        executionWorkspaceId: workspaceHandle,
        createdByCommandId: request.command.id,
        assignmentId: request.fence.assignmentId,
        assignmentEpoch: request.fence.assignmentEpoch,
      });

      const isolationApplied = makeIsolationApplied(
        request,
        sessionId,
        request.fence.assignmentEpoch === 1 ? executionId : randomUUID(),
      );
      const event = {
        type: "session.created" as const,
        adapter: "codex",
        createdByCommandId: request.command.id,
        sessionId,
        acpSessionId,
        sessionName: "default",
        steeringSupported: true,
        monotonicId: fake.monotonic(),
        isolationApplied,
      };

      await fake.publishCanonical(request, sessionId, event);

      return {
        sessionId,
        acpSessionId,
        steeringSupported: true,
        isolationApplied,
      };
    },
  );
  const capabilities = await fake.transport.capabilities();

  if (!capabilities) throw new Error("Expected host capabilities");
  const getCommandReceipt = vi.fn(fake.transport.getCommandReceipt);
  const transport = {
    ...fake.transport,
    createSession,
    getCommandReceipt,
    capabilities: async () => ({
      ...capabilities,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      workspaceProtocol: [1] as [1],
      structuredAskMediaVersion: 2 as const,
      structuredAskFileRunners: [`codex:${runner.model}`],
      isolation: qualifiedIsolation.capability,
    }),
  };
  setDefaultTransportForTests(transport);
  const hosts = createExecutionHosts({ db, transport });
  const issueToken = (assignmentId: string, promptOrdinal: number) =>
    issueFlowQuestionNodeToken({
      db,
      projectId: fixture.projectId,
      runId,
      nodeAttemptId: attemptId,
      assignmentId,
      promptOrdinal,
      agentId: fixture.agentId,
    });
  const request = (token: string): CreateSessionPayload => ({
    executionWorkspaceId: workspaceHandle,
    sessionName: "default",
    stepId: "ask_human",
    nodeAttemptId: attemptId,
    agentKind: "code_delivery",
    executor: runnerExecutorInput(runner),
    runner: runnerSupervisorInput({ snapshot: runner }),
    mcpServers: [
      {
        name: "maister",
        platformOrigin: "maister_facade",
        transport: "stdio",
        env: {
          MAISTER_API_BASE_URL: webOrigin,
          MAISTER_PROJECT_TOKEN: token,
          MAISTER_MCP_TOOLSET: "flow-node",
          MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
          MAISTER_SCOPED_ASK_VERSION: "2",
        },
      },
    ],
  });

  try {
    const first = await hosts.forAssignment({ id: assignmentId });
    const token = await issueToken(assignmentId, 0);
    const owner = {
      variant: "node",
      nodeAttemptId: attemptId,
      promptOrdinal: 0,
    } as const;
    const original = await first.createOwnedSession(owner, async () =>
      request(token.secret),
    );

    await first.prompt(
      original.hostSessionId,
      { stepId: "ask_human", prompt: "Ask for approval" },
      {
        admitOwner: (tx) =>
          admitNodePrompt(tx, first, original.hostSessionId, owner),
      },
    );
    const question = await requestFlowNodeQuestion(
      db,
      token.tokenId,
      parseScopedHumanAsk(
        {
          requestKey: "approval",
          question: "Ship the change?",
          schema: {
            kind: "structured_ask",
            version: 2,
            sections: [
              {
                title: "Release",
                questions: [
                  {
                    id: "ship",
                    label: "Ship?",
                    type: "boolean",
                    required: true,
                  },
                ],
              },
            ],
          },
        },
        "Invalid Ask fixture",
      ),
      AbortSignal.timeout(5_000),
    );

    await activateFlowNodeQuestionOnHostEvents(db, hosts, question.questionId);
    const [idle] = await db.select().from(runs).where(eq(runs.id, runId));

    expect(idle.status).toBe("NeedsInputIdle");
    const [envelope] = createSession.mock.calls[0];
    const receipt = makeV2CreateReceipt({
      envelope,
      hostKey,
      sessionId: original.sessionId,
      acpSessionId: original.acpSessionId!,
      executionId,
      streamId: randomUUID(),
      sequence: "0",
      retired: { reason: "scope_empty", observedAt: new Date().toISOString() },
    });

    // The answer can arrive before the background worker folds retirement.
    getCommandReceipt.mockImplementation(async (commandId) => {
      if (commandId !== envelope.command.id)
        return fake.transport.getCommandReceipt(commandId);
      await db
        .update(workspaces)
        .set({ workspaceGeneration: 2 })
        .where(eq(workspaces.runId, runId));

      return receipt;
    });
    const response = { answers: { ship: true } };

    await answerFlowNodeQuestion(
      db,
      runId,
      question.questionId,
      fixture.userId,
      response,
    );
    const fresh = await markResumed(runId, {
      db,
      placement: { host: seededHost, transport },
    });

    if (!fresh.ok || !fresh.assignment)
      throw new Error("Expected successor assignment");
    const next = await hosts.forAssignment(fresh.assignment);
    const answer = await db.transaction((tx) =>
      currentFlowNodeAnswer(tx, runId, attemptId),
    );
    const resume = answer?.attempt.actionResume;

    if (!answer || resume?.kind !== "node_question")
      throw new Error("Expected accepted question");
    expect(fresh.assignment.epoch).toBe(2);
    expect(resume.resumeSessionId).toBe(original.acpSessionId);
    // As in the graph driver, advance the visit before admitting the next ordinal.
    await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
    await db
      .update(nodeAttempts)
      .set({ status: "Running" })
      .where(eq(nodeAttempts.id, attemptId));
    const nextOwner = { ...owner, promptOrdinal: resume.promptOrdinal };
    const nextToken = await issueToken(
      fresh.assignment.id,
      nextOwner.promptOrdinal,
    );
    const resumeRequest = {
      ...request(nextToken.secret),
      resumeSessionId: resume.resumeSessionId,
    };

    expect(getCommandReceipt).not.toHaveBeenCalledWith(envelope.command.id);
    const prepareResume = vi.fn(async () => resumeRequest);

    await expect(
      next.createOwnedSession(nextOwner, prepareResume),
    ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
    expect(prepareResume).not.toHaveBeenCalled();
    expect(getCommandReceipt).toHaveBeenCalledWith(envelope.command.id);
    expect(
      await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.commandId, envelope.command.id)),
    ).toMatchObject([{ state: "retired", retirementKind: "scope_empty" }]);
    await db
      .update(workspaces)
      .set({ workspaceGeneration: 1 })
      .where(eq(workspaces.runId, runId));
    await expect(
      next.createOwnedSession(nextOwner, async () => ({
        ...resumeRequest,
        resumeSessionId: "foreign-handle",
      })),
    ).rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
    expect(createSession).toHaveBeenCalledTimes(1);
    const restored = await next.createOwnedSession(
      nextOwner,
      async () => resumeRequest,
    );

    expect(restored.acpSessionId).toBe(original.acpSessionId);
    expect(restored.isolationApplied?.executionId).not.toBe(executionId);
    fake.setPromptBehavior(async () => ({
      stopReason: "end_turn",
      meta: null,
    }));
    const delivered = await next.prompt(
      restored.hostSessionId,
      {
        stepId: "ask_human",
        prompt: JSON.stringify(answer.question.response),
      },
      {
        admitOwner: (tx) =>
          admitNodePrompt(tx, next, restored.hostSessionId, nextOwner),
      },
    );

    await expect
      .poll(
        async () => {
          const [row] = await db
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.id, delivered.commandId));
          const [closed] = await db
            .select()
            .from(hitlRequests)
            .where(eq(hitlRequests.id, question.questionId));

          return { state: row.state, responded: closed.respondedAt };
        },
        { timeout: 5000 },
      )
      .toMatchObject({ state: "succeeded", responded: expect.any(Date) });
    expect(fake.callsOf("startPrompt")).toHaveLength(2);
  } finally {
    pending.resolve({ stopReason: "end_turn", meta: null });
    await fake.waitForCanonicalEvents();
    setDefaultTransportForTests(null);
    resetResolverForTests();
  }
}, 120_000);

it("IT-ISO-08 enforces company specialist scoped MCP, refuses foreign-owner media, and gates HTTP MCP boundary", async () => {
  const { database, db, root } = await startMcpCase("ms-iso08-company.");

  try {
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
    const homeDir = join(root, "home");

    await mkdir(homeDir, { mode: 0o700 });
    vi.stubEnv("HOME", homeDir);

    const user = await insertActivePrincipal(db, { role: "member" });
    const existingCompanies = await db.select().from(companies).limit(1);
    const company =
      existingCompanies[0] ?? (await db.insert(companies).values({}).returning())[0]!;
    const storeId = randomUUID();
    const bootId = randomUUID();
    const hostKey = "eh_" + "c".repeat(32);
    const host = await seedLocalHost(database.db, { hostKey, bootId });
    const [updatedHost] = await db
      .update(executionHosts)
      .set({
        capabilities: {
          dataPlane: {
            version: "execution-host-data-plane.v1",
            eventStream: true,
            asyncPrompt: true,
            runtimeObjects: true,
          },
        },
      })
      .where(eq(executionHosts.id, host.id))
      .returning();
    const [runnerRow] = await db
      .insert(platformAcpRunners)
      .values({
        id: `codex-iso08-${randomUUID().slice(0, 6)}`,
        adapter: "codex",
        capabilityAgent: "codex",
        model: "gpt-5.4",
        provider: { kind: "openai" },
        env: {},
        permissionPolicy: "default",
        enabled: true,
        readinessStatus: "Ready",
      })
      .returning();
    const runner = snapshotRunner(runnerCatalogEntry(runnerRow));

    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runner.id })
      .onConflictDoUpdate({
        target: platformRuntimeSettings.id,
        set: { defaultRunnerId: runner.id },
      });

    const pkg = await seedCompanySpecialistPackage({
      db,
      companyId: company.id,
      actorId: user.id,
      runnerId: runner.id,
    });

    const assignment = await pkg.createAssignment();
    const { runId } = await assignment.reserveOnHost(updatedHost);

    await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
    const companyToken = await issueCompanyAgentRunToken({ db, runId });

    const webOrigin = "https://maister.invalid";
    const companyFacade = {
      name: "maister",
      platformOrigin: "maister_facade" as const,
      transport: "stdio" as const,
      env: {
        MAISTER_API_BASE_URL: webOrigin,
        MAISTER_PROJECT_TOKEN: companyToken.secret,
        MAISTER_MCP_TOOLSET: "company",
      },
    };

    expect(matchesCompanyFacade([companyFacade], webOrigin)).toBe(true);
    expect(
      await ownsCompanyFacadeToken(
        db,
        { runId, companyId: company.id, agentId: pkg.agentId },
        companyToken.secret,
      ),
    ).toBe(true);
    expect(
      await ownsCompanyFacadeToken(
        db,
        { runId, companyId: randomUUID(), agentId: pkg.agentId },
        companyToken.secret,
      ),
    ).toBe(false);

    // Foreign-owner attachment/media must be refused for structured Ask pinning.
    const foreignProject = await seedTaskLaunchFixture(
      database,
      join(root, "foreign"),
    );
    const foreignRunId = randomUUID();
    const foreignObjectId = randomUUID();
    const foreignAttachmentId = randomUUID();
    const mediaSha = createHash("sha256")
      .update("foreign-media")
      .digest("hex");

    await db.insert(runs).values({
      id: foreignRunId,
      createdByUserId: foreignProject.userId,
      projectId: foreignProject.projectId,
      runKind: "flow",
      status: "Running",
      flowVersion: "1.0.0",
    });
    await db.insert(executionRuntimeObjects).values({
      id: foreignObjectId,
      runId: foreignRunId,
      executionHostId: host.id,
      kind: "diagnostic",
      logicalName: "foreign.json",
      mimeType: "application/json",
      state: "available",
      sizeBytes: 4n,
      sha256: mediaSha,
      generation: 1,
      sealedAt: new Date(),
      retentionClass: "run",
    });
    await db.insert(mediaPublications).values({
      id: foreignAttachmentId,
      runId: foreignRunId,
      producerScope: "flow:foreign",
      intentKey: "foreign",
      requestDigest: mediaSha,
      sourceKind: "named_output",
      sourceWitness: { attemptId: randomUUID(), outputName: "foreign" },
      objectId: foreignObjectId,
      reservedObjectId: foreignObjectId,
      state: "available",
      sizeBytes: 4n,
      sha256: mediaSha,
      generation: 1,
      verifiedMediaType: "application/json",
    });
    await expect(
      db.transaction((tx) =>
        pinStructuredAskAuthorMedia(tx, runId, randomUUID(), {
          kind: "structured_ask",
          version: 2,
          sections: [
            {
              title: "Foreign",
              questions: [
                {
                  id: "q1",
                  label: "Approve?",
                  type: "boolean",
                  required: true,
                  attachments: [
                    { kind: "run_attachment", attachmentId: foreignAttachmentId },
                  ],
                },
              ],
            },
          ],
        }),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isMaisterError(err) &&
        err.details?.reason === "author_material_unavailable",
    );

    // Declared HTTP MCP boundary in buildOfflineSessionIntent:
    const httpOrigin = "https://http-mcp.maister.invalid:8443";
    const httpMcpServer = {
      name: "declared_http",
      transport: "http" as const,
      url: `${httpOrigin}/mcp`,
    };
    const workspaceHandle = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );
    const issuedAt = new Date();
    const offlinePolicy = parseEffectiveIsolationPolicy({
      version: 1,
      workspace: "none",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: ["maister"],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 30_000,
        memoryBytes: 1_073_741_824,
        processes: 16,
        cpuMillicores: 1_000,
      },
    });
    const allowlistPolicy = parseEffectiveIsolationPolicy({
      version: 1,
      workspace: "none",
      network: "allowlist",
      destinationIds: [],
      serviceIds: ["http-mcp"],
      toolIds: [],
      mcpIds: ["maister"],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 30_000,
        memoryBytes: 1_073_741_824,
        processes: 16,
        cpuMillicores: 1_000,
      },
    });
    const target = {
      hostKey,
      storeId,
      bootId,
      capabilityDigest: "b".repeat(64),
      workspace: { id: workspaceHandle, generation: 1 },
    };
    const fence = {
      assignmentId: asAssignmentId(randomUUID()),
      assignmentEpoch: 1,
      runId,
      hostKey,
    };
    const baseInput = {
      webOrigin,
      agentId: pkg.agentId,
      companyId: company.id,
      source: { kind: "agent" as const, operational: "none" as const },
      runner,
      target,
      authorityDigest: "a".repeat(64),
      fence,
      owner: {
        variant: "agent" as const,
        turnId: randomUUID(),
        promptOrdinal: 0,
      },
      commandId: asCommandId(randomUUID()),
      issuedAt,
    };
    const companyRequestBase: CreateSessionPayload = {
      executionWorkspaceId: workspaceHandle,
      sessionName: "default",
      stepId: "agent",
      agentKind: "operational",
      readOnlySession: true,
      executor: runnerExecutorInput(runner),
      runner: runnerSupervisorInput({ snapshot: runner }),
      mcpServers: [companyFacade],
    };
    const revisions = {
      platform: 1,
      project: null,
      runner: { id: runner.id, revision: 1 },
      authorityDigest: "a".repeat(64),
    } as const;

    // Offline company session succeeds with scoped maister facade.
    const offlineIntent = buildOfflineSessionIntent({
      ...baseInput,
      slot: {
        version: 1,
        slot: "default",
        required: true,
        policy: offlinePolicy,
        policyDigest: isolationPolicyDigest(offlinePolicy),
        runnerId: runner.id,
        sourceRevisions: revisions,
      },
      request: companyRequestBase,
    });

    expect(offlineIntent.policy.network).toBe("none");
    expect(offlineIntent.policy.mcpIds).toEqual(["maister"]);

    // Declared HTTP MCP is refused when offline or when allowedEgress omits its origin/service.
    expect(() =>
      buildOfflineSessionIntent({
        ...baseInput,
        slot: {
          version: 1,
          slot: "default",
          required: true,
          policy: offlinePolicy,
          policyDigest: isolationPolicyDigest(offlinePolicy),
          runnerId: runner.id,
          sourceRevisions: revisions,
        },
        request: {
          ...companyRequestBase,
          mcpServers: [companyFacade, httpMcpServer],
        },
      }),
    ).toThrow(/isolation owner/);
    expect(() =>
      buildOfflineSessionIntent({
        ...baseInput,
        allowedEgress: {
          serviceIds: ["http-mcp"],
          httpMcpOrigins: ["https://wrong.maister.invalid"],
        },
        slot: {
          version: 1,
          slot: "default",
          required: true,
          policy: allowlistPolicy,
          policyDigest: isolationPolicyDigest(allowlistPolicy),
          runnerId: runner.id,
          sourceRevisions: revisions,
        },
        request: {
          ...companyRequestBase,
          mcpServers: [companyFacade, httpMcpServer],
        },
      }),
    ).toThrow(/isolation owner/);

    // Explicit allowlist + approved serviceIds + httpMcpOrigins admits the declared HTTP MCP route.
    const allowlistIntent = buildOfflineSessionIntent({
      ...baseInput,
      allowedEgress: {
        serviceIds: ["http-mcp"],
        httpMcpOrigins: [httpOrigin],
      },
      slot: {
        version: 1,
        slot: "default",
        required: true,
        policy: allowlistPolicy,
        policyDigest: isolationPolicyDigest(allowlistPolicy),
        runnerId: runner.id,
        sourceRevisions: revisions,
      },
      request: {
        ...companyRequestBase,
        mcpServers: [companyFacade, httpMcpServer],
      },
    });

    expect(parseIsolationIntent(allowlistIntent).policy.network).toBe(
      "allowlist",
    );
    expect(allowlistIntent.policy.serviceIds).toEqual(["http-mcp"]);
  } finally {
    resetResolverForTests();
  }
}, 120_000);

it("P1-09 uses one project-pinned agent authority across admission, workspace commands, and session dispatch even after global catalog sync", async () => {
  const { database, db, root } = await startMcpCase("ms-p109-flow.");

  try {
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
    vi.stubEnv("MAISTER_API_BASE_URL", "https://maister.invalid");
    const fixture = await seedProjectFacadeAgentProject(database, root);

    // Seed a second project with a DIFFERENT pinned install of the SAME agentId where platform_mcp is false.
    const projectBId = randomUUID();
    const pkgBId = randomUUID();
    const pkgBPath = join(root, "pkg-b");
    const [attachmentA] = await db
      .select()
      .from(projectPackageAttachments)
      .where(eq(projectPackageAttachments.projectId, fixture.projectId))
      .limit(1);
    const [pkgA] = await db
      .select()
      .from(packageInstalls)
      .where(eq(packageInstalls.id, attachmentA.packageInstallId));
    const agentSlug = fixture.agentId.split(":")[1]!;
    const agentBPath = join(pkgBPath, "maister-agents", `${agentSlug}.md`);
    const agentBSource = `---
name: ${agentSlug}
description: Project B variant without platform MCP
kind: code_delivery
mode: session
risk_tier: standard
workspace: worktree
memory: none
platform_mcp: false
triggers:
  - manual
---
Work without platform MCP.
`;

    await mkdir(join(pkgBPath, "maister-agents"), { recursive: true });
    await writeFile(agentBPath, agentBSource, "utf8");
    const validPkgManifest = {
      spec: {
        schemaVersion: 1,
        name: pkgA.name,
        compat: { engine_min: "3.18.0" },
        flows: [],
        capabilities: [],
        mcps: [],
      },
      inventory: {
        skills: [],
        agents: [],
        platformAgents: [agentSlug],
      },
    };
    await db
      .update(packageInstalls)
      .set({ manifest: validPkgManifest })
      .where(eq(packageInstalls.id, pkgA.id));
    await db.insert(projects).values({
      id: projectBId,
      slug: `proj-b-${randomUUID().slice(0, 6)}`,
      name: "Project B",
      taskKey: "PB",
      repoPath: join(root, "repo-b"),
    });
    await db.insert(packageInstalls).values({
      id: pkgBId,
      sourceUrl: pkgA.sourceUrl,
      name: pkgA.name,
      versionLabel: "v2.0.0",
      resolvedRevision: "rev-b",
      manifest: validPkgManifest,
      manifestDigest: createHash("sha256").update(agentBSource).digest("hex"),
      installedPath: pkgBPath,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId: projectBId,
      packageInstallId: pkgBId,
      packageName: pkgA.name,
    });
    await db.insert(agentProjectLinks).values({
      id: randomUUID(),
      agentId: fixture.agentId,
      projectId: projectBId,
      enabled: true,
      memoryEnabled: false,
    });

    const storeId = randomUUID();
    const bootId = randomUUID();
    const hostKey = "eh_" + "9".repeat(32);
    const seededHost = await seedLocalHost(database.db, { hostKey, bootId });
    const [taskRow] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId));
    const [projectFlow] = await db
      .select()
      .from(flows)
      .where(eq(flows.projectId, fixture.projectId))
      .limit(1);

    // Ask-enabled Flow that ALSO has a leading protected workspace command (`cli`).
    const manifest = flowYamlV1Schema.parse({
      schemaVersion: 1,
      name: "Ask v2 + CLI isolated flow",
      compat: { engine_min: "3.18.0" },
      ambient_memory_enabled: false,
      sessions: { default: { runner: { capability_agent: "codex" } } },
      nodes: [
        {
          id: "prep",
          type: "cli",
          action: { command: "echo prep-ok" },
          transitions: { success: "ask_human" },
        },
        {
          id: "ask_human",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Request human clarification via Ask v2." },
          settings: {
            workspaceAccess: "write",
            agent: fixture.agentId,
            mcps: [],
          },
          output: {
            produces: [{ id: "edit", kind: "generic_file", path: "edit.txt" }],
            repair: { enabled: true, max_turns: 2 },
          },
        },
      ],
    });

    await writeFile(
      join(projectFlow.installedPath, "flow.yaml"),
      JSON.stringify(manifest),
    );
    const [revision] = await db
      .update(flowRevisions)
      .set({ manifest, manifestDigest: manifestDigest(manifest) })
      .where(eq(flowRevisions.id, projectFlow.enabledRevisionId!))
      .returning();

    await db.update(platformRuntimeSettings).set({
      isolationAdmissionState: "active",
      isolationRevision: 1n,
      isolationPolicy: { mcpIds: ["maister"] },
    });
    await db
      .update(projects)
      .set({
        isolationRevision: 1n,
        isolationPolicy: { required: true, network: "none" },
      })
      .where(eq(projects.id, fixture.projectId));
    const [runnerRow] = await db
      .update(platformAcpRunners)
      .set({
        provider: { kind: "openai" },
        env: {},
        permissionPolicy: "default",
        readinessStatus: "Ready",
      })
      .where(eq(platformAcpRunners.id, fixture.runnerId))
      .returning();
    const runner = snapshotRunner(runnerCatalogEntry(runnerRow));

    await db
      .update(platformRuntimeSettings)
      .set({ defaultRunnerId: runner.id })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const observedAt = new Date().toISOString();

    await db
      .update(executionHosts)
      .set({
        capabilities: {
          directProjectRunners: {
            checkedAt: observedAt,
            revisions: { [runner.id]: projectRunnerRevision(runnerRow) },
          },
          capabilityEvidence: {
            evidenceVersion: 1,
            sourceMode: "direct",
            storeId,
            bootId,
            observedAt,
          },
          isolation: {
            version: 1,
            hostKey,
            storeId,
            bootId,
            build: "fixture",
            os: "darwin",
            osVersion: "26.6.2",
            arch: "arm64",
            driver: "darwin_seatbelt",
            driverVersion: "1",
            profiles: [
              {
                workloadClass: "acp_session",
                workspace: "worktree",
                network: "none",
                hardLimits: [],
                projectRunMcp: true,
              },
              {
                workloadClass: "workspace_command",
                workspace: "worktree",
                network: "none",
                hardLimits: [],
              },
            ],
          },
        },
      })
      .where(eq(executionHosts.id, seededHost.id));

    const settings = await readRunnerIsolationSettings(
      { projectId: fixture.projectId, runnerIds: [runner.id] },
      db,
    );
    const resolvedA = await resolveFlowNodePlatformMcp(db, {
      projectId: fixture.projectId,
      manifest,
      platformPolicy: settings.platform.policy,
    });
    const resolvedB = await resolveFlowNodePlatformMcp(db, {
      projectId: projectBId,
      manifest,
      platformPolicy: settings.platform.policy,
    });

    expect(resolvedA).toMatchObject({
      enabled: true,
      askVersion: "2",
      agentId: fixture.agentId,
      packageInstallId: pkgA.id,
      definitionDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(resolvedB).toBeUndefined();

    // R2-10 / Test-3: use real production package delivery capture (`resolveTaskLaunchCapabilities`)
    // instead of a synthetic empty capability snapshot!
    const flowAssets = await captureTaskLaunchFlowAssetsFromRevision(revision);
    const executionPolicy = { preset: "supervised" } as const;
    const { resolvedCapabilitySet } = await resolveTaskLaunchCapabilities(db, {
      projectId: fixture.projectId,
      flowRevisionId: revision.id,
      flowSource: revision.source,
      flowPackageInstallId: null,
      flowManifest: revision.manifest,
    });

    expect(resolvedCapabilitySet.delivery?.flowPackageName).toBeNull();
    expect(resolvedCapabilitySet.delivery?.packages.length).toBeGreaterThanOrEqual(1);
    expect(resolvedCapabilitySet.delivery?.bindings["ask_human"]).toMatchObject({
      agentId: fixture.agentId,
      installId: pkgA.id,
      definitionDigest: resolvedA?.definitionDigest,
      mode: "session",
    });

    const boundSlotName = effectiveOfflineFlowSessionName(
      manifest,
      resolvedCapabilitySet,
    );

    expect(boundSlotName).toMatch(/^bound-[a-f0-9]{32}$/u);

    const authority = resolveOfflineFlowAuthority({
      projectId: fixture.projectId,
      flowId: projectFlow.id,
      revision,
      manifest,
      flowAssets,
      runner,
      sessionName: boundSlotName,
      resolvedCapabilitySet,
      executionPolicy,
      platformMcp: resolvedA,
    });

    expect(authority).not.toBeNull();

    // Negative controls for R2-10:
    // 1. Wrong slot ("default" instead of the bound-<32hex> slot) is refused.
    expect(
      resolveOfflineFlowAuthority({
        projectId: fixture.projectId,
        flowId: projectFlow.id,
        revision,
        manifest,
        flowAssets,
        runner,
        sessionName: "default",
        resolvedCapabilitySet,
        executionPolicy,
        platformMcp: resolvedA,
      }),
    ).toBeNull();

    // 2. Skill-bearing package delivery is refused (`package_code` not yet qualified).
    expect(
      resolveOfflineFlowAuthority({
        projectId: fixture.projectId,
        flowId: projectFlow.id,
        revision,
        manifest,
        flowAssets,
        runner,
        sessionName: boundSlotName,
        resolvedCapabilitySet: {
          ...resolvedCapabilitySet,
          delivery: {
            ...resolvedCapabilitySet.delivery!,
            packages: resolvedCapabilitySet.delivery!.packages.map((p, i) =>
              i === 0 ? { ...p, skills: ["unreviewed-skill"] } : p,
            ),
          },
        },
        executionPolicy,
        platformMcp: resolvedA,
      }),
    ).toBeNull();

    // 3. Mismatched bound author definition digest is refused.
    expect(
      resolveOfflineFlowAuthority({
        projectId: fixture.projectId,
        flowId: projectFlow.id,
        revision,
        manifest,
        flowAssets,
        runner,
        sessionName: boundSlotName,
        resolvedCapabilitySet: {
          ...resolvedCapabilitySet,
          delivery: {
            ...resolvedCapabilitySet.delivery!,
            bindings: {
              ...resolvedCapabilitySet.delivery!.bindings,
              ask_human: {
                ...resolvedCapabilitySet.delivery!.bindings["ask_human"]!,
                definitionDigest: "0".repeat(64),
              },
            },
          },
        },
        executionPolicy,
        platformMcp: resolvedA,
      }),
    ).toBeNull();

    const slotDecision = offlineAgentIsolationDecision(settings, {
      slotKey: boundSlotName,
      runner,
      workspace: "worktree",
      authorization: authority,
      executionPolicy,
    });

    if (!slotDecision) throw new Error("Expected slot decision");
    const workspaceDecision = offlineWorkspaceDecision(
      settings,
      slotDecision,
      manifest,
    );

    if (!workspaceDecision) throw new Error("Expected workspace decision");
    expect(workspaceDecision.runnerId).toBeNull();
    expect(workspaceDecision.policy.mcpIds).toEqual([]);
    expect(workspaceDecision.policy.network).toBe("none");

    const requestId = randomUUID();
    const runId = randomUUID();
    const assignmentId = asAssignmentId(randomUUID());
    const incarnationId = randomUUID();
    const workspaceHandle = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );
    const issuedAt = new Date();
    const capture = {
      slots: [slotDecision],
      workspace: workspaceDecision,
    };

    const { provider: _provider, env: _env, ...runnerSnapshot } = runner;

    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      const launchOwner = {
        id: requestId,
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        principalKind: "session_user" as const,
        principalId: fixture.userId,
        operation: "launch" as const,
        requestKey: requestId,
        reservationLane: "ordinary" as const,
        payloadDigest: "c".repeat(64),
      };

      await tx.insert(taskLaunchRequests).values({
        ...launchOwner,
        state: "pending_source",
        stateVersion: 1n,
        policyVersion: 2,
        policyKind: "pinned",
        policyHostId: seededHost.id,
        requestedAt: issuedAt,
        sourceDeadline: new Date(issuedAt.getTime() + 60_000),
        isolationCaptureVersion: 1,
        requestWitness: {
          metadataToken: "m".repeat(64),
          sourceRevision: "1",
          isolation: taskIsolationWitness(capture),
        },
      });
      await tx
        .update(taskLaunchRequests)
        .set({
          state: "accepted",
          stateVersion: 2n,
          sourceWitness: {
            commit: "a".repeat(40),
            hostId: seededHost.id,
            sourceRevision: "1",
            binding: null,
          },
        })
        .where(eq(taskLaunchRequests.id, requestId));
      await tx.insert(taskLaunchIntents).values({
        ...launchOwner,
        isolationCaptureVersion: 1,
        actorUserId: fixture.userId,
        launchSource: "api",
        basis: { kind: "manual", userId: fixture.userId },
        taskRevision: taskRow.revision,
        inputRevision: taskRow.qualificationInputRevision,
        inputDigest: "d".repeat(64),
        settingsDigest: "e".repeat(64),
        requestedExecutionHostId: seededHost.id,
        effectiveExecutionHostId: seededHost.id,
        executionHostProvenance: "explicit",
        executionHostEligibilityRevision: "f".repeat(64),
        inputSnapshot: {
          version: 2,
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          number: taskRow.number,
          title: taskRow.title,
          prompt: taskRow.prompt,
          statementRevision: null,
          sourceVersion: null,
          target: "main",
          deliveryTarget: "main",
          clarifications: [],
        },
        settingsSnapshot: {
          version: 2,
          kind: "flow",
          workspace: "worktree",
          flowId: projectFlow.id,
          flowRefId: projectFlow.flowRefId,
          flowRevisionId: revision.id,
          flowAssets,
          isolationWorkspaceDecision: workspaceDecision,
          packageInstallId: null,
          agentId: null,
          definitionSha256: null,
          sessions: [
            {
              sessionName: boundSlotName,
              runnerId: runner.id,
              runnerSnapshot,
              runnerConfigDigest: retryDigest(runner),
              isolationDecision: slotDecision,
            },
          ],
          baseBranch: "main",
          baseCommit: "a".repeat(40),
          targetBranch: "main",
          autoPromote: true,
          promotionMode: "local_merge",
          deliveryPolicy: {
            strategy: "merge",
            push: "never",
            trigger: "manual",
            targetBranch: "main",
          },
          executionPolicy,
          taskSettingsDigest: "a".repeat(64),
          resolutionToken: "a".repeat(64),
          capabilityResolutionDigest: "a".repeat(64),
          resolvedCapabilitySet,
        },
        dueAt: issuedAt,
      });
      await tx
        .update(taskLaunchIntents)
        .set({
          state: "preparing",
          stateVersion: 2,
          effectiveExecutionHostId: seededHost.id,
          leaseToken: randomUUID(),
          leaseExpiresAt: new Date(Date.now() + 30_000),
          preparationPhase: "reserved",
          preparationIdentity: {
            version: 3,
            runId,
            taskAttemptNumber: 1,
            executionHostId: seededHost.id,
            branch: "main",
            parentRepoPath: null,
            worktreePath: null,
            resourceId: "a".repeat(64),
            incarnationId,
            baseCommit: "a".repeat(40),
            inputDigest: "d".repeat(64),
            settingsDigest: "e".repeat(64),
          },
        })
        .where(eq(taskLaunchIntents.id, requestId));
    });
    const [preparingIntent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, requestId));

    await prepareTaskLaunchFlowAssets(
      db,
      preparingIntent as Parameters<typeof prepareTaskLaunchFlowAssets>[1],
      { runId, incarnationId },
    );
    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      for (const nextPhase of [
        "checkout_ready",
        "materializing",
        "materialized",
      ] as const) {
        await tx
          .update(taskLaunchIntents)
          .set({ preparationPhase: nextPhase })
          .where(eq(taskLaunchIntents.id, requestId));
      }
      await tx.insert(runs).values({
        id: runId,
        createdByUserId: fixture.userId,
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        taskLaunchIntentId: requestId,
        runKind: "flow",
        flowId: projectFlow.id,
        flowRevisionId: revision.id,
        currentStepId: "ask_human",
        status: "Pending",
        flowVersion: revision.resolvedRevision,
        isolationCaptureVersion: 1,
        executionPolicy,
        resolvedCapabilitySet,
        taskAdmissionCheckedAt: issuedAt,
        taskAdmissionSnapshot: {
          version: 2,
          policyVersion: 2,
          mode: "manual",
          basis: "manual",
          intentId: requestId,
          inputRevision: taskRow.qualificationInputRevision,
          evidenceTarget: "main",
          evidenceSha: "a".repeat(40),
          qualificationId: null,
          qualificationRevision: null,
          parent: null,
        },
      });
      await tx.insert(executionAssignments).values({
        id: assignmentId,
        runId,
        epoch: 1,
        executionHostId: seededHost.id,
        state: "active",
        placementReason: "launch",
        executionWorkspaceId: workspaceHandle,
      });
      await tx
        .update(runs)
        .set({ executionAssignmentId: assignmentId })
        .where(eq(runs.id, runId));
      await tx.insert(workspaces).values({
        id: randomUUID(),
        projectId: fixture.projectId,
        runId,
        branch: "main",
        baseCommit: "a".repeat(40),
        executionHostId: seededHost.id,
        preparationAssignmentId: assignmentId,
        executionWorkspaceId: workspaceHandle,
        workspaceGeneration: 1,
        workspaceMaterializationGeneration: 1,
        workspaceInputDigest: "a".repeat(64),
        ownershipKind: "host_owned",
      });
      await tx
        .update(taskLaunchIntents)
        .set({
          state: "run_bound",
          stateVersion: 3,
          runId,
          originalRunId: runId,
          leaseToken: null,
          leaseExpiresAt: null,
        })
        .where(eq(taskLaunchIntents.id, requestId));
    });

    // Simulate Project B catalog sync overwriting global agents.sourcePath between admission and dispatch!
    await db
      .update(agents)
      .set({ sourcePath: agentBPath })
      .where(eq(agents.id, fixture.agentId));

    // 1. Canonical resolver still reads Project A's pinned install (platform_mcp: true) and Project B's (false).
    expect(
      await resolveFlowNodePlatformMcp(db, {
        projectId: fixture.projectId,
        manifest,
        platformPolicy: settings.platform.policy,
      }),
    ).toEqual(resolvedA);
    expect(
      await resolveFlowNodePlatformMcp(db, {
        projectId: projectBId,
        manifest,
        platformPolicy: settings.platform.policy,
      }),
    ).toBeUndefined();

    // 2. Workspace command admission succeeds on the Ask-enabled Flow AND preserves narrower workspace policy.
    const workspaceAdm = await readWorkspaceAdmission(db, runId);

    expect(workspaceAdm).not.toBeNull();
    expect(workspaceAdm?.decision.policy.mcpIds).toEqual([]);
    expect(workspaceAdm?.decision.policy.network).toBe("none");
    expect(workspaceAdm?.commands.map((c) => c.nodeId)).toEqual(["prep"]);

    // 3. Session dispatch admission succeeds despite global agents.sourcePath pointing to Project B's v2,
    //    produces a valid protected IsolationIntent for the bound-<32hex> slot, and persists cleanly
    //    through PostgreSQL's `guard_isolation_binding` trigger.
    const [assignmentRow] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, assignmentId));
    const sessionAdm = await readOfflineAdmission(db, assignmentRow);

    expect(sessionAdm?.slot.slot).toBe(boundSlotName);
    expect(sessionAdm?.slot.policy.mcpIds).toEqual(["maister"]);
    expect(sessionAdm?.authorityDigest).toBe(authority?.authority.authorityDigest);

    const nodeAttemptId = randomUUID();
    await db.insert(nodeAttempts).values({
      id: nodeAttemptId,
      runId,
      nodeId: "ask_human",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Running",
    });
    const issuedAskToken = await issueFlowQuestionNodeToken({
      runId,
      projectId: fixture.projectId,
      nodeAttemptId,
      assignmentId: assignmentRow.id,
      promptOrdinal: 1,
      agentId: fixture.agentId,
      db,
    });
    const createCommandId = randomUUID();
    const createPayload: CreateSessionPayload = {
      stepId: "ask_human",
      nodeAttemptId,
      sessionName: boundSlotName,
      executionWorkspaceId: workspaceHandle,
      executor: runnerExecutorInput(runner),
      runner: runnerSupervisorInput({ snapshot: runner }),
      mcpServers: [
        {
          name: "maister",
          platformOrigin: "maister_facade",
          transport: "stdio",
          env: {
            MAISTER_API_BASE_URL: "https://maister.invalid",
            MAISTER_PROJECT_TOKEN: issuedAskToken.secret,
            MAISTER_MCP_TOOLSET: "flow-node",
            MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
            MAISTER_SCOPED_ASK_VERSION: "2",
          },
        },
      ],
    };

    // Wrong sessionName ("default") MUST fail buildOfflineSessionIntent for a bound slot.
    expect(() =>
      buildOfflineSessionIntent({
        ...sessionAdm!,
        owner: { variant: "node", nodeAttemptId, promptOrdinal: 1 },
        commandId: createCommandId,
        issuedAt: new Date(),
        request: { ...createPayload, sessionName: "default" },
      }),
    ).toThrow();

    const boundIssuedAt = new Date();
    const boundIntent = buildOfflineSessionIntent({
      ...sessionAdm!,
      owner: { variant: "node", nodeAttemptId, promptOrdinal: 1 },
      commandId: createCommandId,
      issuedAt: boundIssuedAt,
      request: createPayload,
    });

    expect(boundIntent.owner.kind).toBe("acp_session");
    if (boundIntent.owner.kind === "acp_session") {
      expect(boundIntent.owner.slot).toBe(boundSlotName);
    }

    const boundRequestWithIntent: CreateSessionPayload = {
      ...createPayload,
      isolationIntent: boundIntent,
    };
    const storedCreateIntent = storeCreateIntent({
      envelope: {
        command: {
          id: asCommandId(createCommandId),
          kind: "session.create",
          issuedAt: boundIssuedAt.toISOString(),
        },
        fence: sessionAdm!.fence,
        payload: boundRequestWithIntent,
      },
      owner: { variant: "node", nodeAttemptId, promptOrdinal: 1 },
      generation: 0,
      sessionFallback: false,
      supersedesCommandId: null,
    });

    await db.transaction(async (tx) => {
      const [insertedCommand] = await tx
        .insert(executionCommands)
        .values({
          id: createCommandId,
          runId,
          executionAssignmentId: assignmentRow.id,
          assignmentEpoch: assignmentRow.epoch,
          executionHostId: seededHost.id,
          kind: "session.create",
          targetSessionId: workspaceHandle,
          payload: redactPayload("session.create", boundRequestWithIntent),
          createIntent: storedCreateIntent,
          state: "queued",
          attempts: 0,
          maxAttempts: 3,
          createdAt: boundIssuedAt,
        })
        .returning();

      const bindingId = await persistSessionIsolation(tx, insertedCommand);

      expect(bindingId).toBeTruthy();
      await assertCurrentSessionIsolation(
        tx,
        assignmentRow,
        insertedCommand,
        boundRequestWithIntent,
      );
    });
  } finally {
    resetResolverForTests();
  }
}, 120_000);

it("P1-07 launches protected company specialist with platform_mcp via transactional bindCredentials, safe concurrent replay, and credential verification", async () => {
  const { database, db, root } = await startMcpCase("ms-p107-company.");

  try {
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
    vi.stubEnv("MAISTER_API_BASE_URL", "https://maister.invalid");
    const homeDir = join(root, "home");

    await mkdir(homeDir, { mode: 0o700 });
    vi.stubEnv("HOME", homeDir);

    const user = await insertActivePrincipal(db, { role: "member" });
    const existingCompanies = await db.select().from(companies).limit(1);
    const company =
      existingCompanies[0] ??
      (await db.insert(companies).values({}).returning())[0]!;
    const storeId = randomUUID();
    const bootId = randomUUID();
    const hostKey = "eh_" + "7".repeat(32);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:4311");
    const seededHost = await seedLocalHost(database.db, { hostKey, bootId });
    const [initialRunnerRow] = await db
      .insert(platformAcpRunners)
      .values({
        id: `codex-p107-${randomUUID().slice(0, 6)}`,
        adapter: "codex",
        capabilityAgent: "codex",
        model: "gpt-5.4",
        provider: { kind: "openai" },
        env: {},
        permissionPolicy: "default",
        enabled: true,
        readinessStatus: "Ready",
      })
      .returning();

    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: initialRunnerRow.id })
      .onConflictDoNothing();
    await db
      .update(platformRuntimeSettings)
      .set({
        defaultRunnerId: initialRunnerRow.id,
        isolationAdmissionState: "active",
        isolationRevision: 1n,
        isolationPolicy: {
          required: true,
          workspace: "none",
          network: "none",
          mcpIds: ["maister"],
        },
      })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const [runnerRow] = await db
      .update(platformAcpRunners)
      .set({
        isolationRevision: 1n,
        isolationPolicy: {
          required: true,
          workspace: "none",
          network: "none",
          mcpIds: ["maister"],
        },
      })
      .where(eq(platformAcpRunners.id, initialRunnerRow.id))
      .returning();
    const runner = snapshotRunner(runnerCatalogEntry(runnerRow));

    const observedAt = new Date().toISOString();
    const [updatedHost] = await db
      .update(executionHosts)
      .set({
        capabilities: {
          directProjectRunners: {
            checkedAt: observedAt,
            revisions: { [runner.id]: projectRunnerRevision(runnerRow) },
          },
          capabilityEvidence: {
            evidenceVersion: 1,
            sourceMode: "direct",
            storeId,
            bootId,
            observedAt,
          },
          dataPlane: {
            version: "execution-host-data-plane.v1",
            eventStream: true,
            asyncPrompt: true,
            runtimeObjects: true,
          },
          workspaceProtocol: [1],
          operationalWorkspace: {
            version: 1,
            diagnosticArchive: true,
            worktreeBranch: false,
            companyWorkspace: true,
          },
          isolation: {
            version: 1,
            hostKey,
            storeId,
            bootId,
            build: "fixture",
            os: "darwin",
            osVersion: "26.6.2",
            arch: "arm64",
            driver: "darwin_seatbelt",
            driverVersion: "1",
            profiles: [
              {
                workloadClass: "acp_session",
                workspace: "none",
                network: "none",
                hardLimits: [],
                projectRunMcp: true,
              },
            ],
          },
        },
      })
      .where(eq(executionHosts.id, seededHost.id))
      .returning();

    const pkg = await seedCompanySpecialistPackage({
      db,
      companyId: company.id,
      actorId: user.id,
      runnerId: runner.id,
    });

    const specAssignment = await pkg.createAssignment();
    const fake = createFakeExecutionHost({
      hostKey,
      bootId,
      storeId,
    });
    const preflightHosts = createExecutionHosts({
      db,
      transport: {
        ...fake.transport,
        diagnostics: async () => ({
          kind: "ready" as const,
          diagnostics: {
            ok: true,
            hostKey,
            adapters: {
              codex: { available: true, version: "1.0.0" },
            },
            readOnlyProcess: { available: true, mechanism: "sandbox-exec" },
          } as never,
        }),
      } as never,
    });

    primeResolverForTests(updatedHost);

    // R2-09: reserve through the production company launch entry point so
    // `reserveAddressedCompanyWorkspace` -> `reserveHostWorkspace` ->
    // `assertProtectedWorkspacePreflight` runs with the agent companion inventory.
    const { runId } = await reserveCompanyAgentRun(
      db,
      user.id,
      {
        companyId: company.id,
        assignmentId: specAssignment.assignmentId,
        assignmentRevision: 1,
        inputRevision: 1,
        bindingId: pkg.bindingId,
        bindingRevision: 1,
        triggerSource: "manual",
      },
      preflightHosts,
    );
    const [execAssignment] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, runId));

    if (!execAssignment) throw new Error("Expected company execution assignment");
    const assignmentId = execAssignment.id;

    // Verify the production reservation actually created the host-owned
    // company workspace, input capture, operational resource, and prepare command.
    const [reservedWorkspace] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId));
    const [reservedResource] = await db
      .select()
      .from(operationalWorkspaceResources)
      .where(eq(operationalWorkspaceResources.runId, runId));
    const reservedCommands = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.runId, runId));

    expect(reservedWorkspace).toMatchObject({
      runId,
      companyId: company.id,
      executionHostId: updatedHost.id,
      preparationAssignmentId: assignmentId,
      ownershipKind: "host_owned",
    });
    expect(reservedResource).toMatchObject({
      runId,
      ownerKind: "company",
      companyId: company.id,
      workspaceId: reservedWorkspace!.id,
      executionHostId: updatedHost.id,
      hostStoreId: storeId,
    });
    expect(reservedCommands.map((c) => c.kind)).toContain("workspace.prepare");

    // Negative control: omitting `agentCompanions` on a protected company Run
    // MUST still be refused by `assertProtectedWorkspacePreflight`.
    await expect(
      db.transaction((tx) =>
        reserveAddressedCompanyWorkspace(tx, {
          runId,
          companyId: company.id,
          host: updatedHost,
          assignment: execAssignment,
        }),
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "isolation_unavailable", companion: "platform_mcp" },
    });

    const workspaceHandle = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );
    const workspaceRowId = reservedWorkspace!.id;
    const resourceId = reservedResource!.id;
    const baseline = {
      version: 3 as const,
      generation: 1,
      resourceKind: "plain_directory" as const,
      observationId: randomUUID(),
      baselineDigest: "b".repeat(64),
      sourceDigest: "c".repeat(64),
      sourceEntryCount: 0,
      materializationDigest: null,
      contextVectorDigest: null,
      owner: {
        kind: "execution_host" as const,
        scopeKind: "company" as const,
        scopeId: company.id,
        executionHostId: updatedHost.id,
        hostStoreId: storeId,
        workspaceId: workspaceRowId,
        workspaceHandle,
        workspaceGeneration: 1,
        resourceId,
      },
      head: null,
      branch: null,
      gitIdentity: null,
      indexDigest: null,
      indexContentDigest: null,
      historyDigest: null,
      gitConfigDigest: null,
      worktreeConfigDigest: null,
      refs: {},
      capturedAt: observedAt,
    };

    // Simulate supervisor completion of `workspace.prepare` + `workspace.integrity.advance`
    // against the production-reserved workspace and operational resource rows.
    await db.transaction(async (tx) => {
      await tx
        .update(executionAssignments)
        .set({ executionWorkspaceId: workspaceHandle })
        .where(eq(executionAssignments.id, assignmentId));
      await tx
        .update(workspaces)
        .set({
          executionWorkspaceId: workspaceHandle,
          workspaceMaterializationGeneration: 1,
        })
        .where(eq(workspaces.id, workspaceRowId));
      await tx
        .update(operationalWorkspaceResources)
        .set({ executionWorkspaceId: workspaceHandle })
        .where(eq(operationalWorkspaceResources.id, resourceId));
      const obsCommandId = randomUUID();

      await tx.insert(executionCommands).values({
        id: obsCommandId,
        executionAssignmentId: assignmentId,
        runId,
        assignmentEpoch: 1,
        executionHostId: updatedHost.id,
        kind: "workspace.integrity.advance",
        targetSessionId: workspaceHandle,
        payload: {
          stage: "advance",
          workspaceGeneration: 1,
          attempt: 1,
          limits: { digest: "e".repeat(64) },
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: "a".repeat(64),
          materializationDigest: "b".repeat(64),
        },
        state: "succeeded",
        attempts: 1,
        maxAttempts: 1,
        completedAt: new Date(observedAt),
      });
      await tx.insert(operationalIntegrityObservations).values({
        id: baseline.observationId,
        runId,
        resourceId,
        commandId: obsCommandId,
        assignmentId,
        assignmentEpoch: 1,
        executionHostId: updatedHost.id,
        hostStoreId: storeId,
        bootId,
        stage: "advance",
        verifyPhase: null,
        attempt: 1,
        priorGeneration: 0,
        generation: 1,
        baselineDigest: baseline.baselineDigest,
        materializationDigest: null,
        contextVectorDigest: null,
        limitsSnapshot: {},
        limitsDigest: "e".repeat(64),
        verdict: "clean",
        integrityLimit: null,
        counters: {},
        receiptDigest: "f".repeat(64),
        outboxSequence: 1n,
        observedAt: new Date(observedAt),
      });
      await tx
        .update(runs)
        .set({
          status: "Running",
          operationalIntegrityBaseline: baseline as never,
        })
        .where(eq(runs.id, runId));
    });

    const [assignmentRow] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, assignmentId));
    const turn = await db.transaction((tx) =>
      admitAgentGenerationTurn(tx, {
        runId,
        assignmentId: assignmentRow.id,
        variant: "initial",
        prompt: "Inspect authorized stand state",
      }),
    );

    const capturedPayloads: CreateSessionPayload[] = [];
    const executionId = randomUUID();
    const hostSessionId = randomUUID();
    const fakeTransport = {
      ...fake.transport,
      async capabilities() {
        return {
          hostKey,
          bootId,
          storeId,
          dataPlaneVersion: "execution-host-data-plane.v1" as const,
          eventStream: true,
          asyncPrompt: true,
          runtimeObjects: true,
          workspaceProtocol: [1] as const,
          operationalWorkspace: updatedHost.capabilities.operationalWorkspace,
          isolation: updatedHost.capabilities.isolation,
          limits: {
            maxEventBytes: 1_048_576,
            maxObjectBytes: 26_214_400,
            maxReplayBatch: 500,
          },
        };
      },
      async createSession(envelope: { payload: CreateSessionPayload }) {
        capturedPayloads.push(envelope.payload);
        const appliedIntent = envelope.payload.isolationIntent;

        if (!appliedIntent) throw new Error("Expected isolationIntent on wire");

        return {
          sessionId: hostSessionId,
          acpSessionId: "acp-co-p107",
          steeringSupported: false,
          isolationApplied: {
            version: 1 as const,
            owner: appliedIntent.owner,
            target: appliedIntent.target,
            policyDigest: appliedIntent.policyDigest,
            authorityDigest: appliedIntent.authorityDigest,
            executionId,
            hostSessionId,
            driver: "darwin_seatbelt" as const,
            class: "isolated" as const,
            appliedAt: new Date().toISOString(),
          },
        };
      },
    };

    const hosts = createExecutionHosts({
      db,
      transport: fakeTransport as never,
    });
    primeResolverForTests(updatedHost);
    const client = await hosts.forAssignment(assignmentRow);
    const owner = {
      variant: "agent" as const,
      turnId: turn.id,
      promptOrdinal: turn.ordinal,
    };
    const basePayload = {
      stepId: "agent",
      sessionName: "default",
      agentKind: "operational" as const,
      readOnlySession: true,
      executor: runnerExecutorInput(runner),
      runner: runnerSupervisorInput({ snapshot: runner }),
      mcpServers: [],
    };
    let bindCalls = 0;
    const bindCredentials = async (tx: Db) => {
      bindCalls += 1;
      const cred = await retainCompanyAgentSessionCredential(tx, runId);
      const srv = await agentFacadeMcpServerForRun(
        tx,
        runId,
        cred.secret,
        "company",
      );

      return srv ? [srv] : [];
    };

    // Race two concurrent callers through production createOwnedSession + bindCredentials.
    // Exactly one caller wins election and invokes bindCredentials; the concurrent
    // loser either awaits `SessionCreatePending` while the winner is delivering or
    // reads the identical settled result without minting a second credential.
    const settled = await Promise.allSettled([
      client.createOwnedSession(owner, async () => basePayload, {
        bindCredentials,
      }),
      client.createOwnedSession(owner, async () => basePayload, {
        bindCredentials,
      }),
    ]);
    const fulfilled = settled.filter(
      (
        entry,
      ): entry is PromiseFulfilledResult<
        Awaited<ReturnType<typeof client.createOwnedSession>>
      > => entry.status === "fulfilled",
    );
    const rejected = settled.filter(
      (entry): entry is PromiseRejectedResult => entry.status === "rejected",
    );

    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const pending of rejected) {
      expect(pending.reason).toMatchObject({
        details: { reason: "session_create_pending" },
      });
    }
    const r1 = fulfilled[0]!.value;

    // Subsequent replay with the same owner returns the exact settled result
    // without calling bindCredentials or sending another POST /sessions.
    const r2 = await client.createOwnedSession(owner, async () => basePayload, {
      bindCredentials,
    });

    expect(r1.sessionId).toBe(hostSessionId);
    expect(r2).toEqual(r1);
    expect(bindCalls).toBe(1);
    expect(capturedPayloads).toHaveLength(1);

    const sent = capturedPayloads[0]!;
    const facade = sent.mcpServers?.[0];

    expect(sent.isolationIntent?.policy.mcpIds).toEqual(["maister"]);
    expect(facade).toMatchObject({
      name: "maister",
      platformOrigin: "maister_facade",
      transport: "stdio",
      env: {
        MAISTER_API_BASE_URL: "https://maister.invalid",
        MAISTER_MCP_TOOLSET: "company",
      },
    });
    expect("command" in (facade ?? {})).toBe(false);
    expect("args" in (facade ?? {})).toBe(false);

    const tokenSecret = facade?.env?.MAISTER_PROJECT_TOKEN;

    expect(typeof tokenSecret).toBe("string");
    expect(
      await ownsCompanyFacadeToken(
        db,
        { runId, companyId: company.id, agentId: pkg.agentId },
        tokenSecret!,
      ),
    ).toBe(true);
    expect(
      await ownsCompanyFacadeToken(
        db,
        { runId, companyId: randomUUID(), agentId: pkg.agentId },
        tokenSecret!,
      ),
    ).toBe(false);

    const tokens = await db
      .select()
      .from(projectTokens)
      .where(eq(projectTokens.company_run_id, runId));

    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.revoked_at).toBeNull();

    // Replay after settlement must never re-invoke preparePayload or
    // bindCredentials; it returns the original settled session verbatim.
    const replayPrepare = vi.fn(async () => ({
      ...basePayload,
      stepId: "other-step",
    }));
    const r3 = await client.createOwnedSession(owner, replayPrepare, {
      bindCredentials,
    });

    expect(r3).toEqual(r1);
    expect(replayPrepare).not.toHaveBeenCalled();
    expect(bindCalls).toBe(1);
    expect(capturedPayloads).toHaveLength(1);

    const [binding] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.runId, runId));

    expect(binding).toMatchObject({
      ownerKind: "acp_session",
      state: "applied",
      executionId,
    });
  } finally {
    resetResolverForTests();
  }
}, 120_000);
