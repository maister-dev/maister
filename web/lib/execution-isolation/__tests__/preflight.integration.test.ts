import type { Db } from "@/lib/execution-host/db";
import type { EffectiveIsolationPolicy } from "../../../../runtime/isolation-access-policy";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { isolationPolicyDigest } from "../../../../runtime/isolation-access-policy";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { resolveCompanyExecutionHost } from "@/lib/agents/company-remote-workspace";
import { launchAgentRun } from "@/lib/agents/launch";
import {
  capabilityImports,
  companies,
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
  prepareTaskLaunchRequest,
  schedulerTaskLaunchAuthority,
} from "@/lib/tasks/launch-intent";
import {
  seedLocalHost,
  seedProjectRow,
} from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";

const execute = promisify(execFile);
let template: PostgresTestDbTemplate;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "protected_preflight",
  });
}, 120_000);

afterAll(() => template?.stop());

async function withPreflightCase(
  run: (input: Readonly<{ database: StartedPostgresTestDb; root: string }>) => Promise<void>,
): Promise<void> {
  const { database, resources } = await startIsolationDatabaseCase(template);
  const root = await mkdtempReal("protected-preflight-");

  resources.defer(() => rm(root, { recursive: true, force: true }));
  await run({ database, root });
}

it("blocks uncaptured active and draining launches before host diagnostics", async () => {
  await withPreflightCase(async ({ database, root }) => {
    const { db } = database;
    const fixture = await seedOfflineAgentProject(database, root);
    const preview = await fixture.preview();
    const [company] = await db.select({ id: companies.id }).from(companies);
    const { fake } = await fakeExecutionHosts(db);
    const script = join(root, "diagnostics.sh");
    const marker = join(root, "probe-started");

    if (!company) throw new Error("Expected the installation company");
    await writeFile(script, 'printf started > "$1"\n');
    const unhook = fake.onCall("diagnostics", async () => {
      await execute("/bin/sh", [script, marker]);
    });

    try {
      const companyLaunch = () =>
        resolveCompanyExecutionHost(db, {
          companyId: company.id,
          transport: fake.transport,
        });
      const standalone = () =>
        launchAgentRun({
          db,
          projectId: fixture.projectId,
          agentId: fixture.agentId,
          trigger: { source: "manual" },
        });
      const v1 = () =>
        prepareTaskLaunchRequest(
          db,
          schedulerTaskLaunchAuthority(),
          {
            ...fixture.selection,
            taskId: fixture.taskId,
            expectedTaskRevision: preview.task.revision,
            expectedSettingsToken: preview.metadataToken,
          },
          "uncaptured",
        );

      await companyLaunch();
      await expect(access(marker)).resolves.toBeUndefined();
      await rm(marker);

      // Flow resolves runners after package selection. The prepare writer floor
      // must exclude a required policy on even a single runner before then.
      const runnerPolicy = { required: true, network: "none" } as const;
      const runnerSetting = {
        isolationRevision: 1n,
        isolationPolicy: runnerPolicy,
      };
      const databaseRefusal = {
        cause: { code: "23514", constraint: "isolation_admission_disabled" },
      };
      await expect(
        db.insert(platformAcpRunners).values({
          ...testPlatformRunnerRow(randomUUID(), "codex"),
          ...runnerSetting,
        }),
      ).rejects.toMatchObject(databaseRefusal);
      const requireRunnerIsolation = () =>
        db
          .update(platformAcpRunners)
          .set(runnerSetting)
          .where(eq(platformAcpRunners.id, fixture.runnerId));

      await expect(requireRunnerIsolation()).rejects.toMatchObject(
        databaseRefusal,
      );

      const before = fake.callsOf("diagnostics").length;
      const refusal = {
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      };

      for (const isolationAdmissionState of ["active", "drain"] as const) {
        await db
          .update(platformRuntimeSettings)
          .set({ isolationAdmissionState })
          .where(eq(platformRuntimeSettings.id, "singleton"));
        if (isolationAdmissionState === "active") await requireRunnerIsolation();
        await expect(
          db
            .update(platformRuntimeSettings)
            .set({ isolationAdmissionState: "prepare" })
            .where(eq(platformRuntimeSettings.id, "singleton")),
        ).rejects.toMatchObject({
          cause: { code: "23514", constraint: "isolation_settings_immutable" },
        });
        await expect.soft(companyLaunch()).rejects.toMatchObject(refusal);
        await expect.soft(standalone()).rejects.toMatchObject(refusal);
        await expect.soft(v1()).rejects.toMatchObject(refusal);
      }
      expect(fake.callsOf("diagnostics")).toHaveLength(before);
      await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      unhook();
    }
  });
});

it("IT-EDGE-ISO-17 blocks required unqualified setup before reserving or starting a workspace effect", async () => {
  await withPreflightCase(async ({ database, root }) => {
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
  });
}, 180_000);
