import type { Db } from "@/lib/execution-host/db";
import type { EffectiveIsolationPolicy } from "../../../../runtime/isolation-access-policy";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { expect, it } from "vitest";

import { isolationPolicyDigest } from "../../../../runtime/isolation-access-policy";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  capabilityImports,
  executionCommands,
  executionHosts,
  flowRevisions,
  platformAcpRunners,
  platformRuntimeSettings,
  projectHostOperations,
  projects,
  runs,
} from "@/lib/db/schema";
import { mintPlacement } from "@/lib/execution-host/placement";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import {
  seedLocalHost,
  seedProjectRow,
} from "@/test-support/execution-host-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";

const execute = promisify(execFile);

it("IT-EDGE-ISO-17 blocks required unqualified setup before reserving or starting a workspace effect", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "protected_first_effect",
  });
  const root = await mkdtempReal("protected-first-effect-");

  try {
    await declareCurrentTestDatabaseWriter(database);
    const db: Db = database.db;
    const project = await seedProjectRow(database.db);
    const identity = await seedLocalHost(database.db);
    const [host] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, identity.id));

    expect(host?.kind).toBe("local_direct");
    const runnerId = "protected-offline-codex";

    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton" })
      .onConflictDoNothing();
    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "active" })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    await db
      .update(projects)
      .set({
        isolationRevision: 1n,
        isolationPolicy: { required: true, network: "none" },
      })
      .where(eq(projects.id, project.id));
    const runId = randomUUID();
    const policy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "none",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      limits: {
        timeoutMs: 1000,
        memoryBytes: 1_073_741_824,
        processes: 32,
        cpuMillicores: 1000,
      },
      hardLimits: [],
    };
    const isolationDecisions = {
      slots: [
        {
          version: 1,
          slot: "default",
          runnerId,
          required: true,
          policy,
          policyDigest: isolationPolicyDigest(policy),
          sourceRevisions: {
            platform: 0,
            project: { id: project.id, revision: 1 },
            runner: { id: runnerId, revision: 0 },
            authorityDigest: "a".repeat(64),
          },
        },
      ],
      workspace: null,
    } as const;

    await db.insert(runs).values({
      id: runId,
      projectId: project.id,
      runKind: "agent",
      agentWorkspace: "none",
      status: "Pending",
      flowVersion: "fixture",
      isolationCaptureVersion: 1,
      isolationDecisions,
    });
    const script = join(root, "setup.sh");
    const control = join(root, "control-started");
    const marker = join(root, "setup-started");

    await writeFile(script, 'printf started > "$1"\n');
    await execute("/bin/sh", [script, control]);
    await expect(access(control)).resolves.toBeUndefined();

    const flowRevisionId = randomUUID();
    const flowRunId = randomUUID();

    await db.insert(flowRevisions).values({
      id: flowRevisionId,
      flowRefId: "offline-fixture",
      source: root,
      versionLabel: "v1",
      resolvedRevision: "a".repeat(40),
      manifestDigest: "b".repeat(64),
      manifest: { schemaVersion: 1, name: "Offline test", setup: "setup.sh" },
      schemaVersion: 1,
      installedPath: root,
      packageStatus: "Installed",
      execTrust: "trusted",
      setupStatus: "pending",
    });
    await db.insert(runs).values({
      id: flowRunId,
      projectId: project.id,
      runKind: "flow",
      status: "Pending",
      flowVersion: "fixture",
      flowRevisionId,
      isolationCaptureVersion: 1,
      isolationDecisions,
    });
    const reserveFlow = () =>
      db.transaction(async (tx) => {
        const assignment = await mintPlacement(tx, {
          runId: flowRunId,
          host,
          reason: "launch",
        });

        await reserveHostWorkspace(
          tx,
          { assignment, host },
          { projectId: project.id, branch: "flow-fixture" },
          { mode: "emptyDirectory", inputDigest: "c".repeat(64) },
          [],
          { flowSetupRevisionId: flowRevisionId },
        );
      });

    await expect(
      reserveFlow().then(() => execute("/bin/sh", [script, marker])),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "isolation_unavailable", companion: "flow_setup" },
    });
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(eq(executionCommands.runId, flowRunId)),
    ).toEqual([]);

    const setup = randomUUID();

    await db.insert(capabilityImports).values({
      id: setup,
      projectId: project.id,
      capabilityRefId: "protected-setup",
      source: "local",
      versionTag: "v1",
      resolvedRevision: "a".repeat(40),
      manifestDigest: "a".repeat(64),
      manifest: {},
      installedPath: root,
      packageStatus: "Installed",
      trustStatus: "trusted",
      setupStatus: "pending",
    });

    const reserve = () =>
      db.transaction(async (tx) => {
        const assignment = await mintPlacement(tx, {
          runId,
          host,
          reason: "launch",
        });

        await reserveHostWorkspace(
          tx,
          { assignment, host },
          { projectId: project.id, branch: "offline-fixture" },
          { mode: "emptyDirectory", inputDigest: "b".repeat(64) },
          [],
          {
            agentCompanions: {
              platformMcp: false,
              selectedMcp: false,
              packageCode: false,
            },
          },
        );
      });

    await expect(
      reserve().then(() => execute("/bin/sh", [script, marker])),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: {
        reason: "isolation_unavailable",
        companion: "dependency_setup",
      },
    });
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await db
        .select({ id: projectHostOperations.id })
        .from(projectHostOperations)
        .where(eq(projectHostOperations.projectId, project.id)),
    ).toEqual([]);
    expect(
      await db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(eq(executionCommands.runId, runId)),
    ).toEqual([]);

    await db.delete(capabilityImports).where(eq(capabilityImports.id, setup));
    await expect(reserve()).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "isolation_unavailable", companion: "runner_smoke" },
    });
  } finally {
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
