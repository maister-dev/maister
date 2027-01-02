import type { Db } from "@/lib/execution-host/db";
import type { FakeExecutionHost } from "@/test-support/fake-execution-host";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { RemoteOperationalHostPair } from "@/test-support/remote-operational";

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv, { type AnySchema } from "ajv";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { expect, onTestFinished, vi } from "vitest";

import { POST as launchProjectAgent } from "@/app/api/projects/[slug]/agents/[agentId]/launch/route";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { createAgentFlowTaskLaunchSource } from "@/lib/agents/flow-launch-authority";
import { retryDigest } from "@/lib/agents/retry-digest";
import {
  agentProjectLinks,
  executionCommands,
  executionHosts,
  flowRevisions,
  flows,
  platformAcpRunners,
  projects,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
} from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { resetApplicationLifecycleForTests } from "@/lib/server-lifecycle";
import { addTaskRelation } from "@/lib/social/relations";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import * as attachment from "@/lib/tasks/agent-attachment-digest";
import { agentTargetMetadataToken } from "@/lib/tasks/launch-agent-resolution";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import {
  acceptInteractiveTaskLaunch,
  acceptServerTaskLaunch,
  serverTaskLaunchRequest,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import {
  pendingLaunchEnvelope,
  placementToken,
} from "@/lib/tasks/launch-placement-policy";
import { taskLaunchPolicyNeutralPreview } from "@/lib/tasks/launch-resolution";
import { versionedLaunchPayloadDigest } from "@/lib/tasks/launch-v2";
import { establishExecutionChildAdmission } from "@/lib/tasks/qualification-admission";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git } from "@/test-support/git-fixture";
import { driveRemotePreparation } from "@/test-support/remote-agent-case";
import {
  startRemoteOperationalHostPair,
  withEventPump,
} from "@/test-support/remote-operational";
import { seedProjectRunnerReadiness } from "@/test-support/retained-outbound-host";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";

export type LaunchAgentAdmissionFixture = Awaited<
  ReturnType<typeof seedTaskLaunchFixture>
>;

export type LaunchAgentAdmissionContext = {
  database: StartedPostgresTestDb;
  root: string;
  fixture: LaunchAgentAdmissionFixture;
  fake: FakeExecutionHost;
};

export const projectAgentLaunchPath =
  "/api/projects/{slug}/agents/{agentId}/launch";

export async function seedLaunchAgentAdmissionSuite(
  database: StartedPostgresTestDb,
  root: string,
): Promise<{
  fixture: LaunchAgentAdmissionFixture;
  fake: FakeExecutionHost;
}> {
  const fixture = await seedTaskLaunchFixture(database, root);

  await database.db
    .update(platformAcpRunners)
    .set({
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic" },
    })
    .where(eq(platformAcpRunners.id, fixture.runnerId));
  const { fake } = await fakeExecutionHosts(database.db);
  const installed = path.join(root, "package");

  await mkdir(path.join(installed, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(installed, "maister-agents", "delivery.md"),
    "---\nname: Delivery\ndescription: task delivery\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nExecute the exact task request.\n",
  );
  const installId = randomUUID();
  const member = { id: fixture.flowId, path: "flows/delivery" };
  const flowSource = path.join(installed, member.path);

  await mkdir(flowSource, { recursive: true });
  await database.db
    .update(flowRevisions)
    .set({
      resolvedRevision: "agent-revision",
      source: flowSource,
      installedPath: flowSource,
    })
    .where(eq(flowRevisions.flowRefId, member.id));

  await database.pool.query(
    "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','launch-agents','v1','agent-revision',$3,'digest',$2,'Installed','trusted')",
    [
      installId,
      installed,
      { spec: { name: "launch-agents", flows: [member] } },
    ],
  );
  await database.pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'launch-agents')",
    [randomUUID(), fixture.projectId, installId],
  );
  await database.db
    .update(flows)
    .set({
      packageInstallId: installId,
      source: flowSource,
      installedPath: flowSource,
    })
    .where(eq(flows.id, member.id));
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES('launch-agents:delivery','launch-agents','v1','authored','Delivery','task delivery','worktree','session','[\"manual\"]','read_only',$1,true)",
    [path.join(installed, "maister-agents", "delivery.md")],
  );
  await database.pool.query(
    "INSERT INTO agent_project_links(id,agent_id,project_id) VALUES($1,'launch-agents:delivery',$2)",
    [randomUUID(), fixture.projectId],
  );
  await writeFile(
    path.join(installed, "maister-agents", "facade.md"),
    `---\nname: Facade\ndescription: drives the real Flow\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nflow: ${fixture.flowId}\n---\nFollow the exact task.\n`,
  );
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES('launch-agents:facade','launch-agents','v1','authored','Facade','drives the real Flow','worktree','session','[\"manual\"]','read_only',$1,true)",
    [path.join(installed, "maister-agents", "facade.md")],
  );
  await database.pool.query(
    'INSERT INTO agent_project_links(id,agent_id,project_id,execution_policy_override) VALUES($1,\'launch-agents:facade\',$2,\'{"autoApply":"permissions"}\')',
    [randomUUID(), fixture.projectId],
  );
  await writeFile(
    path.join(installed, "maister-agents", "events.md"),
    "---\nname: Event delivery\ndescription: task delivery from a real event\nkind: code_delivery\nworkspace: none\nmode: session\ntriggers: [domain_event]\nrisk_tier: read_only\nplatform_mcp: false\n---\nExecute the exact event request.\n",
  );
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES('launch-agents:events','launch-agents','v1','authored','Event delivery','task delivery','none','session','[\"domain_event\"]','read_only',$1,true)",
    [path.join(installed, "maister-agents", "events.md")],
  );
  await database.pool.query(
    "INSERT INTO agent_project_links(id,agent_id,project_id) VALUES($1,'launch-agents:events',$2)",
    [randomUUID(), fixture.projectId],
  );
  await writeFile(
    path.join(installed, "maister-agents", "cron.md"),
    "---\nname: Cron delivery\ndescription: durable scheduled delivery\nkind: code_delivery\nworkspace: none\nmode: session\ntriggers: [cron]\nrisk_tier: read_only\nplatform_mcp: false\n---\nExecute the exact scheduled request.\n",
  );
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES('launch-agents:cron','launch-agents','v1','authored','Cron delivery','scheduled delivery','none','session','[\"cron\"]','read_only',$1,true)",
    [path.join(installed, "maister-agents", "cron.md")],
  );
  await database.pool.query(
    "INSERT INTO agent_project_links(id,agent_id,project_id) VALUES($1,'launch-agents:cron',$2)",
    [randomUUID(), fixture.projectId],
  );

  return { fixture, fake };
}

export async function settleLaunchFixture(
  ctx: LaunchAgentAdmissionContext,
): Promise<void> {
  const { database, fixture, fake } = ctx;
  const undispatched = await database.db
    .select({
      id: taskLaunchIntents.id,
      stateVersion: taskLaunchIntents.stateVersion,
    })
    .from(taskLaunchIntents)
    .leftJoin(runs, eq(runs.id, taskLaunchIntents.runId))
    .where(
      and(
        eq(taskLaunchIntents.projectId, fixture.projectId),
        inArray(taskLaunchIntents.state, ["queued", "held", "run_bound"]),
        isNull(taskLaunchIntents.dispatchCommittedAt),
        or(isNull(taskLaunchIntents.runId), eq(runs.status, "Pending")),
      ),
    );
  const principal = await interactiveTaskLaunchPrincipal();

  // Queue-only assertions must not leave candidates for a later test's slot release.
  for (const intent of undispatched)
    await cancelInteractiveTaskLaunch(
      database.db,
      principal,
      intent.id,
      { expectedStateVersion: intent.stateVersion },
      randomUUID(),
    );
  await fake?.waitForCanonicalEvents();
}

export async function teardownLaunchAgentAdmissionSuite(
  state: {
    database?: StartedPostgresTestDb;
    root?: string;
    fake?: FakeExecutionHost;
  },
  previousRoot: string | undefined,
  previousRuntimeRoot: string | undefined,
): Promise<void> {
  const drainOutcomes = await Promise.allSettled([
    state.fake?.waitForCanonicalEvents(),
  ]);

  if (previousRuntimeRoot === undefined)
    delete process.env.MAISTER_RUNTIME_ROOT;
  else process.env.MAISTER_RUNTIME_ROOT = previousRuntimeRoot;
  if (previousRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = previousRoot;
  const stopOutcomes = await Promise.allSettled([state.database?.stop()]);
  const rootOutcomes = await Promise.allSettled([
    state.root ? rm(state.root, { recursive: true, force: true }) : undefined,
  ]);
  const failures = new Set<unknown>(
    [...drainOutcomes, ...stopOutcomes, ...rootOutcomes].flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason] : [],
    ),
  );

  if (failures.size === 1) throw [...failures][0];
  if (failures.size > 1)
    throw new AggregateError(failures, "Launch fixture teardown failed");
}

export function submitProjectAgent(
  fixture: LaunchAgentAdmissionFixture,
  agentId: string,
  payload: unknown,
  requestKey: string = randomUUID(),
): Promise<Response> {
  const origin = process.env.AUTH_URL ?? "http://localhost";

  return launchProjectAgent(
    new NextRequest(
      `${origin}/api/projects/${fixture.projectId}/agents/${agentId}/launch`,
      {
        method: "POST",
        headers: {
          origin,
          "Content-Type": "application/json",
          "Idempotency-Key": requestKey,
        },
        body: JSON.stringify(payload),
      },
    ),
    { params: Promise.resolve({ slug: fixture.projectId, agentId }) },
  );
}

export async function launchTaskInput(ctx: LaunchAgentAdmissionContext) {
  const { database, fixture } = ctx;
  const [allocation] = await database.db
    .select({
      number: sql<number>`coalesce(max(${tasks.number}), 0) + 1`.mapWith(
        Number,
      ),
    })
    .from(tasks)
    .where(eq(tasks.projectId, fixture.projectId));

  return {
    id: randomUUID(),
    projectId: fixture.projectId,
    number: allocation.number,
    title: "Agent request",
    prompt: "Implement this exact task",
    qualificationMode: "required",
    flowId: null,
  } as const;
}

export async function seedLaunchTask(
  ctx: LaunchAgentAdmissionContext,
): Promise<string> {
  const task = await launchTaskInput(ctx);

  await ctx.database.db.insert(tasks).values(task);

  return task.id;
}

export async function request(
  ctx: LaunchAgentAdmissionContext,
  workspace: "none" | "repo_read" | "worktree",
) {
  const taskId = await seedLaunchTask(ctx);
  const selection = {
    taskId,
    agentId: "launch-agents:delivery",
    workspace,
    runnerId: ctx.fixture.runnerId,
  };

  return {
    ...selection,
    expectedTaskRevision: 0,
    expectedSettingsToken: await taskLaunchSettingsToken(
      ctx.database.db,
      taskId,
      selection,
    ),
  };
}

export async function assignedDeliveryTask(ctx: LaunchAgentAdmissionContext) {
  const db = ctx.database.db;
  const [link] = await db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, ctx.fixture.projectId),
        eq(agentProjectLinks.agentId, "launch-agents:delivery"),
      ),
    );
  const task = await insertAssignedTask(db, {
    ...(await launchTaskInput(ctx)),
    assignedAgentLinkId: link.id,
    targetRevision: 1,
    targetSource: "explicit",
  });

  return { taskId: task.id, link };
}

export async function assignedNoneHelperRequest(
  ctx: LaunchAgentAdmissionContext,
) {
  const { taskId, link } = await assignedDeliveryTask(ctx);
  const selection = {
    taskId,
    agentId: link.agentId,
    workspace: "none" as const,
    runnerId: ctx.fixture.runnerId,
  };

  return {
    ...selection,
    expectedTaskRevision: 0,
    expectedSettingsToken: await taskLaunchSettingsToken(
      ctx.database.db,
      taskId,
      selection,
      { helperAuxiliary: true },
    ),
  };
}

export async function with0552AttachmentWriter<T>(
  write: () => Promise<T>,
): Promise<T> {
  // Freeze the exact 0552 field set independently of the current reader.
  const oldWriter = vi
    .spyOn(attachment, "taskAgentAttachmentDigest")
    .mockImplementation((row) =>
      retryDigest({
        id: row.id,
        enabled: row.enabled,
        runnerOverrideId: row.runnerOverrideId,
        branchBase: row.branchBase,
        executionPolicyOverride: row.executionPolicyOverride,
        config: row.config,
        canReadBrain: row.canReadBrain,
        canWriteBrain: row.canWriteBrain,
        memoryEnabled: row.memoryEnabled,
        crossProjectReach: row.crossProjectReach,
        contextRepos: row.contextRepos,
      }),
    );

  try {
    return await write();
  } finally {
    oldWriter.mockRestore();
  }
}

export async function facadeSource0552(
  ctx: LaunchAgentAdmissionContext,
  taskId: string,
  project: typeof projects.$inferSelect,
) {
  const db: Db = ctx.database.db;
  const facade = {
    taskId,
    projectId: project.id,
    agentId: "launch-agents:facade",
  };
  const { snapshot } = await createAgentFlowTaskLaunchSource(db, {
    ...facade,
    trigger: { source: "manual" },
  });
  const { agentDeliveryPolicyOverride: _absent, ...execution } =
    snapshot.execution;
  const metadataDigest = await with0552AttachmentWriter(() =>
    agentTargetMetadataToken(db, project, { agentId: facade.agentId }),
  );
  const revisionDigest = retryDigest({
    identity: { ...facade, source: "manual", eventId: null, attemptId: null },
    execution,
    metadataDigest,
    branchBase: snapshot.branchBase ?? null,
  });

  return { ...snapshot, execution, revisionDigest };
}

export async function pending0552Launch(
  ctx: LaunchAgentAdmissionContext,
  kind: "standalone" | "facade" | "flow",
) {
  const db: Db = ctx.database.db;
  const { fixture } = ctx;
  const taskId = await seedLaunchTask(ctx);
  const placement = { kind: "anyEligible" } as const;
  const selection =
    kind === "standalone"
      ? {
          taskId,
          agentId: "launch-agents:delivery",
          runnerId: fixture.runnerId,
          workspace: "worktree" as const,
          placement,
        }
      : { taskId, flowId: fixture.flowId, placement };
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, fixture.projectId));
  const source =
    kind === "facade" ? await facadeSource0552(ctx, taskId, project) : undefined;
  const preview = await with0552AttachmentWriter(() =>
    taskLaunchPolicyNeutralPreview(db, taskId, selection, source),
  );
  const body = {
    ...selection,
    expectedTaskRevision: preview.task.revision,
    expectedSettingsToken: placementToken(
      preview.metadataToken,
      project,
      placement,
    ),
  };
  const original = source ? { request: body, serverSource: source } : body;
  const envelope = await pendingLaunchEnvelope(db, placement, {
    id: randomUUID(),
    projectId: fixture.projectId,
    taskId,
    principalKind: "session_user",
    principalId: fixture.userId,
    operation: "launch",
    requestKey: randomUUID(),
    payloadDigest: versionedLaunchPayloadDigest(original, "ordinary"),
    reservationLane: "ordinary",
    executionWitness: null,
    requestWitness: {
      request: body,
      requestedRef: project.mainBranch,
      sourceRevision: project.executionHostSourceRevision.toString(),
      preferenceRevision: project.executionHostPreferenceRevision,
      metadataToken: preview.metadataToken,
      ...(source ? { serverSource: source } : {}),
    },
  });

  return { body, envelope, task: preview.task };
}

export async function enableDirectRunner(
  ctx: LaunchAgentAdmissionContext,
): Promise<() => Promise<void>> {
  const { database, fixture, fake } = ctx;
  const db = database.db;
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.hostKey, fake.identity.hostKey));
  const [runner] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, fixture.runnerId));

  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
  setDefaultTransportForTests({
    ...fake.transport,
    capabilities: async (opts) => {
      const capabilities = await fake.transport.capabilities(opts);

      if (!capabilities) throw new Error("Missing fixture capabilities");

      return {
        ...capabilities,
        eventStream: true,
        asyncPrompt: true,
        runtimeObjects: true,
        workspaceProtocol: [1],
      };
    },
  });
  await db
    .update(executionHosts)
    .set({
      capabilities: {
        ...host.capabilities,
        workspaceProtocol: [1],
        directProjectRunners: {
          checkedAt: new Date().toISOString(),
          revisions: { [runner.id]: projectRunnerRevision(runner) },
        },
      },
    })
    .where(eq(executionHosts.id, host.id));

  return async () => {
    setDefaultTransportForTests(fake.transport);
    vi.unstubAllEnvs();
    await db
      .update(executionHosts)
      .set({ capabilities: host.capabilities, readiness: host.readiness })
      .where(eq(executionHosts.id, host.id));
  };
}

export async function enableOutboundPlacement(
  ctx: LaunchAgentAdmissionContext,
  resources: AsyncDisposableStack,
  omitOperations: string[],
): Promise<RemoteOperationalHostPair> {
  const { database, fixture } = ctx;
  const db = database.db;

  resources.defer(resetApplicationLifecycleForTests);
  vi.stubEnv("AUTH_URL", "https://maister.test");
  vi.stubEnv("MAISTER_API_BASE_URL", "https://maister.test");
  resources.defer(() => {
    vi.unstubAllEnvs();
  });
  const pair = await startRemoteOperationalHostPair({
    db,
    pool: database.pool,
    databaseUrl: database.databaseUrl,
    actorId: fixture.userId,
    mode: "wss",
    // Return end_turn normally and keep the ACP process alive until session
    // teardown. The fixture's default 10 ms exit can race prompt settlement.
    fixtureArgs: ["--hang"],
    workspaceRepositories: omitOperations.includes("resolveWorkspaceRevision")
      ? undefined
      : { [fixture.projectId]: fixture.repo },
    omitOperations,
  });

  resources.defer(() => pair.close());
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, fixture.projectId));

  await db
    .update(projects)
    .set({
      executionHostAutoPlacement: true,
      repoUrl: "https://git.example.test/team/repo.git",
    })
    .where(eq(projects.id, fixture.projectId));
  resources.defer(async () => {
    await db
      .update(projects)
      .set({
        executionHostAutoPlacement: project.executionHostAutoPlacement,
        repoUrl: project.repoUrl,
      })
      .where(eq(projects.id, fixture.projectId));
  });
  await seedProjectRunnerReadiness(db, {
    hostId: pair.hostId,
    projectId: fixture.projectId,
    runnerId: fixture.runnerId,
    adminId: fixture.userId,
  });

  return pair;
}

export async function assertVersionedRetryEnvelope(
  database: StartedPostgresTestDb,
  intentId: string,
): Promise<void> {
  const [row] = await database.db
    .select()
    .from(taskLaunchRequests)
    .where(eq(taskLaunchRequests.id, intentId));

  expect(row).toMatchObject({
    policyVersion: 2,
    policyKind: "anyEligible",
    operation: "retry",
    state: "accepted",
    executionWitness: { role: "auxiliary", targetKind: "agent" },
  });
}

export async function assertRemotePromptAcknowledged(
  database: StartedPostgresTestDb,
  runId: string,
  pair: RemoteOperationalHostPair,
): Promise<void> {
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const db = database.db;
  const run = await driveRemotePreparation(db, pair, runId, 15_000);

  expect((await tryStartRun(runId, { db })).started).toBe(true);
  await withEventPump(pair, runId, () =>
    startAgentSession(runId, {
      db,
      assignmentId: run.executionAssignmentId!,
      executionHosts: createExecutionHosts({ db, transport: pair.transport }),
    }),
  );
  const prompts = await db
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.prompt"),
      ),
    );

  expect(prompts).toMatchObject([
    { executionHostId: pair.hostId, state: "succeeded" },
  ]);
}

export async function assertRetryPromptAcknowledged(
  database: StartedPostgresTestDb,
  runId: string,
  pair: RemoteOperationalHostPair,
): Promise<void> {
  const { retainedOperationDemand, compileOperationDemand } = await import(
    "@/lib/execution-host/operation-demand"
  );
  const demand = await retainedOperationDemand(database.db, runId);

  if (!demand) throw new Error("No retained demand for retry");
  const compiled = await compileOperationDemand(database.db, demand);

  if (!compiled) throw new Error("Retry operation demand did not compile");
  expect(compiled.operations).not.toContain("resolveWorkspaceRevision");
  await assertRemotePromptAcknowledged(database, runId, pair);
  expect(pair.forwardedCounts.get("resolveWorkspaceRevision") ?? 0).toBe(0);
  const [retry] = await database.db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  expect(retry.status).toBe("Done");
}

export async function attachReportAgent(
  ctx: LaunchAgentAdmissionContext,
  workspace: "none" | "repo_read",
  sourceBranch = "main",
): Promise<typeof agentProjectLinks.$inferSelect> {
  const { database, fixture, root } = ctx;
  const stem = `report-${randomUUID()}`;
  const agentId = `launch-agents:${stem}`;
  const file = path.join(root, "package", "maister-agents", `${stem}.md`);
  const source =
    workspace === "repo_read" ? `workspace_ref: ${sourceBranch}\n` : "";

  await writeFile(
    file,
    `---\nname: Report\ndescription: report\nkind: code_delivery\nworkspace: ${workspace}\n${source}mode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nDraft the report.\n`,
  );
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,'launch-agents','v1','authored','Report','report',$2,'session','[\"manual\"]','read_only',$3,true)",
    [agentId, workspace, file],
  );
  const [link] = await database.db
    .insert(agentProjectLinks)
    .values({
      id: randomUUID(),
      projectId: fixture.projectId,
      agentId,
      taskParticipation: "manual",
    })
    .returning();

  return link;
}

export async function fixedReportTask(
  ctx: LaunchAgentAdmissionContext,
): Promise<{
  task: typeof tasks.$inferSelect;
  agentId: string;
  alternateBranch: string;
}> {
  const { database, fixture } = ctx;
  const { db } = database;
  const link = await attachReportAgent(ctx, "repo_read");
  // Both local and addressed preparation require the report source only.
  const [original] = await db
    .select({ deliveryPolicyDefault: projects.deliveryPolicyDefault })
    .from(projects)
    .where(eq(projects.id, fixture.projectId));

  onTestFinished(async () => {
    await db
      .update(projects)
      .set(original)
      .where(eq(projects.id, fixture.projectId));
  });
  await db
    .update(projects)
    .set({
      deliveryPolicyDefault: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: "deleted-release",
      },
    })
    .where(eq(projects.id, fixture.projectId));
  const task = await insertAssignedTask(db, {
    ...(await launchTaskInput(ctx)),
    assignedAgentLinkId: link.id,
    targetRevision: 1,
    targetSource: "explicit",
  });
  const alternate = await git(
    fixture.repo,
    "commit-tree",
    "main^{tree}",
    "-m",
    "alternate root",
  );
  const alternateBranch = `alternate-report-base-${task.number}`;

  await git(fixture.repo, "branch", alternateBranch, alternate);

  return { task, agentId: link.agentId, alternateBranch };
}

export async function boardOptionsContract() {
  const api = await SwaggerParser.dereference(
    path.resolve("../docs/api/web.openapi.yaml"),
  );
  const response = api.paths?.["/api/runs/launch-options"]?.get?.responses?.["200"];
  const schema =
    response && "content" in response
      ? response.content?.["application/json"]?.schema
      : undefined;

  if (!schema) throw new Error("Missing Board launch options response schema");
  const validate = new Ajv({
    strict: false,
    validateFormats: false,
    allErrors: true,
  }).compile(schema as AnySchema);

  return { api, validate };
}

export async function runningExecutionParentFixture(
  ctx: LaunchAgentAdmissionContext,
) {
  const { database, fixture } = ctx;
  const { tryStartRun } = await import("@/lib/scheduler");
  const parentRequest = await request(ctx, "worktree");
  const selection = { flowId: fixture.flowId, runnerId: fixture.runnerId };
  const acceptedParent = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId: parentRequest.taskId,
      ...selection,
      expectedTaskRevision: parentRequest.expectedTaskRevision,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        parentRequest.taskId,
        selection,
      ),
    },
    randomUUID(),
  );
  const parent = await prepareTaskLaunchIntent(
    database.db,
    acceptedParent.intentId,
  );

  expect(parent.runId).toBeTruthy();
  expect((await tryStartRun(parent.runId!, { db: database.db })).started).toBe(
    true,
  );
  const db: Db = database.db;

  onTestFinished(async () => {
    await db.transaction((tx) => abandonRunInTransaction(tx, parent.runId!));
  });

  return { parent, parentTaskId: parentRequest.taskId };
}

export async function acceptedAgentExecutionChildFixture(
  ctx: LaunchAgentAdmissionContext,
) {
  const { database, fixture } = ctx;
  const { domainEvents } = await import("@/lib/db/schema");
  const { createStandaloneAgentTaskLaunchSource } = await import(
    "@/lib/agents/flow-launch-authority"
  );
  const { parent, parentTaskId } = await runningExecutionParentFixture(ctx);
  const child = await request(ctx, "none");

  await addTaskRelation(
    {
      projectId: fixture.projectId,
      fromTaskId: parentTaskId,
      toTaskId: child.taskId,
      kind: "parent_of",
      actor: { type: "system", id: null },
    },
    database.db,
  );
  await database.db.transaction((tx) =>
    establishExecutionChildAdmission(tx as unknown as Db, {
      projectId: fixture.projectId,
      parentRunId: parent.runId!,
      childTaskId: child.taskId,
      planRevision: "agent-child-fixture-v1",
    }),
  );
  const [event] = await database.db
    .insert(domainEvents)
    .values({
      projectId: fixture.projectId,
      taskId: child.taskId,
      kind: "task.created",
      payload: {},
      actorType: "system",
      occurredAt: new Date(),
    })
    .returning();
  const source = await createStandaloneAgentTaskLaunchSource(database.db, {
    agentId: "launch-agents:events",
    projectId: fixture.projectId,
    taskId: child.taskId,
    workspace: "none",
    launchOverrideRunnerId: fixture.runnerId,
    parentRunId: parent.runId!,
    rootRunId: parent.runId!,
    launchMode: "auto",
    trigger: { source: "domain_event", eventId: event.id },
  });
  const accepted = await acceptServerTaskLaunch(
    database.db,
    source,
    await serverTaskLaunchRequest(database.db, source, {
      taskId: child.taskId,
      agentId: "launch-agents:events",
      workspace: "none",
      runnerId: fixture.runnerId,
    }),
    randomUUID(),
  );

  return { parent, child, accepted };
}

export async function queuedReservedAgentFixture(
  ctx: LaunchAgentAdmissionContext,
  triggerSource: "cron" | "domain_event",
) {
  const { database, fixture } = ctx;
  const { agentSchedules, domainEvents } = await import("@/lib/db/schema");
  const { claimCronAgentAttempt, claimEventAgentAttempt } = await import(
    "@/lib/agents/trigger-attempts"
  );
  const { launchAgentRun } = await import("@/lib/agents/launch");
  const { prepareTaskQualification } = await import("@/lib/tasks/qualification");
  const { qualificationFixture } = await import(
    "@/test-support/task-qualification"
  );
  const body = await request(ctx, "none");
  const assessment = await prepareTaskQualification(database.db, {
    projectId: fixture.projectId,
    taskId: body.taskId,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      enqueue: false,
    },
  });

  await database.db.transaction(assessment.apply);
  const agentId =
    triggerSource === "cron" ? "launch-agents:cron" : "launch-agents:events";
  const scheduleId = randomUUID();
  const claimedAt = new Date();

  await database.db.insert(agentSchedules).values({
    id: scheduleId,
    projectId: fixture.projectId,
    agentId,
    triggerType: triggerSource === "cron" ? "cron" : "event",
    cronExpr: triggerSource === "cron" ? "* * * * *" : null,
    timezone: triggerSource === "cron" ? "UTC" : null,
    nextFireAt: triggerSource === "cron" ? claimedAt : null,
    eventMatch:
      triggerSource === "domain_event" ? { kinds: ["task.created"] } : null,
  });
  const [event] = await database.db
    .insert(domainEvents)
    .values({
      projectId: fixture.projectId,
      taskId: body.taskId,
      kind: "task.created",
      payload: {},
      actorType: "system",
      occurredAt: claimedAt,
    })
    .returning();
  const attempt =
    triggerSource === "cron"
      ? await claimCronAgentAttempt(
          database.db,
          scheduleId,
          claimedAt,
          new Date(claimedAt.getTime() + 60_000),
        )
      : await claimEventAgentAttempt(
          database.db,
          scheduleId,
          claimedAt,
          event.id,
        );

  if (!attempt)
    throw new Error("Actual scheduled source did not acquire its durable fire");
  const input = {
    agentId,
    projectId: fixture.projectId,
    taskId: body.taskId,
    workspace: "none" as const,
    runId: attempt.reservedRunId,
    agentScheduleId: scheduleId,
    ...(triggerSource === "cron"
      ? {
          agentTriggerReservation: {
            attemptId: attempt.id,
            runId: attempt.reservedRunId,
          },
        }
      : {}),
    trigger: {
      source: triggerSource,
      eventId: triggerSource === "domain_event" ? event.id : null,
    },
    db: database.db,
  };
  const launched = await launchAgentRun(input);

  if (!("queued" in launched))
    throw new Error("Scheduled task agent bypassed durable intent admission");

  return { body, agentId, attempt, input, launched, claimedAt };
}
