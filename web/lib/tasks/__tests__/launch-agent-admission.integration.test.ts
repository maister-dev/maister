import type { RemoteOperationalHostPair } from "@/test-support/remote-operational";
import type { ProjectAction } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { FakeExecutionHost } from "@/test-support/fake-execution-host";

import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import SwaggerParser from "@apidevtools/swagger-parser";
import Ajv, { type AnySchema } from "ajv";
import { NextRequest } from "next/server";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  tasks,
  users,
  taskActivity,
  taskLaunchIntents,
  taskLaunchRequests,
  taskLaunchSourceWaits,
  executionAssignments,
  executionHosts,
  executionHostProjectReadiness,
  executionCommands,
  agentProjectLinks,
  runs,
  runSessions,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  flows,
  flowRevisions,
  agentPreparationOperations,
  hitlRequests,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter, declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { readLocalOperationalBaselineCwd } from "@/lib/agents/operational-baseline";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { updateAgentLink } from "@/lib/agents/project-links";
import { createPlanAgentTaskLaunchSource } from "@/lib/domain-events/plan-launch-authority";
import { createDelegatedTaskLaunchSource } from "@/lib/orchestrator/delegated-launch-authority";
import { delegationLaunchOperation, delegationPlanRevision } from "@/lib/orchestrator/launch-operation";
import { issueOrchestratorRunToken } from "@/lib/agents/tokens";
import { establishExecutionChildAdmission } from "@/lib/tasks/qualification-admission";
import { addTaskRelation } from "@/lib/social/relations";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { deliverRunIfAutoReady } from "@/lib/runs/auto-delivery";
import { storedDeliveryPolicySchema } from "@/lib/runs/delivery-policy";
import { buildPromotionRequestBody } from "@/lib/runs/promotion-operation";
import { budgetRestartPreviewSchema } from "@/lib/tasks/launch-budget-restart-contract";
import { previewBudgetRestart } from "@/lib/tasks/launch-budget-restart";
import { taskLaunchBodySchema } from "@/lib/tasks/launch-schema";
import { respondToHitl } from "@/lib/services/hitl";
import { createExecutionHosts } from "@/lib/execution-host";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { seedProjectRunnerReadiness } from "@/test-support/retained-outbound-host";
import { startRemoteOperationalHostPair, withEventPump } from "@/test-support/remote-operational";
import { driveRemotePreparation } from "@/test-support/remote-agent-case";
import { resetApplicationLifecycleForTests } from "@/lib/server-lifecycle";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  acceptInteractiveTaskLaunch,
  acceptInteractiveHelperAgentTaskLaunch,
  acceptAutomaticTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import { replaceInteractiveTaskLaunch } from "@/lib/tasks/launch-replace";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { qualificationFixture } from "@/test-support/task-qualification";
import { tokenTaskLaunchPrincipal } from "@/lib/tasks/launch-token";
import { issueToken } from "@/lib/tokens/issue";
import { assertFrozenTaskAgentCurrent } from "@/lib/tasks/launch-agent-execution";
import * as attachment from "@/lib/tasks/agent-attachment-digest";
import { agentTargetMetadataToken, agentTaskLaunchMetadataToken } from "@/lib/tasks/launch-agent-resolution";
import { assertStoredAgentTriggerLaunchSource, createAgentFlowTaskLaunchSource } from "@/lib/agents/flow-launch-authority";
import { retryDigest } from "@/lib/agents/retry-digest";
import { lockTaskLaunchesForEdit } from "@/lib/tasks/launch-edit";
import { GET as taskLaunchOptions } from "@/app/api/task-launch-intents/options/route";
import { POST as submitLaunchIntent } from "@/app/api/task-launch-intents/route";
import { POST as submitConcurrentLaunch } from "@/app/api/task-launch-intents/concurrent/route";
import { POST as launchProjectAgent } from "@/app/api/projects/[slug]/agents/[agentId]/launch/route";
import { TASK_LAUNCH_V2_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";
import {
  acceptVersionedInteractiveHelperTaskLaunch,
  acceptVersionedInteractiveTaskLaunch,
  acceptVersionedTokenTaskLaunch,
  taskLaunchV2Preview,
  cancelVersionedInteractiveTaskLaunch,
  versionedLaunchPayloadDigest,
} from "@/lib/tasks/launch-v2";
import { pendingLaunchEnvelope, placementToken } from "@/lib/tasks/launch-placement-policy";
import { taskLaunchPolicyNeutralPreview } from "@/lib/tasks/launch-resolution";
import { buildTaskLaunchExecutionWitness } from "@/lib/tasks/launch-target-assignment";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import {
  createOrActivateAgentQuestion,
  cancelOpenAgentQuestionsForTaskInTransaction,
} from "@/lib/services/agent-question";
import {
  prepareTaskLaunchIntent,
  dispatchBoundTaskLaunchIntent,
  reconcileTaskLaunchIntents,
} from "@/lib/tasks/launch-dispatch";
import * as taskLaunchClaims from "@/lib/tasks/launch-dispatch-claim";
import * as taskLaunchFirstDispatch from "@/lib/tasks/launch-first-dispatch";
import * as taskAgentDefinition from "@/lib/tasks/launch-agent-definition";
import { taskLaunchErrorResponse } from "@/lib/tasks/launch-http";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { expectWebPostReceipt } from "@/test-support/web-api-contract";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { fakeExecutionHosts, scriptAgentTurn } from "@/test-support/fake-execution-host";
import { git } from "@/test-support/git-fixture";
import { sourceLocatorDigest } from "@/lib/project-source";
import { acceptServerTaskLaunch, serverTaskLaunchRequest } from "@/lib/tasks/launch-intent";
import { agentWorkdirPath } from "@/lib/agents/workspace-paths";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { ingestRuntimeEvent } from "@/lib/execution-host/events/ingest";
import {
  captureOperationalBaseline,
  captureOperationalGeneration,
} from "@/lib/agents/operational-integrity";
import { taskAgentPreparationWorkspace } from "@/lib/tasks/launch-agent-execution";
import { loadTaskLaunchIntegrityLimit } from "@/lib/tasks/launch-events";
import { updateIntegritySettings } from "@/lib/workspace-integrity/settings";
import { tryStartRun } from "@/lib/scheduler";
import { assertAcceptedTaskLaunchServerSource } from "@/lib/tasks/launch-server-source";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

const missingAgentAsset = vi.hoisted(() => ({
  source: "",
  package: "",
  capturedDefinition: false,
  onDefinitionRead: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();

  return {
    ...fs,
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith("/maister-agents/delivery.md") && args[1] === "utf8")
        await missingAgentAsset.onDefinitionRead?.();
      if (
        (String(args[0]) === missingAgentAsset.source ||
          (missingAgentAsset.capturedDefinition &&
            String(args[0]).includes("accepted-agent-captures/") &&
            String(args[0]).endsWith("/source/maister-agents/delivery.md"))) &&
        args[1] === "utf8"
      )
        await fs.rename(String(args[0]), `${String(args[0])}-missing`);

      return fs.readFile(...args);
    },
    cp: async (...args: Parameters<typeof fs.cp>): Promise<void> => {
      if (String(args[0]) === missingAgentAsset.package)
        await fs.rename(
          missingAgentAsset.package,
          `${missingAgentAsset.package}-missing`,
        );
      await fs.cp(...args);
    },
  };
});

let database: StartedPostgresTestDb;
let root: string;
let fixture: Awaited<ReturnType<typeof seedTaskLaunchFixture>>;
let previousRoot: string | undefined;
let previousRuntimeRoot: string | undefined;
let fake: FakeExecutionHost;

vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: fixture.userId }),
  requireProjectAction: async (projectId: string, action: ProjectAction) => {
    await assertTaskLaunchUserAuthority(
      database.db,
      projectId,
      fixture.userId,
      [action],
    );

    return { role: "admin" };
  },
}));
vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
}));
vi.mock("@/lib/tasks/launch-wake", () => ({
  wakeAcceptedTaskLaunch: vi.fn(),
  wakeTaskLaunchQueue: vi.fn(),
}));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_agent_admission",
  });
  root = await mkdtempReal("task-agent-admission-");
  previousRoot = process.env.MAISTER_WORKTREES_ROOT;
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  previousRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
  process.env.MAISTER_RUNTIME_ROOT = root;
  fixture = await seedTaskLaunchFixture(database, root);
  await database.db
    .update(platformAcpRunners)
    .set({
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic" },
    })
    .where(eq(platformAcpRunners.id, fixture.runnerId));
  ({ fake } = await fakeExecutionHosts(database.db));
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
    .set({ resolvedRevision: "agent-revision", source: flowSource, installedPath: flowSource })
    .where(eq(flowRevisions.flowRefId, member.id));

  await database.pool.query(
    "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','launch-agents','v1','agent-revision',$3,'digest',$2,'Installed','trusted')",
    [installId, installed, { spec: { name: "launch-agents", flows: [member] } }],
  );
  await database.pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'launch-agents')",
    [randomUUID(), fixture.projectId, installId],
  );
  await database.db
    .update(flows)
    .set({ packageInstallId: installId, source: flowSource, installedPath: flowSource })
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
    "INSERT INTO agent_project_links(id,agent_id,project_id,execution_policy_override) VALUES($1,'launch-agents:facade',$2,'{\"autoApply\":\"permissions\"}')",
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
}, 180_000);

async function settleLaunchFixture(): Promise<void> {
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

const sourceErrors: string[] = [];

vi.mock("pino", async (original) => {
  const actual = await original<typeof import("pino")>();

  return {
    ...actual,
    default: (...args: Parameters<typeof actual.default>) => {
      const options = args[0];

      if (options && "name" in options && options.name === "task-launch-source") {
        return actual.default({ ...options, level: "error" }, {
          write: (line: string): void => { sourceErrors.push(line); },
        });
      }

      return actual.default(...args);
    },
  };
});

afterEach(settleLaunchFixture);

afterAll(async () => {
  const drainOutcomes = await Promise.allSettled([
    fake?.waitForCanonicalEvents(),
  ]);

  if (previousRuntimeRoot === undefined)
    delete process.env.MAISTER_RUNTIME_ROOT;
  else process.env.MAISTER_RUNTIME_ROOT = previousRuntimeRoot;
  if (previousRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = previousRoot;
  const stopOutcomes = await Promise.allSettled([database?.stop()]);
  const rootOutcomes = await Promise.allSettled([
    root ? rm(root, { recursive: true, force: true }) : undefined,
  ]);
  const failures = new Set<unknown>(
    [...drainOutcomes, ...stopOutcomes, ...rootOutcomes].flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason] : [],
    ),
  );

  if (failures.size === 1) throw [...failures][0];
  if (failures.size > 1)
    throw new AggregateError(failures, "Launch fixture teardown failed");
});

it.each(["none", "repo_read", "worktree"] as const)(
  "prepares actual %s workspace and commits its assignment proof before session creation",
  async (workspace) => {
    const db: Db = database.db;
    const body = await request(workspace);
    const receipt = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );
    const allocationRoot = process.env.MAISTER_WORKTREES_ROOT!;
    if (workspace === "none") {
      const [intent] = await database.db.select().from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, receipt.intentId));
      const rollback = new Error("Restore the accepted delivery policy");
      await expect(db.transaction(async (tx) => {
        await tx.update(projects).set({ deliveryPolicyRestrictions: { allowAutoPush: false } })
          .where(eq(projects.id, fixture.projectId));
        await expect(assertFrozenTaskAgentCurrent(tx, intent)).rejects.toMatchObject({
          details: { reason: "launch_settings_changed" },
        });
        throw rollback;
      })).rejects.toBe(rollback);
    }
    const allocationAlias = path.join(root, `allocation-alias-${randomUUID()}`);

    if (workspace === "none") {
      await mkdir(allocationRoot, { recursive: true });
      await symlink(allocationRoot, allocationAlias, "dir");
      process.env.MAISTER_WORKTREES_ROOT = allocationAlias;
    }
    const bound = await prepareTaskLaunchIntent(
      database.db,
      receipt.intentId,
    ).finally(() => {
      process.env.MAISTER_WORKTREES_ROOT = allocationRoot;
    });

    expect(bound.runId).toBeTruthy();
    const { tryStartRun } = await import("@/lib/scheduler");
    const { startAgentSession } = await import("@/lib/agents/launch");
    const started = await tryStartRun(bound.runId!, { db: database.db });

    expect(started.started).toBe(true);
    let witnessed = false;
    const stop = fake.onCall("createSession", async () => {
      const [intent] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, receipt.intentId));

      expect(intent.dispatchCommittedAt).not.toBeNull();
      expect(intent.executionWitness?.role).toBe("auxiliary");
      const locked = await db.transaction((tx) =>
        lockTaskLaunchesForEdit(tx, fixture.projectId, body.taskId),
      );
      expect(locked.hasActivePrimaryOwner).toBe(false);
      expect(intent.dispatchReceipt).toMatchObject({
        runId: bound.runId,
        inputDigest: intent.inputDigest,
        settingsDigest: intent.settingsDigest,
      });
      witnessed = true;
    });

    if (workspace === "none")
      await database.db
        .update(projects)
        .set({ repoPath: path.join(root, "unavailable-repository") })
        .where(eq(projects.id, fixture.projectId));
    try {
      await startAgentSession(bound.runId!, { db: database.db });
    } finally {
      stop();
      if (workspace === "none")
        await database.db
          .update(projects)
          .set({ repoPath: fixture.repo })
          .where(eq(projects.id, fixture.projectId));
    }
    expect(witnessed).toBe(true);
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));

    expect(run.operationalIntegrityBaseline?.resourceKind).toBe(
      workspace === "none"
        ? "plain_directory"
        : workspace === "repo_read"
          ? "shared_repository"
          : "worktree",
    );
    expect(run.operationalIntegrityBaseline?.generation).toBeGreaterThan(0);
  },
);

it("drains an ingested terminal projection before releasing the launch fixture", async () => {
  await fake.waitForCanonicalEvents();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const drainEntered = Promise.withResolvers<void>();
  const deliver = fake.deliverCanonical.bind(fake);
  const drain = fake.waitForCanonicalEvents.bind(fake);
  const host = await database.pool.query<{ id: string }>(
    "SELECT id FROM execution_hosts WHERE host_key=$1",
    [fake.identity.hostKey],
  );
  let terminalSequence: string | undefined;
  let projected = false;
  let settled = false;
  let settling: Promise<void> | undefined;
  let launching: Promise<void> | undefined;
  const failures = new Set<unknown>();
  const deliverySpy = vi
    .spyOn(fake, "deliverCanonical")
    .mockImplementation(async (envelope, ingest) => {
      if (
        envelope.eventType === "session.command" &&
        envelope.payload.phase === "completed" &&
        terminalSequence === undefined
      ) {
        // Ingest is durable and directly bindable before the same event is projected.
        await ingestRuntimeEvent({
          db: database.db,
          executionHostId: host.rows[0]!.id,
          envelope,
        });
        terminalSequence = (
          await database.pool.query<{ sequence: string }>(
            "SELECT run_sequence::text AS sequence FROM execution_events WHERE id=$1",
            [envelope.eventId],
          )
        ).rows[0]!.sequence;
        entered.resolve();
        await release.promise;
        await deliver(envelope, ingest);
        projected = true;

        return;
      }
      await deliver(envelope, ingest);
    });
  const drainSpy = vi
    .spyOn(fake, "waitForCanonicalEvents")
    .mockImplementation(async () => {
      drainEntered.resolve();
      await drain();
    });

  try {
    const receipt = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      await request("none"),
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, receipt.intentId);
    const { tryStartRun } = await import("@/lib/scheduler");
    const { startAgentSession } = await import("@/lib/agents/launch");

    expect((await tryStartRun(bound.runId!, { db: database.db })).started).toBe(
      true,
    );
    launching = startAgentSession(bound.runId!, { db: database.db });
    const launchOutcome = Promise.allSettled([launching]);

    await Promise.race([
      entered.promise,
      launchOutcome.then(([outcome]) => {
        if (outcome?.status === "rejected") throw outcome.reason;

        return entered.promise;
      }),
    ]);
    expect(projected).toBe(false);
    settling = settleLaunchFixture().then(() => {
      settled = true;
    });
    await Promise.race([settling, drainEntered.promise]);
    expect(settled).toBe(false);
    expect(projected).toBe(false);
    release.resolve();
    await settling;
    await launching;
    expect(projected).toBe(true);
    expect(
      (
        await database.pool.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM execution_event_consumers WHERE run_id=$1 AND consumer_name IN ('canonical-prompt-command-v1','canonical-session-lifecycle-v1') AND last_run_sequence >= $2::bigint",
          [bound.runId, terminalSequence],
        )
      ).rows[0]!.count,
    ).toBe(2);
  } catch (error) {
    failures.add(error);
  } finally {
    release.resolve();
    const workOutcomes = await Promise.allSettled([
      settling,
      launching,
      Promise.resolve().then(drain),
    ]);
    const restoreOutcomes = await Promise.allSettled([
      Promise.resolve().then(() => deliverySpy.mockRestore()),
      Promise.resolve().then(() => drainSpy.mockRestore()),
    ]);

    for (const outcome of [...workOutcomes, ...restoreOutcomes])
      if (outcome.status === "rejected") failures.add(outcome.reason);
  }
  if (failures.size === 1) throw [...failures][0];
  if (failures.size > 1)
    throw new AggregateError(
      failures,
      "Launch fixture projection cleanup failed",
    );
});

it("retains a real pre-model filesystem probe failure and creates no session", async () => {
  const body = await request("none");
  const receipt = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    body,
    randomUUID(),
  );
  const bound = await prepareTaskLaunchIntent(database.db, receipt.intentId);
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const protectedPath = path.join(
    agentWorkdirPath(fixture.projectId, bound.runId!),
    "unreadable",
  );

  await mkdir(protectedPath, { recursive: true });
  await writeFile(
    path.join(protectedPath, "source.txt"),
    "Fixture content stays private",
  );
  await chmod(protectedPath, 0);
  expect((await tryStartRun(bound.runId!, { db: database.db })).started).toBe(
    true,
  );
  const before = fake.callsOf("createSession").length;

  try {
    await startAgentSession(bound.runId!, { db: database.db });
  } finally {
    await chmod(protectedPath, 0o700);
  }
  const [operation] = await database.db
    .select()
    .from(agentPreparationOperations)
    .where(eq(agentPreparationOperations.runId, bound.runId!));
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  expect(fake.callsOf("createSession")).toHaveLength(before);
  expect(intent.dispatchCommittedAt).toBeNull();
  expect(operation.failure).toMatchObject({ stage: "baseline" });
  expect(JSON.stringify(operation.failure)).toContain("EACCES");
  expect(JSON.stringify(operation.failure)).not.toContain(
    "Fixture content stays private",
  );
});

it("uses an opaque session decision at the existing standalone agent endpoint and refuses stale or forged boundary metadata", async () => {
  const body = await request("none");
  const { POST } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/launch/route");
  const url = `http://localhost/api/projects/${fixture.projectId}/agents/launch-agents:delivery/launch`;
  const payload = {
    taskId: body.taskId,
    runnerId: body.runnerId,
    workspace: body.workspace,
    expectedTaskRevision: body.expectedTaskRevision,
    expectedSettingsToken: body.expectedSettingsToken,
  };
  const params = {
    params: Promise.resolve({
      slug: fixture.projectId,
      agentId: "launch-agents:delivery",
    }),
  };
  const accepted = await POST(
    new NextRequest(url, {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify(payload),
    }),
    params,
  );

  expect(accepted.status).toBe(202);
  expect(await accepted.json()).toMatchObject({
    basis: "manual",
    taskId: body.taskId,
    snapshot: { kind: "agent", workspace: "none", baseCommit: null },
  });
  const crossOrigin = await POST(
    new NextRequest(url, {
      method: "POST",
      headers: {
        origin: "http://attacker.invalid",
        "content-type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify(payload),
    }),
    params,
  );

  expect(crossOrigin.status).toBe(403);
  const oldRequest = await POST(
    new NextRequest(url, {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
      },
      body: JSON.stringify({ taskId: body.taskId }),
    }),
    params,
  );

  expect(oldRequest.status).toBe(400);
  expect(await oldRequest.json()).toMatchObject({
    details: { reason: "launch_request_upgrade_required" },
  });
});

const projectAgentLaunchPath = "/api/projects/{slug}/agents/{agentId}/launch";

function submitProjectAgent(agentId: string, payload: unknown, requestKey: string = randomUUID()): Promise<Response> {
  const origin = process.env.AUTH_URL ?? "http://localhost";

  return launchProjectAgent(
    new NextRequest(`${origin}/api/projects/${fixture.projectId}/agents/${agentId}/launch`, {
      method: "POST",
      headers: { origin, "Content-Type": "application/json", "Idempotency-Key": requestKey },
      body: JSON.stringify(payload),
    }),
    { params: Promise.resolve({ slug: fixture.projectId, agentId }) },
  );
}

it("rejects ambiguous launch choices before allocation and binds a direct pin to the selected second host", async () => {
  await using resources = new AsyncDisposableStack();
  const { taskId } = await request("none");
  const pair = await enableOutboundPlacement(resources, []);
  const { db } = database;
  // An omitted pin must choose the direct host. Automatic placement could
  // otherwise select the outbound host even if the route lost the selector.
  await db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, fixture.projectId));
  const { agentId } = await attachReportAgent("none");
  const placement = { kind: "pinned", executionHostId: pair.hostId };
  const deliveryPolicy = { strategy: "merge", trigger: "manual", push: "never", targetBranch: "main" };
  const allocated = async () => ({
    tasks: await db.$count(tasks, eq(tasks.projectId, fixture.projectId)),
    runs: await db.$count(runs, eq(runs.projectId, fixture.projectId)),
    intents: await db.$count(taskLaunchIntents, eq(taskLaunchIntents.projectId, fixture.projectId)),
    requests: await db.$count(taskLaunchRequests, eq(taskLaunchRequests.projectId, fixture.projectId)),
  });
  const before = await allocated();
  const api = await SwaggerParser.dereference(path.resolve("../docs/api/web.openapi.yaml"));
  const post = api.paths?.[projectAgentLaunchPath]?.post;
  const requestBody = post && "requestBody" in post ? post.requestBody : undefined;
  const schema = requestBody && "content" in requestBody ? requestBody.content["application/json"]?.schema : undefined;

  if (!schema) throw new Error("Missing agent launch request schema");
  const valid = new Ajv({ strict: false, validateFormats: false }).compile(schema as AnySchema);
  const preview = { taskId, expectedTaskRevision: 0, expectedSettingsToken: "token" };

  expect(valid({ placement })).toBe(true);
  expect(valid({ ...preview, executionHostId: pair.hostId, deliveryPolicy })).toBe(true);
  for (const invalid of [
    { executionHostId: pair.hostId }, { deliveryPolicy }, { taskId, deliveryPolicy },
    { taskId, expectedTaskRevision: 0 }, { ...preview, placement, executionHostId: pair.hostId },
  ]) {
    const result = await submitProjectAgent(agentId, invalid);

    expect(result.status, JSON.stringify(invalid)).toBe(422);
    expect(valid(invalid)).toBe(false);
  }
  const oversized = await submitProjectAgent(agentId, { runnerId: "x".repeat(65536) });
  const refused = await oversized.json();

  expect(oversized.status).toBe(413);
  expect(refused).toMatchObject({ details: { reason: "json_body_too_large" } });
  expectWebPostReceipt(projectAgentLaunchPath, oversized, refused);
  expect((await submitProjectAgent("launch-agents:facade", { placement })).status).toBe(422);
  expect(await allocated()).toEqual(before);

  const response = await submitProjectAgent(agentId, { placement });
  const receipt = await response.json();

  expect(response.status, JSON.stringify(receipt)).toBe(202);
  expectWebPostReceipt(projectAgentLaunchPath, response, receipt);
  const [bound] = await db.select({ hostId: executionAssignments.executionHostId }).from(runs)
    .innerJoin(executionAssignments, eq(executionAssignments.id, runs.executionAssignmentId))
    .where(eq(runs.id, receipt.runId));

  expect(bound).toEqual({ hostId: pair.hostId });
  await assertRemotePromptAcknowledged(receipt.runId, pair);
});

it("serializes the attachment wait on a direct one-slot launch with a running sibling", async () => {
  const { db } = database;
  const link = await attachReportAgent("none");
  await db.update(agentProjectLinks).set({ maxConcurrentRuns: 1 }).where(eq(agentProjectLinks.id, link.id));
  await db.insert(runs).values({
    id: randomUUID(), projectId: fixture.projectId, runKind: "agent", agentId: link.agentId,
    agentWorkspace: "none", flowVersion: "agent", status: "Running",
  });
  try {
    const response = await submitProjectAgent(link.agentId, {});
    const receipt = await response.json();

    expect(response.status, JSON.stringify(receipt)).toBe(202);
    expect(receipt).toMatchObject({ status: "Pending", queueReason: "launch_attachment_capacity_wait" });
    expectWebPostReceipt(projectAgentLaunchPath, response, receipt);
  } finally {
    await db.update(runs).set({ status: "Abandoned", endedAt: new Date() }).where(eq(runs.agentId, link.agentId));
  }
});

it.each([
  { version: 1, agentId: "launch-agents:delivery" },
  { version: 2, agentId: "launch-agents:delivery" },
  { version: 2, agentId: "launch-agents:facade" },
])("replays an accepted V$version helper after disabling $agentId under current authority", async ({ version, agentId }) => {
  const { db } = database;
  const { taskId } = await request("worktree");
  const placement = { kind: "anyEligible" as const };
  const selection = { taskId, agentId, ...(agentId === "launch-agents:delivery" ? { workspace: "worktree" as const } : {}) };
  const preview = await taskLaunchOptionsSnapshot(
    db, fixture.projectId, selection, version === 2 ? { placement, activeLaunch: null } : undefined,
    { helperAuxiliary: true, actorId: fixture.userId },
  );
  const key = randomUUID();
  const body = {
    taskId, workspace: selection.workspace,
    expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
    ...(version === 2 ? { placement } : {}),
  };
  const send = (requestKey: string, payload: typeof body) => submitProjectAgent(agentId, payload, requestKey);
  const accepted = await send(key, body);
  const receipt = await accepted.json();
  expect(accepted.status, JSON.stringify(receipt)).toBe(202);
  expectWebPostReceipt(projectAgentLaunchPath, accepted, receipt);
  const link = and(eq(agentProjectLinks.agentId, agentId), eq(agentProjectLinks.projectId, fixture.projectId));
  try {
    await db.update(agentProjectLinks).set({ enabled: false }).where(link);
    const replay = await send(key, body);
    const result = await replay.json();
    expect(replay.status, JSON.stringify(result)).toBe(202);
    expect(result).toEqual(receipt);
    expectWebPostReceipt(projectAgentLaunchPath, replay, result);
    expect(replay.headers.get("Location")).toEqual(accepted.headers.get("Location"));
    const changed = await send(key, { ...body, expectedTaskRevision: preview.taskRevision + 1 });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ details: { reason: "launch_request_key_conflict" } });
    const fresh = await send(randomUUID(), body);
    expect(fresh.status).toBe(409);
    expect(await fresh.json()).toMatchObject({ code: "PRECONDITION" });
    await db.update(users).set({ accountStatus: "disabled" }).where(eq(users.id, fixture.userId));
    expect((await send(key, body)).status).toBe(403);
  } finally {
    await db.update(users).set({ accountStatus: "active" }).where(eq(users.id, fixture.userId));
    await db.update(agentProjectLinks).set({ enabled: true }).where(link);
    if (version === 2) await cancelVersionedInteractiveTaskLaunch(
      db, await interactiveTaskLaunchPrincipal(), receipt.requestId, receipt.stateVersion, randomUUID(),
    );
  }
});

it.each(["manual", "auto_on_ready"] as const)("records a task-bound Flow-driving agent as a manual source-backed Flow intent with the reviewed attachment policy (%s)", async (trigger) => {
  const body = await request("worktree");
  await assignToDelivery(body.taskId);
  const { db } = database;
  const link = { projectId: fixture.projectId, agentId: "launch-agents:facade" };
  const [defaults] = await db.select({ executionPolicyDefault: projects.executionPolicyDefault })
    .from(projects).where(eq(projects.id, fixture.projectId));
  await db.update(projects).set({
    executionPolicyDefault: { preset: "supervised", overrides: { promotion: "auto_on_ready" } },
  }).where(eq(projects.id, fixture.projectId));
  onTestFinished(async () => {
    await db.update(projects).set(defaults).where(eq(projects.id, fixture.projectId));
  });
  const automatic = trigger === "auto_on_ready";
  const policy = {
    targetBranch: automatic ? "release/v3" : "release/v2",
    strategy: "pull_request",
    ...(automatic ? { trigger } : {}),
  } as const;
  const update = async (deliveryPolicyOverride: typeof policy | null): Promise<void> =>
    updateAgentLink({
      ...link,
      review: (await readBindingImpact(db, link)).guard,
      patch: { deliveryPolicyOverride },
    }, db);
  await git(fixture.repo, "branch", policy.targetBranch, "main");
  await update(policy);
  onTestFinished(() => update(null));
  const query = new URLSearchParams({ taskId: body.taskId, agentId: link.agentId, helper: "1" });
  const options = await taskLaunchOptions(new Request(`http://localhost/api/task-launch-intents/options?${query}`, {
    headers: { Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json` },
  }));
  const preview = await options.json();
  expect(options.status, JSON.stringify(preview)).toBe(200);
  expect(preview.target).toMatchObject({
    kind: "flow", flowId: fixture.flowId, targetBranch: policy.targetBranch,
    deliveryPolicy: { ...policy, trigger, push: "never" },
    autoPromote: automatic,
  });
  expect(preview.placementV2).toBeUndefined();
  const { POST } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/launch/route");
  const response = await POST(
    new NextRequest(
      `http://localhost/api/projects/${fixture.projectId}/agents/launch-agents:facade/launch`,
      {
        method: "POST",
        headers: {
          origin: "http://localhost",
          "content-type": "application/json",
          "Idempotency-Key": randomUUID(),
        },
        body: JSON.stringify({
          taskId: body.taskId,
          expectedTaskRevision: preview.taskRevision,
          expectedSettingsToken: preview.settingsToken,
        }),
      },
    ),
    {
      params: Promise.resolve({
        slug: fixture.projectId,
        agentId: "launch-agents:facade",
      }),
    },
  );

  expect(response.status).toBe(202);
  const receipt = await response.json();
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  expect(intent.basis).toMatchObject({
    kind: "manual",
    userId: fixture.userId,
  });
  expect(intent.executionWitness).toMatchObject({
    role: "auxiliary", targetKind: "flow", flowId: fixture.flowId,
  });
  expect(intent.settingsSnapshot).toMatchObject({
    kind: "flow",
    flowId: fixture.flowId,
    targetBranch: policy.targetBranch,
    deliveryPolicy: { ...preview.target.deliveryPolicy, targetBranchOrigin: "link_override" },
    serverExecution: {
      kind: "agent_trigger",
      execution: {
        agentId: "launch-agents:facade",
        agentPolicyOverlay: { autoApply: "permissions" },
        agentDeliveryPolicyOverride: policy,
      },
    },
  });
  const bound = await prepareTaskLaunchIntent(db, receipt.intentId);
  expect(bound.state).toBe("run_bound");
  const [run] = await db.select({
    targetBranch: workspaces.targetBranch,
    deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
  }).from(runs).innerJoin(workspaces, eq(workspaces.runId, runs.id)).where(eq(runs.id, bound.runId!));
  expect(run).toMatchObject({
    targetBranch: policy.targetBranch,
    deliveryPolicySnapshot: { ...preview.target.deliveryPolicy, targetBranchOrigin: "link_override" },
  });
  expect(intent.settingsSnapshot).toMatchObject({ autoPromote: automatic });
  const restore = new Error("restore the pending helper for teardown");
  await expect(db.transaction(async (tx) => {
    const [review] = await tx.update(runs).set({ status: "Review" }).where(eq(runs.id, bound.runId!))
      .returning({ hold: runs.promotionHold });
    const promote = vi.fn();

    await deliverRunIfAutoReady(bound.runId!, tx, promote);
    if (automatic) {
      expect(review.hold).toBeNull();
      expect(promote).toHaveBeenCalledExactlyOnceWith(bound.runId,
        { targetBranch: policy.targetBranch, autoOnReady: true }, expect.anything(), tx);
    } else {
      expect(review.hold).toMatchObject({ source: "launch" });
      expect(promote).not.toHaveBeenCalled();
    }
    throw restore;
  })).rejects.toBe(restore);
});

it.each(["manual", "auto_on_ready"] as const)("freezes the selected %s PR trigger and dispatches only approved assigned agent delivery", async (trigger) => {
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const { db } = database;
  const { taskId } = await request("worktree");
  const link = await assignToDelivery(taskId);
  const automatic = trigger === "auto_on_ready";
  const inherited = automatic ? "manual" : "auto_on_ready";
  const policy = { strategy: "pull_request", push: "never", targetBranch: null } as const;
  await db.update(agentProjectLinks).set({
    taskParticipation: "manual", deliveryPolicyOverride: { ...policy, trigger: inherited },
  }).where(eq(agentProjectLinks.id, link.id));
  onTestFinished(async () => {
    await db.update(agentProjectLinks).set({
      taskParticipation: link.taskParticipation, deliveryPolicyOverride: link.deliveryPolicyOverride,
    }).where(eq(agentProjectLinks.id, link.id));
  });
  const options = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
  const preview = await options.json();
  expect(preview).toMatchObject({
    assignedAgent: { automaticDeliverySupported: true },
    deliveryPolicyDefault: { strategy: "pull_request", trigger: inherited },
  });
  const receipt = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
    taskId, expectedTaskRevision: preview.task.revision, expectedTargetRevision: preview.task.targetRevision,
    expectedSettingsToken: preview.settingsToken, deliveryPolicy: { ...policy, trigger }, autoPromote: automatic,
  }, randomUUID());
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, receipt.intentId));
  expect(intent.settingsSnapshot).toMatchObject({
    autoPromote: automatic, deliveryPolicy: { strategy: "pull_request", trigger },
  });
  const { runId } = await prepareTaskLaunchIntent(db, receipt.intentId);
  if (!runId) throw new Error("Expected a bound assigned-agent Run");
  const restore = new Error("Restore pending agent for teardown");
  await expect(db.transaction(async (tx) => {
    const [review] = await tx.update(runs).set({ status: "Review" }).where(eq(runs.id, runId)).returning();
    const promote = vi.fn();
    await deliverRunIfAutoReady(runId, tx, promote);
    expect(review.deliveryPolicySnapshot).toMatchObject({ strategy: "pull_request", trigger });
    expect(review.promotionHold).toEqual(automatic ? null : expect.objectContaining({ source: "launch" }));
    expect(promote).toHaveBeenCalledTimes(automatic ? 1 : 0);
    throw restore;
  })).rejects.toBe(restore);
});

it("round-trips inherited remote assigned agent policies as manual and refuses explicit automation before reservation", async () => {
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const { db } = database;
  const projectId = randomUUID();
  const repoUrl = "https://git.example.test/team/remote.git";
  await db.insert(projects).values({
    id: projectId, slug: projectId, name: "Remote agent delivery", taskKey: "RMD",
    sourceKind: "remote", repoUrl, repoPath: null, maisterYamlPath: null,
    sourceLocatorDigest: sourceLocatorDigest(repoUrl), executionHostAutoPlacement: true,
  });
  await database.pool.query(
    `INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name)
     SELECT $1,$2,package_install_id,package_name FROM project_package_attachments
     WHERE project_id=$3 AND package_name='launch-agents'`, [randomUUID(), projectId, fixture.projectId],
  );
  const linkId = randomUUID();
  await db.insert(agentProjectLinks).values({
    id: linkId, projectId, agentId: "launch-agents:delivery", taskParticipation: "manual",
  });
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);
  await seedProjectRunnerReadiness(db, {
    projectId, hostId: pair.hostId, adminId: fixture.userId, runnerId: fixture.runnerId,
  });
  const principal = await interactiveTaskLaunchPrincipal();
  for (const strategy of ["pull_request", "publish_branch"] as const) {
    const taskId = randomUUID();
    const automatic = { strategy, push: "on_success", trigger: "auto_on_ready", targetBranch: null } as const;
    await db.update(agentProjectLinks).set({ deliveryPolicyOverride: automatic }).where(eq(agentProjectLinks.id, linkId));
    await db.insert(tasks).values({
      id: taskId, projectId, number: strategy === "pull_request" ? 1 : 2, title: strategy, prompt: strategy,
      assignedAgentLinkId: linkId, targetRevision: 1, targetSource: "explicit",
    });
    const options = await GET(new NextRequest(`https://maister.test/api/runs/launch-options?taskId=${taskId}&executionHostId=${pair.hostId}`));
    const preview = await options.json();
    expect(preview).toMatchObject({
      assignedAgent: { automaticDeliverySupported: false, eligible: true },
      deliveryPolicyDefault: { strategy, push: "on_success", trigger: "manual" },
      settingsToken: expect.any(String),
    });
    const body = {
      taskId, expectedTaskRevision: preview.task.revision, expectedTargetRevision: preview.task.targetRevision,
      expectedSettingsToken: preview.settingsToken, placement: preview.placementV2,
    };
    await expect(acceptVersionedInteractiveTaskLaunch(db, principal, {
      ...body, deliveryPolicy: automatic, autoPromote: true,
    }, randomUUID())).rejects.toMatchObject({ details: { reason: "delivery_policy_inconsistent" } });
    const receipt = await acceptVersionedInteractiveTaskLaunch(db, principal, {
      ...body, deliveryPolicy: preview.deliveryPolicyDefault, autoPromote: false,
    }, randomUUID());
    expect(receipt.kind).toBe("pendingSource");
    await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, receipt.stateVersion, randomUUID());
  }
});

async function assignToDelivery(taskId: string): Promise<typeof agentProjectLinks.$inferSelect> {
  const [link] = await database.db.select().from(agentProjectLinks).where(and(
    eq(agentProjectLinks.projectId, fixture.projectId),
    eq(agentProjectLinks.agentId, "launch-agents:delivery"),
  ));
  await database.db.update(tasks).set({
    assignedAgentLinkId: link.id, targetRevision: 1, targetSource: "explicit",
  }).where(eq(tasks.id, taskId));

  return link;
}

async function assignedNoneHelperRequest() {
  const body = await request("none");
  await assignToDelivery(body.taskId);

  return {
    ...body,
    expectedSettingsToken: await taskLaunchSettingsToken(database.db, body.taskId, body, { helperAuxiliary: true }),
  };
}

async function with0552AttachmentWriter<T>(write: () => Promise<T>): Promise<T> {
  // Freeze the exact 0552 field set independently of the current reader.
  const oldWriter = vi.spyOn(attachment, "taskAgentAttachmentDigest").mockImplementation((row) => retryDigest({
    id: row.id, enabled: row.enabled, runnerOverrideId: row.runnerOverrideId,
    branchBase: row.branchBase, executionPolicyOverride: row.executionPolicyOverride,
    config: row.config, canReadBrain: row.canReadBrain, canWriteBrain: row.canWriteBrain,
    memoryEnabled: row.memoryEnabled, crossProjectReach: row.crossProjectReach, contextRepos: row.contextRepos,
  }));

  try {
    return await write();
  } finally {
    oldWriter.mockRestore();
  }
}

async function facadeSource0552(taskId: string, project: typeof projects.$inferSelect) {
  const db: Db = database.db;
  const facade = { taskId, projectId: project.id, agentId: "launch-agents:facade" };
  const { snapshot } = await createAgentFlowTaskLaunchSource(db, { ...facade, trigger: { source: "manual" } });
  const { agentDeliveryPolicyOverride: _absent, ...execution } = snapshot.execution;
  const metadataDigest = await with0552AttachmentWriter(() =>
    agentTargetMetadataToken(db, project, { agentId: facade.agentId }));
  const revisionDigest = retryDigest({
    identity: { ...facade, source: "manual", eventId: null, attemptId: null },
    execution, metadataDigest, branchBase: snapshot.branchBase ?? null,
  });

  return { ...snapshot, execution, revisionDigest };
}

it("accepts the 0552 helper digest only while every unrecorded setting remains inherited", async () => {
  const db: Db = database.db;
  const body = await request("worktree");
  const accepted = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), body, randomUUID());
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, accepted.intentId));
  const settings = intent.settingsSnapshot;

  if (settings.kind !== "agent" || settings.version !== 2 || !settings.agentSnapshot)
    throw new Error("Expected a frozen standalone helper");
  const [task] = await db.select().from(tasks).where(eq(tasks.id, body.taskId));
  const [project] = await db.select().from(projects).where(eq(projects.id, fixture.projectId));
  const [link] = await db.select().from(agentProjectLinks).where(and(
    eq(agentProjectLinks.agentId, body.agentId), eq(agentProjectLinks.projectId, fixture.projectId),
  ));
  const historical = await facadeSource0552(body.taskId, project);
  const [metadataDigest, attachmentDigest] = await with0552AttachmentWriter(() => Promise.all([
    agentTaskLaunchMetadataToken(db, task, project, body),
    attachment.taskAgentAttachmentDigest(link),
  ]));
  const standalone = {
    ...intent, executionWitness: null, agentLinkId: null,
    settingsSnapshot: {
      ...settings,
      agentSnapshot: { ...settings.agentSnapshot, metadataDigest, attachmentDigest },
    },
  };

  expect(metadataDigest).not.toBe(settings.agentSnapshot.metadataDigest);
  await assertStoredAgentTriggerLaunchSource(db, historical);
  await assertFrozenTaskAgentCurrent(db, standalone);
  const rollback = new Error("Restore the helper links");

  await expect(db.transaction(async (tx) => {
    await tx.update(agentProjectLinks).set({ memoryWritePolicy: "review" })
      .where(eq(agentProjectLinks.projectId, fixture.projectId));
    await expect(assertStoredAgentTriggerLaunchSource(tx, historical)).rejects.toMatchObject({
      details: { reason: "launch_source_changed" },
    });
    await expect(assertFrozenTaskAgentCurrent(tx, standalone)).rejects.toMatchObject({
      details: { reason: "launch_settings_changed" },
    });
    throw rollback;
  })).rejects.toBe(rollback);
});

async function seedLaunchTask(): Promise<string> {
  const taskId = randomUUID();
  const [allocation] = await database.db
    .select({
      number: sql<number>`coalesce(max(${tasks.number}), 0) + 1`.mapWith(
        Number,
      ),
    })
    .from(tasks)
    .where(eq(tasks.projectId, fixture.projectId));

  await database.db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: allocation.number,
    title: "Agent request",
    prompt: "Implement this exact task",
    qualificationMode: "required",
    flowId: null,
  });

  return taskId;
}

async function request(workspace: "none" | "repo_read" | "worktree") {
  const taskId = await seedLaunchTask();
  const selection = {
    taskId,
    agentId: "launch-agents:delivery",
    workspace,
    runnerId: fixture.runnerId,
  };

  return {
    ...selection,
    expectedTaskRevision: 0,
    expectedSettingsToken: await taskLaunchSettingsToken(
      database.db,
      taskId,
      selection,
    ),
  };
}

it.each(["none", "repo_read", "worktree"] as const)(
  "accepts a manual %s agent target without qualification and binds one real agent run",
  async (workspace) => {
    const body = await request(workspace);
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );

    expect(accepted.basis).toBe("manual");
    expect(accepted.snapshot).toMatchObject({
      kind: "agent",
      workspace,
      flowId: null,
      agentId: body.agentId,
    });
    if (workspace === "none") expect(accepted.snapshot.baseCommit).toBeNull();
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(bound.state).toBe("run_bound");
    expect(bound.runId).toBeTruthy();
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));

    expect(run).toMatchObject({
      runKind: "agent",
      agentKind: "code_delivery",
      flowId: null,
      taskLaunchIntentId: accepted.intentId,
      agentWorkspace: workspace,
      deliveryPolicySnapshot: {
        deliveryObligation: workspace === "worktree" ? "code_delivery" : "non_code_report",
      },
      status: "Pending",
      taskAdmissionSnapshot: { version: 2, basis: "manual" },
    });
    const sessions = await database.db
      .select()
      .from(runSessions)
      .where(eq(runSessions.runId, run.id));

    expect(sessions).toHaveLength(1);
    expect(sessions[0].runnerId).toBe(fixture.runnerId);
    expect(
      (await taskAgentDefinition.frozenTaskAgentDefinition(database.db, run))?.parsed.prompt,
    ).toContain("Execute the exact task request");
    expect(
      (await prepareTaskLaunchIntent(database.db, accepted.intentId)).runId,
    ).toBe(run.id);
  },
);

it("retains the real workspace limit for a recovered bound launch until the held revision changes", async () => {
  const db = database.db;
  const accepted = await acceptInteractiveTaskLaunch(
    db,
    await interactiveTaskLaunchPrincipal(),
    await request("none"),
    randomUUID(),
  );
  const bound = await prepareTaskLaunchIntent(db, accepted.intentId);
  const [run] = await db.select().from(runs).where(eq(runs.id, bound.runId!));
  const { cwd, repoPath, projectSlug } = await taskAgentPreparationWorkspace(
    db,
    run,
  );
  const bytes = 1048577;

  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(cwd, "large-source"), Buffer.alloc(bytes));
  const baseline = await captureOperationalGeneration(
    db,
    cwd,
    await captureOperationalBaseline(db, cwd, "plain_directory"),
    [],
  );

  await db
    .update(runs)
    .set({
      operationalIntegrityBaseline: {
        ...baseline,
        owner: { cwd, repoPath, projectSlug },
      },
    })
    .where(eq(runs.id, run.id));
  await db
    .update(taskLaunchIntents)
    .set({
      state: "queued",
      dueAt: new Date(0),
      stateVersion: sql`${taskLaunchIntents.stateVersion} + 1`,
    })
    .where(eq(taskLaunchIntents.id, accepted.intentId));
  const [seeded] = await db
    .insert(platformRuntimeSettings)
    .values({
      id: "singleton",
      defaultRunnerId: fixture.runnerId,
    })
    .onConflictDoNothing()
    .returning({ id: platformRuntimeSettings.id });
  let heldRevision: number;

  try {
    await updateIntegritySettings(db, { maxSizeMiB: 1 }, "test");
    const held = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(held).toMatchObject({
      runId: run.id,
      state: "held",
      reason: "launch_agent_integrity_refused",
    });
    heldRevision = held.stateVersion;
  } finally {
    if (seeded)
      await db
        .delete(platformRuntimeSettings)
        .where(eq(platformRuntimeSettings.id, seeded.id));
    else await updateIntegritySettings(db, { maxSizeMiB: null }, "test");
  }
  expect(await loadTaskLaunchIntegrityLimit(db, run.id)).toMatchObject({
    stage: "dispatch",
    resource: "primary",
    limitAxis: "bytes",
    observed: bytes,
    maximum: 1048576,
    unit: "B",
  });
  await cancelInteractiveTaskLaunch(
    db,
    await interactiveTaskLaunchPrincipal(),
    accepted.intentId,
    { expectedStateVersion: heldRevision },
    randomUUID(),
  );
  expect(await loadTaskLaunchIntegrityLimit(db, run.id)).toBeUndefined();
});

it("retains a first-dispatch limit in the terminal cause of a Running delivery agent", async () => {
  const db = database.db;
  const accepted = await acceptInteractiveTaskLaunch(
    db,
    await interactiveTaskLaunchPrincipal(),
    await request("none"),
    randomUUID(),
  );
  const bound = await prepareTaskLaunchIntent(db, accepted.intentId);
  const [run] = await db.select().from(runs).where(eq(runs.id, bound.runId!));
  const { cwd } = await taskAgentPreparationWorkspace(db, run);

  await mkdir(cwd, { recursive: true });
  await writeFile(path.join(cwd, "large-source"), Buffer.alloc(1048577));
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const { loadRunTerminalCause } = await import("@/lib/runs/terminal-cause");

  expect((await tryStartRun(run.id, { db })).started).toBe(true);
  const [seeded] = await db
    .insert(platformRuntimeSettings)
    .values({
      id: "singleton",
      defaultRunnerId: fixture.runnerId,
    })
    .onConflictDoNothing()
    .returning({ id: platformRuntimeSettings.id });
  const commit = taskLaunchFirstDispatch.commitTaskAgentLaunchFirstDispatch;
  const check = vi
    .spyOn(taskLaunchFirstDispatch, "commitTaskAgentLaunchFirstDispatch")
    .mockImplementationOnce(async (...args) => {
      await updateIntegritySettings(db, { maxSizeMiB: 1 }, "test");
      try {
        return await commit(...args);
      } finally {
        await updateIntegritySettings(db, { maxSizeMiB: null }, "test");
      }
    });
  const creates = fake.callsOf("createSession").length;

  try {
    await startAgentSession(run.id, { db });
  } finally {
    check.mockRestore();
    if (seeded)
      await db
        .delete(platformRuntimeSettings)
        .where(eq(platformRuntimeSettings.id, seeded.id));
  }
  const [settled] = await db.select().from(runs).where(eq(runs.id, run.id));

  expect(settled.status).toBe("Failed");
  expect(fake.callsOf("createSession")).toHaveLength(creates);
  expect(await loadRunTerminalCause(db, run.id, settled.status)).toMatchObject({
    reason: "launch_agent_integrity_refused",
    integrityLimit: { stage: "dispatch", limitAxis: "bytes", maximum: 1048576 },
  });
});

it("fails an initial primary dispatch when the frozen definition disappears before spawn", async () => {
  const db = database.db;
  const { taskId, link } = await assignedDeliveryTask();
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const source = path.join(root, "package", "maister-agents", "delivery.md");

  await db.update(agentProjectLinks).set({ taskParticipation: "manual" }).where(eq(agentProjectLinks.id, link.id));
  try {
    const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    const accepted = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
      taskId, expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
      expectedSettingsToken: preview.settingsToken,
    }, randomUUID());
    const { runId } = await prepareTaskLaunchIntent(db, accepted.intentId);
    if (!runId) throw new Error("Expected a bound primary attempt");
    expect((await tryStartRun(runId, { db })).started).toBe(true);
    // Lose the provider after admission checks, at the exact read used by Resume.
    const load = taskAgentDefinition.frozenTaskAgentDefinition;
    const reader = vi.spyOn(taskAgentDefinition, "frozenTaskAgentDefinition")
      .mockImplementationOnce(async (...args) => {
        await rename(source, source + ".missing");
        try {
          return await load(...args);
        } finally {
          await rename(source + ".missing", source);
        }
      });
    try {
      await startAgentSession(runId, { db });
      expect(reader).toHaveBeenCalledOnce();
    } finally {
      reader.mockRestore();
    }
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run).toMatchObject({ status: "Failed", executionRole: "primary" });
    expect(await db.select().from(executionCommands).where(and(
      eq(executionCommands.runId, runId), inArray(executionCommands.kind, ["session.create", "session.prompt"]),
    ))).toEqual([]);
  } finally {
    await db.update(agentProjectLinks).set({ taskParticipation: link.taskParticipation })
      .where(eq(agentProjectLinks.id, link.id));
  }
});

it.each(["package", "definition", "capture", "captured_definition"] as const)(
  "refuses a missing accepted agent %s with a safe typed cause",
  async (stage) => {
    const body = await request("none");
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));
    const installedPath = path.join(root, "package");
    let error: unknown;

    const sourcePath = path.join(
      installedPath,
      "maister-agents",
      "delivery.md",
    );

    if (stage === "package")
      await rename(installedPath, `${installedPath}-missing`);
    if (stage === "definition") missingAgentAsset.source = sourcePath;
    if (stage === "capture") missingAgentAsset.package = installedPath;
    if (stage === "captured_definition")
      missingAgentAsset.capturedDefinition = true;
    try {
      if (stage === "capture" || stage === "captured_definition")
        await taskAgentDefinition.captureTaskAgentPackage(database.db, run);
      else await taskAgentDefinition.frozenTaskAgentDefinition(database.db, run);
    } catch (failure) {
      error = failure;
    } finally {
      missingAgentAsset.source = "";
      missingAgentAsset.package = "";
      missingAgentAsset.capturedDefinition = false;
      const removedPath = stage === "definition" ? sourcePath : installedPath;

      if (stage !== "captured_definition")
        await rename(`${removedPath}-missing`, removedPath);
    }
    expect(error).toMatchObject({
      code: "PRECONDITION",
      details: {
        reason:
          stage === "definition" || stage === "captured_definition"
            ? "launch_agent_definition_changed"
            : "launch_agent_package_changed",
      },
      cause: { code: "ENOENT" },
    });
    const response = taskLaunchErrorResponse(error);
    const responseBody = await response.text();

    expect(response.status).toBe(409);
    expect(responseBody).not.toContain(installedPath);
    expect(responseBody).not.toContain("ENOENT");
    expect(
      (await database.db.select().from(runs).where(eq(runs.id, run.id)))[0]
        .status,
    ).toBe("Pending");
    const commands = await database.pool.query<{ n: number }>(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [run.id],
    );

    expect(commands.rows[0].n).toBe(0);
  },
);

it("admits none without a repository or synthetic SHA, while automatic launch still needs qualification", async () => {
  await database.db
    .update(projects)
    .set({ repoPath: path.join(root, "not-a-repository") })
    .where(eq(projects.id, fixture.projectId));
  try {
    const body = await request("none");
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );

    expect(accepted.snapshot.baseCommit).toBeNull();
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));

    expect(intent.settingsSnapshot.baseCommit).toBeNull();
  } finally {
    await database.db
      .update(projects)
      .set({ repoPath: fixture.repo })
      .where(eq(projects.id, fixture.projectId));
  }
  const other = await request("none");

  await expect(
    acceptAutomaticTaskLaunch(database.db, other, randomUUID()),
  ).rejects.toMatchObject({ details: { reason: "qualification_required" } });
});

async function enableDirectRunner(): Promise<() => Promise<void>> {
  const db = database.db;
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.hostKey, fake.identity.hostKey));
  const [runner] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, fixture.runnerId));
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
  await db.update(executionHosts).set({
    capabilities: {
      ...host.capabilities, workspaceProtocol: [1],
      directProjectRunners: {
        checkedAt: new Date().toISOString(), revisions: { [runner.id]: projectRunnerRevision(runner) },
      },
    },
  }).where(eq(executionHosts.id, host.id));

  return async () => {
    setDefaultTransportForTests(fake.transport);
    vi.unstubAllEnvs();
    await db.update(executionHosts).set({ capabilities: host.capabilities, readiness: host.readiness }).where(eq(executionHosts.id, host.id));
  };
}

async function enableOutboundPlacement(resources: AsyncDisposableStack, omitOperations: string[]): Promise<RemoteOperationalHostPair> {
  const db = database.db;
  resources.defer(resetApplicationLifecycleForTests);
  vi.stubEnv("AUTH_URL", "https://maister.test");
  vi.stubEnv("MAISTER_API_BASE_URL", "https://maister.test");
  resources.defer(() => { vi.unstubAllEnvs(); });
  const pair = await startRemoteOperationalHostPair({
    db, pool: database.pool, databaseUrl: database.databaseUrl, actorId: fixture.userId, mode: "wss",
    // Return end_turn normally and keep the ACP process alive until session
    // teardown. The fixture's default 10 ms exit can race prompt settlement.
    fixtureArgs: ["--hang"],
    workspaceRepositories: omitOperations.includes("resolveWorkspaceRevision")
      ? undefined
      : { [fixture.projectId]: fixture.repo },
    omitOperations,
  });
  resources.defer(() => pair.close());
  const [project] = await db.select().from(projects).where(eq(projects.id, fixture.projectId));
  await db.update(projects).set({ executionHostAutoPlacement: true, repoUrl: "https://git.example.test/team/repo.git" })
    .where(eq(projects.id, fixture.projectId));
  resources.defer(async () => {
    await db.update(projects).set({ executionHostAutoPlacement: project.executionHostAutoPlacement, repoUrl: project.repoUrl })
      .where(eq(projects.id, fixture.projectId));
  });
  await seedProjectRunnerReadiness(db, {
    hostId: pair.hostId, projectId: fixture.projectId, runnerId: fixture.runnerId, adminId: fixture.userId,
  });
  return pair;
}

async function assertVersionedRetryEnvelope(intentId: string): Promise<void> {
  const [row] = await database.db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, intentId));
  expect(row).toMatchObject({
    policyVersion: 2, policyKind: "anyEligible", operation: "retry", state: "accepted",
    executionWitness: { role: "auxiliary", targetKind: "agent" },
  });
}

async function assertRetryPromptAcknowledged(runId: string, pair: RemoteOperationalHostPair): Promise<void> {
  const { retainedOperationDemand, compileOperationDemand } = await import("@/lib/execution-host/operation-demand");
  const demand = await retainedOperationDemand(database.db, runId);
  if (!demand) throw new Error("No retained demand for retry");
  const compiled = await compileOperationDemand(database.db, demand);
  if (!compiled) throw new Error("Retry operation demand did not compile");
  expect(compiled.operations).not.toContain("resolveWorkspaceRevision");
  await assertRemotePromptAcknowledged(runId, pair);
  expect(pair.forwardedCounts.get("resolveWorkspaceRevision") ?? 0).toBe(0);
  const [retry] = await database.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId));
  expect(retry.status).toBe("Done");
}

async function assertRemotePromptAcknowledged(runId: string, pair: RemoteOperationalHostPair): Promise<void> {
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const db = database.db;
  const run = await driveRemotePreparation(db, pair, runId, 15_000);
  expect((await tryStartRun(runId, { db })).started).toBe(true);
  await withEventPump(pair, runId, () => startAgentSession(runId, {
    db, assignmentId: run.executionAssignmentId!, executionHosts: createExecutionHosts({ db, transport: pair.transport }),
  }));
  const prompts = await db.select().from(executionCommands).where(and(
    eq(executionCommands.runId, runId), eq(executionCommands.kind, "session.prompt"),
  ));
  expect(prompts).toMatchObject([{ executionHostId: pair.hostId, state: "succeeded" }]);
}

async function attachReportAgent(workspace: "none" | "repo_read", sourceBranch = "main"): Promise<typeof agentProjectLinks.$inferSelect> {
  const stem = `report-${randomUUID()}`;
  const agentId = `launch-agents:${stem}`;
  const file = path.join(root, "package", "maister-agents", `${stem}.md`);
  const source = workspace === "repo_read" ? `workspace_ref: ${sourceBranch}\n` : "";
  await writeFile(file, `---\nname: Report\ndescription: report\nkind: code_delivery\nworkspace: ${workspace}\n${source}mode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nDraft the report.\n`);
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,'launch-agents','v1','authored','Report','report',$2,'session','[\"manual\"]','read_only',$3,true)",
    [agentId, workspace, file],
  );
  const [link] = await database.db.insert(agentProjectLinks).values({
    id: randomUUID(), projectId: fixture.projectId, agentId, taskParticipation: "manual",
  }).returning();
  return link;
}

it.each(["none", "repo_read"] as const)("refuses explicit Git delivery on a %s helper before reserving work", async (workspace) => {
  const { db } = database;
  const { agentId, ...body } = await request(workspace);
  const deliveryPolicy = {
    strategy: "publish_branch", push: "on_success", trigger: "auto_on_ready", targetBranch: null,
  } as const;
  const response = await submitProjectAgent(agentId, { ...body, deliveryPolicy });

  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ details: { reason: "delivery_policy_inconsistent" } });
  await expect(taskLaunchOptionsSnapshot(db, fixture.projectId, {
    agentId, taskId: body.taskId, workspace, deliveryPolicy,
  }, undefined, { helperAuxiliary: true })).rejects.toMatchObject({
    details: { reason: "delivery_policy_inconsistent" },
  });
  expect(await db.$count(taskLaunchRequests, eq(taskLaunchRequests.taskId, body.taskId))).toBe(0);
  expect(await db.$count(taskLaunchIntents, eq(taskLaunchIntents.taskId, body.taskId))).toBe(0);
});

it("preserves the publication selected for a writable helper on a report attachment", async () => {
  const { db } = database;
  const { taskId } = await request("none");
  const { agentId } = await attachReportAgent("none");
  const selection = {
    agentId, taskId, workspace: "worktree",
    deliveryPolicy: { strategy: "publish_branch", push: "on_success", trigger: "auto_on_ready", targetBranch: null },
  } as const;
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, selection, undefined, { helperAuxiliary: true });
  expect(preview.target?.deliveryPolicy).toMatchObject({ strategy: "publish_branch", trigger: "auto_on_ready" });
  const accepted = await acceptInteractiveHelperAgentTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
    ...selection, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
  }, randomUUID());
  const bound = await prepareTaskLaunchIntent(db, accepted.intentId);
  expect(bound.state).toBe("run_bound");
  const [run] = await db.select().from(runs).where(eq(runs.id, bound.runId!));
  expect(run).toMatchObject({
    executionRole: "auxiliary", agentWorkspace: "worktree",
    deliveryPolicySnapshot: { ...preview.target?.deliveryPolicy, deliveryObligation: "code_delivery" },
  });
});

async function fixedReportTask(): Promise<{
  task: typeof tasks.$inferSelect;
  agentId: string;
  alternateBranch: string;
}> {
  const { db } = database;
  const { taskId } = await request("none");
  const link = await attachReportAgent("repo_read");
  // Both local and addressed preparation require the report source only.
  const [original] = await db.select({ deliveryPolicyDefault: projects.deliveryPolicyDefault })
    .from(projects).where(eq(projects.id, fixture.projectId));
  onTestFinished(async () => {
    await db.update(projects).set(original).where(eq(projects.id, fixture.projectId));
  });
  await db.update(projects).set({
    deliveryPolicyDefault: { strategy: "merge", push: "never", trigger: "manual", targetBranch: "deleted-release" },
  }).where(eq(projects.id, fixture.projectId));
  const [task] = await db.update(tasks).set({
    assignedAgentLinkId: link.id, targetRevision: 1, targetSource: "explicit",
  }).where(eq(tasks.id, taskId)).returning();
  const alternate = await git(fixture.repo, "commit-tree", "main^{tree}", "-m", "alternate root");
  const alternateBranch = `alternate-report-base-${task.number}`;
  await git(fixture.repo, "branch", alternateBranch, alternate);
  return { task, agentId: link.agentId, alternateBranch };
}

it("refuses a conflicting base before accepting a fixed repo_read source", async () => {
  const { db } = database;
  const { task, agentId, alternateBranch } = await fixedReportTask();
  const taskId = task.id;
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const response = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    defaultBaseBranch: "main", assignedAgent: { baseBranchFixed: true, workspace: "repo_read" },
  });
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
  const principal = await interactiveTaskLaunchPrincipal();
  const submit = (baseBranch: string) => acceptInteractiveTaskLaunch(db, principal, {
    taskId, agentId, workspace: "repo_read", baseBranch,
    expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
    expectedSettingsToken: preview.settingsToken,
  }, randomUUID());
  await expect(submit(alternateBranch)).rejects.toMatchObject({
    code: "PRECONDITION", details: { reason: "launch_target_unavailable" },
  });
  const accepted = await submit("main");
  expect(accepted.snapshot.baseCommit).toBe(await git(fixture.repo, "rev-parse", "main"));
  expect(await prepareTaskLaunchIntent(db, accepted.intentId)).toMatchObject({ state: "run_bound" });
});

async function boardOptionsContract() {
  const api = await SwaggerParser.dereference(path.resolve("../docs/api/web.openapi.yaml"));
  const response = api.paths?.["/api/runs/launch-options"]?.get?.responses?.["200"];
  const schema = response && "content" in response ? response.content?.["application/json"]?.schema : undefined;
  if (!schema) throw new Error("Missing Board launch options response schema");
  const validate = new Ajv({ strict: false, validateFormats: false, allErrors: true }).compile(schema as AnySchema);

  return { api, validate };
}

it("refuses a deleted fixed report source even with a valid destination", async () => {
  const { db } = database;
  const { taskId } = await request("none");
  const source = `report-source-${randomUUID()}`;
  const link = await attachReportAgent("repo_read", source);
  const [task] = await db.update(tasks).set({
    assignedAgentLinkId: link.id, targetRevision: 1, targetSource: "explicit", targetBranch: "main",
  }).where(eq(tasks.id, taskId)).returning();

  await git(fixture.repo, "branch", source, "main");
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
  await git(fixture.repo, "branch", "-d", source);
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const response = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
  expect(response.status).toBe(200);
  const options = await response.json();
  const { validate } = await boardOptionsContract();
  expect(validate(options), JSON.stringify(validate.errors)).toBe(true);
  expect(options).toMatchObject({
    defaultBaseBranch: source, defaultTargetBranch: "main",
    branches: expect.arrayContaining(["main"]),
    settingsToken: null,
    launchability: { launchable: false, reason: "launch_target_unavailable" },
  });

  const refusal = { code: "PRECONDITION", details: { reason: "launch_target_unavailable" } };
  await expect(taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId })).rejects.toMatchObject(refusal);
  await expect(acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
    taskId, agentId: link.agentId, workspace: "repo_read",
    expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
    expectedSettingsToken: preview.settingsToken,
  }, randomUUID())).rejects.toMatchObject(refusal);
});

it.each(["none", "repo_read"] as const)("reports unsupported session resume for a %s primary on both preview surfaces", async (workspace) => {
  const { db } = database;
  const { taskId } = await request("none");
  const link = await attachReportAgent(workspace);
  const runnerId = randomUUID();
  await db.insert(platformAcpRunners).values(testPlatformRunnerRow(runnerId, "opencode"));
  await db.update(agentProjectLinks).set({ runnerOverrideId: runnerId }).where(eq(agentProjectLinks.id, link.id));
  await db.update(tasks).set({
    assignedAgentLinkId: link.id, targetRevision: 1, targetSource: "explicit",
  }).where(eq(tasks.id, taskId));
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const response = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    assignedAgent: { workspace, eligible: true, continuationSupport: "resume_unsupported" },
    settingsToken: expect.any(String),
  });
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
  expect(preview.target?.continuationSupport).toMatchObject({
    writableResumeSupported: false, notice: expect.any(String),
  });
});

it("prepares the fixed repo_read source on the selected supervisor only after a matching request", async () => {
  const { db } = database;
  const { task, alternateBranch } = await fixedReportTask();
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);
  const placement = { kind: "pinned", executionHostId: pair.hostId } as const;
  const preview = await taskLaunchV2Preview(db, task.id, { placement });
  const principal = await interactiveTaskLaunchPrincipal();
  const submit = (baseBranch: string) => acceptVersionedInteractiveTaskLaunch(db, principal, {
    taskId: task.id, placement, baseBranch,
    expectedTaskRevision: preview.taskRevision, expectedTargetRevision: preview.targetRevision,
    expectedSettingsToken: preview.settingsToken,
  }, randomUUID());
  await expect(submit(alternateBranch)).rejects.toMatchObject({
    code: "PRECONDITION", details: { reason: "launch_target_unavailable" },
  });
  const receipt = await submit("main");
  expect(receipt.kind).toBe("pendingSource");
  await reconcilePendingTaskLaunchSources(db);
  const bound = await prepareTaskLaunchIntent(db, receipt.requestId);
  if (!bound.runId) throw new Error(`Read-only agent did not bind: ${bound.reason}`);
  await assertRemotePromptAcknowledged(bound.runId, pair);
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, receipt.requestId));
  expect(intent.settingsSnapshot).toMatchObject({
    workspace: "repo_read", baseBranch: "main", baseCommit: await git(fixture.repo, "rev-parse", "main"),
    agentSnapshot: { workspaceRef: "main" },
  });
});

it("keeps assigned reports manual under an automatic project merge policy", async () => {
  const { taskLaunchPolicyNeutralPreview } = await import("@/lib/tasks/launch-resolution");
  const { taskId } = await request("none");
  const link = await attachReportAgent("none");
  const [task] = await database.db.update(tasks).set({
    assignedAgentLinkId: link.id, targetRevision: 1, targetSource: "explicit",
    promotionMode: "pull_request", executionPolicy: { preset: "unattended" },
  }).where(eq(tasks.id, taskId)).returning();
  const [project] = await database.db.select().from(projects).where(eq(projects.id, fixture.projectId));
  try {
    await database.db.update(projects).set({
      deliveryPolicyDefault: { strategy: "merge", push: "never", trigger: "auto_on_ready", targetBranch: "release" },
    }).where(eq(projects.id, fixture.projectId));
    const { PATCH } = await import("@/app/api/projects/[slug]/tasks/[number]/route");
    const { GET } = await import("@/app/api/runs/launch-options/route");
    const edited = await PATCH(new NextRequest(
      `http://localhost/api/projects/${project.slug}/tasks/${task.number}`,
      {
        method: "PATCH",
        headers: { Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Review report scope", prompt: task.prompt, priority: task.priority,
          runnerId: null, expectedRevision: task.revision,
        }),
      },
    ), { params: Promise.resolve({ slug: project.slug, number: String(task.number) }) });
    expect(edited.status).toBe(200);
    const response = await GET(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`));
    expect(response.status).toBe(200);
    const session = await response.json();
    expect(session).toMatchObject({
      assignedAgent: { workspace: "none", eligible: true },
      deliveryPolicyDefault: { trigger: "manual", push: "never" },
      executionPolicyDefault: { preset: "supervised" },
    });
    const preview = await taskLaunchPolicyNeutralPreview(database.db, taskId, {});
    expect(preview.resolvedAgentDeliveryPolicy).toMatchObject({
      strategy: "merge", trigger: "manual", push: "never", deliveryObligation: "non_code_report",
      targetBranch: "release", targetBranchOrigin: "project_default",
    });
    const accepted = await acceptInteractiveTaskLaunch(database.db, await interactiveTaskLaunchPrincipal(), {
      taskId, expectedTaskRevision: session.task.revision, expectedTargetRevision: session.task.targetRevision,
      expectedSettingsToken: session.settingsToken,
    }, randomUUID());
    const [intent] = await database.db.select().from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));
    expect(intent.settingsSnapshot).toMatchObject({
      workspace: "none", executionPolicy: session.executionPolicyDefault,
      deliveryPolicy: { ...session.deliveryPolicyDefault, deliveryObligation: "non_code_report" },
    });
  } finally {
    await database.db.update(projects).set({ deliveryPolicyDefault: project.deliveryPolicyDefault })
      .where(eq(projects.id, fixture.projectId));
  }
});

it("keeps outbound helper placement through detailed preview and admission with an unknown local runner", async () => {
  const { db } = database;
  const { taskId, agentId, runnerId } = await request("worktree");
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);
  const [runner] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, runnerId));
  resources.defer(async () => {
    await db.update(platformAcpRunners).set({ readinessStatus: runner.readinessStatus }).where(eq(platformAcpRunners.id, runnerId));
  });
  await db.update(platformAcpRunners).set({ readinessStatus: "Unknown" }).where(eq(platformAcpRunners.id, runnerId));
  await db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, fixture.projectId));
  const selection = { taskId, agentId, runnerId, workspace: "worktree" } as const;
  const principal = await interactiveTaskLaunchPrincipal();

  for (const placement of [{ kind: "pinned", executionHostId: pair.hostId }, { kind: "anyEligible" }] as const) {
    const query = new URLSearchParams({
      ...selection, helper: "1", placement: placement.kind,
      ...(placement.kind === "pinned" ? { executionHostId: placement.executionHostId } : {}),
    });
    const preview = async (accept: string) => {
      const response = await taskLaunchOptions(new Request(`https://maister.test/api/task-launch-intents/options?${query}`, {
        headers: { Accept: accept },
      }));
      const body = await response.json();

      expect(response.status, body.details?.reason).toBe(200);
      return body;
    };
    const compact = await preview(TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE);
    const details = await preview(`${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json`);

    expect(compact.placement).toEqual(placement);
    expect(details).toMatchObject({
      placementV2: placement, settingsToken: compact.settingsToken, taskRevision: compact.taskRevision,
      target: { runnerIds: [runnerId], runners: expect.arrayContaining([expect.objectContaining({ id: runnerId })]) },
    });
    const receipt = await acceptVersionedInteractiveHelperTaskLaunch(db, principal, {
      ...selection, placement, expectedTaskRevision: details.taskRevision, expectedSettingsToken: details.settingsToken,
    }, randomUUID());

    expect(receipt).toMatchObject({ kind: "pendingSource", placement });
    if (placement.kind === "pinned") {
      await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, receipt.stateVersion, randomUUID());
      continue;
    }
    await reconcilePendingTaskLaunchSources(db);
    const bound = await prepareTaskLaunchIntent(db, receipt.requestId);

    if (!bound.runId) throw new Error(`Outbound helper did not bind: ${bound.reason}`);
    await assertRemotePromptAcknowledged(bound.runId, pair);
    const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, receipt.requestId));

    expect(intent.preparationIdentity).toMatchObject({ executionHostId: pair.hostId });
  }
});

it("uses the placement catalog when an assigned agent's runner is unknown locally", async () => {
  const db = database.db;
  const { taskId, link } = await assignedDeliveryTask();
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);
  const { taskLaunchPolicyNeutralPreview } = await import("@/lib/tasks/launch-resolution");
  const [runner] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, fixture.runnerId));

  try {
    await db.update(agentProjectLinks).set({ taskParticipation: "manual" }).where(eq(agentProjectLinks.id, link.id));
    await db.update(platformAcpRunners).set({ readinessStatus: "Unknown" }).where(eq(platformAcpRunners.id, fixture.runnerId));
    for (const placement of [{ kind: "anyEligible" }, { kind: "pinned", executionHostId: pair.hostId }] as const) {
      const preview = await taskLaunchPolicyNeutralPreview(db, taskId, { placement });
      expect(preview.resolvedAgentId).toBe(link.agentId);
      expect(preview.isolationSlots[0]?.runner?.id).toBe(fixture.runnerId);
    }
    await db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, fixture.projectId));
    const { GET } = await import("@/app/api/runs/launch-options/route");
    const preview = async (query: Record<string, string>) => {
      const params = new URLSearchParams({ taskId, ...query });
      const response = await GET(new NextRequest(`https://maister.test/api/runs/launch-options?${params}`));
      const options = await response.json();
      expect(response.status, JSON.stringify(options)).toBe(200);
      return options;
    };
    expect(await preview({})).toMatchObject({
      assignedAgent: { eligible: false },
      settingsToken: null,
      enrolledChoices: expect.arrayContaining([expect.objectContaining({ id: pair.hostId })]),
    });
    const placement = { kind: "pinned" as const, executionHostId: pair.hostId };
    const selected = await preview({ executionHostId: pair.hostId, runnerId: fixture.runnerId });
    expect(selected).toMatchObject({
      assignedAgent: { eligible: true, runnerId: fixture.runnerId }, placementV2: placement,
      selectedHostRunner: { id: pair.hostId, readiness: "ready" },
      taskAgents: expect.arrayContaining([expect.objectContaining({ linkId: link.id, eligible: true })]),
      settingsToken: expect.any(String),
    });
    const principal = await interactiveTaskLaunchPrincipal();
    const receipt = await acceptVersionedInteractiveTaskLaunch(db, principal, {
      taskId, placement, runnerId: fixture.runnerId,
      expectedTaskRevision: selected.task.revision, expectedTargetRevision: selected.task.targetRevision,
      expectedSettingsToken: selected.settingsToken,
    }, randomUUID());
    expect(receipt.kind).toBe("pendingSource");
    await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, receipt.stateVersion, randomUUID());
    await db.update(platformAcpRunners).set({ readinessStatus: "Ready" }).where(eq(platformAcpRunners.id, fixture.runnerId));
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.update(executionHostProjectReadiness).set({ reason: "git_source_unavailable" })
        .where(eq(executionHostProjectReadiness.hostId, pair.hostId));
    });
    expect(await preview({ executionHostId: pair.hostId })).toMatchObject({
      placementV2: placement,
      selectedHostRunner: { id: pair.hostId, readiness: "git_source_unavailable" },
    });
  } finally {
    await db.update(platformAcpRunners).set({ readinessStatus: runner.readinessStatus }).where(eq(platformAcpRunners.id, fixture.runnerId));
    await db.update(agentProjectLinks).set({ taskParticipation: link.taskParticipation }).where(eq(agentProjectLinks.id, link.id));
  }
});

it("keeps the pinned host during automatic admission when local runner readiness changes", async () => {
  const db = database.db;
  const { projectId, userId, runnerId } = fixture;
  const { taskId, link } = await assignedDeliveryTask();
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
  const [runner] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, runnerId));
  await using resources = new AsyncDisposableStack();
  resources.defer(async () => {
    await db.update(platformAcpRunners).set({ readinessStatus: runner.readinessStatus }).where(eq(platformAcpRunners.id, runnerId));
    await db.update(agentProjectLinks).set({ taskParticipation: link.taskParticipation }).where(eq(agentProjectLinks.id, link.id));
    await db.update(projects).set({ taskQueueSettings: project.taskQueueSettings }).where(eq(projects.id, projectId));
  });
  await db.update(projects).set({ taskQueueSettings: { allowAgentAutoLaunch: true } }).where(eq(projects.id, projectId));
  const [automatic] = await db.update(agentProjectLinks).set({ taskParticipation: "automatic" })
    .where(eq(agentProjectLinks.id, link.id)).returning();
  const assessment = await prepareTaskQualification(db, {
    projectId, taskId, author: { kind: "user", identity: userId, userId },
    request: {
      requestKey: randomUUID(), expectedInputRevision: 1, expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      routing: { targetKind: "agent", attachmentId: link.id, expectedLinkRevision: automatic.linkRevision, enqueue: true },
    },
  });
  await db.transaction(assessment.apply);
  const pair = await enableOutboundPlacement(resources, []);
  await db.update(projects).set({ executionHostAutoPlacement: false }).where(eq(projects.id, projectId));
  await db.update(platformAcpRunners).set({ readinessStatus: "Unknown" }).where(eq(platformAcpRunners.id, runnerId));
  const token = await issueToken({
    projectId, name: "automatic placement", tokenKind: "user", ownerUserId: userId, scopes: ["runs:launch"],
  }, db);
  const principal = await tokenTaskLaunchPrincipal(db, token.secret);
  const placement = { kind: "pinned" as const, executionHostId: pair.hostId };
  const preview = await taskLaunchV2Preview(db, taskId, { placement });
  const receipt = await acceptVersionedTokenTaskLaunch(db, principal, {
    taskId, placement, expectedTaskRevision: preview.taskRevision, expectedTargetRevision: preview.targetRevision,
    expectedSettingsToken: preview.settingsToken,
  }, randomUUID(), async () => {});
  expect(receipt.kind).toBe("pendingSource");
  await reconcilePendingTaskLaunchSources(db);
  const [accepted] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, receipt.requestId));
  expect(accepted, JSON.stringify(accepted.terminalWitness)).toMatchObject({ state: "accepted", policyHostId: pair.hostId });
  const bound = await prepareTaskLaunchIntent(db, receipt.requestId);
  if (!bound.runId) throw new Error(`Pinned agent did not bind: ${bound.reason}`);
  await assertRemotePromptAcknowledged(bound.runId, pair);
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, receipt.requestId));
  expect(intent).toMatchObject({
    preparationIdentity: { executionHostId: pair.hostId },
    dispatchCommittedAt: expect.any(Date),
    dispatchReceipt: { runId: bound.runId, addressedPreparation: { workspaceId: expect.any(String) } },
  });
});

it.each(["legacy", "versioned"])("restarts a real NONE agent through a fresh scoped manual intent without Git or synthetic qualification (%s)", async (placement) => {
  await using resources = new AsyncDisposableStack();
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const sourceController = new AbortController();
  let sourceDrive: Promise<void> | undefined;
  let sourceRunId: string | undefined;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "4";
  await database.db
    .update(projects)
    .set({ repoPath: path.join(root, "unavailable-budget-repository") })
    .where(eq(projects.id, fixture.projectId));
  try {
    const body = await assignedNoneHelperRequest();
    const principal = await interactiveTaskLaunchPrincipal();
    const original = await acceptInteractiveHelperAgentTaskLaunch(
      database.db,
      principal,
      body,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, original.intentId);

    if (!bound.runId)
      throw new Error(`NONE budget source did not bind: ${bound.reason}`);
    const runId = bound.runId;

    sourceRunId = runId;
    const { tryStartRun } = await import("@/lib/scheduler");
    const { startAgentSession } = await import("@/lib/agents/launch");

    expect((await tryStartRun(runId, { db: database.db })).started).toBe(true);
    fake.setPromptBehavior(() => new Promise(() => {}));
    sourceDrive = startAgentSession(runId, {
      db: database.db,
      signal: sourceController.signal,
    });
    await expect
      .poll(
        () =>
          fake
            .callsOf("sendPrompt")
            .some((call) => call.envelope?.fence.runId === runId),
        { timeout: 10_000 },
      )
      .toBe(true);
    await database.db
      .update(runs)
      .set({ status: "NeedsInput" })
      .where(eq(runs.id, runId));
    const hitlRequestId = randomUUID();

    await database.db.insert(hitlRequests).values({
      id: hitlRequestId,
      runId,
      stepId: "agent",
      kind: "budget_breach",
      prompt: "Decide on the budget",
      schema: {
        kind: "budget_breach",
        scope: "run",
        meter: "tokens",
        current: 120,
        limit: 100,
        decisions: ["raise", "abandon"],
      },
    });
    const firstPreview = await previewBudgetRestart(
      database.db,
      principal,
      runId,
      hitlRequestId,
    );
    expect(budgetRestartPreviewSchema.parse(firstPreview)).toEqual(firstPreview);
    const removeDrift = fake.onCall("checkpointSession", async () => {
      await database.db
        .update(tasks)
        .set({
          prompt: "Updated during checkpoint; requires a new decision",
          revision: sql`${tasks.revision}+1`,
        })
        .where(eq(tasks.id, body.taskId));
    });

    try {
      await expect(
        respondToHitl(
          {
            runId,
            hitlRequestId,
            body: { optionId: "restart", restartLaunch: firstPreview.request },
          },
          { kind: "user", userId: fixture.userId, label: "Fixture user" },
          { db: database.db, restartPrincipal: principal },
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "launch_input_changed" },
      });
    } finally {
      removeDrift();
    }
    const [paused] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, runId));
    const [failedClaim] = await database.db
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, hitlRequestId));

    expect(["NeedsInput", "NeedsInputIdle"]).toContain(paused.status);
    expect(failedClaim).toMatchObject({
      respondedAt: null,
      response: { stage: "failed", restartLaunch: firstPreview.request },
    });
    expect(
      await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.taskId, body.taskId)),
    ).toHaveLength(1);
    const pair = placement === "versioned" ? await enableOutboundPlacement(resources, ["resolveWorkspaceRevision"]) : null;
    const preview = await previewBudgetRestart(
      database.db,
      principal,
      runId,
      hitlRequestId,
    );

    expect(preview.prompt).toContain("Updated during checkpoint");
    expect(preview.request.expectedTaskRevision).toBe(
      firstPreview.request.expectedTaskRevision + 1,
    );
    const before = fake.callsOf("createSession").length;
    const response = await respondToHitl(
      {
        runId,
        hitlRequestId,
        body: { optionId: "restart", restartLaunch: preview.request },
      },
      { kind: "user", userId: fixture.userId, label: "Fixture user" },
      { db: database.db, restartPrincipal: principal },
    );
    const receipt = await response.json();

    await sourceDrive;

    expect(response.status).toBe(202);
    expect(receipt).toMatchObject({
      state: "restart_queued",
      runStatus: "Failed",
    });
    expect(fake.callsOf("createSession")).toHaveLength(before);
    if (placement === "versioned") await assertVersionedRetryEnvelope(receipt.intentId);
    const successor = await prepareTaskLaunchIntent(
      database.db,
      receipt.intentId,
    );

    if (!successor.runId)
      throw new Error(
        `NONE budget successor did not bind: ${successor.reason}`,
      );
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, receipt.intentId));
    const [next] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, successor.runId));

    expect(intent).toMatchObject({
      basis: { kind: "manual", userId: fixture.userId },
      operation: "retry",
      launchSource: "retry",
      sourceRunId: runId,
      settingsSnapshot: {
        kind: "agent",
        workspace: "none",
        baseCommit: null,
        serverExecution: {
          kind: "budget_restart",
          execution: { agentId: body.agentId },
        },
      },
    });
    expect(next).toMatchObject({
      agentId: body.agentId,
      agentWorkspace: "none",
      deliveryPolicySnapshot: {
        deliveryObligation: paused.deliveryPolicySnapshot?.deliveryObligation,
        targetBranchOrigin: expect.any(String),
        targetBranch: paused.deliveryPolicySnapshot?.targetBranch,
      },
      taskLaunchIntentId: intent.id,
      taskAdmissionSnapshot: {
        version: 2,
        basis: "manual",
        qualificationId: null,
      },
    });
    expect(next.triggerPayload).toMatchObject({
      kind: "budget_restart",
      oldRunId: runId,
      hitlRequestId,
    });
    expect(next.executionRole).toBe("auxiliary");
    if (pair) await assertRetryPromptAcknowledged(next.id, pair);
    else expect(
      await database.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, next.id)),
    ).toHaveLength(0);
  } finally {
    // A failed preview leaves a live budget gate. Release the observer even
    // when the test exits before a successful restart terminalizes its Run.
    sourceController.abort();
    fake.setPromptBehavior(async () => ({
      stopReason: "end_turn",
      meta: null,
    }));
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
    await database.db
      .update(projects)
      .set({ repoPath: fixture.repo })
      .where(eq(projects.id, fixture.projectId));
    if (sourceRunId) {
      const session = await loadActiveRunSession(database.db, sourceRunId);

      if (
        session?.hostSessionId &&
        fake.sessions.get(session.hostSessionId)?.status === "live"
      ) {
        const client = await createExecutionHosts({ db: database.db }).forRun(
          sourceRunId,
          { teardown: true },
        );

        await client.checkpoint(session.hostSessionId);
      }
    }
    await sourceDrive;
  }
});

it("defers terminal cleanup while an accepted baseline owner is active and fences its late publication", async () => {
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const { access } = await import("node:fs/promises");
  const { openAgentPreparation } =
    await import("@/lib/agents/preparation-workspace");
  const { captureOperationalBaseline } =
    await import("@/lib/agents/operational-integrity");
  const { taskAgentPreparationWorkspace } =
    await import("@/lib/tasks/launch-agent-execution");
  const { prepareAgentRunFinalization } =
    await import("@/lib/agents/finalization");
  const { runPlainAgentDirectoryGcSweep } =
    await import("@/lib/gc/plain-agent-directory-gc");
  const { tryStartRun } = await import("@/lib/scheduler");
  const { addDetachedWorktree } = await import("@/lib/worktree");
  const { runContextMountGcSweep } = await import("@/lib/gc/context-mount-gc");
  const { releaseRunContextMounts } =
    await import("@/lib/context-mounts/terminal");

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "8";
  let owner: Awaited<ReturnType<typeof openAgentPreparation>> | null = null;

  try {
    const body = await request("none");
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    if (!bound.runId)
      throw new Error(`Accepted cleanup fixture did not bind: ${bound.reason}`);
    expect((await tryStartRun(bound.runId, { db: database.db })).started).toBe(
      true,
    );
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId));
    const descriptor = await taskAgentPreparationWorkspace(database.db, run);
    const marker = path.join(descriptor.cwd, "owned-baseline-input.txt");

    await mkdir(descriptor.cwd, { recursive: true });
    await writeFile(marker, "Preserve this while preparation owns it");
    const mountPath = path.join(
      root,
      ".maister",
      fixture.projectId,
      "runs",
      run.id,
      "context",
      fixture.projectId,
    );

    await mkdir(path.dirname(mountPath), { recursive: true });
    await addDetachedWorktree({
      projectRepoPath: fixture.repo,
      worktreePath: mountPath,
      committish: "HEAD",
    });
    await database.db
      .update(runs)
      .set({
        contextMounts: [
          {
            projectId: fixture.projectId,
            slug: fixture.projectId,
            repoPath: fixture.repo,
            mountPath,
            committish: "HEAD",
          },
        ],
      })
      .where(eq(runs.id, run.id));
    owner = await openAgentPreparation(database.db, {
      runId: run.id,
      assignmentId: run.executionAssignmentId!,
      ...descriptor,
    });
    const baseline = await owner.runEffect(() =>
      captureOperationalBaseline(
        database.db as unknown as import("@/lib/execution-host/db").Db,
        descriptor.cwd,
        descriptor.resourceKind,
      ),
    );
    const terminal = await prepareAgentRunFinalization(run.id, "Abandoned", {
      db: database.db,
      expectedAssignmentId: run.executionAssignmentId!,
    });
    const terminalResult = await database.db.transaction(terminal.apply);

    expect(terminalResult.finalized).toBe(true);
    await terminal.afterCommit(terminalResult);
    const busySweep = await runPlainAgentDirectoryGcSweep({
      candidates: [
        {
          runId: run.id,
          projectSlug: fixture.projectId,
          status: "Abandoned",
          taskLaunchIntentId: accepted.intentId,
        },
      ],
    });

    expect(busySweep.failed).toBe(1);
    await expect(
      releaseRunContextMounts({ runId: run.id, db: database.db }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    const busyMountSweep = await runContextMountGcSweep({
      db: database.db,
      root,
    });

    expect(busyMountSweep.failed).toBeGreaterThanOrEqual(1);
    await expect(access(mountPath)).resolves.toBeUndefined();
    await expect(access(marker)).resolves.toBeUndefined();
    await expect(
      owner.publishBaseline({
        ...baseline,
        owner: {
          cwd: descriptor.cwd,
          repoPath: descriptor.repoPath,
          projectSlug: descriptor.projectSlug,
        },
      }),
    ).rejects.toMatchObject({ details: { reason: "assignment_fenced" } });
    await owner.release();
    owner = null;
    const completedSweep = await runPlainAgentDirectoryGcSweep({
      candidates: [
        {
          runId: run.id,
          projectSlug: fixture.projectId,
          status: "Abandoned",
          taskLaunchIntentId: accepted.intentId,
        },
      ],
    });

    expect(completedSweep.removed).toBe(1);
    const completedMountSweep = await runContextMountGcSweep({
      db: database.db,
      root,
      now: () => new Date(Date.now() + 120_000),
    });

    expect(completedMountSweep.removed).toBeGreaterThanOrEqual(1);
    await expect(access(mountPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    const commands = await database.pool.query(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [run.id],
    );

    expect(commands.rows[0].n).toBe(0);
  } finally {
    await owner?.release();
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

it("binds a current accepted automatic NONE target with real qualification evidence and no execution SHA", async () => {
  const { prepareTaskQualification } =
    await import("@/lib/tasks/qualification");
  const { qualificationFixture } =
    await import("@/test-support/task-qualification");
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "8";
  try {
    const body = await request("none");
    const assessment = await prepareTaskQualification(database.db, {
      projectId: fixture.projectId,
      taskId: body.taskId,
      author: {
        kind: "user",
        identity: fixture.userId,
        userId: fixture.userId,
      },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        enqueue: false,
      },
    });

    await database.db.transaction(assessment.apply);
    await database.db
      .update(tasks)
      .set({
        launchMode: "auto",
        launchIntent: "triage_then_launch",
        triageStatus: "triaged",
        triageFlagOrigin: null,
      })
      .where(eq(tasks.id, body.taskId));
    const [task] = await database.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, body.taskId));
    const accepted = await acceptAutomaticTaskLaunch(
      database.db,
      {
        ...body,
        expectedTaskRevision: task.revision,
        expectedSettingsToken: await taskLaunchSettingsToken(
          database.db,
          task.id,
          body,
        ),
      },
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(accepted.basis).toBe("automatic");
    expect(accepted.snapshot.baseCommit).toBeNull();
    expect(bound.state).toBe("run_bound");
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));

    if (intent.basis.kind !== "automatic")
      throw new Error("Automatic fixture lost its real assessment basis");
    expect(intent.basis.evidenceSha).toMatch(/^[a-f0-9]{40}$/);
    expect(run.taskAdmissionSnapshot).toMatchObject({
      version: 2,
      basis: "automatic",
      mode: "required",
      evidenceSha: intent.basis.evidenceSha,
      qualificationId: intent.basis.qualificationId,
    });
    expect(intent.settingsSnapshot.baseCommit).toBeNull();
  } finally {
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

it("refuses a symlinked agent capture ancestor before any outside write or model command", async () => {
  const { access, readdir, rename, symlink, unlink } =
    await import("node:fs/promises");
  const { captureTaskAgentPackage } =
    await import("@/lib/tasks/launch-agent-definition");
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const outside = await mkdtempReal("agent-capture-outside-");
  const originalOutsideEntries = await readdir(outside);
  const captureRoot = path.join(root, ".maister", "accepted-agent-captures");
  const savedRoot = `${captureRoot}-${randomUUID()}`;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "8";
  await mkdir(captureRoot, { recursive: true });
  await rename(captureRoot, savedRoot);
  await symlink(outside, captureRoot);
  try {
    const body = await request("none");
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      body,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    if (!bound.runId)
      throw new Error(
        `Capture containment fixture did not bind: ${bound.reason}`,
      );
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId));

    await expect(
      captureTaskAgentPackage(database.db, run),
    ).rejects.toMatchObject({ code: "CONFIG" });
    await expect(
      captureTaskAgentPackage(database.db, { ...run, id: "../outside" }),
    ).rejects.toMatchObject({
      details: { reason: "launch_capture_path_invalid" },
    });
    expect(await readdir(outside)).toEqual(originalOutsideEntries);
    await expect(access(path.join(outside, run.id))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const commands = await database.pool.query(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [run.id],
    );

    expect(commands.rows[0].n).toBe(0);
  } finally {
    await unlink(captureRoot);
    await rename(savedRoot, captureRoot);
    await rm(outside, { recursive: true, force: true });
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

it.each(["legacy", "versioned"])("requires a fresh displayed manual decision for task-bound pre-work retry and binds through the common agent engine (%s)", async (placement) => {
  await using resources = new AsyncDisposableStack();
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "8";
  try {
    const { getAgentRetryOptions, acceptAgentRetry, getAgentRetryReceipt } =
      await import("@/lib/agents/retry");
    const { prepareUndispatchedAgentFailure } =
      await import("@/lib/agents/finalization");
    const { agentRetryIntents } = await import("@/lib/db/schema");
    const principal = await interactiveTaskLaunchPrincipal();
    const body = await assignedNoneHelperRequest();
    const original = await acceptInteractiveHelperAgentTaskLaunch(
      database.db,
      principal,
      body,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, original.intentId);

    if (!bound.runId)
      throw new Error(`Retry source did not bind: ${bound.reason}`);
    const [source] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId));
    const terminal = await prepareUndispatchedAgentFailure(source.id, {
      db: database.db,
      expectedAssignmentId: source.executionAssignmentId!,
    });

    await database.db.transaction(terminal.apply);
    const pair = placement === "versioned" ? await enableOutboundPlacement(resources, ["resolveWorkspaceRevision"]) : null;
    const { GET } = await import("@/app/api/runs/[runId]/retry-options/route");
    const { POST } = await import("@/app/api/runs/[runId]/retry/route");
    const params = { params: Promise.resolve({ runId: source.id }) };
    const optionsResponse = await GET(
      new Request(
        `http://local/runs/${source.id}/retry-options?runnerId=${encodeURIComponent(fixture.runnerId)}`,
      ),
      params,
    );
    const options: Awaited<ReturnType<typeof getAgentRetryOptions>> =
      await optionsResponse.json();

    expect(optionsResponse.status).toBe(200);

    expect(options.reason).toBeNull();
    expect(options).toMatchObject({
      eligible: true,
      launchRequest: {
        taskId: body.taskId,
        agentId: body.agentId,
        workspace: "none",
        relaunchOfRunId: source.id,
      },
    });
    if (!options.launchRequest || !options.selectedRunnerId)
      throw new Error("Retry preview omitted canonical request");
    expect(taskLaunchBodySchema.parse(options.launchRequest)).toEqual(
      options.launchRequest,
    );
    const decision = {
      runnerId: options.selectedRunnerId,
      requestKey: randomUUID(),
      previewFingerprint: options.previewFingerprint,
      strategy: options.strategy,
      launchRequest: options.launchRequest,
    };

    await expect(
      acceptAgentRetry(database.db, source.id, fixture.userId, decision),
    ).rejects.toMatchObject({
      details: { reason: "launch_manual_authority_required" },
    });
    const origin = process.env.AUTH_URL ?? "http://local";
    const acceptedResponse = await POST(
      new Request(`${origin}/runs/${source.id}/retry`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify(decision),
      }),
      params,
    );
    const receipt: Awaited<ReturnType<typeof acceptAgentRetry>> =
      await acceptedResponse.json();

    expect(acceptedResponse.status).toBe(202);

    expect(receipt).toMatchObject({
      sourceRunId: source.id,
      runId: null,
      intentState: "accepted",
      cleanup: null,
    });
    expect(
      await database.db
        .select()
        .from(agentRetryIntents)
        .where(eq(agentRetryIntents.sourceRunId, source.id)),
    ).toHaveLength(0);
    const [accepted] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, receipt.retryIntentId));

    expect(accepted).toMatchObject({
      operation: "retry",
      executionWitness: { role: "auxiliary", predecessorRunId: source.id },
      launchSource: "retry",
      basis: { kind: "manual", userId: fixture.userId },
      sourceRunId: source.id,
      settingsSnapshot: {
        workspace: "none",
        serverExecution: {
          kind: "agent_retry",
          execution: { agentId: body.agentId },
        },
      },
    });
    if (placement === "versioned") await assertVersionedRetryEnvelope(accepted.id);
    const successor = await prepareTaskLaunchIntent(database.db, accepted.id);

    expect(successor.state).toBe("run_bound");
    expect(
      (
        await getAgentRetryReceipt(
          database.db,
          source.id,
          accepted.id,
          fixture.userId,
        )
      ).runId,
    ).toBe(successor.runId);
    if (pair) await assertRetryPromptAcknowledged(successor.runId!, pair);
    await database.db
      .update(tasks)
      .set({
        prompt: "Changed after acceptance",
        revision: sql`${tasks.revision}+1`,
      })
      .where(eq(tasks.id, body.taskId));
    const replay = await acceptAgentRetry(
      database.db,
      source.id,
      fixture.userId,
      decision,
      principal,
    );

    expect(replay.retryIntentId).toBe(accepted.id);
    expect(replay.runId).toBe(successor.runId);
    const newer = await getAgentRetryOptions(
      database.db,
      source.id,
      fixture.userId,
    );

    expect(newer.eligible).toBe(false);
    expect(newer.existingIntentId).toBe(accepted.id);
  } finally {
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

it("dispatches a qualified domain-event-only NONE agent with its actual stored trigger", async () => {
  const { domainEvents } = await import("@/lib/db/schema");
  const { createStandaloneAgentTaskLaunchSource } =
    await import("@/lib/agents/flow-launch-authority");
  const { prepareTaskQualification } =
    await import("@/lib/tasks/qualification");
  const { qualificationFixture } =
    await import("@/test-support/task-qualification");
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
  let stop: (() => void) | undefined;

  try {
    const body = await request("none");
    const assessment = await prepareTaskQualification(database.db, {
      projectId: fixture.projectId,
      taskId: body.taskId,
      author: {
        kind: "user",
        identity: fixture.userId,
        userId: fixture.userId,
      },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        enqueue: false,
      },
    });

    await database.db.transaction(assessment.apply);
    const [event] = await database.db
      .insert(domainEvents)
      .values({
        projectId: fixture.projectId,
        taskId: body.taskId,
        kind: "task.created",
        payload: {},
        actorType: "system",
        occurredAt: new Date(),
      })
      .returning();
    const source = await createStandaloneAgentTaskLaunchSource(database.db, {
      agentId: "launch-agents:events",
      projectId: fixture.projectId,
      taskId: body.taskId,
      workspace: "none",
      launchOverrideRunnerId: fixture.runnerId,
      trigger: {
        source: "domain_event",
        eventId: event.id,
        payload: { eventKind: event.kind },
      },
    });
    const launchRequest = await serverTaskLaunchRequest(database.db, source, {
      taskId: body.taskId,
      agentId: "launch-agents:events",
      workspace: "none",
      runnerId: fixture.runnerId,
    });
    const accepted = await acceptServerTaskLaunch(
      database.db,
      source,
      launchRequest,
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(accepted.basis).toBe("automatic");
    expect(bound.state).toBe("run_bound");
    expect((await tryStartRun(bound.runId!, { db: database.db })).started).toBe(
      true,
    );
    let witnessed = false;

    stop = fake.onCall("createSession", async () => {
      const [intent] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));
      const [run] = await database.db
        .select()
        .from(runs)
        .where(eq(runs.id, bound.runId!));

      expect(intent.dispatchCommittedAt).not.toBeNull();
      expect(run).toMatchObject({
        triggerSource: "domain_event",
        triggerEventId: event.id,
        taskAdmissionSnapshot: { version: 2, basis: "automatic" },
      });
      expect(intent.settingsSnapshot).toMatchObject({
        kind: "agent",
        workspace: "none",
        baseCommit: null,
        serverExecution: {
          agentWorkspace: "none",
          execution: { triggerSource: "domain_event" },
        },
      });
      witnessed = true;
    });
    await startAgentSession(bound.runId!, {
      db: database.db,
      executionHosts: await createExecutionHosts({ db: database.db }),
    });
    expect(witnessed).toBe(true);
  } finally {
    stop?.();
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

it("uses a fresh private taskless Flow carrier and refuses its later edited input at dispatch", async () => {
  const { launchAgentRun } = await import("@/lib/agents/launch");
  const { tryStartRun } = await import("@/lib/scheduler");
  const { assertTaskAdmissionForDispatch } =
    await import("@/lib/tasks/qualification-admission");
  const { createTasklessAgentFlowCarrier } =
    await import("@/lib/agents/carrier-launch-authority");
  const { loadAgentContext } = await import("@/lib/agents/launch");
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;

  process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
  try {
    const body = await request("worktree");
    const selection = { flowId: fixture.flowId, runnerId: fixture.runnerId };
    const blocker = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      {
        taskId: body.taskId,
        ...selection,
        expectedTaskRevision: body.expectedTaskRevision,
        expectedSettingsToken: await taskLaunchSettingsToken(
          database.db,
          body.taskId,
          selection,
        ),
      },
      randomUUID(),
    );
    const blockedRun = await prepareTaskLaunchIntent(
      database.db,
      blocker.intentId,
    );

    expect(blockedRun.state).toBe("run_bound");
    expect(
      (await tryStartRun(blockedRun.runId!, { db: database.db })).started,
    ).toBe(true);
    const original = {
      agentId: "launch-agents:facade",
      projectId: fixture.projectId,
      trigger: { source: "manual" as const },
      db: database.db,
    };
    const launched = await launchAgentRun(original);

    if ("deduped" in launched || "queued" in launched)
      throw new Error(
        "Fresh taskless carrier did not return its immediate private allocation",
      );
    expect(launched.status).toBe("Pending");
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, launched.runId));
    const [task] = await database.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, run.taskId!));

    expect(task).toMatchObject({
      agentId: "launch-agents:facade",
      createdByUserId: null,
      qualificationMode: "required",
      currentQualificationId: null,
      revision: 0,
    });
    expect(run.taskAdmissionSnapshot).toMatchObject({
      version: 1,
      mode: "legacy",
      qualificationId: null,
      carrier: {
        agentId: "launch-agents:facade",
        inputSnapshot: {
          version: 2,
          taskId: task.id,
          prompt: "Follow the exact task.\n",
        },
      },
    });
    const historical = await with0552AttachmentWriter(() => launchAgentRun(original));

    if ("deduped" in historical || "queued" in historical)
      throw new Error("Expected an independent taskless carrier");
    expect(historical.status).toBe("Pending");
    await assertTaskAdmissionForDispatch(database.db, historical.runId);
    const [verified] = await database.db.select({ checkedAt: runs.taskAdmissionCheckedAt })
      .from(runs).where(eq(runs.id, historical.runId));

    expect(verified.checkedAt).toBeInstanceOf(Date);
    const context = await loadAgentContext(database.db, original);

    await expect(
      createTasklessAgentFlowCarrier(
        database.db,
        context,
        { ...original, taskId: task.id },
        fixture.flowId,
      ),
    ).rejects.toMatchObject({
      details: { reason: "agent_carrier_scope_changed" },
    });
    await database.db
      .update(tasks)
      .set({
        prompt: "A future request is a separate decision",
        revision: sql`${tasks.revision}+1`,
      })
      .where(eq(tasks.id, task.id));
    await expect(
      assertTaskAdmissionForDispatch(database.db, run.id),
    ).rejects.toMatchObject({
      details: { reason: "agent_carrier_scope_changed" },
    });
    const commands = await database.pool.query(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [run.id],
    );

    expect(commands.rows[0].n).toBe(0);
  } finally {
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
    else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousCap;
  }
});

it("retains the accepted agent runner provenance when the engine injects its frozen runner", async () => {
  const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
  try {
    const body = await request("none");
    const { runnerId: _runnerId, ...selection } = body;
    const accepted = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      {
        ...selection,
        expectedSettingsToken: await taskLaunchSettingsToken(
          database.db,
          body.taskId,
          selection,
        ),
      },
      randomUUID(),
    );
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(bound.state).toBe("run_bound");
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));
    const [session] = await database.db
      .select()
      .from(runSessions)
      .where(eq(runSessions.runId, bound.runId!));

    expect(intent.settingsSnapshot.sessions[0]).toMatchObject({
      runnerId: fixture.runnerId,
      runnerResolutionTier: "platformDefault",
    });
    expect(session).toMatchObject({
      runnerId: fixture.runnerId,
      runnerResolutionTier: "platformDefault",
      resolutionSource: "platformDefault",
    });
  } finally {
    if (previousCap === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
  }
});

async function runningExecutionParentFixture() {
  const { tryStartRun } = await import("@/lib/scheduler");
  const parentRequest = await request("worktree");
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

it.each(["execution_plan", "delegated_child"] as const)(
  "revalidates a pre-override %s Flow agent source without accepting policy changes",
  async (kind) => {
    const { parent, parentTaskId } = await runningExecutionParentFixture();
    const { taskId } = await request("worktree");
    const db: Db = database.db;
    const { projectId } = fixture;
    const parentRunId = parent.runId!;
    const agentId = "launch-agents:facade";
    const token = await issueOrchestratorRunToken({ projectId, runId: parentRunId, db });
    const operationKey = randomUUID();
    const body = {
      target: { agentId }, mode: "task" as const,
      title: "Agent request", prompt: "Implement this exact task",
    };
    const operation = delegationLaunchOperation("delegate", token.tokenId, parentRunId, operationKey, body);

    await addTaskRelation({
      projectId, fromTaskId: parentTaskId, toTaskId: taskId, kind: "parent_of",
      actor: { type: "system", id: null },
    }, db);
    await db.transaction(async (tx) => {
      await tx.update(tasks).set({ delegationSpec: { agentId } }).where(eq(tasks.id, taskId));
      await establishExecutionChildAdmission(tx, {
        projectId, parentRunId, childTaskId: taskId, planRevision: delegationPlanRevision(operation),
      });
      await tx.update(tasks).set({ launchMode: kind === "execution_plan" ? "auto" : "manual" })
        .where(eq(tasks.id, taskId));
    });

    const source = kind === "execution_plan"
      ? await createPlanAgentTaskLaunchSource(db, projectId, taskId)
      : await createDelegatedTaskLaunchSource(db, await tokenTaskLaunchPrincipal(db, token.secret),
          projectId, taskId, body, operationKey);
    const { agentDeliveryPolicyOverride, ...execution } = source.snapshot.execution;
    const legacy = { ...source.snapshot, execution };

    expect(agentDeliveryPolicyOverride).toBeNull();
    const historicalSource = { ...source, snapshot: legacy };
    const accepted = await acceptServerTaskLaunch(db, historicalSource,
      await serverTaskLaunchRequest(db, historicalSource, { taskId, agentId }), operationKey);
    const bound = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(bound.state).toBe("run_bound");
    expect((await tryStartRun(bound.runId!, { db })).started).toBe(true);
    onTestFinished(async () => {
      await db.transaction((tx) => abandonRunInTransaction(tx, bound.runId!));
    });
    const link = and(eq(agentProjectLinks.projectId, projectId), eq(agentProjectLinks.agentId, agentId));

    try {
      await db.update(agentProjectLinks).set({ deliveryPolicyOverride: { strategy: "pull_request" } }).where(link);
      await expect(assertAcceptedTaskLaunchServerSource(db, accepted.intentId)).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: kind === "execution_plan" ? "plan_launch_source_changed" : "delegation_launch_source_changed" },
      });
    } finally {
      await db.update(agentProjectLinks).set({ deliveryPolicyOverride: null }).where(link);
    }
  },
);

async function acceptedAgentExecutionChildFixture() {
  const { domainEvents } = await import("@/lib/db/schema");
  const { createStandaloneAgentTaskLaunchSource } =
    await import("@/lib/agents/flow-launch-authority");
  const { parent, parentTaskId } = await runningExecutionParentFixture();
  const child = await request("none");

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
    establishExecutionChildAdmission(
      tx as unknown as import("@/lib/execution-host/db").Db,
      {
        projectId: fixture.projectId,
        parentRunId: parent.runId!,
        childTaskId: child.taskId,
        planRevision: "agent-child-fixture-v1",
      },
    ),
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

it("binds an admitted NONE execution child with parent lineage without counting its own preparing reservation twice", async () => {
  const previousAgents = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const previousFlows = process.env.MAISTER_MAX_CONCURRENT_RUNS;
  const previousFanout = process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "12";
  process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = "1";
  try {
    const { parent, accepted } = await acceptedAgentExecutionChildFixture();
    const bound = await prepareTaskLaunchIntent(database.db, accepted.intentId);

    expect(accepted.basis).toBe("execution_child");
    expect(bound.state).toBe("run_bound");
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));

    expect(run).toMatchObject({
      parentRunId: parent.runId,
      rootRunId: parent.runId,
      launchMode: "auto",
      taskAdmissionSnapshot: {
        version: 2,
        basis: "execution_child",
        parent: { parentRunId: parent.runId },
      },
    });
    expect(
      await database.db
        .select()
        .from(runs)
        .where(eq(runs.parentRunId, parent.runId!)),
    ).toHaveLength(1);
  } finally {
    if (previousAgents === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousAgents;
    if (previousFlows === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
    else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousFlows;
    if (previousFanout === undefined)
      delete process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;
    else process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = previousFanout;
  }
});

it.each([
  { change: "proof_changed", phase: "queued" },
  { change: "parent_terminal", phase: "queued" },
  { change: "proof_changed", phase: "bound" },
  { change: "parent_terminal", phase: "bound" },
] as const)(
  "holds a $phase agent child after $change without changing its frozen basis or dispatching the model",
  async ({ change, phase }) => {
    const previousAgents = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    const previousFlows = process.env.MAISTER_MAX_CONCURRENT_RUNS;
    const previousFanout = process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;

    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "12";
    process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = "1";
    try {
      const { parent, child, accepted } =
        await acceptedAgentExecutionChildFixture();
      const [before] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));
      const [originalTask] = await database.db
        .select()
        .from(tasks)
        .where(eq(tasks.id, child.taskId));

      if (phase === "bound") {
        const bound = await prepareTaskLaunchIntent(
          database.db,
          accepted.intentId,
        );

        expect(bound.state).toBe("run_bound");
      }
      if (change === "proof_changed") {
        await database.db.transaction((tx) =>
          establishExecutionChildAdmission(
            tx as unknown as import("@/lib/execution-host/db").Db,
            {
              projectId: fixture.projectId,
              parentRunId: parent.runId!,
              childTaskId: child.taskId,
              planRevision: "agent-child-fixture-v2",
            },
          ),
        );
        const [changedTask] = await database.db
          .select()
          .from(tasks)
          .where(eq(tasks.id, child.taskId));

        expect(changedTask.prompt).toBe(originalTask.prompt);
        expect(changedTask.revision).toBe(originalTask.revision);
        expect(changedTask.qualificationInputRevision).toBe(
          originalTask.qualificationInputRevision,
        );
      } else
        await database.db
          .update(runs)
          .set({ status: "Abandoned", endedAt: new Date() })
          .where(eq(runs.id, parent.runId!));
      if (phase === "bound") {
        const { dispatchBoundTaskLaunchIntent } =
          await import("@/lib/tasks/launch-dispatch");

        await dispatchBoundTaskLaunchIntent(database.db, accepted.intentId);
      } else await prepareTaskLaunchIntent(database.db, accepted.intentId);
      const [after] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));

      expect(after).toMatchObject({
        state: "held",
        reason:
          change === "proof_changed"
            ? "qualification_child_stale"
            : "qualification_parent_unavailable",
      });
      expect(after.basis).toEqual(before.basis);
      expect(after.inputSnapshot).toEqual(before.inputSnapshot);
      expect(after.settingsSnapshot).toEqual(before.settingsSnapshot);
      const commands = await database.pool.query(
        "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
        [after.preparationIdentity?.runId ?? after.runId],
      );

      expect(commands.rows[0].n).toBe(0);
    } finally {
      if (previousAgents === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousAgents;
      if (previousFlows === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousFlows;
      if (previousFanout === undefined)
        delete process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;
      else process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = previousFanout;
    }
  },
);

it.each([
  {
    agentId: "launch-agents:delivery",
    workspace: "none" as const,
    kind: "agent",
  },
  { agentId: "launch-agents:facade", kind: "flow" },
])(
  "queues the public $kind task agent through automatic admission instead of impersonating a manual decision",
  async (target) => {
    const { launchAgentRun } = await import("@/lib/agents/launch");
    const { prepareTaskQualification } =
      await import("@/lib/tasks/qualification");
    const { qualificationFixture } =
      await import("@/test-support/task-qualification");
    const body = await request("none");
    const launchInput = {
      agentId: target.agentId,
      projectId: fixture.projectId,
      taskId: body.taskId,
      ...(target.workspace ? { workspace: target.workspace } : {}),
      trigger: { source: "manual" as const },
      db: database.db,
    };

    await expect(launchAgentRun(launchInput)).rejects.toMatchObject({
      details: { reason: "qualification_required" },
    });
    expect(
      await database.db.select().from(runs).where(eq(runs.taskId, body.taskId)),
    ).toHaveLength(0);
    const assessment = await prepareTaskQualification(database.db, {
      projectId: fixture.projectId,
      taskId: body.taskId,
      author: {
        kind: "user",
        identity: fixture.userId,
        userId: fixture.userId,
      },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        enqueue: false,
      },
    });

    await database.db.transaction(assessment.apply);
    const first = await launchAgentRun(launchInput);

    if (!("queued" in first))
      throw new Error("Public task agent bypassed durable intent admission");
    expect(first.receipt).toMatchObject({
      basis: "automatic",
      state: "queued",
      runId: null,
      snapshot: { kind: target.kind },
    });
    const replay = await launchAgentRun(launchInput);

    expect(replay).toEqual(first);
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, first.receipt.intentId));

    expect(intent).toMatchObject({
      principalKind: "system",
      actorUserId: null,
      basis: { kind: "automatic" },
    });
    expect(
      await database.db.select().from(runs).where(eq(runs.taskId, body.taskId)),
    ).toHaveLength(0);
  },
);

it("prepares and reuses the actual writable shared child tree while retaining its original seed after both HEADs advance", async () => {
  const { launchAgentRun, startAgentSession } =
    await import("@/lib/agents/launch");
  const { findSharedTreeWorkspace } = await import("@/lib/runs/shared-tree");
  const { resolveBaseCommit } = await import("@/lib/worktree");
  const { commitWorktreeFile } = await import("@/test-support/git-remote-fixture");
  const { stat, readFile } = await import("node:fs/promises");
  const { tryStartRun } = await import("@/lib/scheduler");
  const previousAgents = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  const previousFlows = process.env.MAISTER_MAX_CONCURRENT_RUNS;
  const previousFanout = process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;

  process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "12";
  process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = "4";
  try {
    // An extra queued sibling would be promoted by the first child's slot release.
    const { parent, parentTaskId } = await runningExecutionParentFixture();
    const createSharedChild = async () => {
      const child = await request("none");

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
        establishExecutionChildAdmission(
          tx as unknown as import("@/lib/execution-host/db").Db,
          {
            projectId: fixture.projectId,
            parentRunId: parent.runId!,
            childTaskId: child.taskId,
            planRevision: "shared-child-plan-v1",
          },
        ),
      );
      const result = await launchAgentRun({
        agentId: "launch-agents:events",
        projectId: fixture.projectId,
        taskId: child.taskId,
        workspace: "worktree",
        workspaceMode: "shared",
        parentRunId: parent.runId!,
        rootRunId: parent.runId!,
        trigger: { source: "domain_event" },
        db: database.db,
      });

      if (!("queued" in result))
        throw new Error("Shared child did not enter durable admission");
      const bound = await prepareTaskLaunchIntent(
        database.db,
        result.receipt.intentId,
      );

      expect(bound.state).toBe("run_bound");

      return { receipt: result.receipt, runId: bound.runId! };
    };
    const first = await createSharedChild();

    expect((await tryStartRun(first.runId, { db: database.db })).started).toBe(
      true,
    );
    await startAgentSession(first.runId, {
      db: database.db,
      executionHosts: await createExecutionHosts({ db: database.db }),
    });
    await fake.waitForCanonicalEvents();
    const owner = await findSharedTreeWorkspace(database.db, parent.runId!);

    if (!owner)
      throw new Error("Shared allocator did not persist the root workspace");
    const [workspace] = await database.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, owner.id));
    if (!workspace?.worktreePath) throw new Error("Expected a local fixture worktree");
    const inode = (await stat(workspace.worktreePath)).ino;
    const marker = path.join(workspace.worktreePath, "shared-owner-proof.txt");

    await writeFile(marker, "Retain the existing shared root bytes\n");
    await commitWorktreeFile({
      repo: workspace.worktreePath,
      file: "shared-owner-proof.txt",
      message: "Shared child proof",
    });
    const sharedHead = await resolveBaseCommit({
      projectRepoPath: workspace.worktreePath,
      baseRef: "HEAD",
    });

    await writeFile(
      path.join(fixture.repo, "later-main-proof.txt"),
      "A later main revision\n",
    );
    await commitWorktreeFile({
      repo: fixture.repo,
      file: "later-main-proof.txt",
      message: "Later main proof",
    });
    const mainHead = await resolveBaseCommit({
      projectRepoPath: fixture.repo,
      baseRef: "HEAD",
    });

    expect(sharedHead).not.toBe(workspace.baseCommit);
    expect(mainHead).not.toBe(workspace.baseCommit);
    const second = await createSharedChild();
    const [secondIntent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, second.receipt.intentId));

    expect(secondIntent.settingsSnapshot).toMatchObject({
      baseCommit: workspace.baseCommit,
      agentSnapshot: {
        sharedRoot: {
          workspaceId: workspace.id,
          baseCommit: workspace.baseCommit,
        },
      },
    });
    expect(
      await database.db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, second.runId)),
    ).toHaveLength(0);
    expect((await tryStartRun(second.runId, { db: database.db })).started).toBe(
      true,
    );
    await startAgentSession(second.runId, {
      db: database.db,
      executionHosts: await createExecutionHosts({ db: database.db }),
    });
    await fake.waitForCanonicalEvents();
    const [secondRun] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, second.runId));
    const [secondPrepared] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, second.receipt.intentId));

    const [preparationDiagnostic] = await database.db
      .select({ failure: agentPreparationOperations.failure })
      .from(agentPreparationOperations)
      .where(eq(agentPreparationOperations.runId, second.runId));

    expect(
      secondPrepared.dispatchCommittedAt,
      JSON.stringify(preparationDiagnostic?.failure),
    ).not.toBeNull();
    expect(
      readLocalOperationalBaselineCwd(secondRun.operationalIntegrityBaseline),
    ).toBe(
      workspace.worktreePath,
    );
    expect((await stat(workspace.worktreePath)).ino).toBe(inode);
    expect(await readFile(marker, "utf8")).toBe(
      "Retain the existing shared root bytes\n",
    );
    expect(
      await resolveBaseCommit({
        projectRepoPath: workspace.worktreePath,
        baseRef: "HEAD",
      }),
    ).toBe(sharedHead);
    expect(
      (await findSharedTreeWorkspace(database.db, parent.runId!))?.id,
    ).toBe(workspace.id);
  } finally {
    if (previousAgents === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousAgents;
    if (previousFlows === undefined)
      delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
    else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousFlows;
    if (previousFanout === undefined)
      delete process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT;
    else process.env.MAISTER_MAX_ORCHESTRATOR_FANOUT = previousFanout;
  }
});

async function queuedReservedAgentFixture(
  triggerSource: "cron" | "domain_event",
) {
  const { agentSchedules, domainEvents } = await import("@/lib/db/schema");
  const { claimCronAgentAttempt, claimEventAgentAttempt } =
    await import("@/lib/agents/trigger-attempts");
  const { launchAgentRun } = await import("@/lib/agents/launch");
  const { prepareTaskQualification } =
    await import("@/lib/tasks/qualification");
  const { qualificationFixture } =
    await import("@/test-support/task-qualification");
  const body = await request("none");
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

it.each(["cron", "domain_event"] as const)(
  "hands the actual %s reservation to the accepted intent before the producer claim expires",
  async (triggerSource) => {
    const { agentTriggerAttempts } = await import("@/lib/db/schema");
    const { launchAgentRun } = await import("@/lib/agents/launch");
    const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
    try {
      const { body, attempt, input, launched, claimedAt } =
        await queuedReservedAgentFixture(triggerSource);
      const [acknowledged] = await database.db
        .select()
        .from(agentTriggerAttempts)
        .where(eq(agentTriggerAttempts.id, attempt.id));

      expect(acknowledged).toMatchObject({
        outcome: "queued",
        runId: null,
        originalRunId: null,
      });
      expect(acknowledged.settledAt).not.toBeNull();
      await database.db
        .update(agentTriggerAttempts)
        .set({ dueAt: new Date(claimedAt.getTime() - 60_000) })
        .where(eq(agentTriggerAttempts.id, attempt.id));
      expect(await launchAgentRun(input)).toEqual(launched);
      const bound = await prepareTaskLaunchIntent(
        database.db,
        launched.receipt.intentId,
      );

      expect(bound).toMatchObject({
        state: "run_bound",
        runId: attempt.reservedRunId,
      });
      const [receipt] = await database.db
        .select()
        .from(agentTriggerAttempts)
        .where(eq(agentTriggerAttempts.id, attempt.id));

      expect(receipt).toMatchObject({
        outcome: "queued",
        runId: attempt.reservedRunId,
        originalRunId: attempt.reservedRunId,
      });
      expect(
        await database.db
          .select()
          .from(runs)
          .where(eq(runs.taskId, body.taskId)),
      ).toHaveLength(1);
    } finally {
      if (previousCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
    }
  },
);

it.each(["held", "cancelled"] as const)(
  "projects current %s intent ownership for an acknowledged trigger with no Run",
  async (state) => {
    const { getAgentAttemptHistory } =
      await import("@/lib/agents/activity-queries");
    const { cancelInteractiveTaskLaunch } =
      await import("@/lib/tasks/launch-cancel");
    const { agentTriggerAttempts } = await import("@/lib/db/schema");
    const previousCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
    try {
      const { body, agentId, attempt, launched } =
        await queuedReservedAgentFixture("domain_event");

      if (state === "held") {
        await database.db
          .update(tasks)
          .set({
            prompt: "A changed request must be reviewed",
            revision: sql`${tasks.revision}+1`,
          })
          .where(eq(tasks.id, body.taskId));
        expect(
          (
            await prepareTaskLaunchIntent(
              database.db,
              launched.receipt.intentId,
            )
          ).state,
        ).toBe("held");
      } else
        await cancelInteractiveTaskLaunch(
          database.db,
          await interactiveTaskLaunchPrincipal(),
          launched.receipt.intentId,
          { expectedStateVersion: launched.receipt.stateVersion },
          randomUUID(),
        );
      const history = await getAgentAttemptHistory(database.db, {
        projectId: fixture.projectId,
        agentId,
        limit: 100,
      });
      const projected = history.items.find(
        (item) => item.attemptId === attempt.id,
      );
      const [trigger] = await database.db
        .select()
        .from(agentTriggerAttempts)
        .where(eq(agentTriggerAttempts.id, attempt.id));

      expect(projected).toMatchObject({
        outcome: "queued",
        runId: null,
        launchIntent: {
          intentId: launched.receipt.intentId,
          taskId: body.taskId,
          state,
        },
      });
      expect(projected?.launchIntent?.taskNumber).toBeGreaterThan(0);
      expect(trigger.outcome).toBe("queued");
      expect(
        await database.db
          .select()
          .from(runs)
          .where(eq(runs.taskId, body.taskId)),
      ).toHaveLength(0);
    } finally {
      if (previousCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousCap;
    }
  },
);

it("holds a queued bearer standalone agent when its automatic arm is withdrawn", async () => {
  const { prepareTaskQualification } =
    await import("@/lib/tasks/qualification");
  const { qualificationFixture } =
    await import("@/test-support/task-qualification");
  const { issueToken } = await import("@/lib/tokens/issue");
  const { tokenTaskLaunchPrincipal } = await import("@/lib/tasks/launch-token");
  const { acceptTokenTaskLaunch } = await import("@/lib/tasks/launch-intent");
  const body = await request("none");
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
  await database.db
    .update(tasks)
    .set({
      launchMode: "auto",
      launchIntent: "triage_then_launch",
      triageStatus: "triaged",
      triageFlagOrigin: null,
    })
    .where(eq(tasks.id, body.taskId));
  const [task] = await database.db
    .select()
    .from(tasks)
    .where(eq(tasks.id, body.taskId));
  const token = await issueToken(
    {
      projectId: fixture.projectId,
      name: "agent automatic arm",
      tokenKind: "user",
      ownerUserId: fixture.userId,
      scopes: ["runs:launch"],
    },
    database.db,
  );
  const principal = await tokenTaskLaunchPrincipal(database.db, token.secret);
  const accepted = await acceptTokenTaskLaunch(
    database.db,
    principal,
    {
      ...body,
      expectedTaskRevision: task.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        task.id,
        body,
      ),
    },
    randomUUID(),
  );

  expect(accepted).toMatchObject({
    state: "queued",
    runId: null,
    basis: "automatic",
  });
  await database.db
    .update(tasks)
    .set({ launchMode: null })
    .where(eq(tasks.id, task.id));
  const blocked = await prepareTaskLaunchIntent(database.db, accepted.intentId);

  expect(blocked).toMatchObject({
    state: "held",
    runId: null,
    reason: "launch_automation_not_armed",
  });
  expect(
    await database.db.select().from(runs).where(eq(runs.taskId, task.id)),
  ).toHaveLength(0);
  const commands = await database.pool.query<{ n: number }>(
    "SELECT count(*)::int n FROM execution_commands WHERE run_id IN (SELECT id FROM runs WHERE task_id=$1)",
    [task.id],
  );

  expect(commands.rows[0].n).toBe(0);
});

it.each([
  "queued_claim",
  "scheduler_claim",
  "preparation_binding",
  "first_dispatch",
  "agent_dispatch",
] as const)(
  "retains accepted child identity and budget across transient parent contention at %s",
  async (phase) => {
    const previousAgents = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    const previousFlows = process.env.MAISTER_MAX_CONCURRENT_RUNS;

    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "32";
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "32";
    const writer = await database.pool.connect();
    let writerLocked = false;
    let stopWorker: (() => Promise<void>) | undefined;
    const restoreSpies: (() => void)[] = [];

    try {
      const { parent, accepted } = await acceptedAgentExecutionChildFixture();
      const [original] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));
      const lockParent = async (): Promise<void> => {
        await writer.query("BEGIN");
        await writer.query(
          "SELECT id FROM runs WHERE id=$1 FOR NO KEY UPDATE",
          [parent.runId],
        );
        writerLocked = true;
      };
      const { promoteNextPending, tryStartRun } =
        await import("@/lib/scheduler");
      const { startAgentSession } = await import("@/lib/agents/launch");

      if (phase === "preparation_binding") {
        const claim = taskLaunchClaims.claimTaskLaunchIntent;
        const spy = vi
          .spyOn(taskLaunchClaims, "claimTaskLaunchIntent")
          .mockImplementation(async (...args) => {
            const result = await claim(...args);

            if (args[1] === accepted.intentId) await lockParent();

            return result;
          });

        restoreSpies.push(() => spy.mockRestore());
        await prepareTaskLaunchIntent(database.db, accepted.intentId);
      } else if (phase === "queued_claim" || phase === "scheduler_claim") {
        await lockParent();
        if (phase === "queued_claim")
          await prepareTaskLaunchIntent(database.db, accepted.intentId);
        else await promoteNextPending({ db: database.db, pool: "agent" });
      } else {
        const bound = await prepareTaskLaunchIntent(
          database.db,
          accepted.intentId,
        );

        expect(bound.state).toBe("run_bound");
        if (phase === "first_dispatch") {
          await lockParent();
          await dispatchBoundTaskLaunchIntent(database.db, accepted.intentId);
        } else {
          expect(
            (await tryStartRun(bound.runId!, { db: database.db })).started,
          ).toBe(true);
          const commit =
            taskLaunchFirstDispatch.commitTaskAgentLaunchFirstDispatch;
          const spy = vi
            .spyOn(
              taskLaunchFirstDispatch,
              "commitTaskAgentLaunchFirstDispatch",
            )
            .mockImplementation(async (...args) => {
              if (args[1].runId === bound.runId) await lockParent();
              await commit(...args);
            });

          restoreSpies.push(() => spy.mockRestore());
          await startAgentSession(bound.runId!, { db: database.db });
        }
      }
      for (const restore of restoreSpies.splice(0)) restore();
      const [deferred] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));

      expect(deferred).toMatchObject({
        state:
          phase === "first_dispatch" || phase === "agent_dispatch"
            ? "run_bound"
            : "queued",
        attempts: original.attempts,
        basis: original.basis,
        inputDigest: original.inputDigest,
        settingsDigest: original.settingsDigest,
        cleanupState: null,
        dispatchCommittedAt: null,
      });
      expect(deferred.dueAt).not.toBeNull();
      expect(
        (
          await database.pool.query(
            "SELECT count(*)::int AS count FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
            [deferred.runId],
          )
        ).rows[0].count,
      ).toBe(0);
      if (phase === "agent_dispatch") {
        expect(
          (
            await database.pool.query("SELECT status FROM runs WHERE id=$1", [
              deferred.runId,
            ])
          ).rows[0].status,
        ).toBe("Running");
        expect(
          (
            await database.pool.query(
              "SELECT count(*)::int AS count FROM agent_preparation_operations WHERE run_id=$1 AND failure IS NOT NULL",
              [deferred.runId],
            )
          ).rows[0].count,
        ).toBe(0);
      }
      await writer.query("ROLLBACK");
      writerLocked = false;
      await database.db
        .update(taskLaunchIntents)
        .set({ dueAt: new Date(0) })
        .where(eq(taskLaunchIntents.id, accepted.intentId));

      if (phase === "agent_dispatch") {
        const { startAgentContinuationWorker } =
          await import("@/lib/agents/continuation-worker");
        const worker = startAgentContinuationWorker({ db: database.db });

        stopWorker = worker.stop;
      } else await reconcileTaskLaunchIntents(database.db);
      await expect
        .poll(
          async () => {
            const [recovered] = await database.db
              .select()
              .from(taskLaunchIntents)
              .where(eq(taskLaunchIntents.id, accepted.intentId));

            return recovered.dispatchCommittedAt;
          },
          { timeout: 10000 },
        )
        .not.toBeNull();
      const [recovered] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));

      expect(recovered).toMatchObject({
        attempts: original.attempts,
        basis: original.basis,
        ...(deferred.preparationIdentity
          ? { preparationIdentity: deferred.preparationIdentity }
          : {}),
        ...(deferred.originalRunId
          ? { originalRunId: deferred.originalRunId }
          : {}),
      });
      await expect
        .poll(
          async () =>
            (
              await database.pool.query(
                "SELECT count(*)::int AS count FROM execution_commands WHERE run_id=$1 AND kind='session.prompt'",
                [recovered.runId],
              )
            ).rows[0].count,
          { timeout: 10000 },
        )
        .toBe(1);
      expect(
        (
          await database.pool.query(
            "SELECT count(*)::int AS count FROM execution_commands WHERE run_id=$1 AND kind='session.create'",
            [recovered.runId],
          )
        ).rows[0].count,
      ).toBe(1);
    } finally {
      for (const restore of restoreSpies) restore();
      if (writerLocked) await writer.query("ROLLBACK");
      writer.release();
      await stopWorker?.();
      if (previousAgents === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = previousAgents;
      if (previousFlows === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousFlows;
    }
  },
);

it("IT-DAD-08 publishes an assigned primary's approved branch from admission through finalization", async () => {
  const { db } = database;
  const { tryStartRun } = await import("@/lib/scheduler");
  const { startAgentSession } = await import("@/lib/agents/launch");
  const remote = path.join(root, "publication.git");
  const [link] = await db.select().from(agentProjectLinks).where(and(
    eq(agentProjectLinks.projectId, fixture.projectId),
    eq(agentProjectLinks.agentId, "launch-agents:delivery"),
  ));
  await git(root, "init", "--bare", remote);
  await git(fixture.repo, "remote", "add", "origin", remote);
  try {
    await db.update(agentProjectLinks).set({
      taskParticipation: "manual",
      deliveryPolicyOverride: {
        strategy: "publish_branch", push: "on_success", trigger: "auto_on_ready",
      },
    }).where(eq(agentProjectLinks.id, link.id));
    const [task] = await db.insert(tasks).values({
      id: randomUUID(),
      projectId: fixture.projectId,
      number: 9950,
      title: "Authorized branch publication",
      prompt: "Publish a reviewed change",
      assignedAgentLinkId: link.id,
      targetRevision: 1,
      targetSource: "explicit",
    }).returning();
    const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId: task.id });
    const { resolveTaskLaunchConfig } = await import("@/lib/runs/task-launch-config");

    expect(await resolveTaskLaunchConfig(task.id)).toMatchObject({
      assignedAgent: { eligible: true, workspace: "worktree" },
      deliveryPolicy: { strategy: "publish_branch", push: "on_success", trigger: "auto_on_ready" },
    });
    expect(preview.target?.autoPromote).toBe(true);
    let definitionReads = 0;
    missingAgentAsset.onDefinitionRead = async () => {
      // Another connection must be able to schedule during filesystem I/O.
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '1s'`);
        await takeSchedulerLock(tx);
      });
      definitionReads++;
    };
    const receipt = await acceptInteractiveTaskLaunch(
      db, await interactiveTaskLaunchPrincipal(), {
        taskId: task.id,
        autoPromote: true,
        expectedTaskRevision: task.revision,
        expectedTargetRevision: task.targetRevision,
        expectedSettingsToken: preview.settingsToken,
      }, randomUUID(),
    );
    const { runId } = await prepareTaskLaunchIntent(db, receipt.intentId);
    if (!runId) throw new Error("Primary publication Run was not bound");
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run.deliveryPolicySnapshot).toMatchObject({
      strategy: "publish_branch", trigger: "auto_on_ready",
    });
    expect(run.promotionHold).toBeNull();
    expect(run.createdByUserId).toBe(fixture.userId);
    const output = {
      schemaVersion: 1,
      outcome: "complete",
      summary: "Published a file",
      work: { summary: "Added publication test file" },
      verification: { reportedChecks: [{ name: "file check", status: "passed" }] },
      limitations: [],
    };
    scriptAgentTurn(fake, {
      text: "```json maister:output\n" + JSON.stringify(output) + "\n```",
      onPrompt: async () => {
        const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
        if (!workspace?.worktreePath) throw new Error("Worktree missing for publication");
        await writeFile(path.join(workspace.worktreePath, "reviewed.txt"), "approved\n");
        await git(workspace.worktreePath, "add", "reviewed.txt");
        await git(workspace.worktreePath, "commit", "-m", "publish approved change");
        return { stopReason: "end_turn", meta: null };
      },
    });
    expect((await tryStartRun(runId, { db })).started).toBe(true);
    await startAgentSession(runId, { db });
    await fake.waitForCanonicalEvents();
    expect(definitionReads).toBeGreaterThan(0);
    const [delivered] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));
    expect(delivered).toMatchObject({ promotionState: "done", promotionMode: "publish_branch" });
    expect(await git(remote, "show", `refs/heads/${delivered.publishedBranch}:reviewed.txt`)).toBe("approved");
    expect(await git(remote, "branch", "--list", "main")).toBe("");
  } finally {
    missingAgentAsset.onDefinitionRead = undefined;
    scriptAgentTurn(fake);
    await db.update(agentProjectLinks).set({
      taskParticipation: link.taskParticipation, deliveryPolicyOverride: link.deliveryPolicyOverride,
    }).where(eq(agentProjectLinks.id, link.id));
    await git(fixture.repo, "remote", "remove", "origin");
  }
});

it("IT-DTA-06 binds assigned primary agent attempts to InFlight with activity, preserves auxiliary helper launches, fences task-wide question cancellation, and rejects primary questions missing a request key", async () => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();

  // Enable manual task participation on launch-agents:delivery for this test, restoring afterward.
  const [deliveryLink] = await db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, fixture.projectId),
        eq(agentProjectLinks.agentId, "launch-agents:delivery"),
      ),
    );

  expect(deliveryLink).toBeDefined();

  await db
    .update(agentProjectLinks)
    .set({ taskParticipation: "manual" })
    .where(eq(agentProjectLinks.id, deliveryLink.id));

  try {
    // 1. Create a task assigned exclusively to deliveryLink.
    const primaryTask = await insertAssignedTask(db, {
      id: randomUUID(),
      projectId: fixture.projectId,
      number: 9901,
      title: "Assigned primary binding",
      prompt: "Bind one primary agent attempt",
      flowId: null,
      assignedAgentLinkId: deliveryLink.id,
      targetRevision: 1,
      targetSource: "explicit",
    });

    // Preview discloses P3 human-question continuation support for the selected adapter.
    const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, {
      taskId: primaryTask.id,
    });
    const previewPolicy = storedDeliveryPolicySchema.parse(
      preview.target?.deliveryPolicy,
    );

    expect(preview.target?.continuationSupport).toEqual({
      humanQuestionsSupported: true,
      writableResumeSupported: true,
      notice: null,
    });

    // 2. Accept and bind the primary agent attempt.
    const primaryReceipt = await acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId: primaryTask.id,
        expectedTaskRevision: primaryTask.revision,
        expectedTargetRevision: primaryTask.targetRevision,
        expectedSettingsToken: preview.settingsToken,
      },
      randomUUID(),
    );

    const boundIntent = await prepareTaskLaunchIntent(
      db,
      primaryReceipt.intentId,
    );

    expect(primaryReceipt.snapshot.deliveryPolicy).toEqual(previewPolicy);
    expect(boundIntent.state).toBe("run_bound");
    expect(boundIntent.runId).toBeTruthy();

    const [storedPrimaryIntent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, primaryReceipt.intentId));

    const [boundRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, boundIntent.runId!));

    expect(boundRun).toMatchObject({
      id: boundIntent.runId,
      taskId: primaryTask.id,
      taskLaunchIntentId: primaryReceipt.intentId,
      executionRole: "primary",
      primaryAttemptNumber:
        storedPrimaryIntent.preparationIdentity?.taskAttemptNumber,
      executionWitness: storedPrimaryIntent.executionWitness,
    });
    const policy = boundRun.deliveryPolicySnapshot;
    if (!policy) throw new Error("Missing launch policy");
    for (const mode of ["merge", "pull_request"] as const) {
      const body = buildPromotionRequestBody({
        deliveryPolicy: policy,
        mode,
        targetBranch: policy.targetBranch,
        reviewedTargetCommit: "a".repeat(40),
        canPromote: true,
        reviewReady: true,
        diffTruncated: false,
        legacyNeedsRelaunch: false,
      });
      expect(storedDeliveryPolicySchema.parse(body?.deliveryPolicyOverride)).toMatchObject({
        strategy: mode, trigger: "manual", targetBranch: policy.targetBranch,
      });
    }

    // Task transitioned to InFlight and recorded exactly one run_launched activity.
    const [updatedTask] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, primaryTask.id));

    expect(updatedTask.status).toBe("InFlight");

    const launchActivities = await db
      .select()
      .from(taskActivity)
      .where(
        and(
          eq(taskActivity.taskId, primaryTask.id),
          eq(taskActivity.eventKind, "run_launched"),
        ),
      );

    expect(launchActivities).toHaveLength(1);
    expect(launchActivities[0].payload).toMatchObject({
      runId: boundRun.id,
      attemptNumber: boundRun.primaryAttemptNumber,
    });

    // 3. Unversioned primary ask without requestKey is refused BEFORE destructive teardown while run stays Running.
    await db
      .update(runs)
      .set({ status: "Running" })
      .where(eq(runs.id, boundRun.id));

    await expect(
      createOrActivateAgentQuestion(
        {
          projectId: fixture.projectId,
          taskId: primaryTask.id,
          sourceRunId: boundRun.id,
          sourceAgentId: "launch-agents:delivery",
          question: "Should I rename the endpoint?",
          schema: {
            kind: "agent_question",
            fields: [{ name: "decision", label: "Decision", type: "text" }],
          } as never,
          reTriggerMode: "agent",
        },
        { db },
      ),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "request_key_required" },
    });

    const [stillRunning] = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, boundRun.id));

    expect(stillRunning.status).toBe("Running");
    const primaryHitls = await db
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.runId, boundRun.id));

    expect(primaryHitls).toHaveLength(0);

    // 4. Auxiliary helper launch on a Backlog task stays auxiliary and does NOT advance status or emit run_launched.
    const helperTask = await insertAssignedTask(db, {
      id: randomUUID(),
      projectId: fixture.projectId,
      number: 9902,
      title: "Helper auxiliary task",
      prompt: "Keep task in Backlog for helper launch",
      flowId: null,
      assignedAgentLinkId: deliveryLink.id,
      targetRevision: 1,
      targetSource: "explicit",
    });

    const helperToken = await taskLaunchSettingsToken(db, helperTask.id, {
      agentId: "launch-agents:delivery",
      workspace: "worktree",
    });
    const helperReceipt = await acceptInteractiveHelperAgentTaskLaunch(
      db,
      principal,
      {
        taskId: helperTask.id,
        expectedTaskRevision: helperTask.revision,
        expectedSettingsToken: helperToken,
        agentId: "launch-agents:delivery",
        workspace: "worktree",
      },
      randomUUID(),
    );

    const boundHelper = await prepareTaskLaunchIntent(
      db,
      helperReceipt.intentId,
    );
    const [helperRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, boundHelper.runId!));

    expect(helperRun.executionRole).toBe("auxiliary");
    expect(helperRun.primaryAttemptNumber).toBeNull();

    const [helperTaskAfter] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, helperTask.id));

    expect(helperTaskAfter.status).toBe("Backlog");
    const helperActivities = await db
      .select()
      .from(taskActivity)
      .where(
        and(
          eq(taskActivity.taskId, helperTask.id),
          eq(taskActivity.eventKind, "run_launched"),
        ),
      );

    expect(helperActivities).toHaveLength(0);

    // 5. Task-wide question cancellation fence: auxiliary helper never cancels an unrelated primary/other owner's open question.
    const openQuestionId = randomUUID();

    await db.insert(hitlRequests).values({
      id: openQuestionId,
      runId: boundRun.id,
      stepId: "agent",
      taskId: primaryTask.id,
      kind: "agent_question",
      prompt: "Primary open question",
      schema: { kind: "agent_question" },
      reTriggerMode: "agent",
      activationState: "active",
    });

    const cancelledByAux = await db.transaction((tx) =>
      cancelOpenAgentQuestionsForTaskInTransaction(tx as never, {
        taskId: primaryTask.id,
        supersedingRunId: helperRun.id,
        supersedingExecutionRole: "auxiliary",
        supersedingAgentId: "launch-agents:events",
      }),
    );

    expect(cancelledByAux).toBe(0);
    const [stillOpen] = await db
      .select({ supersededAt: hitlRequests.supersededAt })
      .from(hitlRequests)
      .where(eq(hitlRequests.id, openQuestionId));

    expect(stillOpen.supersededAt).toBeNull();

    // Primary successor superseding the prior primary DOES close the superseded primary's open question.
    const cancelledByPrimary = await db.transaction((tx) =>
      cancelOpenAgentQuestionsForTaskInTransaction(tx as never, {
        taskId: primaryTask.id,
        supersedingRunId: boundRun.id,
        supersedingExecutionRole: "primary",
        supersedingAgentId: "launch-agents:delivery",
      }),
    );

    expect(cancelledByPrimary).toBe(1);
  } finally {
    await db
      .update(agentProjectLinks)
      .set({ taskParticipation: "off" })
      .where(eq(agentProjectLinks.id, deliveryLink.id));
  }
});

it("previews attachment branches and execution policy, keeping a disabled target editable without a launch token", async () => {
  const { GET } = await import("@/app/api/runs/launch-options/route");
  const { api, validate } = await boardOptionsContract();
  const { taskId } = await request("worktree");
  const db = database.db;
  const [link] = await db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, fixture.projectId),
        eq(agentProjectLinks.agentId, "launch-agents:delivery"),
      ),
    );
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, fixture.projectId));
  const preview = async () => {
    const result = await GET(
      new NextRequest(
        `http://localhost/api/runs/launch-options?taskId=${taskId}`,
      ),
    );
    expect(result.status).toBe(200);
    const options = await result.json();

    expect.soft(validate(options), JSON.stringify(validate.errors)).toBe(true);
    return options;
  };

  try {
    expect(await preview()).toMatchObject({
      task: { targetRevision: 0 },
      launchability: { launchable: false, reason: "unconfigured" },
    });
    await db
      .update(projects)
      .set({ executionPolicyDefault: { preset: "assisted" } })
      .where(eq(projects.id, fixture.projectId));
    await db
      .update(agentProjectLinks)
      .set({
        taskParticipation: "manual",
        executionPolicyOverride: { autoApply: "off" },
        branchBase: "develop",
        deliveryPolicyOverride: {
          strategy: "pull_request",
          targetBranch: "release",
        },
      })
      .where(eq(agentProjectLinks.id, link.id));
    await db
      .update(tasks)
      .set({
        assignedAgentLinkId: link.id,
        targetRevision: 1,
        targetSource: "explicit",
      })
      .where(eq(tasks.id, taskId));
    expect(await preview()).toMatchObject({
      assignedAgent: { linkId: link.id, eligible: true },
      defaultBaseBranch: "develop",
      defaultTargetBranch: "release",
      deliveryPolicyDefault: {
        strategy: "pull_request",
        targetBranch: "release",
      },
      executionPolicyDefault: { overrides: { permissions: "ask" } },
      settingsToken: expect.any(String),
    });
    await using resources = new AsyncDisposableStack();
    const pair = await enableOutboundPlacement(resources, []);
    const placement = { kind: "pinned" as const, executionHostId: pair.hostId };
    const settings = await taskLaunchV2Preview(db, taskId, { placement });
    const principal = await interactiveTaskLaunchPrincipal();
    const receipt = await acceptVersionedInteractiveTaskLaunch(db, principal, {
      taskId, placement, expectedTaskRevision: settings.taskRevision, expectedTargetRevision: settings.targetRevision,
      expectedSettingsToken: settings.settingsToken,
    }, randomUUID());
    expect(receipt.kind).toBe("pendingSource");
    await db
      .update(projects)
      .set({ deliveryPolicyRestrictions: { allowedStrategies: ["merge"] } })
      .where(eq(projects.id, fixture.projectId));
    expect(await preview()).toMatchObject({
      launchability: { launchable: false, reason: "delivery_policy_inconsistent" },
      launchStatus: "launch_pending",
      activeVersionedLaunch: { receipt: { kind: "pendingSource", requestId: receipt.requestId } },
      taskAgents: expect.arrayContaining([expect.objectContaining({ linkId: link.id })]),
      flows: expect.any(Array),
      settingsToken: null,
    });
    await reconcilePendingTaskLaunchSources(db);
    const held = await preview();
    expect(held).toMatchObject({
      launchStatus: "paused",
      activeVersionedLaunch: { receipt: { kind: "held", requestId: receipt.requestId, reason: "delivery_policy_restricted" } },
      settingsToken: null,
    });
    await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, held.activeVersionedLaunch.receipt.stateVersion, randomUUID());
    await db
      .update(agentProjectLinks)
      .set({ taskParticipation: "off" })
      .where(eq(agentProjectLinks.id, link.id));
    const disabledOptions = await preview();
    const origin = process.env.AUTH_URL ?? "http://localhost";
    const optionsPath = "/api/task-launch-intents/options";
    const launchPath = "/api/task-launch-intents";
    const optionsRefusal = await taskLaunchOptions(new Request(`${origin}${optionsPath}?taskId=${taskId}`));
    const concurrentPath = "/api/task-launch-intents/concurrent";
    const submission = (path: string) => new Request(origin + path, {
      method: "POST",
      headers: {
        Origin: origin, Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
        "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE, "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        taskId, placement, expectedTaskRevision: settings.taskRevision,
        expectedTargetRevision: settings.targetRevision, expectedSettingsToken: settings.settingsToken,
      }),
    });

    for (const [result, operation] of [
      [optionsRefusal, api.paths?.[optionsPath]?.get],
      [await submitLaunchIntent(submission(launchPath)), api.paths?.[launchPath]?.post],
      [await submitConcurrentLaunch(submission(concurrentPath)), api.paths?.[concurrentPath]?.post],
    ] as const) {
      const body = await result.json();
      expect(result.status).toBe(422);
      expect(body).toMatchObject({ code: "PRECONDITION", details: { reason: "target_ineligible" } });
      const refusal = operation?.responses?.[result.status];
      const definition = refusal && "content" in refusal ? refusal.content?.["application/json"]?.schema : undefined;

      if (!definition) throw new Error(`Undocumented ${result.status} response for ${operation?.operationId}`);
      const check = new Ajv({ strict: false, validateFormats: false, allErrors: true }).compile(definition as AnySchema);

      expect(check(body), JSON.stringify(check.errors)).toBe(true);
    }
    expect(disabledOptions).not.toHaveProperty("activeVersionedLaunch");
    expect(disabledOptions).toMatchObject({
      assignedAgent: { linkId: link.id, eligible: false },
      launchability: { launchable: false, reason: "target_ineligible" },
      flows: expect.any(Array),
      settingsToken: null,
    });
  } finally {
    await db
      .update(projects)
      .set({
        executionPolicyDefault: project.executionPolicyDefault,
        deliveryPolicyRestrictions: project.deliveryPolicyRestrictions,
      })
      .where(eq(projects.id, fixture.projectId));
    await db
      .update(agentProjectLinks)
      .set({
        taskParticipation: link.taskParticipation,
        executionPolicyOverride: link.executionPolicyOverride,
        branchBase: link.branchBase,
        deliveryPolicyOverride: link.deliveryPolicyOverride,
      })
      .where(eq(agentProjectLinks.id, link.id));
  }
});

it("serializes first dispatch with an assignment opt-out before any model command", async () => {
  const { db, pool } = database;
  const { taskId } = await request("worktree");
  const link = await assignToDelivery(taskId);
  const editor = await pool.connect();

  try {
    await db.update(agentProjectLinks).set({ taskParticipation: "manual" })
      .where(eq(agentProjectLinks.id, link.id));
    const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, { taskId });
    const receipt = await acceptInteractiveTaskLaunch(
      db, await interactiveTaskLaunchPrincipal(), {
        taskId,
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: 1,
        expectedSettingsToken: preview.settingsToken,
      }, randomUUID(),
    );
    const { runId } = await prepareTaskLaunchIntent(db, receipt.intentId);
    if (!runId) throw new Error("Primary Run was not bound");
    const dispatch = await taskLaunchFirstDispatch.prepareTaskLaunchFirstDispatch(db, runId);
    if (!dispatch) throw new Error("Primary Run has no pending first dispatch");

    await editor.query("BEGIN");
    const [{ pid }] = (await editor.query(
      "UPDATE agent_project_links SET task_participation='off' WHERE id=$1 RETURNING pg_backend_pid() AS pid",
      [link.id],
    )).rows;
    const attempt = db.transaction(dispatch.apply);
    try {
      await expect.poll(async () => (await pool.query(
        "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%agent_project_links%for share%'",
        [pid],
      )).rowCount, { timeout: 5000 }).toBe(1);
      await editor.query("COMMIT");
      await expect(attempt).rejects.toMatchObject({ details: { reason: "target_ineligible" } });
    } catch (error) {
      await editor.query("ROLLBACK");
      await Promise.allSettled([attempt]);
      throw error;
    }
    const [proof] = (await pool.query(
      `SELECT dispatch_committed_at, dispatch_receipt, task_admission_checked_at,
        (SELECT count(*)::int FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')) AS effects
       FROM task_launch_intents i JOIN runs r ON i.run_id=r.id WHERE r.id=$1`, [runId],
    )).rows;
    expect(proof).toEqual({
      dispatch_committed_at: null, dispatch_receipt: null, task_admission_checked_at: null, effects: 0,
    });
  } finally {
    editor.release();
    await db.update(agentProjectLinks).set({ taskParticipation: link.taskParticipation })
      .where(eq(agentProjectLinks.id, link.id));
  }
});

it("retains the resolved helper role when an ordinary replacement selects a Flow-backed agent", async () => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  const { taskId } = await request("worktree");
  const selection = { taskId, agentId: "launch-agents:facade" };
  const preview = await taskLaunchOptionsSnapshot(db, fixture.projectId, selection);
  const body = {
    ...selection, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
  };
  const accepted = await acceptInteractiveTaskLaunch(db, principal, body, randomUUID());
  const replaced = await replaceInteractiveTaskLaunch(db, principal, accepted.intentId, {
    ...body, expectedStateVersion: accepted.stateVersion,
  }, randomUUID());
  const [successor] = await db.select().from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, replaced.intentId));

  expect(successor.executionWitness).toMatchObject({
    role: "auxiliary", targetKind: "flow", flowId: fixture.flowId,
  });
});

it("rejects cross-purpose replay and replaces an auxiliary helper only at its original revision", async () => {
  const { POST } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/launch/route");
  const principal = await interactiveTaskLaunchPrincipal();
  const body = await request("worktree");
  const { agentId, ...payload } = body;
  const key = randomUUID();
  const original = await acceptInteractiveHelperAgentTaskLaunch(
    database.db,
    principal,
    body,
    key,
  );

  await expect(
    acceptInteractiveTaskLaunch(database.db, principal, body, key),
  ).rejects.toMatchObject({
    details: { reason: "launch_request_key_conflict" },
  });
  const replace = (expectedStateVersion: number) =>
    POST(
      new NextRequest(
        `http://localhost/api/projects/${fixture.projectId}/agents/${agentId}/launch`,
        {
          method: "POST",
          headers: {
            origin: "http://localhost",
            "content-type": "application/json",
            "Idempotency-Key": randomUUID(),
          },
          body: JSON.stringify({
            ...payload,
            replacement: { requestId: original.intentId, expectedStateVersion },
          }),
        },
      ),
      { params: Promise.resolve({ slug: fixture.projectId, agentId }) },
    );
  const stale = await replace(original.stateVersion + 1);

  expect(stale.status).toBe(409);
  const replaced = await replace(original.stateVersion);
  const receipt = await replaced.json();

  expect(replaced.status, JSON.stringify(receipt)).toBe(202);
  expect(receipt.intentId).not.toBe(original.intentId);
  const [successor] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  expect(successor.executionWitness?.role).toBe("auxiliary");
});

it("redacts authored input and nested database errors when promotion fails", async () => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  const { taskId, agentId } = await request("none");
  const title = "sentinel-private-task-title";
  const prompt = "sentinel-private-task-prompt";

  await db.update(tasks).set({ title, prompt }).where(eq(tasks.id, taskId));
  const selection = { taskId, agentId, workspace: "none" as const, placement: { kind: "anyEligible" as const } };
  const preview = await taskLaunchV2Preview(db, taskId, selection, { helperAuxiliary: true });
  const receipt = await acceptVersionedInteractiveHelperTaskLaunch(db, principal, {
    ...selection, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
  }, randomUUID());
  const restore = await enableDirectRunner();

  try {
    await database.pool.query("ALTER TABLE task_launch_intents ADD CONSTRAINT task_launch_request_identity CHECK (false) NOT VALID");
    await reconcilePendingTaskLaunchSources(db);
  } finally {
    await database.pool.query("ALTER TABLE task_launch_intents DROP CONSTRAINT task_launch_request_identity");
    await restore();
    await cancelVersionedInteractiveTaskLaunch(db, principal, receipt.requestId, receipt.stateVersion, randomUUID());
  }
  const line = sourceErrors.find((record) => record.includes(receipt.requestId));

  expect(line).toBeDefined();
  expect(line?.includes(title)).toBe(false);
  expect(line?.includes(prompt)).toBe(false);
  expect(JSON.parse(line!)).toMatchObject({
    requestId: receipt.requestId, phase: "pending_source", errorType: "DrizzleQueryError",
    sqlState: "23514", constraint: "task_launch_request_identity",
  });
});

it.each(["agent", "flow"] as const)("preserves %s helper purpose through pending source reconciliation and versioned replay", async (kind) => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  const { taskId, agentId } = await request("none");
  await assignToDelivery(taskId);
  const selection = {
    taskId,
    ...(kind === "agent" ? { agentId, workspace: "none" as const } : { agentId: "launch-agents:facade" }),
    placement: { kind: "anyEligible" as const },
  };
  const preview = await taskLaunchOptionsSnapshot(
    db, fixture.projectId, selection,
    { placement: selection.placement, activeLaunch: null },
    { helperAuxiliary: true, actorId: fixture.userId },
  );
  expect(preview.target?.kind).toBe(kind);
  expect(preview.placementV2).toEqual(selection.placement);
  const body = {
    ...selection,
    expectedTaskRevision: preview.taskRevision,
    expectedSettingsToken: preview.settingsToken,
  };
  const key = randomUUID();
  const accepted = await acceptVersionedInteractiveHelperTaskLaunch(
    db,
    principal,
    body,
    key,
  );

  expect(accepted.kind).toBe("pendingSource");
  await expect(
    acceptVersionedInteractiveTaskLaunch(db, principal, body, key),
  ).rejects.toMatchObject({
    details: { reason: "launch_request_key_conflict" },
  });
  const replacement = await acceptVersionedInteractiveHelperTaskLaunch(
    db,
    principal,
    body,
    randomUUID(),
    {
      requestId: accepted.requestId,
      expectedStateVersion: accepted.stateVersion,
    },
  );

  await reconcilePendingTaskLaunchSources(db);
  const [row] = await db
    .select()
    .from(taskLaunchRequests)
    .where(eq(taskLaunchRequests.id, replacement.requestId));

  expect(row.executionWitness).toMatchObject({
    role: "auxiliary", targetKind: kind, flowId: kind === "flow" ? fixture.flowId : null,
  });
  expect(row.state, JSON.stringify(row.terminalWitness)).toBe("pending_source");
  const [wait] = await db
    .select()
    .from(taskLaunchSourceWaits)
    .where(eq(taskLaunchSourceWaits.requestId, row.id));

  expect(wait).toBeDefined();
  const restoreRunner = await enableDirectRunner();
  try {
    setDefaultTransportForTests({
      ...fake.transport,
      resolveWorkspaceRevision: async (repositoryId, ref) => ({
        repositoryId, ref, commit: await git(fixture.repo, "rev-parse", "--verify", ref),
      }),
    });
    await reconcilePendingTaskLaunchSources(db);
    const [promoted] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, row.id));
    expect(promoted.state, JSON.stringify(promoted.terminalWitness)).toBe("accepted");
    const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, row.id));
    expect(intent.executionWitness).toEqual(row.executionWitness);
    await cancelVersionedInteractiveTaskLaunch(db, principal, row.id, Number(promoted.stateVersion), randomUUID());
  } finally {
    await restoreRunner();
  }
});

async function pending0552Launch(kind: "standalone" | "facade" | "flow") {
  const db: Db = database.db;
  const taskId = await seedLaunchTask();
  const placement = { kind: "anyEligible" } as const;
  const selection = kind === "standalone"
    ? { taskId, agentId: "launch-agents:delivery", runnerId: fixture.runnerId, workspace: "worktree" as const, placement }
    : { taskId, flowId: fixture.flowId, placement };
  const [project] = await db.select().from(projects).where(eq(projects.id, fixture.projectId));
  const source = kind === "facade" ? await facadeSource0552(taskId, project) : undefined;
  const preview = await with0552AttachmentWriter(() =>
    taskLaunchPolicyNeutralPreview(db, taskId, selection, source));
  const body = {
    ...selection,
    expectedTaskRevision: preview.task.revision,
    expectedSettingsToken: placementToken(preview.metadataToken, project, placement),
  };
  const original = source ? { request: body, serverSource: source } : body;
  const envelope = await pendingLaunchEnvelope(db, placement, {
    id: randomUUID(), projectId: fixture.projectId, taskId, principalKind: "session_user",
    principalId: fixture.userId, operation: "launch", requestKey: randomUUID(),
    payloadDigest: versionedLaunchPayloadDigest(original, "ordinary"), reservationLane: "ordinary",
    executionWitness: null, requestWitness: {
      request: body, requestedRef: project.mainBranch,
      sourceRevision: project.executionHostSourceRevision.toString(),
      preferenceRevision: project.executionHostPreferenceRevision,
      metadataToken: preview.metadataToken, ...(source ? { serverSource: source } : {}),
    },
  });

  return { body, envelope, task: preview.task };
}

it("dispatches each 0552 pending source exactly once and keeps the original Flow replay identity", async () => {
  const db: Db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  await using resources = new AsyncDisposableStack();
  const pair = await enableOutboundPlacement(resources, []);

  for (const kind of ["flow", "standalone", "facade"] as const) {
    const { body, envelope } = await pending0552Launch(kind);
    const id = envelope.id;

    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.insert(taskLaunchRequests).values(envelope);
    });
    await reconcilePendingTaskLaunchSources(db);
    const [promoted] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, id));

    expect(promoted).toMatchObject({
      state: "accepted", executionWitness: null, requestWitness: envelope.requestWitness,
    });
    const bound = await prepareTaskLaunchIntent(db, id);

    if (!bound.runId) throw new Error(`Historical ${kind} did not bind: ${bound.reason}`);
    const runId = bound.runId;

    if (kind === "standalone") {
      await assertRemotePromptAcknowledged(runId, pair);
    } else {
      await driveRemotePreparation(db, pair, runId, 15_000);
      expect((await tryStartRun(runId, { db })).started).toBe(true);
    }
    const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, id));

    expect(intent).toMatchObject({
      executionWitness: null, payloadDigest: envelope.payloadDigest, dispatchReceipt: { runId },
    });
    if (kind === "flow") {
      await expect(acceptVersionedInteractiveTaskLaunch(db, principal, body, envelope.requestKey))
        .resolves.toMatchObject({ requestId: id, stateVersion: 1, kind: "pendingSource" });
    }
    await reconcilePendingTaskLaunchSources(db);
    expect(await db.select().from(runs).where(eq(runs.taskLaunchIntentId, id)))
      .toMatchObject([{ id: runId, executionWitness: null, executionRole: kind === "flow" ? null : "auxiliary" }]);
    const [replayed] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, id));

    expect(replayed.dispatchReceipt).toEqual(intent.dispatchReceipt);
    if (kind !== "standalone") await db.transaction((tx) => abandonRunInTransaction(tx, runId));
  }
}, 120_000);

it("holds a 0552 helper after grant changes, changed Flow inputs and mismatched current envelopes", async () => {
  const db: Db = database.db;
  const standalone = await pending0552Launch("standalone");
  const facade = await pending0552Launch("facade");
  const changed = await pending0552Launch("flow");
  const mismatch = await pending0552Launch("flow");
  const mismatched = {
    ...mismatch.envelope,
    executionWitness: buildTaskLaunchExecutionWitness({
      role: "primary", task: { ...mismatch.task, targetRevision: mismatch.task.targetRevision + 1 },
      targetKind: "flow", flowId: fixture.flowId, attachmentId: null, attachmentDigest: null,
      predecessorRunId: randomUUID(),
    }),
  };
  const rows = [standalone.envelope, facade.envelope, changed.envelope, mismatched];
  const links = and(eq(agentProjectLinks.projectId, fixture.projectId),
    inArray(agentProjectLinks.agentId, ["launch-agents:delivery", "launch-agents:facade"]));

  await db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    await tx.insert(taskLaunchRequests).values(rows);
    await tx.update(tasks).set({ revision: changed.task.revision + 1 }).where(eq(tasks.id, changed.task.id));
    await tx.update(agentProjectLinks).set({ memoryWritePolicy: "review" }).where(links);
  });
  const restore = await enableDirectRunner();

  try {
    setDefaultTransportForTests({
      ...fake.transport,
      resolveWorkspaceRevision: async (repositoryId, ref) => ({
        repositoryId, ref, commit: await git(fixture.repo, "rev-parse", "--verify", ref),
      }),
    });
    await reconcilePendingTaskLaunchSources(db);
    const reasons = ["launch_settings_changed", "launch_source_changed", "launch_input_changed", "launch_settings_changed"];

    for (const [index, row] of rows.entries()) {
      const [held] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, row.id));

      expect(held).toMatchObject({ state: "held", terminalWitness: { reason: reasons[index] } });
      expect(await db.$count(taskLaunchIntents, eq(taskLaunchIntents.id, row.id))).toBe(0);
    }
  } finally {
    await restore();
    await db.update(agentProjectLinks).set({ memoryWritePolicy: "auto" }).where(links);
  }
});
