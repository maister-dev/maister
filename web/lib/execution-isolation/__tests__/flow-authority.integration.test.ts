import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchSettingsV2Snapshot } from "@/lib/tasks/launch-types";

import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { eq } from "drizzle-orm";
import { expect, it } from "vitest";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { retryDigest } from "@/lib/agents/retry-guards";
import { flowYamlV1Schema } from "@/lib/config.schema";
import {
  capabilityRecords,
  flows,
  flowRevisions,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  tasks,
  taskLaunchIntents,
  taskLaunchRequests,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { offlineAgentIsolationDecision } from "@/lib/execution-isolation/agent-authority";
import {
  rereadTaskFlowIsolationAuthority,
  resolveOfflineFlowAuthority,
} from "@/lib/execution-isolation/flow-authority";
import { manifestDigest } from "@/lib/flows/digest";
import { captureTaskLaunchFlowAssetsFromRevision } from "@/lib/tasks/launch-flow-assets";
import { taskIsolationWitness } from "@/lib/tasks/launch-isolation-capture";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";

it("IT-EDGE-ISO-19 reopens the pinned no-helper Flow and rejects changed assets, runner and policy", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "offline_flow_authority",
  });
  const root = await mkdtempReal("offline-flow-authority-");

  try {
    await declareCurrentTestDatabaseWriter(database);
    const db = database.db as unknown as Db;
    const fixture = await seedTaskLaunchFixture(database, root);
    const host = await seedLocalHost(database.db);
    const [flow] = await db
      .select()
      .from(flows)
      .where(eq(flows.id, fixture.flowId));
    const manifest = flowYamlV1Schema.parse({
      schemaVersion: 1,
      name: "Offline repair",
      compat: { engine_min: "3.18.0" },
      ambient_memory_enabled: false,
      sessions: { default: { runner: { capability_agent: "codex" } } },
      nodes: [
        {
          id: "author",
          type: "ai_coding",
          session: "default",
          action: { prompt: "Write a revision of the fixture." },
          settings: { workspaceAccess: "write", mcps: [] },
          output: {
            produces: [{ id: "edit", kind: "generic_file", path: "edit.txt" }],
            repair: { enabled: true, max_turns: 2 },
          },
        },
      ],
    });
    const asset = join(flow.installedPath, "flow.yaml");

    await writeFile(asset, JSON.stringify(manifest));
    const [revision] = await db
      .update(flowRevisions)
      .set({ manifest, manifestDigest: manifestDigest(manifest) })
      .where(eq(flowRevisions.id, flow.enabledRevisionId!))
      .returning();

    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "active" });
    const [project] = await db
      .update(projects)
      .set({
        isolationRevision: 1n,
        isolationPolicy: { required: true, network: "none" },
      })
      .where(eq(projects.id, fixture.projectId))
      .returning();
    const [runnerRow] = await db
      .update(platformAcpRunners)
      .set({
        provider: { kind: "openai" },
        env: {},
        permissionPolicy: "default",
      })
      .where(eq(platformAcpRunners.id, fixture.runnerId))
      .returning();
    const runner = snapshotRunner(runnerCatalogEntry(runnerRow));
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
    const authority = resolveOfflineFlowAuthority({
      projectId: project.id,
      flowId: flow.id,
      revision,
      manifest,
      flowAssets,
      runner,
      sessionName: "default",
      resolvedCapabilitySet,
      executionPolicy,
    });
    const slot = offlineAgentIsolationDecision(
      await readRunnerIsolationSettings(
        {
          projectId: project.id,
          runnerIds: [runner.id],
        },
        db,
      ),
      {
        slotKey: "default",
        workspace: "worktree",
        runner,
        authorization: authority,
        executionPolicy,
      },
    );

    if (!slot?.required)
      throw new Error("Fixture requires isolated Flow authority");
    const [task] = await db
      .insert(tasks)
      .values({
        id: randomUUID(),
        projectId: project.id,
        number: 1,
        title: "Repair",
        prompt: "Write the requested edit.",
      })
      .returning();
    const owner = {
      id: randomUUID(),
      projectId: project.id,
      taskId: task.id,
      principalKind: "session_user",
      principalId: fixture.userId,
      operation: "launch",
      reservationLane: "ordinary",
      requestKey: randomUUID(),
      payloadDigest: "a".repeat(64),
    } as const;
    const baseCommit = "a".repeat(40);
    const requestedAt = new Date();
    const sourceRevision = project.executionHostSourceRevision.toString();
    const { provider: _provider, env: _env, ...runnerSnapshot } = runner;

    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.insert(taskLaunchRequests).values({
        ...owner,
        state: "pending_source",
        stateVersion: 1n,
        isolationCaptureVersion: 1,
        policyVersion: 2,
        policyKind: "pinned",
        policyHostId: host.id,
        requestedAt,
        sourceDeadline: new Date(requestedAt.getTime() + 60_000),
        requestWitness: {
          metadataToken: "a".repeat(64),
          sourceRevision,
          isolation: taskIsolationWitness({ slots: [slot], workspace: null }),
        },
      });
      await tx
        .update(taskLaunchRequests)
        .set({
          state: "accepted",
          stateVersion: 2n,
          sourceWitness: {
            commit: baseCommit,
            hostId: host.id,
            sourceRevision,
            binding: null,
          },
        })
        .where(eq(taskLaunchRequests.id, owner.id));
      await tx.insert(taskLaunchIntents).values({
        ...owner,
        isolationCaptureVersion: 1,
        actorUserId: fixture.userId,
        launchSource: "api",
        basis: { kind: "manual", userId: fixture.userId },
        taskRevision: task.revision,
        inputRevision: task.qualificationInputRevision,
        inputDigest: "b".repeat(64),
        settingsDigest: "c".repeat(64),
        dueAt: requestedAt,
        requestedExecutionHostId: host.id,
        effectiveExecutionHostId: host.id,
        executionHostProvenance: "explicit",
        executionHostEligibilityRevision: "d".repeat(64),
        inputSnapshot: {
          version: 2,
          projectId: project.id,
          taskId: task.id,
          number: 1,
          title: task.title,
          prompt: task.prompt,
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
          flowId: flow.id,
          flowRefId: flow.flowRefId,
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
          baseCommit,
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
      });
    });
    const read = () =>
      rereadTaskFlowIsolationAuthority(db, {
        kind: "task_intent",
        id: owner.id,
      });

    expect(await read()).toMatchObject({ ...authority, runner });
    const defaultMcpId = randomUUID();

    await db.insert(capabilityRecords).values({
      id: defaultMcpId,
      projectId: project.id,
      capabilityRefId: "implicit-mcp",
      kind: "mcp",
      label: "Implicit fixture server",
      source: "project",
      agents: ["codex"],
      selectedByDefault: true,
    });
    expect(await read()).toBeNull();
    await db
      .update(capabilityRecords)
      .set({ disabledAt: new Date() })
      .where(eq(capabilityRecords.id, defaultMcpId));
    expect(await read()).toMatchObject({ ...authority, runner });
    await writeFile(asset, "changed captured bytes");
    expect(await read()).toBeNull();
    await writeFile(asset, JSON.stringify(manifest));
    await db
      .update(platformAcpRunners)
      .set({ env: { EXTRA: "env:UNREVIEWED" } })
      .where(eq(platformAcpRunners.id, runner.id));
    expect(await read()).toBeNull();
    await db
      .update(platformAcpRunners)
      .set({ env: {} })
      .where(eq(platformAcpRunners.id, runner.id));
    await db
      .update(projects)
      .set({ isolationRevision: 2n })
      .where(eq(projects.id, project.id));
    expect(await read()).toBeNull();
  } finally {
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
