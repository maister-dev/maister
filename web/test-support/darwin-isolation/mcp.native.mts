import type { ExecutionHost } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { CreateSessionPayload } from "@/lib/execution-host/contracts";
import type { TaskLaunchSettingsV2Snapshot } from "@/lib/tasks/launch-types";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";

import { GET as readTasks } from "@/app/api/v1/ext/projects/[slug]/tasks/route";
import { POST as launch } from "@/app/api/task-launch-intents/route";
import { GET as options } from "@/app/api/task-launch-intents/options/route";
import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { runnerExecutorInput, runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { issueAgentRunToken, issueCompanyAgentRunToken, issueFlowQuestionNodeToken } from "@/lib/agents/tokens";
import { retryDigest } from "@/lib/agents/retry-guards";
import { flowYamlV1Schema } from "@/lib/config.schema";
import { closeDb } from "@/lib/db/client";
import {
  companies,
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  executionRuntimeObjects,
  flows,
  flowRevisions,
  mediaPublications,
  nodeAttempts,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
  users,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { isMaisterError } from "@/lib/errors";
import { readQualifiedIsolationCapability } from "@/lib/execution-host/capability-evidence";
import { storeCreateIntent } from "@/lib/execution-host/create-intent";
import { redactPayload } from "@/lib/execution-host/redact";
import {
  assertCurrentSessionIsolation,
  buildOfflineSessionIntent,
  persistSessionIsolation,
} from "@/lib/execution-host/session-isolation";
import { asAssignmentId, asCommandId, asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { offlineAgentIsolationDecision } from "@/lib/execution-isolation/agent-authority";
import {
  rereadTaskFlowIsolationAuthority,
  resolveOfflineFlowAuthority,
} from "@/lib/execution-isolation/flow-authority";
import {
  matchesCompanyFacade,
  matchesFlowNodeAskFacade,
  ownsCompanyFacadeToken,
  ownsFlowNodeFacadeToken,
} from "@/lib/execution-isolation/project-facade";
import { manifestDigest } from "@/lib/flows/digest";
import { pinStructuredAskAuthorMedia } from "@/lib/services/structured-ask-media";
import {
  captureTaskLaunchFlowAssetsFromRevision,
  prepareTaskLaunchFlowAssets,
} from "@/lib/tasks/launch-flow-assets";
import { taskIsolationWitness } from "@/lib/tasks/launch-isolation-capture";
import {
  TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE,
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { seedProjectFacadeAgentProject } from "@/test-support/offline-agent-admission";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";
import { seedCompanySpecialistPackage } from "@/test-support/remote-company";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import { canonicalCommandJson } from "../../../runtime/command-json";

import { withNativeBoardHost } from "./board-host.mts";
import { verifyNativeRetirement } from "./retirement.mts";

const execute = promisify(execFile);
const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({
  auth: async () => ({ user: { id: session.userId } }),
}));

async function openFixtureWeb(root: string) {
  const keyPath = join(root, "web.key");
  const certificatePath = join(root, "web.pem");
  const config = join(root, "tls.cnf");
  await writeFile(config, `[req]
prompt = no
distinguished_name = name
x509_extensions = fixture
[name]
CN = MAIster project MCP fixture
[fixture]
basicConstraints = critical,CA:true
keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1
`, { mode: 0o600 });
  await execute("/usr/bin/openssl", [
    "req", "-new", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1",
    "-config", config, "-keyout", keyPath, "-out", certificatePath,
  ]);
  const [key, certificate] = await Promise.all([
    readFile(keyPath), readFile(certificatePath, "utf8"),
  ]);
  await unlink(keyPath);
  const gitRepository = join(root, "repository.git");
  const gitRequests: string[] = [];
  const calls: { path: string; status: number }[] = [];
  const errors: unknown[] = [];
  const server = createServer({ key, cert: certificate }, (request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "https://" + request.headers.host);
      const gitFile = /^\/repository\.git\/(HEAD|info\/refs|objects\/(?:[a-f0-9]{2}\/[a-f0-9]{38}|info\/packs|pack\/pack-[a-f0-9]{40}\.(?:pack|idx)))$/u.exec(url.pathname);
      if (request.method === "GET" && gitFile) {
        const file = await readFile(join(gitRepository, gitFile[1])).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (file === null) {
          response.writeHead(404).end();
          return;
        }
        gitRequests.push(gitFile[1]);
        response.writeHead(200, {
          "content-type": gitFile[1] === "info/refs" ? "text/plain" : "application/octet-stream",
        }).end(file);
        return;
      }
      const match = /^\/api\/v1\/ext\/projects\/([a-f0-9-]+)\/tasks$/u.exec(url.pathname);
      if (request.method !== "GET" || !match) {
        calls.push({ path: url.pathname, status: 404 });
        response.writeHead(404).end();
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string") headers.set(name, value);
      }
      const result = await readTasks(new NextRequest(url, { headers }), {
        params: Promise.resolve({ slug: match[1] }),
      });
      calls.push({ path: url.pathname, status: result.status });
      response.writeHead(result.status, { "content-type": "application/json" })
        .end(await result.text());
    })().catch((error: unknown) => {
      errors.push(error);
      response.writeHead(500).end();
    });
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected fixture HTTPS port");
    const origin = `https://127.0.0.1:${address.port}`;
    return {
      origin,
      gitLocator: origin + "/repository.git",
      certificate, certificatePath, calls, errors, gitRequests,
      async publishRepository(repo: string) {
        await execute("git", ["clone", "--bare", "--", repo, gitRepository]);
        await execute("git", ["-C", gitRepository, "update-server-info"]);
      },
      async close() {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  } catch (error) {
    server.close();
    throw error;
  }
}

it("launches a protected assigned project Run with a native scoped MCP facade", async () => {
  const root = await realpath(await mkdtemp("/tmp/ms-project-mcp."));
  let server: Awaited<ReturnType<typeof openFixtureWeb>> | undefined;
  try {
    const web = await openFixtureWeb(root);
    server = web;
    await withNativeBoardHost("native_project_mcp", async (database, boardRoot) => {
      const fixture = await seedProjectFacadeAgentProject(database, boardRoot);
      await web.publishRepository(fixture.repo);
      const gitHome = join(boardRoot, "git-home");
      await mkdir(gitHome, { mode: 0o700 });
      await execute("git", ["config", "--file", join(gitHome, ".gitconfig"),
        "http.sslCAInfo", web.certificatePath]);
      vi.stubEnv("HOME", gitHome);
      await execute("git", ["ls-remote", "--refs", "--heads", "--", web.gitLocator, "refs/heads/main"]);
      web.gitRequests.length = 0;
      await database.db.update(platformRuntimeSettings).set({
        isolationRevision: 1n,
        isolationPolicy: { mcpIds: ["maister"] },
      }).where(eq(platformRuntimeSettings.id, "singleton"));
      return fixture;
    }, async ({ db, host, project, executionHostId, runUntilReview }) => {
      const [platform] = await db.select({ policy: platformRuntimeSettings.isolationPolicy })
        .from(platformRuntimeSettings).where(eq(platformRuntimeSettings.id, "singleton"));
      expect(platform?.policy).toMatchObject({ mcpIds: ["maister"] });
      session.userId = project.userId;
      const placement = { kind: "pinned", executionHostId };
      const url = "http://localhost/api/task-launch-intents";
      const query = new URLSearchParams({
        taskId: project.taskId, ...project.selection, placement: "pinned", executionHostId,
      });
      const previewResponse = await options(new Request(url + "/options?" + query, {
        headers: { Accept: TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE + ", application/json" },
      }));
      const preview = await previewResponse.json();
      expect({ status: previewResponse.status, preview }, JSON.stringify(preview.isolation)).toMatchObject({
        status: 200,
        preview: {
          placementV2: placement,
          isolation: { slots: [{ class: "isolated", eligible: true }] },
        },
      });
      const submitted = await launch(new Request(url, {
        method: "POST",
        headers: {
          Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
          "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
          Origin: "http://localhost",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({
          taskId: project.taskId, ...project.selection, placement,
          expectedTaskRevision: preview.taskRevision,
          expectedSettingsToken: preview.settingsToken,
        }),
      }));
      const response = await submitted.json();
      expect({ status: submitted.status, response }).toMatchObject({ status: 202 });
      const { requestId } = taskLaunchV2ReceiptSchema.parse(response);
      const runId = await runUntilReview(requestId);
      expect(web.errors).toEqual([]);
      expect(web.gitRequests).toContain("info/refs");
      expect(web.calls).toEqual([
        { path: `/api/v1/ext/projects/${project.projectId}/tasks`, status: 200 },
      ]);
      const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
      expect(workspace.executionHostId).toBe(executionHostId);
      if (!workspace.executionWorkspaceId) throw new Error("Expected selected native worktree");
      expect(await readFile(join(host.checkoutPath(workspace.executionWorkspaceId), host.offlineEditPath), "utf8"))
        .toBe(host.offlineEdit);

      const [binding] = await db.select().from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.runId, runId));
      if (!binding.executionId) throw new Error("Expected applied isolated project owner");
      await verifyNativeRetirement(db, host, runId);
      const child = host.facadeScope(binding.executionId);
      expect(child).toMatchObject({
        executionId: expect.any(String), phase: "retired", retirementKind: "scope_empty",
      });
      expect(child?.executionId).not.toBe(binding.executionId);
    }, { projectMcp: { webOrigin: web.origin, certificate: web.certificate, gitLocator: web.gitLocator } });
  } finally {
    vi.unstubAllEnvs();
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

it("IT-ISO-08 enforces flow-node Ask v2 scoped MCP across checkpoint and refuses project-run credential borrowing", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "iso08_flow_node_ask_v2",
  });
  const root = await realpath(await mkdtemp("/tmp/ms-iso08-flow."));

  try {
    await declareCurrentTestDatabaseWriter(database);
    const db = database.db as unknown as Db;
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
    const fixture = await seedProjectFacadeAgentProject(database, root);
    const storeId = randomUUID();
    const bootId = randomUUID();
    const hostKey = "eh_" + "a".repeat(32);
    const seededHost = await seedLocalHost(database.db, { hostKey, bootId });
    const [taskRow] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
    const [projectFlow] = await db
      .select()
      .from(flows)
      .where(eq(flows.projectId, fixture.projectId))
      .limit(1);
    if (!projectFlow?.enabledRevisionId) throw new Error("Expected seeded project flow");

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
          settings: { workspaceAccess: "write", agent: fixture.agentId, mcps: [] },
          output: {
            produces: [{ id: "edit", kind: "generic_file", path: "edit.txt" }],
            repair: { enabled: true, max_turns: 2 },
          },
        },
      ],
    });
    await writeFile(join(projectFlow.installedPath, "flow.yaml"), JSON.stringify(manifest));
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
    const qualifiedIsolation = readQualifiedIsolationCapability(updatedHost, null);
    if (!qualifiedIsolation) throw new Error("Expected qualified isolation capability");

    const flowAssets = await captureTaskLaunchFlowAssetsFromRevision(revision);
    const executionPolicy = { preset: "supervised" } as const;
    const resolvedCapabilitySet = {
      flowRevisionId: revision.id,
      flowOrigin: "authored",
      capabilities: [],
      mcps: [],
    } as const satisfies NonNullable<TaskLaunchSettingsV2Snapshot["resolvedCapabilitySet"]>;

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
    if (!authority) throw new Error("Expected admitted flow-node Ask v2 authority");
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
    const workspaceHandle = asExecutionWorkspaceId(`ws_${randomUUID().replaceAll("-", "")}`);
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
          sourceWitness: { commit: "a".repeat(40), hostId: seededHost.id, sourceRevision: "1", binding: null },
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
      for (const nextPhase of ["checkout_ready", "materializing", "materialized"] as const) {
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
        nodeType: "ai_coding",
        attempt: 1,
        status: "Running",
      });
    });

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

    const makeRequest = (overrides?: Partial<CreateSessionPayload>, envOverrides?: Record<string, string>): CreateSessionPayload => ({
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
    expect(matchesFlowNodeAskFacade(validRequest.mcpServers ?? [], webOrigin)).toBe(true);
    expect(
      await ownsFlowNodeFacadeToken(
        db,
        { runId, projectId: fixture.projectId, nodeAttemptId: attemptId, assignmentId, promptOrdinal: 1 },
        flowToken.secret,
      ),
    ).toBe(true);

    // Borrowing an agent_run token or changing attempt/ordinal must fail ownership verification.
    expect(
      await ownsFlowNodeFacadeToken(
        db,
        { runId, projectId: fixture.projectId, nodeAttemptId: attemptId, assignmentId, promptOrdinal: 1 },
        borrowedAgentToken.secret,
      ),
    ).toBe(false);
    expect(
      await ownsFlowNodeFacadeToken(
        db,
        { runId, projectId: fixture.projectId, nodeAttemptId: randomUUID(), assignmentId, promptOrdinal: 1 },
        flowToken.secret,
      ),
    ).toBe(false);
    expect(
      await ownsFlowNodeFacadeToken(
        db,
        { runId, projectId: fixture.projectId, nodeAttemptId: attemptId, assignmentId, promptOrdinal: 2 },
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
    expect(
      await rereadTaskFlowIsolationAuthority(db, { kind: "task_intent", id: requestId }),
    ).toBeNull();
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
    expect(reread?.authority.authorityDigest).toBe(authority.authority.authorityDigest);
    expect(reread?.authority.grants.mcpIds).toEqual(["maister"]);

    const persistedPayload: CreateSessionPayload & { isolationIntent: typeof intent } = {
      ...validRequest,
      isolationIntent: intent,
    };
    const createIntent = storeCreateIntent({
      envelope: {
        command: { id: commandId, issuedAt: issuedAt.toISOString(), kind: "session.create" },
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
      assertCurrentSessionIsolation(db, assignmentRow, goodCommand, persistedPayload),
    ).resolves.toBeUndefined();

    // Seed an active command + pending binding with borrowed token -> must fail assertCurrentSessionIsolation.
    const badCommandId = asCommandId(randomUUID());
    const badOwner = { variant: "node" as const, nodeAttemptId: attemptId, promptOrdinal: 2 };
    const badRequest = makeRequest(undefined, { MAISTER_PROJECT_TOKEN: borrowedAgentToken.secret });
    const badIntent = buildOfflineSessionIntent({
      ...admission,
      owner: badOwner,
      commandId: badCommandId,
      issuedAt,
      request: badRequest,
    });
    const badPayload: CreateSessionPayload & { isolationIntent: typeof badIntent } = {
      ...badRequest,
      isolationIntent: badIntent,
    };
    const badCreateIntent = storeCreateIntent({
      envelope: {
        command: { id: badCommandId, issuedAt: issuedAt.toISOString(), kind: "session.create" },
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
    vi.unstubAllEnvs();
    await closeDb().catch(() => {});
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

it("IT-ISO-08 enforces company specialist scoped MCP, refuses foreign-owner media, and gates HTTP MCP boundary", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "iso08_company_http_mcp",
  });
  const root = await realpath(await mkdtemp("/tmp/ms-iso08-company."));
  let companyPkgDir: string | undefined;

  try {
    await declareCurrentTestDatabaseWriter(database);
    const db = database.db as unknown as Db;
    vi.stubEnv("MAISTER_RUNTIME_ROOT", join(root, "runtime"));
    const homeDir = join(root, "home");
    await mkdir(homeDir, { mode: 0o700 });
    vi.stubEnv("HOME", homeDir);

    const [user] = await db
      .insert(users)
      .values({ email: `iso08-co-${randomUUID()}@example.test`, accountStatus: "active" })
      .returning();
    const existingCompanies = await db.select().from(companies).limit(1);
    const company = existingCompanies[0] ?? (await db.insert(companies).values({}).returning())[0]!;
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
    companyPkgDir = pkg.tmpDir;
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
    const foreignProject = await seedTaskLaunchFixture(database, join(root, "foreign"));
    const foreignRunId = randomUUID();
    const foreignObjectId = randomUUID();
    const foreignAttachmentId = randomUUID();
    const mediaSha = createHash("sha256").update("foreign-media").digest("hex");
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
                  attachments: [{ kind: "run_attachment", attachmentId: foreignAttachmentId }],
                },
              ],
            },
          ],
        }),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isMaisterError(err) && err.details?.reason === "author_material_unavailable",
    );

    // Declared HTTP MCP boundary in buildOfflineSessionIntent:
    const httpOrigin = "https://http-mcp.maister.invalid:8443";
    const httpMcpServer = {
      name: "declared_http",
      transport: "http" as const,
      url: `${httpOrigin}/mcp`,
    };
    const workspaceHandle = asExecutionWorkspaceId(`ws_${randomUUID().replaceAll("-", "")}`);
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
      limits: { timeoutMs: 30_000, memoryBytes: 1_073_741_824, processes: 16, cpuMillicores: 1_000 },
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
      limits: { timeoutMs: 30_000, memoryBytes: 1_073_741_824, processes: 16, cpuMillicores: 1_000 },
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
      owner: { variant: "agent" as const, turnId: randomUUID(), promptOrdinal: 0 },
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
        request: { ...companyRequestBase, mcpServers: [companyFacade, httpMcpServer] },
      }),
    ).toThrow(/isolation owner/);
    expect(() =>
      buildOfflineSessionIntent({
        ...baseInput,
        allowedEgress: { serviceIds: ["http-mcp"], httpMcpOrigins: ["https://wrong.maister.invalid"] },
        slot: {
          version: 1,
          slot: "default",
          required: true,
          policy: allowlistPolicy,
          policyDigest: isolationPolicyDigest(allowlistPolicy),
          runnerId: runner.id,
          sourceRevisions: revisions,
        },
        request: { ...companyRequestBase, mcpServers: [companyFacade, httpMcpServer] },
      }),
    ).toThrow(/isolation owner/);

    // Explicit allowlist + approved serviceIds + httpMcpOrigins admits the declared HTTP MCP route.
    const allowlistIntent = buildOfflineSessionIntent({
      ...baseInput,
      allowedEgress: { serviceIds: ["http-mcp"], httpMcpOrigins: [httpOrigin] },
      slot: {
        version: 1,
        slot: "default",
        required: true,
        policy: allowlistPolicy,
        policyDigest: isolationPolicyDigest(allowlistPolicy),
        runnerId: runner.id,
        sourceRevisions: revisions,
      },
      request: { ...companyRequestBase, mcpServers: [companyFacade, httpMcpServer] },
    });
    expect(parseIsolationIntent(allowlistIntent).policy.network).toBe("allowlist");
    expect(allowlistIntent.policy.serviceIds).toEqual(["http-mcp"]);
  } finally {
    vi.unstubAllEnvs();
    await closeDb().catch(() => {});
    await database.stop();
    await rm(root, { recursive: true, force: true });
    if (companyPkgDir) await rm(companyPkgDir, { recursive: true, force: true });
  }
}, 120_000);
