import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { vi } from "vitest";

import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { attachAgent } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import * as fullSchema from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import {
  loadTaskQualificationInput,
  prepareTaskQualification,
} from "@/lib/tasks/qualification";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import type { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import { qualificationFixture } from "@/test-support/task-qualification";

const schema = fullSchema as unknown as Record<string, any>;
const { tasks } = schema;

export type QueueAutoGateContext = Readonly<{
  testDatabase: StartedPostgresTestDb;
  db: NodePgDatabase;
  userId: string;
  tempRoot: string;
  supervisor: Awaited<ReturnType<typeof fakeExecutionHosts>>;
}>;

export function createQueueAutoGateHelpers(getCtx: () => QueueAutoGateContext) {
  const ctx = () => getCtx();
  async function seedAutomaticAgentFixture(
    taskQueueSettings: {
      edgeDrain?: boolean;
      maxInFlightAuto?: number;
      allowAgentAutoLaunch?: boolean;
    } | null,
  ) {
    const projectId = randomUUID();
    const slug = `dar06-${projectId.slice(0, 8)}`;
    const repoPath = await initRepo(path.join(ctx().tempRoot, slug));
    const baseSha = await git(repoPath, "rev-parse", "HEAD");

    const runnerId = `runner-${projectId.slice(0, 8)}`;
    await ctx().db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await ctx().testDatabase.pool.query(
      "INSERT INTO platform_runtime_settings(id, default_runner_id) VALUES ('singleton', $1) ON CONFLICT (id) DO UPDATE SET default_runner_id = $1",
      [runnerId],
    );
    await ctx().db.insert(schema.projects).values({
      id: projectId,
      slug,
      name: `DAR06 ${slug}`,
      repoPath,
      taskKey: `D${projectId.slice(0, 7)}`.toUpperCase(),
      defaultRunnerId: runnerId,
      taskQualificationBaseline: "required",
      taskQualificationOverride: "required",
      taskQueueSettings,
    });
    await ctx().db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId,
      userId: ctx().userId,
      role: "owner",
    });

    const pkgName = `dar06-team-${projectId.slice(0, 6)}`;
    const pkgDir = path.join(ctx().tempRoot, `pkg-${projectId.slice(0, 8)}`);
    await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(pkgDir, "maister-package.yaml"),
      `schemaVersion: 1\nname: ${pkgName}\ncompat:\n  engine_min: "3.19.0"\n`,
      "utf8",
    );
    await writeFile(
      path.join(pkgDir, "maister-agents", "dev.md"),
      [
        "---",
        "name: Developer",
        "description: Direct task implementation agent",
        "kind: code_delivery",
        "mode: session",
        "workspace: worktree",
        "triggers: [manual]",
        "risk_tier: standard",
        "route_when: Suitable for scoped implementation tasks.",
        "---",
        "Implement the assigned task carefully.",
      ].join("\n"),
      "utf8",
    );

    const installed = await installPackageRevision({
      source: pkgDir,
      version: `${pkgName}/v1.0.0`,
      trustStatus: "trusted",
      db: ctx().db as unknown as Db,
    });
    await attachPackage({
      db: ctx().db as unknown as Db,
      projectId,
      projectSlug: slug,
      packageInstallId: installed.id,
      workspaceRoot: ctx().tempRoot,
    });
    await registerPackageAgents(installed.id, ctx().db as unknown as Db);

    const agentId = `${pkgName}:dev`;
    const review = (
      await readBindingImpact(ctx().db as unknown as Db, { projectId, agentId })
    ).guard;
    const { linkId } = await attachAgent(
      {
        projectId,
        agentId,
        review,
        enabled: true,
        taskParticipation: "manual",
      },
      ctx().db as unknown as Db,
    );

    return {
      projectId,
      slug,
      repoPath,
      baseSha,
      runnerId,
      agentId,
      linkId,
      packageInstallId: installed.id,
    };
  }

  async function setUpV2(
    fixture: Readonly<{ projectId: string; repoPath: string; runnerId: string }>,
    cleanup: AsyncDisposableStack,
  ): Promise<void> {
    const client = ctx().testDatabase.db;
    const { projectId } = fixture;
    const { host, fake } = ctx().supervisor;
    const [runner] = await client.select().from(fullSchema.platformAcpRunners)
      .where(eq(fullSchema.platformAcpRunners.id, fixture.runnerId));
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
    cleanup.defer(async () => {
      vi.unstubAllEnvs();
      fake.setDiagnostics(null);
      setDefaultTransportForTests(fake.transport);
      await client.update(fullSchema.executionHosts).set({ capabilities: host.capabilities })
        .where(eq(fullSchema.executionHosts.id, host.id));
      await client.update(fullSchema.projects).set({ executionHostAutoPlacement: false })
        .where(eq(fullSchema.projects.id, projectId));
    });
    const directProjectRunners = {
      checkedAt: new Date().toISOString(), revisions: { [runner.id]: projectRunnerRevision(runner) },
    };
    await client.update(fullSchema.executionHosts).set({ capabilities: {
      ...host.capabilities, workspaceProtocol: [1], directProjectRunners,
    } }).where(eq(fullSchema.executionHosts.id, host.id));
    await client.update(fullSchema.projects).set({ executionHostAutoPlacement: true })
      .where(eq(fullSchema.projects.id, projectId));
    const checkedAt = directProjectRunners.checkedAt;
    const smoke = { status: "ok" as const, reason: null, checkedAt, protocolVersion: 1 };
    fake.setDiagnostics({
      kind: "ready",
      diagnostics: {
        status: "ready", version: "test", checkedAt, envRefs: [],
        adapters: [{
          id: "claude", binary: "claude-agent-acp", source: "path", path: "/fixture/claude-agent-acp",
          available: true, version: "1", error: null,
          smoke: {
            ...smoke, capabilityEnforcement: smoke,
            readOnlySession: { ...smoke, probeVersion: 1, staleReason: null },
          },
        }],
      },
    });
    const transport = {
      ...fake.transport,
      observeWorkspaceRevision: async (_repositoryId: string, ref: string) => git(fixture.repoPath, "rev-parse", "--verify", ref),
      capabilities: async (opts) => {
        const current = await fake.transport.capabilities(opts);
        if (!current) throw new Error("Missing fixture capabilities");
        return { ...current, eventStream: true, asyncPrompt: true, runtimeObjects: true, workspaceProtocol: [1] };
      },
      resolveWorkspaceRevision: async (repositoryId, ref, pinnedCommit) => ({
        repositoryId, ref, commit: await git(fixture.repoPath, "rev-parse", "--verify", ref),
        pinnedCommit: pinnedCommit && await git(fixture.repoPath, "rev-parse", "--verify", pinnedCommit),
      }),
    } satisfies typeof fake.transport;
    setDefaultTransportForTests(transport);
  }

  async function submitAgentQualification(args: {
    projectId: string;
    taskId: string;
    linkId: string;
    expectedLinkRevision: number;
    enqueue: boolean;
  }) {
    const input = await loadTaskQualificationInput(
      ctx().db as unknown as Db,
      args.projectId,
      args.taskId,
    );
    const prepared = await prepareTaskQualification(ctx().db as unknown as Db, {
      projectId: args.projectId,
      taskId: args.taskId,
      author: { kind: "user", identity: `user:${ctx().userId}`, userId: ctx().userId },
      request: {
        expectedInputRevision: input.inputRevision,
        expectedQualificationRevision: input.currentQualificationRevision,
        requestKey: randomUUID(),
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: args.linkId,
          expectedLinkRevision: args.expectedLinkRevision,
          enqueue: args.enqueue,
        },
      },
    });

    return ctx().db.transaction(async (tx) => prepared.apply(tx as unknown as Db));
  }

  async function readLinkRevision(linkId: string): Promise<number> {
    const [row] = await ctx().db
      .select({ linkRevision: schema.agentProjectLinks.linkRevision })
      .from(schema.agentProjectLinks)
      .where(eq(schema.agentProjectLinks.id, linkId));

    return Number(row.linkRevision);
  }

  async function readTaskArmState(taskId: string) {
    const [row] = await ctx().db
      .select({
        launchMode: tasks.launchMode,
        launchArmedAt: tasks.launchArmedAt,
        assignedAgentLinkId: tasks.assignedAgentLinkId,
        triageStatus: tasks.triageStatus,
        launchIntent: tasks.launchIntent,
        queuePaused: tasks.queuePaused,
      })
      .from(tasks)
      .where(eq(tasks.id, taskId));

    return row;
  }

  return {
    seedAutomaticAgentFixture,
    setUpV2,
    submitAgentQualification,
    readLinkRevision,
    readTaskArmState,
  };
}
