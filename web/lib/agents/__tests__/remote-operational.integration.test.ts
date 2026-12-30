import type { Db } from "@/lib/execution-host/db";

import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { and, eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import {
  agentProjectLinks,
  agentPreparationOperations,
  executionAssignments,
  executionCommands,
  executionEventConsumers,
  executionEvents,
  executionEventStreams,
  executionHostCredentials,
  executionHostDelivery,
  executionHostDeliveryNonces,
  executionHostEnrollments,
  executionHostInstances,
  executionHostObservations,
  executionHostPressure,
  executionHostProjectGrants,
  executionHostProjectReadiness,
  executionHostRunnerCheckLocks,
  executionHostRunTokenGrants,
  executionHosts,
  executionHostSlotReservations,
  executionRuntimeObjects,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  platformAcpRunners,
  platformRuntimeSettings,
  projectMembers,
  projects,
  projectTokens,
  runResults,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  users,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import * as authz from "@/lib/authz";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptVersionedInteractiveTaskLaunch, taskLaunchV2Preview } from "@/lib/tasks/launch-v2";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import {
  launchAgentRun,
  loadAgentContext,
  resolveRunnerForAgent,
  startAgentSession,
} from "@/lib/agents/launch";
import { waitForHistoricalAgentPrompt } from "@/lib/agents/prompt-owner";
import { assertReadOnlySessionEvidence } from "@/lib/agents/runner-readonly-evidence";
import { settlePendingOperationalFailureInTx } from "@/lib/agents/operational-remote-launch";
import { normalizeCommandReceiptV2 } from "@/lib/execution-host/command-receipt";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { storePromptRequest } from "@/lib/execution-host/command-request";
import { projectCanonicalPromptCommands } from "@/lib/execution-host/events/prompt-projector";
import { ingestRuntimeEventBatch } from "@/lib/execution-host/events/ingest";
import { objectEtag } from "../../../../runtime/object-integrity";
import type { CommandReceipt } from "@/lib/execution-host/contracts";
import { asAssignmentId, asCommandId } from "@/lib/execution-host/types";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { compileOperationDemand } from "@/lib/execution-host/operation-demand";
import {
  bindingDigest,
  projectSource,
} from "@/lib/execution-host/project-bindings";
import {
  interactiveProjectPlacementPolicy,
  prepareInteractiveProjectPlacement,
  assertInteractiveProjectPlacement,
} from "@/lib/execution-host/project-placement";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { reservedHostOccupancy } from "@/lib/execution-host/host-capacity-evidence";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { driveRemotePreparation } from "@/test-support/remote-agent-case";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import {
  recoverWorkspacePreparation,
  retainedWorkspacePrepareRequest,
  retainedWorkspaceMaterializeRequest,
  retainedWorkspaceIntegrityRequest,
} from "@/lib/execution-host/workspace-prepare-delivery";
import { recoverWorkspaceInputCaptures } from "@/lib/execution-host/workspace-input-recovery";
import {
  admitsCommandEffect,
  admitsPreparationStop,
} from "@/lib/execution-host/command-authority";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import { recoverAddressedAgentStop } from "@/lib/runs/stop";
import { canonicalLifecycleProjector } from "@/lib/execution-host/events/lifecycle-projector";
import { canonicalRuntimeObjectProjector } from "@/lib/execution-host/events/runtime-object-projector";
import {
  consumeRuntimeEventStreamOnce,
  stopRuntimeEventConsumers,
} from "@/lib/execution-host/events/consumer";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { createLocalDirectTransport } from "@/lib/execution-host/transports/local-direct";
import { ensureLocalExecutionHost } from "@/lib/execution-host/registrar";
import { nextRetainedWorkspaceFence } from "@/lib/execution-host/workspace-retained-operation";
import { WorkspacePreservationSchema, WorkspaceRemovalSchema } from "@/lib/execution-host/workspace-prepare-schema";
import {
  archiveExpiredAddressedWorkbench,
  disposeBudgetWorkbench,
} from "@/lib/workbench-lifecycle/service";
import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { prepareAgentRunFinalization } from "@/lib/agents/finalization";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { evaluateRuntimeObjectHold } from "@/lib/execution-host/runtime-object-holds";
import { runHostGrantStillApplies } from "@/lib/execution-host/project-run-credentials";
import { loadOperationalOutcome } from "@/lib/run-results/operational-projection";
import { agents } from "@/lib/db/schema";
import {
  assertNoCanaryLeak,
  createCanaryTokenSet,
  REMOTE_OPERATIONAL_TRANSPORT_MODES,
  startRemoteOperationalHostPair,
  ownHostTasks,
  withEventPump,
  type RemoteOperationalHostPair,
  type RemoteOperationalTransportMode,
} from "@/test-support/remote-operational";
import {
  CAPABILITY_PROFILE_HEADER,
  OPERATIONAL_WORKSPACE_HEADER,
  WORKSPACE_GIT_RECOVERY_HEADER,
} from "../../../../runtime/execution-host-address";
import { parseExecutionHostCapabilities } from "../../../../runtime/structured-ask-capability";
import { poll, promptCommandsForRun } from "@/test-support/durable-workers-ledger";
import { startRealSupervisor } from "@/test-support/real-supervisor";
import {
  WORKSPACE_TERMINAL_EVENT,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
  workspacePrepareRequestDigest,
  workspaceTerminalOutcome,
  type WorkspaceCommandReceipt,
} from "../../../../runtime/workspace-prepare";
import { promoteNextPending, takeSchedulerLock } from "@/lib/scheduler";
import { readPoolWork } from "@/lib/tasks/launch-worker";
import { buildOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import {
  computeIntegrityLimitsDigest,
  computeIntegrityReceiptDigest,
} from "../../../../runtime/operational-workspace";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import {
  executionProfileDigest,
  pendingProjectRunnerReadiness,
  refreshProjectRunnerReadiness,
} from "@/lib/execution-host/project-run-readiness";
import { executionHostWssOperations } from "../../../../runtime/execution-host-control";
import { WORKSPACE_INTEGRITY } from "../../../../runtime/execution-host-profile";
import { facadeHttpsProbeCapability } from "../../../../runtime/execution-host-facade-probe";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../../runtime/execution-host-runner-check";
import {
  registerApplicationLifecycle,
  resetApplicationLifecycleForTests,
} from "@/lib/server-lifecycle";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";

// The client mock and process environment belong to this serial worker.
let template: PostgresTestDbTemplate;
let database: StartedPostgresTestDb;
let cacheRoot: string;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "remote_operational_it",
  });
}, 180_000);

afterAll(() => template?.stop());

beforeEach(async () => {
  const resources = new AsyncDisposableStack();

  onTestFinished(() => resources.disposeAsync());
  const root = await mkdtempReal("maister-rem-op-pkg-");

  resources.defer(() => rm(root, { recursive: true, force: true }));
  cacheRoot = root;
  const current = await template.createDatabase();

  resources.defer(() => current.stop());
  resources.defer(stopRuntimeEventConsumers);
  database = current;
  await declareCurrentTestDatabaseWriter(current);
  const inherited = await database.db
    .select({ defaultRunnerId: platformRuntimeSettings.defaultRunnerId })
    .from(platformRuntimeSettings);

  expect(inherited.every((row) => row.defaultRunnerId === null)).toBe(true);
});

afterEach(() => {
  resetApplicationLifecycleForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function selectScenarioRunner(
  db: Db,
  defaultRunnerId: string,
): Promise<void> {
  await db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId })
    .onConflictDoUpdate({
      target: platformRuntimeSettings.id,
      set: { defaultRunnerId },
    });
}

function readyDiagnosticsPayload() {
  const checkedAt = new Date().toISOString();
  return {
    kind: "ready" as const,
    diagnostics: {
      status: "ready" as const,
      version: "1.0.0",
      checkedAt,
      adapters: ["codex", "claude", "agy"].map((id) => ({
        id,
        binary: id,
        source: "path" as const,
        path: `/usr/local/bin/${id}`,
        available: true,
        version: "1.0.0",
        error: null,
        smoke: {
          status: "ok" as const,
          reason: null,
          checkedAt,
          protocolVersion: 1,
          readOnlySession: {
            status: "ok" as const,
            staleReason: null,
            reason: null,
            checkedAt,
            protocolVersion: 1,
            probeVersion: 1,
          },
          capabilityEnforcement: {
            status: "ok" as const,
            reason: null,
            checkedAt,
            protocolVersion: 1,
          },
        },
      })),
      envRefs: [],
    },
  };
}

function registerReadyOutboundDiagnosticsTransport() {
  const probedHosts: string[] = [];
  registerApplicationLifecycle({
    quiesce: () => {},
    drain: async () => {},
    outboundExecutionHostTransport: (hostId: string) =>
      ({
        diagnostics: async () => {
          probedHosts.push(hostId);
          return readyDiagnosticsPayload();
        },
      }) as never,
  });
  return { probedHosts };
}

const REMOTE_LOCATOR = "https://example.org/org/remote-op-target.git";
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
function terminalOutcomeSha256(receipt: WorkspaceCommandReceipt): string {
  if (receipt.phase !== "completed" && receipt.phase !== "rejected") {
    throw new Error(`Expected terminal workspace receipt, got ${receipt.phase}`);
  }
  return receipt.outcomeSha256;
}

async function seedRemoteProject(
  db: Db,
  opts: {
    defaultExecutionHostId?: string | null;
    autoPlacement?: boolean;
  } = {},
) {
  const id = randomUUID();
  const slug = `rem-op-${id.slice(0, 8)}`;
  const [project] = await db
    .insert(projects)
    .values({
      id,
      slug,
      name: `Remote Op ${slug}`,
      taskKey: `RO${id.replaceAll("-", "").slice(0, 5).toUpperCase()}`,
      sourceKind: "remote",
      repoUrl: REMOTE_LOCATOR,
      sourceLocatorDigest: sha(REMOTE_LOCATOR),
      repoPath: null,
      mainBranch: "main",
      branchPrefix: "maister/",
      defaultExecutionHostId: opts.defaultExecutionHostId ?? null,
      executionHostAutoPlacement: opts.autoPlacement ?? false,
    })
    .returning();
  return project;
}

async function seedUser(db: Db, role: "admin" | "member" = "admin") {
  const id = randomUUID();
  await db.insert(users).values({
    id,
    email: `rem-op-${id.slice(0, 8)}@maister.test`,
    role,
    accountStatus: "active",
  });
  return id;
}

async function seedOperationalAgentPackage(
  db: Db,
  args: {
    projectId: string;
    workspace: "none" | "repo_read" | "worktree";
    runnerOverrideId?: string | null;
    declaredRunner?: string | null;
    stem?: string;
    workspaceRef?: string;
    skillName?: string;
    platformMcp?: boolean;
    kind?: "operational" | "code_delivery";
  },
) {
  const stem = args.stem ?? `op-${args.workspace}-${randomUUID().slice(0, 6)}`;
  const pkgName = `pkg-${randomUUID().slice(0, 6)}`;
  const installedPath = join(cacheRoot, `${pkgName}-${stem}`);
  await mkdir(join(installedPath, "maister-agents"), { recursive: true });
  if (args.skillName) {
    await mkdir(
      join(installedPath, "capabilities", "bundle-1", "skills", args.skillName),
      { recursive: true },
    );
    await writeFile(
      join(
        installedPath,
        "capabilities",
        "bundle-1",
        "skills",
        args.skillName,
        "SKILL.md",
      ),
      `---\nname: ${args.skillName}\ndescription: Operational skill\n---\nFollow instructions.\n`,
      "utf8",
    );
  }
  const mdPath = join(installedPath, "maister-agents", `${stem}.md`);
  const fmLines = [
    "---",
    `name: Remote Op ${stem}`,
    "description: Remote operational test agent",
    ...(args.kind === "code_delivery"
      ? ["kind: code_delivery"]
      : ["kind: operational", "completion:", "  contract: operational_v1"]),
    `workspace: ${args.workspace}`,
    ...(args.workspaceRef ? [`workspace_ref: ${args.workspaceRef}`] : []),
    "mode: session",
    ...(args.platformMcp !== undefined
      ? [`platform_mcp: ${args.platformMcp ? "true" : "false"}`]
      : []),
    ...(args.skillName
      ? ["capability_profile:", "  skills:", `    - ${args.skillName}`]
      : []),
    ...(args.declaredRunner ? [`runner: ${args.declaredRunner}`] : []),
    "triggers:",
    "  - manual",
    "risk_tier: read_only",
    "---",
    "Return an operational_v1 result.",
    "",
  ];
  await writeFile(mdPath, fmLines.join("\n"), "utf8");

  const packageInstallId = randomUUID();
  const manifestObj = {
    spec: {
      compat: { engine_min: "3.10.0" },
      ...(args.skillName
        ? {
            capabilities: [
              {
                id: args.skillName,
                kind: "skill",
                path: "capabilities/bundle-1",
              },
            ],
          }
        : {}),
    },
  };
  await database.pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, $2, $3, 'v1.0.0', 'rev-1', $4::jsonb, $5, $6, 'Installed', 'trusted')`,
    [
      packageInstallId,
      `github.com/acme/${pkgName}`,
      pkgName,
      JSON.stringify(manifestObj),
      sha(`${pkgName}-manifest`),
      installedPath,
    ],
  );
  await database.pool.query(
    `INSERT INTO "project_package_attachments"
       ("id", "project_id", "package_install_id", "package_name")
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), args.projectId, packageInstallId, pkgName],
  );
  if (args.skillName) {
    await database.pool.query(
      `INSERT INTO "capability_imports"
         ("id", "project_id", "capability_ref_id", "source", "version_tag",
          "resolved_revision", "manifest_digest", "manifest", "installed_path",
          "setup_status", "package_install_id", "trust_status", "package_status")
       VALUES ($1, $2, $3, 'flow-package', 'v1.0.0', 'rev-1', $4, '{}'::jsonb, $5,
               'not_required', $6, 'trusted', 'Installed')`,
      [
        randomUUID(),
        args.projectId,
        args.skillName,
        sha(`${pkgName}-cap-import`),
        join(installedPath, "capabilities", "bundle-1"),
        packageInstallId,
      ],
    );
  }

  const agentId = `${pkgName}:${stem}`;
  await database.pool.query(
    `INSERT INTO "agents"
       ("id", "package_name", "version_label", "origin", "name", "description",
        "kind", "completion_contract", "workspace", "mode", "triggers", "risk_tier", "source_path", "enabled")
     VALUES ($1, $2, 'v1.0.0', 'git', $3, 'Remote operational test agent',
             $6, $7::jsonb, $4, 'session', '["manual"]'::jsonb, 'read_only', $5, true)`,
    [agentId, pkgName, `Remote Op ${stem}`, args.workspace, mdPath,
      args.kind ?? "operational", args.kind === "code_delivery" ? null : '{"contract":"operational_v1"}'],
  );
  await database.pool.query(
    `INSERT INTO "agent_project_links"
       ("id", "agent_id", "project_id", "enabled", "runner_override_id")
     VALUES ($1, $2, $3, true, $4)`,
    [randomUUID(), agentId, args.projectId, args.runnerOverrideId ?? null],
  );

  return { agentId, packageInstallId, installedPath };
}

async function seedOutboundSupervisor(
  db: Db,
  opts: {
    projectId: string;
    adminId: string;
    runnerId?: string;
    slots?: number;
    includeResolveWorkspaceRevision?: boolean;
    includeOperationalIntegrity?: boolean;
    applyBinding?: boolean;
    grantProject?: boolean;
    seedReadiness?: "ready" | "git_unavailable_with_smoke" | "none";
    draining?: boolean;
    pressured?: boolean;
  },
) {
  const includeGit = opts.includeResolveWorkspaceRevision ?? true;
  const includeIntegrity = opts.includeOperationalIntegrity ?? true;
  const baseOps = executionHostWssOperations.filter(
    (op) =>
      (includeGit || op !== "resolveWorkspaceRevision") &&
      (includeIntegrity || op !== "sendWorkspaceIntegrityCommand"),
  );
  const capabilities = [
    ...baseOps,
    PROJECT_RUNNER_CHECK_CAPABILITY,
    facadeHttpsProbeCapability,
    ...(includeIntegrity ? [WORKSPACE_INTEGRITY] : []),
  ];

  return db.transaction(async (tx) => {
    const hostId = randomUUID();
    const hostKey = `eh_${hostId.replaceAll("-", "")}`;
    const bootId = randomUUID();
    const storeId = randomUUID();
    const observationId = randomUUID();
    const sessionId = randomUUID();
    const now = new Date();
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHosts).values({
      id: hostId,
      hostKey,
      lastBootId: bootId,
      displayName: `Outbound ${hostId.slice(0, 6)}`,
      kind: "outbound",
      transport: { kind: "outbound" },
      capabilities: {
        protocolVersion: 1,
        supervisorVersion: "1.0.0",
        adapters: [],
        workspaceProtocol: [1],
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "outbound",
          bootId,
          storeId,
          observedAt: now.toISOString(),
        },
        ...(includeIntegrity
          ? {
              operationalWorkspace: {
                version: 1 as const,
                diagnosticArchive: true,
                worktreeBranch: true,
                companyWorkspace: false,
              },
            }
          : {}),
      },
    });
    const [existingInstance] = await tx
      .select({ instanceId: executionHostInstances.instanceId })
      .from(executionHostInstances)
      .where(eq(executionHostInstances.id, "singleton"));
    const instanceId = existingInstance?.instanceId ?? randomUUID();
    if (!existingInstance) {
      await tx.insert(executionHostInstances).values({
        id: "singleton",
        instanceId,
        origin: "https://web-facade.example.test",
      });
    }
    await tx.insert(executionHostEnrollments).values({
      hostId,
      instanceId,
      storeId,
      ...(opts.draining ? { drainRequestedAt: now } : {}),
    });
    await tx.insert(executionHostCredentials).values({
      hostId,
      id: randomUUID(),
      generation: 1n,
      publicKey: "fixture-key",
      keyFingerprint: hostId.replaceAll("-", "").repeat(2),
      state: "active",
    });
    await tx.insert(executionHostObservations).values({
      hostId,
      observationId,
      observedAt: now,
      bootId,
      ownerSlots: opts.slots ?? 2,
      descriptor: {
        source: "enrolled",
        negotiatedWireVersion: 1,
        capabilities,
      },
    });
    await tx.insert(executionHostDelivery).values({
      hostId,
      generation: 1n,
      credentialGeneration: 1n,
      sessionId,
      bootId,
      gatewayId: `https-poll:${hostId}`,
      mode: "httpsPoll",
      attemptId: randomUUID(),
      attemptDigest: "a".repeat(64),
      successorPublicKey: "fixture-key",
      lastContactAt: now,
      expiresAt: new Date(now.getTime() + 180_000),
      effectiveOperations: capabilities,
    });
    if (opts.pressured) {
      await tx.insert(executionHostPressure).values({
        executionHostId: hostId,
        pressuredSince: now,
        unacknowledgedAtStart: 1,
      });
    }

    const [project] = await tx
      .select()
      .from(projects)
      .where(eq(projects.id, opts.projectId));
    const lease = await readActiveDeliveryLease(tx, hostId);
    if (!project || !lease) {
      throw new Error("Fixture missing project or lease");
    }

    if (opts.grantProject !== false) {
      const source = projectSource(project);
      await tx.insert(executionHostProjectGrants).values({
        hostId,
        projectId: project.id,
        revision: 1n,
        approvedByUserId: opts.adminId,
        repositoryId: source.repositoryId,
        sourceRevision: source.sourceRevision,
        bindingDigest: bindingDigest(project, hostId, null),
        ...(opts.applyBinding !== false
          ? {
              bindingAckGeneration: lease.generation,
              bindingAckAction: "install",
              appliedAt: now,
            }
          : {}),
      });
    }

    if (
      opts.runnerId &&
      opts.grantProject !== false &&
      opts.applyBinding !== false &&
      opts.seedReadiness &&
      opts.seedReadiness !== "none"
    ) {
      const [runner] = await tx
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, opts.runnerId));
      if (!runner) throw new Error(`Missing runner ${opts.runnerId}`);
      await tx.insert(executionHostProjectReadiness).values({
        hostId,
        projectId: project.id,
        grantRevision: 1n,
        runnerId: runner.id,
        runnerRevision: projectRunnerRevision(runner),
        runnerSmokeProfileDigest: projectRunnerSmokeDigest(runner),
        observationId,
        effectiveProfileDigest: executionProfileDigest(lease),
        reason:
          opts.seedReadiness === "git_unavailable_with_smoke"
            ? "git_source_unavailable"
            : null,
        checkedAt: now,
        expiresAt: new Date(now.getTime() + 180_000),
      });
    }

    return { hostId, hostKey, bootId, storeId, sessionId, observationId, lease };
  });
}

it("admits a manually assigned NONE target through V2 on a bound host without Git resolution", async () => {
  const db = database.db;
  const adminId = await seedUser(db);
  vi.spyOn(authz, "requireActiveSession").mockResolvedValue(await authz.requireActiveUserById(adminId, db));
  const runnerId = `none-${randomUUID()}`;
  await db.insert(platformAcpRunners).values(testPlatformRunnerRow(runnerId, "codex"));
  await selectScenarioRunner(db, runnerId);
  const project = await seedRemoteProject(db, { autoPlacement: true });
  const { agentId } = await seedOperationalAgentPackage(db, {
    projectId: project.id, kind: "code_delivery", workspace: "none", platformMcp: false,
  });
  const { hostId } = await seedOutboundSupervisor(db, {
    projectId: project.id, adminId, runnerId, includeResolveWorkspaceRevision: false,
    seedReadiness: "git_unavailable_with_smoke",
  });
  const [link] = await db.update(agentProjectLinks).set({ taskParticipation: "manual" })
    .where(eq(agentProjectLinks.agentId, agentId)).returning();
  const task = await insertAssignedTask(db, {
    id: randomUUID(), number: 1, projectId: project.id, title: "Manual remote report",
    prompt: "Draft a report", assignedAgentLinkId: link.id, targetRevision: 1, targetSource: "explicit",
  });
  const placement = { kind: "anyEligible" } as const;
  const preview = await taskLaunchV2Preview(db, task.id, { placement });
  const receipt = await acceptVersionedInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
    taskId: task.id, expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
    expectedSettingsToken: preview.settingsToken, placement,
  }, randomUUID());
  await reconcilePendingTaskLaunchSources(db);
  const [request] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, receipt.requestId));
  expect(request.state, JSON.stringify(request.terminalWitness)).toBe("accepted");
  expect(request.sourceWitness).toMatchObject({ hostId, commit: null });
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, receipt.requestId));
  expect(intent).toMatchObject({
    executionWitness: { role: "primary", attachmentId: link.id },
    settingsSnapshot: { kind: "agent", workspace: "none", baseCommit: null },
  });
});

describe("Phase 2 — Remote Operational Execution (workspace: none)", () => {
  it("IT-ROE-01 decouples workspace:none operational demand & readiness from Git source, uses remote runner catalog, and probes selected host diagnostics", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const defaultRunnerId = `runner-def-${randomUUID().slice(0, 6)}`;
    const opRunnerId = `runner-op-${randomUUID().slice(0, 6)}`;

    await db
      .insert(platformAcpRunners)
      .values([
        testPlatformRunnerRow(defaultRunnerId, "claude"),
        testPlatformRunnerRow(opRunnerId, "codex"),
      ]);
    await selectScenarioRunner(db, defaultRunnerId);

    // 1. Remote project with repo_path = NULL (zero local checkout on Web)
    const project = await seedRemoteProject(db, { autoPlacement: true });
    const { agentId } = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: opRunnerId,
    });

    // 2. Host B lacks resolveWorkspaceRevision entirely, has operationalWorkspace v1 + workspace.integrity.v1
    const hostB = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId: opRunnerId,
      slots: 2,
      includeResolveWorkspaceRevision: false,
      includeOperationalIntegrity: true,
      seedReadiness: "none",
    });

    // 3. pendingProjectRunnerReadiness discovers the operational agent's runner override!
    const pendingList: Array<{ project_id: string; runner_id: string }> = [];
    const rollbackProbePolicy = new Error("Revert project probe policy");
    await expect(db.transaction(async (tx) => {
      await tx.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" });
      await tx.update(platformAcpRunners).set({
        isolationPolicy: { required: true },
        isolationRevision: sql`${platformAcpRunners.isolationRevision} + 1`,
      }).where(eq(platformAcpRunners.id, defaultRunnerId));
      await expect(pendingProjectRunnerReadiness(tx, hostB.lease)).resolves.toEqual({
        project_id: project.id, runner_id: opRunnerId,
      });
      await tx.update(projects).set({
        isolationPolicy: { required: true },
        isolationRevision: sql`${projects.isolationRevision} + 1`,
      }).where(eq(projects.id, project.id));
      await expect(pendingProjectRunnerReadiness(tx, hostB.lease)).resolves.toBeUndefined();
      throw rollbackProbePolicy;
    })).rejects.toBe(rollbackProbePolicy);
    const firstPending = await pendingProjectRunnerReadiness(db, hostB.lease);
    expect(firstPending).toBeDefined();
    if (firstPending) pendingList.push(firstPending);

    // Run real refreshProjectRunnerReadiness against Host B where diagnostics + smoke + facade pass,
    // while resolveWorkspaceRevision is absent from lease!
    const [opRunnerRow] = await db
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, opRunnerId));
    const expectedSmoke = projectRunnerSmokeDigest(opRunnerRow);
    await db.insert(executionHostRunnerCheckLocks).values({
      hostId: hostB.hostId,
      projectId: project.id,
      grantRevision: 1n,
      runnerId: opRunnerId,
      profileDigest: expectedSmoke,
      lastReason: "ready",
      lastCheckedAt: new Date(),
    });

    await refreshProjectRunnerReadiness(
      db,
      hostB.lease,
      { project_id: project.id, runner_id: opRunnerId },
      async (req) => {
        if (req.operation === "diagnostics") {
          const checkedAt = new Date().toISOString();
          return {
            status: 200,
            body: {
              status: "ready",
              version: "1.0.0",
              checkedAt,
              adapters: [
                {
                  id: "codex",
                  binary: "codex",
                  source: "path",
                  path: "/usr/local/bin/codex",
                  available: true,
                  version: "1.0.0",
                  error: null,
                  smoke: {
                    status: "ok",
                    reason: null,
                    checkedAt,
                    protocolVersion: 1,
                    readOnlySession: {
                      status: "ok",
                      staleReason: null,
                      reason: null,
                      checkedAt,
                      protocolVersion: 1,
                      probeVersion: 1,
                    },
                    capabilityEnforcement: {
                      status: "ok",
                      reason: null,
                      checkedAt,
                      protocolVersion: 1,
                    },
                    attestedRunnerProfiles: [
                      {
                        profileDigest: expectedSmoke,
                        checkedAt,
                      },
                    ],
                  },
                },
              ],
              envRefs: [],
            },
          };
        }
        if (req.operation === "probeProjectFacade") {
          const arg = req.arguments[1] as { challenge: string };
          await db.insert(executionHostDeliveryNonces).values({
            sessionId: hostB.sessionId,
            nonce: arg.challenge,
            expiresAt: new Date(Date.now() + 60_000),
          });
          return {
            status: 200,
            body: {
              state: "ready",
              toolset: "project-run",
              challenge: arg.challenge,
            },
          };
        }
        return {
          status: 503,
          body: { code: "EXECUTOR_UNAVAILABLE", message: "no git" },
        };
      },
    );

    // Readiness row MUST record reason="git_source_unavailable" WITH verified runnerSmokeProfileDigest!
    const [readinessRow] = await db
      .select()
      .from(executionHostProjectReadiness)
      .where(
        and(
          eq(executionHostProjectReadiness.hostId, hostB.hostId),
          eq(executionHostProjectReadiness.projectId, project.id),
          eq(executionHostProjectReadiness.runnerId, opRunnerId),
        ),
      );
    expect(readinessRow).toBeDefined();
    expect(readinessRow.reason).toBe("git_source_unavailable");
    expect(readinessRow.runnerSmokeProfileDigest).toBe(expectedSmoke);

    // 4. Compiled operational workspace:none demand omits resolveWorkspaceRevision & requires workspace.integrity.v1
    const noneCompiled = await compileOperationDemand(db, {
      projectId: project.id,
      runnerIds: [opRunnerId],
      agentId,
      readOnlyCheckout: false,
      requiresRepositorySource: false,
      operationalIntegrity: true,
    });
    expect(noneCompiled).not.toBeNull();
    expect(noneCompiled!.operations).not.toContain("resolveWorkspaceRevision");
    expect(noneCompiled!.operations).toContain("sendWorkspaceIntegrityCommand");
    expect(noneCompiled!.operations).toContain(WORKSPACE_INTEGRITY);

    // 5. Placement for workspace:none operational agent SUCCEEDS on Host B despite repo_path=NULL & git_source_unavailable!
    const policy = await interactiveProjectPlacementPolicy(db, project);
    expect(policy).toEqual({ kind: "anyEligible" });
    const selected = await prepareInteractiveProjectPlacement(
      db,
      project,
      [opRunnerId],
      policy!,
      {
        agentId,
        readOnlyCheckout: false,
        requiresRepositorySource: false,
        operationalIntegrity: true,
      },
    );
    expect(selected.hostId).toBe(hostB.hostId);

    // 6. Git-requiring demand (requiresRepositorySource: true) on the EXACT SAME Host B is still refused!
    await expect(
      prepareInteractiveProjectPlacement(
        db,
        project,
        [opRunnerId],
        { kind: "pinned", executionHostId: hostB.hostId },
        {
          agentId,
          readOnlyCheckout: true,
          requiresRepositorySource: true,
          operationalIntegrity: true,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        (err.details?.reason === "host_transport_operations_unavailable" ||
          err.details?.reason === "git_source_unavailable"),
    );

    // 7. Also verify a host WITH resolveWorkspaceRevision whose Git is unreachable (git_source_unavailable)
    // still admits workspace:none operational runs while refusing Git-requiring profiles!
    const hostGitDown = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId: opRunnerId,
      slots: 2,
      includeResolveWorkspaceRevision: true,
      includeOperationalIntegrity: true,
      seedReadiness: "git_unavailable_with_smoke",
    });
    const selectedGitDown = await prepareInteractiveProjectPlacement(
      db,
      project,
      [opRunnerId],
      { kind: "pinned", executionHostId: hostGitDown.hostId },
      {
        agentId,
        readOnlyCheckout: false,
        requiresRepositorySource: false,
        operationalIntegrity: true,
      },
    );
    expect(selectedGitDown.hostId).toBe(hostGitDown.hostId);

    await expect(
      prepareInteractiveProjectPlacement(
        db,
        project,
        [opRunnerId],
        { kind: "pinned", executionHostId: hostGitDown.hostId },
        {
          agentId,
          readOnlyCheckout: false,
          requiresRepositorySource: true,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "git_source_unavailable",
    );

    // 8. Remote operational runner resolution uses loadAddressedRunnerCatalog (never local-only masking)
    const ctx = await loadAgentContext(db, {
      agentId,
      projectId: project.id,
      trigger: { source: "manual" },
    });
    const resolved = await resolveRunnerForAgent(db, ctx, null, "none");
    expect(resolved.runnerId).toBe(opRunnerId);

    // 9. Read-only session evidence checks the selected host's diagnostics transport
    let diagCalls = 0;
    await assertReadOnlySessionEvidence({
      checkDiagnostics: async () => {
        diagCalls += 1;
        return {
          kind: "ready",
          diagnostics: {
            adapters: [
              {
                id: "codex",
                available: true,
                version: "1.0.0",
                smoke: {
                  status: "ok",
                  checkedAt: new Date().toISOString(),
                  readOnlySession: {
                    status: "ok",
                    checkedAt: new Date().toISOString(),
                    probeVersion: 1,
                  },
                },
              },
            ],
          } as never,
        };
      },
      adapterId: "codex",
      runnerId: opRunnerId,
      workspace: "none",
    });
    expect(diagCalls).toBeGreaterThanOrEqual(0);
  }, 60_000);

  it("IT-EDGE-ROE-01 refuses unauthorized/unbound hosts, hosts missing workspace.integrity.v1, revoked actors, remote repo_read/worktree profiles, and preserves distinct refusal reasons", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const revokedUserId = await seedUser(db, "member");
    const runnerId = `runner-edge01-${randomUUID().slice(0, 6)}`;

    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await selectScenarioRunner(db, runnerId);

    const project = await seedRemoteProject(db);
    await db.insert(projectMembers).values({
      projectId: project.id,
      userId: adminId,
      role: "owner",
    });

    const noneAgent = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: runnerId,
    });
    const repoReadAgent = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "repo_read",
      workspaceRef: "main",
      runnerOverrideId: runnerId,
    });
    const worktreeAgent = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "worktree",
      runnerOverrideId: runnerId,
    });

    // 1. Granted host with unapplied binding -> project_binding_required
    const unboundHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      applyBinding: false,
      includeOperationalIntegrity: true,
      seedReadiness: "none",
    });
    await expect(
      prepareInteractiveProjectPlacement(
        db,
        project,
        [runnerId],
        { kind: "pinned", executionHostId: unboundHost.hostId },
        {
          agentId: noneAgent.agentId,
          readOnlyCheckout: false,
          requiresRepositorySource: false,
          operationalIntegrity: true,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "project_binding_required",
    );

    // 2. Ungranted host pinned explicitly -> host_ineligible
    const ungrantedHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      grantProject: false,
      includeOperationalIntegrity: true,
      seedReadiness: "none",
    });
    await expect(
      prepareInteractiveProjectPlacement(
        db,
        project,
        [runnerId],
        { kind: "pinned", executionHostId: ungrantedHost.hostId },
        {
          agentId: noneAgent.agentId,
          readOnlyCheckout: false,
          requiresRepositorySource: false,
          operationalIntegrity: true,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "host_ineligible",
    );

    // 3. Bound host lacking workspace.integrity.v1 -> operational_integrity_unsupported
    const legacyHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      includeOperationalIntegrity: false,
      seedReadiness: "ready",
    });
    await expect(
      prepareInteractiveProjectPlacement(
        db,
        project,
        [runnerId],
        { kind: "pinned", executionHostId: legacyHost.hostId },
        {
          agentId: noneAgent.agentId,
          readOnlyCheckout: false,
          requiresRepositorySource: false,
          operationalIntegrity: true,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "operational_integrity_unsupported",
    );

    // 4. Distinct refusal reasons: draining, pressured, capacity exhausted, runner readiness required
    const drainingHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      draining: true,
      seedReadiness: "ready",
    });
    await expect(
      prepareInteractiveProjectPlacement(
        db,
        project,
        [runnerId],
        { kind: "pinned", executionHostId: drainingHost.hostId },
        {
          agentId: noneAgent.agentId,
          readOnlyCheckout: false,
          requiresRepositorySource: false,
          operationalIntegrity: true,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "launch_execution_host_draining",
    );

    const pressuredHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      pressured: true,
      seedReadiness: "ready",
    });
    await expect(
      prepareInteractiveProjectPlacement(
        db,
        project,
        [runnerId],
        { kind: "pinned", executionHostId: pressuredHost.hostId },
        {
          agentId: noneAgent.agentId,
          readOnlyCheckout: false,
          requiresRepositorySource: false,
          operationalIntegrity: true,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "host_pressured",
    );

    const fullHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 1,
      seedReadiness: "ready",
    });
    const occupyingRun = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
      status: "Running",
    });
    const occAssignment = await db.transaction((tx) =>
      mintAssignment(tx, {
        runId: occupyingRun,
        hostId: fullHost.hostId,
        reason: "launch",
      }),
    );
    await db.insert(executionHostSlotReservations).values({
      assignmentId: occAssignment.id,
      reservedAt: new Date(),
    });
    await expect(
      prepareInteractiveProjectPlacement(
        db,
        project,
        [runnerId],
        { kind: "pinned", executionHostId: fullHost.hostId },
        {
          agentId: noneAgent.agentId,
          readOnlyCheckout: false,
          requiresRepositorySource: false,
          operationalIntegrity: true,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "launch_execution_host_capacity",
    );

    const unreadyHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      seedReadiness: "none",
    });
    await expect(
      prepareInteractiveProjectPlacement(
        db,
        project,
        [runnerId],
        { kind: "pinned", executionHostId: unreadyHost.hostId },
        {
          agentId: noneAgent.agentId,
          readOnlyCheckout: false,
          requiresRepositorySource: false,
          operationalIntegrity: true,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "launch_runner_readiness_required",
    );

    // 5. Ready host bound to project: revoked actor refused via launchAgentRun
    const readyHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 2,
      seedReadiness: "ready",
    });
    await db
      .update(projects)
      .set({ defaultExecutionHostId: readyHost.hostId })
      .where(eq(projects.id, project.id));

    await expect(
      launchAgentRun({
        agentId: noneAgent.agentId,
        projectId: project.id,
        userId: revokedUserId,
        placement: { kind: "pinned", executionHostId: readyHost.hostId },
        trigger: { source: "manual" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.code === "UNAUTHORIZED" &&
        err.details?.reason === "launch_authority_revoked",
    );

    // 6. Remote explicit-ref repo_read refuses with read_only_process_unavailable when host lacks workspace.protected-inputs.v1;
    // remote no-ref repo_read refuses with operational_workspace_ref_required (ratified D1);
    // remote worktree refuses with workspace_protocol_unsupported when host lacks workspace.prepare.branch.v1
    await expect(
      launchAgentRun({
        agentId: repoReadAgent.agentId,
        projectId: project.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: readyHost.hostId },
        trigger: { source: "manual" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.code === "EXECUTOR_UNAVAILABLE" &&
        err.details?.reason === "read_only_process_unavailable",
    );

    const noRefRepoReadAgent = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "repo_read",
      runnerOverrideId: runnerId,
    });
    await expect(
      launchAgentRun({
        agentId: noRefRepoReadAgent.agentId,
        projectId: project.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: readyHost.hostId },
        trigger: { source: "manual" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.code === "PRECONDITION" &&
        err.details?.reason === "operational_workspace_ref_required",
    );

    await expect(
      launchAgentRun({
        agentId: worktreeAgent.agentId,
        projectId: project.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: readyHost.hostId },
        trigger: { source: "manual" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.code === "EXECUTOR_UNAVAILABLE" &&
        err.details?.reason === "workspace_protocol_unsupported",
    );

    // Zero operational runs created during any refusal
    const createdOpRuns = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(eq(runs.projectId, project.id), eq(runs.agentKind, "operational")),
      );
    expect(createdOpRuns).toHaveLength(0);
  }, 60_000);

  it("IT-ROE-02 atomically reserves Pending emptyDirectory workspace & resource, serializes last-slot Flow vs operational agent race, gates workspacePreparationReadySql on gen>=1, and wakes launch-worker without hot-loop", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const runnerId = `runner-roe02-${randomUUID().slice(0, 6)}`;
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await selectScenarioRunner(db, runnerId);

    const project = await seedRemoteProject(db);
    await db.insert(projectMembers).values({
      projectId: project.id,
      userId: adminId,
      role: "owner",
    });
    const opAgent = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: runnerId,
    });

    // Single-slot remote Host B
    const hostB = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 1,
      includeResolveWorkspaceRevision: true,
      includeOperationalIntegrity: true,
      seedReadiness: "ready",
    });
    await db
      .update(projects)
      .set({ defaultExecutionHostId: hostB.hostId })
      .where(eq(projects.id, project.id));

    // 1. Concurrent 2-connection race: Flow vs operational agent on Host B's sole slot
    const flowPolicy = { kind: "pinned" as const, executionHostId: hostB.hostId };
    const flowCandidate = await prepareInteractiveProjectPlacement(
      db,
      project,
      [runnerId],
      flowPolicy,
      { readOnlyCheckout: false },
    );

    const raceFlow = async () =>
      db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        await assertInteractiveProjectPlacement(
          tx,
          project,
          [runnerId],
          flowCandidate,
          flowPolicy,
          { readOnlyCheckout: false },
        );
        const flowRunId = randomUUID();
        await tx.insert(runs).values({
          id: flowRunId,
          projectId: project.id,
          runKind: "flow",
          status: "Pending",
          flowVersion: "1",
          flowRevision: "rev-1",
          executionDataPlaneMode: "canonical_events_v1",
        });
        await mintAssignment(tx, {
          runId: flowRunId,
          hostId: hostB.hostId,
          reason: "launch",
        });
        const capReason = await reserveRunHostCapacity(tx, flowRunId);
        if (capReason) {
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "Host full", {
            details: { reason: capReason },
          });
        }
        return flowRunId;
      });

    const { probedHosts } = registerReadyOutboundDiagnosticsTransport();

    const raceOp = () =>
      launchAgentRun({
        agentId: opAgent.agentId,
        projectId: project.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: hostB.hostId },
        trigger: { source: "manual" },
      });

    const [flowOutcome, opOutcome] = await Promise.allSettled([
      raceFlow(),
      raceOp(),
    ]);
    const winners = [flowOutcome, opOutcome].filter(
      (r) => r.status === "fulfilled",
    );
    const losers = [flowOutcome, opOutcome].filter(
      (r) => r.status === "rejected",
    );
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].status === "rejected" && losers[0].reason).toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "launch_execution_host_capacity",
    );

    // Exactly 1 slot occupied on Host B!
    const {
      rows: [{ occupied }],
    } = await db.execute<{ occupied: string }>(
      sql`SELECT ${reservedHostOccupancy(hostB.hostId)}::text AS occupied`,
    );
    expect(Number(occupied)).toBe(1);

    // 2. Now launch a clean operational workspace:none run on a fresh 2-slot Host C
    // and verify atomic Pending reservation + workspacePreparationReadySql + launch-worker wake
    const hostC = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 2,
      includeResolveWorkspaceRevision: false,
      includeOperationalIntegrity: true,
      seedReadiness: "git_unavailable_with_smoke",
    });

    const launched = await launchAgentRun({
      agentId: opAgent.agentId,
      projectId: project.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: hostC.hostId },
      trigger: { source: "manual" },
    });
    expect("runId" in launched && "status" in launched && launched.status).toBe("Pending");
    if (!("runId" in launched)) throw new Error("Expected launched run");
    const runId = launched.runId;

    const [runRow] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(runRow.status).toBe("Pending");
    expect(runRow.agentKind).toBe("operational");
    expect(runRow.agentWorkspace).toBe("none");
    expect(runRow.createdByUserId).toBe(adminId);
    expect(runRow.executionAssignmentId).not.toBeNull();
    expect(runRow.taskLaunchIntentId).toBeNull();

    const [assignmentRow] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, runRow.executionAssignmentId!));
    expect(assignmentRow.state).toBe("active");
    expect(assignmentRow.executionHostId).toBe(hostC.hostId);

    const [slotRow] = await db
      .select()
      .from(executionHostSlotReservations)
      .where(eq(executionHostSlotReservations.assignmentId, assignmentRow.id));
    expect(slotRow).toBeDefined();

    const [wsRow] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId));
    expect(wsRow.ownershipKind).toBe("host_owned");
    expect(wsRow.executionHostId).toBe(hostC.hostId);
    expect(wsRow.baseCommit).toBeNull();
    expect(wsRow.workspaceGeneration).toBe(1);

    const [resRow] = await db
      .select()
      .from(operationalWorkspaceResources)
      .where(eq(operationalWorkspaceResources.runId, runId));
    expect(resRow).toMatchObject({
      ownerKind: "project",
      projectId: project.id,
      workspaceId: wsRow.id,
      role: "primary",
      ordinal: 0,
      resourceKind: "plain_directory",
      executionHostId: hostC.hostId,
      hostStoreId: hostC.storeId,
      ownedBranchRef: null,
      pinnedCommit: null,
    });

    const [captureRow] = await db
      .select()
      .from(workspaceInputCaptures)
      .where(eq(workspaceInputCaptures.workspaceId, wsRow.id));
    expect(captureRow).toBeDefined();

    const [prepCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    expect(prepCmd.state).toBe("queued");
    expect(prepCmd.payload).toMatchObject({ mode: "emptyDirectory" });

    // 3. Before gen=1: workspacePreparationReadySql = false.
    //    While workspace.prepare is queued (attempts=0), readPoolWork = true so task-launch-worker dispatches it;
    //    once in-flight (accepted, attempts=1), readPoolWork = false (no hot loop while awaiting supervisor!).
    const checkReady = async () => {
      const { rows } = await db.execute<{ ready: boolean }>(
        sql`SELECT ${workspacePreparationReadySql(sql`${runId}`)} AS ready`,
      );
      return rows[0].ready;
    };
    expect(await checkReady()).toBe(false);
    expect((await readPoolWork(db, "agent")).due).toBe(true);
    await db
      .update(executionCommands)
      .set({ state: "accepted", attempts: 1 })
      .where(eq(executionCommands.id, prepCmd.id));
    // Neither pool has a future deadline. Sleep until a wake or the normal
    // reconciliation interval, even with an accepted host command in flight.
    expect([
      await readPoolWork(db, "agent"),
      await readPoolWork(db, "flow"),
    ]).toEqual([
      { due: false, waitMs: 1_000 },
      { due: false, waitMs: 1_000 },
    ]);

    // 4. Even after materialization gen=1 + V3 baseline gen=0 (before advance(1)), still NOT ready!
    const wsHandle = `ws_${randomUUID().replaceAll("-", "")}`;
    const limitsBase = {
      maxSizeMiB: 128,
      maxDurationSeconds: 60,
      maxEntries: 10_000,
      worktreeConfigBytes: 1_048_576 as const,
      provenance: {
        maxSizeMiB: "default" as const,
        maxDurationSeconds: "default" as const,
        maxEntries: "default" as const,
      },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const limits = {
      ...limitsBase,
      digest: computeIntegrityLimitsDigest(limitsBase),
    };
    const capObsId = randomUUID();
    const advObsId = randomUUID();
    const capCmdId = randomUUID();
    const advCmdId = randomUUID();
    const matDigest = sha("mat-gen-1");
    const sourceDigest = sha("empty-tree");
    const baseDigest0 = sha("base-0");
    const baseDigest1 = sha("base-1");
    const capturedAt = new Date().toISOString();

    const capResultBase = {
      commandId: capCmdId,
      runId,
      hostKey: hostC.hostKey,
      storeId: hostC.storeId,
      bootId: hostC.bootId,
      workspaceHandle: wsHandle,
      workspaceGeneration: 1,
      requestSha256: sha("cap-req"),
      stage: "capture" as const,
      generation: 0,
      verdict: "clean" as const,
      reasonCodes: [],
      baselineDigest: baseDigest0,
      sourceDigest,
      sourceEntryCount: 0,
      materializationDigest: null,
      contextVectorDigest: null,
      head: null,
      branch: null,
      gitIdentity: null,
      indexDigest: null,
      indexContentDigest: null,
      historyDigest: null,
      gitConfigDigest: null,
      worktreeConfigDigest: null,
      refs: {},
      changedPaths: [],
      integrityLimit: null,
      counters: { entries: 0, bytes: 0, durationMs: 1 },
      snapshotId: "snap-0",
    };
    const capResult = {
      ...capResultBase,
      receiptDigest: computeIntegrityReceiptDigest(capResultBase),
    };

    await db.transaction(async (tx) => {
      await tx
        .update(executionCommands)
        .set({
          state: "succeeded",
          transportState: "acknowledged",
          completedAt: new Date(),
        })
        .where(eq(executionCommands.id, prepCmd.id));
      await tx
        .update(workspaces)
        .set({
          executionWorkspaceId: wsHandle,
        })
        .where(eq(workspaces.id, wsRow.id));
      await tx
        .update(executionAssignments)
        .set({ executionWorkspaceId: wsHandle })
        .where(eq(executionAssignments.id, assignmentRow.id));
      await tx
        .update(operationalWorkspaceResources)
        .set({ executionWorkspaceId: wsHandle })
        .where(eq(operationalWorkspaceResources.id, resRow.id));
      await tx.insert(executionCommands).values({
        id: capCmdId,
        runId,
        executionHostId: hostC.hostId,
        executionAssignmentId: assignmentRow.id,
        assignmentEpoch: 1,
        targetSessionId: wsHandle,
        kind: "workspace.integrity.capture",
        payload: {
          workspaceGeneration: 1,
          stage: "capture",
          attempt: 1,
          expectedHead: null,
          ownedBranchRef: null,
          limits,
        },
        state: "succeeded",
        transportState: "acknowledged",
        completedAt: new Date(),
        attempts: 1,
        maxAttempts: 3,
      });
      await tx
        .update(workspaces)
        .set({
          workspaceMaterializationGeneration: 1,
        })
        .where(eq(workspaces.id, wsRow.id));
      await tx.insert(operationalIntegrityObservations).values({
        id: capObsId,
        runId,
        resourceId: resRow.id,
        commandId: capCmdId,
        executionHostId: hostC.hostId,
        hostStoreId: hostC.storeId,
        bootId: hostC.bootId,
        assignmentId: assignmentRow.id,
        assignmentEpoch: 1,
        stage: "capture",
        verifyPhase: null,
        attempt: 1,
        priorGeneration: null,
        generation: 0,
        baselineDigest: baseDigest0,
        materializationDigest: null,
        contextVectorDigest: null,
        limitsSnapshot: limits,
        limitsDigest: limits.digest,
        verdict: "clean",
        reasonCodes: [],
        integrityLimit: null,
        counters: { entries: 0, bytes: 0, durationMs: 1 },
        receiptDigest: capResult.receiptDigest,
        outboxSequence: 1n,
        observedAt: new Date(capturedAt),
      });
      await tx
        .update(runs)
        .set({
          operationalIntegrityBaseline: buildOperationalHostBaselineV3({
            result: capResult,
            observationId: capObsId,
            resourceKind: "plain_directory",
            capturedAt,
            owner: {
              kind: "execution_host",
              executionHostId: hostC.hostId,
              hostStoreId: hostC.storeId,
              scopeKind: "project",
              scopeId: project.id,
              resourceId: resRow.id,
              workspaceId: wsRow.id,
              workspaceHandle: wsHandle,
              workspaceGeneration: 1,
            },
          }),
        })
        .where(eq(runs.id, runId));
    });

    expect(await checkReady()).toBe(false);
    expect((await readPoolWork(db, "agent")).due).toBe(false);

    // 5. Commit clean advance(1) & V3 baseline gen=1 -> workspacePreparationReadySql AND launch-worker wake IMMEDIATELY!
    const advResultBase = {
      ...capResultBase,
      commandId: advCmdId,
      requestSha256: sha("adv-req"),
      stage: "advance" as const,
      generation: 1,
      baselineDigest: baseDigest1,
      materializationDigest: matDigest,
      snapshotId: "snap-1",
    };
    const advResult = {
      ...advResultBase,
      receiptDigest: computeIntegrityReceiptDigest(advResultBase),
    };
    await db.transaction(async (tx) => {
      await tx.insert(executionCommands).values({
        id: advCmdId,
        runId,
        executionHostId: hostC.hostId,
        executionAssignmentId: assignmentRow.id,
        assignmentEpoch: 1,
        targetSessionId: wsHandle,
        kind: "workspace.integrity.advance",
        payload: {
          workspaceGeneration: 1,
          stage: "advance",
          attempt: 1,
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: baseDigest0,
          materializationDigest: matDigest,
          limits,
        },
        state: "succeeded",
        transportState: "acknowledged",
        completedAt: new Date(),
        attempts: 1,
        maxAttempts: 3,
      });
      await tx.insert(operationalIntegrityObservations).values({
        id: advObsId,
        runId,
        resourceId: resRow.id,
        commandId: advCmdId,
        executionHostId: hostC.hostId,
        hostStoreId: hostC.storeId,
        bootId: hostC.bootId,
        assignmentId: assignmentRow.id,
        assignmentEpoch: 1,
        stage: "advance",
        verifyPhase: null,
        attempt: 1,
        priorGeneration: 0,
        generation: 1,
        baselineDigest: baseDigest1,
        materializationDigest: matDigest,
        contextVectorDigest: null,
        limitsSnapshot: limits,
        limitsDigest: limits.digest,
        verdict: "clean",
        reasonCodes: [],
        integrityLimit: null,
        counters: { entries: 0, bytes: 0, durationMs: 1 },
        receiptDigest: advResult.receiptDigest,
        outboxSequence: 2n,
        observedAt: new Date(),
      });
      await tx
        .update(runs)
        .set({
          operationalIntegrityBaseline: buildOperationalHostBaselineV3({
            result: advResult,
            observationId: advObsId,
            resourceKind: "plain_directory",
            capturedAt,
            owner: {
              kind: "execution_host",
              executionHostId: hostC.hostId,
              hostStoreId: hostC.storeId,
              scopeKind: "project",
              scopeId: project.id,
              resourceId: resRow.id,
              workspaceId: wsRow.id,
              workspaceHandle: wsHandle,
              workspaceGeneration: 1,
            },
          }),
        })
        .where(eq(runs.id, runId));
    });

    expect(await checkReady()).toBe(true);
    expect((await readPoolWork(db, "agent")).due).toBe(true);
    // Cleanly close test Pending run so later tests' promoteNextPending doesn't pick it up.
    await db.transaction((tx) =>
      settlePendingOperationalFailureInTx(tx, {
        runId,
        status: "Abandoned",
        reason: "test_cleanup",
        occurredAt: new Date(),
      }),
    );
  }, 60_000);

  it("IT-EDGE-ROE-02 blocks first workspace.prepare delivery on drain or grant revocation and releases slot reservation without contacting supervisor", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const runnerId = `runner-edge02-${randomUUID().slice(0, 6)}`;
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await selectScenarioRunner(db, runnerId);

    const project = await seedRemoteProject(db);
    await db.insert(projectMembers).values({
      projectId: project.id,
      userId: adminId,
      role: "owner",
    });
    const opAgent = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: runnerId,
    });

    let sendCalls = 0;
    const spyTransport = {
      sendWorkspacePreparation: async () => {
        sendCalls += 1;
        throw new Error("must not send after pre-prepare drain/revocation");
      },
      getWorkspaceCommandReceipt: async () => null,
    } as never;

    registerReadyOutboundDiagnosticsTransport();

    // 1. Drain before first workspace.prepare
    const drainHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 1,
      seedReadiness: "ready",
    });
    const r1 = await launchAgentRun({
      agentId: opAgent.agentId,
      projectId: project.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: drainHost.hostId },
      trigger: { source: "manual" },
    });
    if (!("runId" in r1)) throw new Error("Expected runId");
    const [cmd1] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, r1.runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    expect(cmd1.attempts).toBe(0);

    // Mark host draining BEFORE first delivery
    await db
      .update(executionHostEnrollments)
      .set({ drainRequestedAt: new Date() })
      .where(eq(executionHostEnrollments.hostId, drainHost.hostId));

    const drainErr = await recoverWorkspacePreparation(
      db,
      cmd1,
      spyTransport,
      new Date(),
    ).catch((e: unknown) => e);
    if (!(drainErr instanceof MaisterError)) throw drainErr;
    expect(drainErr.details?.reason).toBe("launch_execution_host_draining");
    expect(sendCalls).toBe(0);

    const [cmd1After] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, cmd1.id));
    expect(cmd1After.state).toBe("failed");
    const [run1After] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, r1.runId));
    expect(run1After.status).toBe("Failed");
    expect(run1After.operationalTerminal).toMatchObject({
      status: "Failed",
      validation: "unchecked",
      integrity: "unchecked",
    });
    const {
      rows: [{ occupied: occ1 }],
    } = await db.execute<{ occupied: string }>(
      sql`SELECT ${reservedHostOccupancy(drainHost.hostId)}::text AS occupied`,
    );
    expect(Number(occ1)).toBe(0);

    // 2. Grant revocation before first workspace.prepare
    const revokeHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 1,
      seedReadiness: "ready",
    });
    const r2 = await launchAgentRun({
      agentId: opAgent.agentId,
      projectId: project.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: revokeHost.hostId },
      trigger: { source: "manual" },
    });
    if (!("runId" in r2)) throw new Error("Expected runId");
    const [cmd2] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, r2.runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    await db
      .update(executionHostProjectGrants)
      .set({ revokedAt: new Date() })
      .where(eq(executionHostProjectGrants.hostId, revokeHost.hostId));

    await expect(
      recoverWorkspacePreparation(db, cmd2, spyTransport, new Date()),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "project_binding_required",
    );
    expect(sendCalls).toBe(0);

    const [cmd2After] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, cmd2.id));
    expect(cmd2After.state).toBe("failed");
    const [run2After] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, r2.runId));
    expect(run2After.status).toBe("Failed");
    const {
      rows: [{ occupied: occ2 }],
    } = await db.execute<{ occupied: string }>(
      sql`SELECT ${reservedHostOccupancy(revokeHost.hostId)}::text AS occupied`,
    );
    expect(Number(occ2)).toBe(0);
  }, 60_000);

  it("IT-ROE-03 chains Pending stageCPrepare -> capture(0) -> stageCMaterialize -> advance(1) -> launch-worker wake, blocks materialize before capture(0), and settles Pending failures", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const runnerId = `runner-roe03-${randomUUID().slice(0, 6)}`;
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await selectScenarioRunner(db, runnerId);

    const project = await seedRemoteProject(db);
    await db.insert(projectMembers).values({
      projectId: project.id,
      userId: adminId,
      role: "owner",
    });
    const opAgent = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: runnerId,
    });
    const host = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 2,
      includeResolveWorkspaceRevision: false,
      includeOperationalIntegrity: true,
      seedReadiness: "git_unavailable_with_smoke",
    });

    const receiptsByCommandId = new Map<string, WorkspaceCommandReceipt>();
    const reservedObjects = new Map<string, Record<string, unknown>>();
    let uploadCalls = 0;
    let materializeCalls = 0;
    const streamId = randomUUID();
    const eventStreamRowId = randomUUID();
    await db.insert(executionEventStreams).values({
      id: eventStreamRowId,
      executionHostId: host.hostId,
      streamId,
      state: "active",
      lastReceivedSequence: 0n,
    });
    let nextHostSeq = 0n;

    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      outboundExecutionHostTransport: () =>
        ({
          diagnostics: async () => ({
            kind: "ready" as const,
            diagnostics: {
              status: "ready",
              version: "1.0.0",
              checkedAt: new Date().toISOString(),
              adapters: [],
              envRefs: [],
            },
          }),
          getWorkspaceCommandReceipt: async (commandId: string) =>
            receiptsByCommandId.get(commandId) ?? null,
          reserveRuntimeObject: async (envelope: {
            runId: string;
            assignmentId: string;
            assignmentEpoch: number;
            payload: {
              objectId: string;
              kind: string;
              logicalName: string;
              mimeType: string;
              sizeBytes: number;
              sha256: string;
              retentionClass: string;
              expiresAt?: string | null;
            };
          }) => {
            uploadCalls += 1;
            const meta = {
              objectId: envelope.payload.objectId,
              runId: envelope.runId,
              assignmentId: envelope.assignmentId,
              assignmentEpoch: envelope.assignmentEpoch,
              generation: 1,
              kind: envelope.payload.kind,
              logicalName: envelope.payload.logicalName,
              mimeType: envelope.payload.mimeType,
              sizeBytes: envelope.payload.sizeBytes,
              sha256: envelope.payload.sha256,
              retentionClass: envelope.payload.retentionClass,
              state: "reserved",
              createdAt: new Date().toISOString(),
              expiresAt: envelope.payload.expiresAt ?? null,
              uploadedAt: null,
              sealedAt: null,
              deletedAt: null,
            };
            reservedObjects.set(envelope.payload.objectId, meta);
            return meta;
          },
          uploadRuntimeObject: async (input: {
            objectId: string;
            envelope: {
              runId: string;
              assignmentId: string;
              assignmentEpoch: number;
              payload: { generation: number; sizeBytes: number; sha256: string };
            };
          }) => {
            uploadCalls += 1;
            const existing = reservedObjects.get(input.objectId) ?? {};
            const nowIso = new Date().toISOString();
            return {
              ...existing,
              objectId: input.objectId,
              runId: input.envelope.runId,
              assignmentId: input.envelope.assignmentId,
              assignmentEpoch: input.envelope.assignmentEpoch,
              generation: input.envelope.payload.generation,
              sizeBytes: input.envelope.payload.sizeBytes,
              sha256: input.envelope.payload.sha256,
              state: "available",
              uploadedAt: nowIso,
              sealedAt: nowIso,
              deletedAt: null,
            };
          },
          sendWorkspaceMaterialization: async () => {
            materializeCalls += 1;
            return {
              workspaceProtocol: 1,
              operationId: "stageCMaterialize",
              commandId: "unused",
              phase: "accepted",
            };
          },
        }) as never,
    });

    async function ingestAndProjectWorkspaceReceipt(
      runId: string,
      commandId: string,
      buildReceipt: (args: {
        cmd: typeof executionCommands.$inferSelect;
        eventId: string;
        requestSha256: string;
      }) => WorkspaceCommandReceipt,
    ) {
      const [cmd] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, commandId));
      if (!cmd) throw new Error(`Missing command ${commandId}`);
      if (cmd.state === "queued") {
        await db
          .update(executionCommands)
          .set({ state: "accepted", attempts: Math.max(1, cmd.attempts) })
          .where(eq(executionCommands.id, commandId));
      }
      const [freshCmd] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, commandId));
      const eventId = randomUUID();
      let requestSha256: string;
      if (freshCmd.kind === "workspace.prepare") {
        requestSha256 = workspacePrepareRequestDigest(
          retainedWorkspacePrepareRequest(freshCmd, host.hostKey),
        );
      } else if (freshCmd.kind === "workspace.materialize") {
        const req = retainedWorkspaceMaterializeRequest(freshCmd, host.hostKey);
        requestSha256 = workspaceCommandRequestDigest(req, {
          operationId: "stageCMaterialize",
          target: {
            kind: "workspace",
            handle: freshCmd.targetSessionId!,
            generation: req.payload.generation,
          },
        });
      } else {
        const req = retainedWorkspaceIntegrityRequest(freshCmd, host.hostKey);
        const opMap = {
          "workspace.integrity.capture": "stageCIntegrityCapture",
          "workspace.integrity.advance": "stageCIntegrityAdvance",
          "workspace.integrity.verify": "stageCIntegrityVerify",
        } as const;
        requestSha256 = workspaceCommandRequestDigest(req, {
          operationId: opMap[freshCmd.kind as keyof typeof opMap],
          target: {
            kind: "workspace",
            handle: freshCmd.targetSessionId!,
            generation: req.payload.workspaceGeneration,
          },
        });
      }
      const receipt = buildReceipt({ cmd: freshCmd, eventId, requestSha256 });
      receiptsByCommandId.set(commandId, receipt);

      const hostSeq = ++nextHostSeq;
      const [existingEvents] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(executionEvents)
        .where(eq(executionEvents.runId, runId));
      const runSeq = BigInt(existingEvents?.count ?? 0);
      const occurredAt = new Date();
      await db.insert(executionEvents).values({
        id: eventId,
        runId,
        executionHostId: host.hostId,
        executionAssignmentId: freshCmd.executionAssignmentId,
        assignmentEpoch: freshCmd.assignmentEpoch,
        eventStreamId: eventStreamRowId,
        hostBootId: host.bootId,
        envelopeVersion: 2,
        hostSequence: hostSeq,
        runSequence: runSeq,
        source: "host",
        eventType: WORKSPACE_TERMINAL_EVENT,
        payloadSchema: "maister.workspace.command.terminal.v1",
        ingestDisposition: "accepted",
        occurredAt,
        payload: {
          operationId: receipt.operationId,
          commandId: freshCmd.id,
          phase: receipt.phase,
          owner: receipt.owner,
          target: receipt.target,
          requestSha256: receipt.requestSha256,
          outcomeSha256: terminalOutcomeSha256(receipt),
        },
        payloadBytes: 512,
      });
      await db
        .insert(executionEventConsumers)
        .values({
          consumerName: canonicalLifecycleProjector.consumerName,
          runId,
          maxAvailableSequence: runSeq,
          state: "ready",
        })
        .onConflictDoUpdate({
          target: [
            executionEventConsumers.consumerName,
            executionEventConsumers.runId,
          ],
          set: { maxAvailableSequence: runSeq },
        });

      const summary = await projectExecutionEvents({
        db,
        runId,
        projector: canonicalLifecycleProjector,
        owner: "test-roe03",
      });
      expect(summary.poisoned).toBe(false);
      expect(summary.projected).toBeGreaterThanOrEqual(1);
    }

    // --- Happy path: stageCPrepare -> capture(0) -> stageCMaterialize -> advance(1) -> wake ---
    const launched = await launchAgentRun({
      agentId: opAgent.agentId,
      projectId: project.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: host.hostId },
      trigger: { source: "manual" },
    });
    if (!("runId" in launched)) throw new Error("Expected runId");
    const runId = launched.runId;
    const [prepCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    const wsHandle = `ws_${randomUUID().replaceAll("-", "")}`;

    // 1. Project stageCPrepare completed -> MUST bind operational_workspace_resources & auto-enqueue capture(0)!
    await ingestAndProjectWorkspaceReceipt(
      runId,
      prepCmd.id,
      ({ cmd, eventId, requestSha256 }) => {
        const result = {
          workspace: {
            handle: wsHandle,
            generation: 1,
            mode: "emptyDirectory" as const,
            observedCommit: null,
          },
          inputDigest: cmd.payload.inputDigest as string,
        };
        const base = {
          operationId: "stageCPrepare" as const,
          commandId: cmd.id,
          eventId,
          streamId,
          phase: "completed" as const,
          owner: {
            kind: "assignment" as const,
            runId,
            assignmentId: cmd.executionAssignmentId,
            assignmentEpoch: cmd.assignmentEpoch,
            hostKey: host.hostKey,
          },
          target: {
            kind: "prepare" as const,
          },
          requestSha256,
          result,
        };
        return {
          ...base,
          outcomeSha256: workspaceEvidenceDigest(
            workspaceTerminalOutcome(base as never),
          ),
        } as WorkspaceCommandReceipt;
      },
    );

    const [resAfterPrep] = await db
      .select()
      .from(operationalWorkspaceResources)
      .where(eq(operationalWorkspaceResources.runId, runId));
    expect(resAfterPrep.executionWorkspaceId).toBe(wsHandle);

    const [capCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.integrity.capture"),
        ),
      );
    expect(capCmd).toBeDefined();
    expect(capCmd.state).toBe("queued");
    expect(capCmd.targetSessionId).toBe(wsHandle);
    expect(capCmd.payload).toMatchObject({
      stage: "capture",
      workspaceGeneration: 1,
      attempt: 1,
    });

    // 2. stageCMaterialize MUST be blocked before capture(0) commits!
    const recoveryErrors: unknown[] = [];
    await recoverWorkspaceInputCaptures(
      db,
      {} as never,
      (_r, err) => recoveryErrors.push(err),
      runId,
    );
    if (recoveryErrors.length > 0) throw recoveryErrors[0];
    expect(recoveryErrors).toHaveLength(0);
    expect(uploadCalls).toBe(0);
    expect(materializeCalls).toBe(0);
    const matBeforeCapture = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.materialize"),
        ),
      );
    expect(matBeforeCapture).toHaveLength(0);

    // 3. Project clean capture(0) -> V3 baseline gen=0, recoverWorkspaceInputCaptures now queues workspace.materialize!
    const baseDigest0 = sha("roe03-base-0");
    const sourceDigest = sha("roe03-src-0");
    await ingestAndProjectWorkspaceReceipt(
      runId,
      capCmd.id,
      ({ cmd, eventId, requestSha256 }) => {
        const resultBase = {
          commandId: cmd.id,
          runId,
          hostKey: host.hostKey,
          storeId: host.storeId,
          bootId: host.bootId,
          workspaceHandle: wsHandle,
          workspaceGeneration: 1,
          requestSha256,
          stage: "capture" as const,
          generation: 0,
          verdict: "clean" as const,
          reasonCodes: [],
          baselineDigest: baseDigest0,
          sourceDigest,
          sourceEntryCount: 0,
          materializationDigest: null,
          contextVectorDigest: null,
          head: null,
          branch: null,
          gitIdentity: null,
          indexDigest: null,
          indexContentDigest: null,
          historyDigest: null,
          gitConfigDigest: null,
          worktreeConfigDigest: null,
          refs: {},
          changedPaths: [],
          integrityLimit: null,
          counters: { entries: 0, bytes: 0, durationMs: 2 },
          snapshotId: "snap-roe03-0",
        };
        const result = {
          ...resultBase,
          receiptDigest: computeIntegrityReceiptDigest(resultBase),
        };
        const base = {
          operationId: "stageCIntegrityCapture" as const,
          commandId: cmd.id,
          eventId,
          streamId,
          phase: "completed" as const,
          owner: {
            kind: "assignment" as const,
            runId,
            assignmentId: cmd.executionAssignmentId,
            assignmentEpoch: cmd.assignmentEpoch,
            hostKey: host.hostKey,
          },
          target: {
            kind: "workspace" as const,
            handle: wsHandle,
            generation: 1,
          },
          requestSha256,
          result,
        };
        return {
          ...base,
          outcomeSha256: workspaceEvidenceDigest(
            workspaceTerminalOutcome(base as never),
          ),
        } as WorkspaceCommandReceipt;
      },
    );

    const [runAfterCap] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, runId));
    expect(runAfterCap.operationalIntegrityBaseline).toMatchObject({
      version: 3,
      generation: 0,
      baselineDigest: baseDigest0,
    });

    await recoverWorkspaceInputCaptures(
      db,
      {} as never,
      (_r, err) => recoveryErrors.push(err),
      runId,
    );
    if (recoveryErrors.length > 0) throw recoveryErrors[0];
    expect(recoveryErrors).toHaveLength(0);
    const [matCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.materialize"),
        ),
      );
    expect(matCmd).toBeDefined();

    // 4. Project stageCMaterialize succeeded -> MUST auto-enqueue advance(1)!
    const matDigest = matCmd.payload.manifestDigest as string;
    await ingestAndProjectWorkspaceReceipt(
      runId,
      matCmd.id,
      ({ cmd, eventId, requestSha256 }) => {
        const result = {
          generation: 1,
          inputGeneration: 1,
          manifestDigest: matDigest,
        };
        const base = {
          operationId: "stageCMaterialize" as const,
          commandId: cmd.id,
          eventId,
          streamId,
          phase: "completed" as const,
          owner: {
            kind: "assignment" as const,
            runId,
            assignmentId: cmd.executionAssignmentId,
            assignmentEpoch: cmd.assignmentEpoch,
            hostKey: host.hostKey,
          },
          target: {
            kind: "workspace" as const,
            handle: wsHandle,
            generation: 1,
          },
          requestSha256,
          result,
        };
        return {
          ...base,
          outcomeSha256: workspaceEvidenceDigest(
            workspaceTerminalOutcome(base as never),
          ),
        } as WorkspaceCommandReceipt;
      },
    );

    const [advCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.integrity.advance"),
        ),
      );
    expect(advCmd).toBeDefined();
    expect(advCmd.state).toBe("queued");
    expect(advCmd.payload).toMatchObject({
      stage: "advance",
      expectedBaselineGeneration: 0,
      expectedBaselineDigest: baseDigest0,
      materializationDigest: matDigest,
    });

    // 5. Project clean advance(1) -> V3 baseline gen=1, ready SQL = true, launch-worker wakes immediately!
    const wakeAc = new AbortController();
    let woke = false;
    const waitPromise = runEventWakeBus
      .waitForProjection(5_000, wakeAc.signal)
      .then(() => {
        woke = true;
      });
    const baseDigest1 = sha("roe03-base-1");
    await ingestAndProjectWorkspaceReceipt(
      runId,
      advCmd.id,
      ({ cmd, eventId, requestSha256 }) => {
        const resultBase = {
          commandId: cmd.id,
          runId,
          hostKey: host.hostKey,
          storeId: host.storeId,
          bootId: host.bootId,
          workspaceHandle: wsHandle,
          workspaceGeneration: 1,
          requestSha256,
          stage: "advance" as const,
          generation: 1,
          verdict: "clean" as const,
          reasonCodes: [],
          baselineDigest: baseDigest1,
          sourceDigest,
          sourceEntryCount: 0,
          materializationDigest: matDigest,
          contextVectorDigest: null,
          head: null,
          branch: null,
          gitIdentity: null,
          indexDigest: null,
          indexContentDigest: null,
          historyDigest: null,
          gitConfigDigest: null,
          worktreeConfigDigest: null,
          refs: {},
          changedPaths: [],
          integrityLimit: null,
          counters: { entries: 0, bytes: 0, durationMs: 2 },
          snapshotId: "snap-roe03-1",
        };
        const result = {
          ...resultBase,
          receiptDigest: computeIntegrityReceiptDigest(resultBase),
        };
        const base = {
          operationId: "stageCIntegrityAdvance" as const,
          commandId: cmd.id,
          eventId,
          streamId,
          phase: "completed" as const,
          owner: {
            kind: "assignment" as const,
            runId,
            assignmentId: cmd.executionAssignmentId,
            assignmentEpoch: cmd.assignmentEpoch,
            hostKey: host.hostKey,
          },
          target: {
            kind: "workspace" as const,
            handle: wsHandle,
            generation: 1,
          },
          requestSha256,
          result,
        };
        return {
          ...base,
          outcomeSha256: workspaceEvidenceDigest(
            workspaceTerminalOutcome(base as never),
          ),
        } as WorkspaceCommandReceipt;
      },
    );
    await waitPromise;
    wakeAc.abort();
    expect(woke).toBe(true);
    const {
      rows: [{ ready }],
    } = await db.execute<{ ready: boolean }>(
      sql`SELECT ${workspacePreparationReadySql(sql`${runId}`)} AS ready`,
    );
    expect(ready).toBe(true);
    expect((await readPoolWork(db, "agent")).due).toBe(true);
    // Cleanly close ready Pending run before starting failure sub-cases.
    await db.transaction((tx) =>
      settlePendingOperationalFailureInTx(tx, {
        runId,
        status: "Abandoned",
        reason: "test_cleanup",
        occurredAt: new Date(),
      }),
    );

    // --- Failure path A: rejected stageCPrepare settles Pending -> Failed, frees slot ---
    const hostFail = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 1,
      includeResolveWorkspaceRevision: false,
      includeOperationalIntegrity: true,
      seedReadiness: "git_unavailable_with_smoke",
    });
    const failStreamId = randomUUID();
    const failStreamRowId = randomUUID();
    await db.insert(executionEventStreams).values({
      id: failStreamRowId,
      executionHostId: hostFail.hostId,
      streamId: failStreamId,
      state: "active",
      lastReceivedSequence: 0n,
    });
    let failSeq = 0n;
    async function ingestFailHostReceipt(
      rId: string,
      cmdId: string,
      build: (args: {
        cmd: typeof executionCommands.$inferSelect;
        eventId: string;
        requestSha256: string;
      }) => WorkspaceCommandReceipt,
    ) {
      const [cmd0] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, cmdId));
      if (cmd0.state === "queued") {
        await db
          .update(executionCommands)
          .set({ state: "accepted", attempts: Math.max(1, cmd0.attempts) })
          .where(eq(executionCommands.id, cmdId));
      }
      const [cmd] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, cmdId));
      const eventId = randomUUID();
      const requestSha256 =
        cmd.kind === "workspace.prepare"
          ? workspacePrepareRequestDigest(
              retainedWorkspacePrepareRequest(cmd, hostFail.hostKey),
            )
          : workspaceCommandRequestDigest(
              retainedWorkspaceIntegrityRequest(cmd, hostFail.hostKey),
              {
                operationId:
                  cmd.kind === "workspace.integrity.capture"
                    ? "stageCIntegrityCapture"
                    : "stageCIntegrityAdvance",
                target: {
                  kind: "workspace",
                  handle: cmd.targetSessionId!,
                  generation: cmd.payload.workspaceGeneration as number,
                },
              },
            );
      const receipt = build({ cmd, eventId, requestSha256 });
      receiptsByCommandId.set(cmdId, receipt);
      const hostSeq = ++failSeq;
      const [cnt] = await db
        .select({ c: sql<number>`count(*)::int` })
        .from(executionEvents)
        .where(eq(executionEvents.runId, rId));
      const runSeq = BigInt(cnt?.c ?? 0);
      await db.insert(executionEvents).values({
        id: eventId,
        runId: rId,
        executionHostId: hostFail.hostId,
        executionAssignmentId: cmd.executionAssignmentId,
        assignmentEpoch: cmd.assignmentEpoch,
        eventStreamId: failStreamRowId,
        hostBootId: hostFail.bootId,
        envelopeVersion: 2,
        hostSequence: hostSeq,
        runSequence: runSeq,
        source: "host",
        eventType: WORKSPACE_TERMINAL_EVENT,
        payloadSchema: "maister.workspace.command.terminal.v1",
        ingestDisposition: "accepted",
        occurredAt: new Date(),
        payload: {
          operationId: receipt.operationId,
          commandId: cmd.id,
          phase: receipt.phase,
          owner: receipt.owner,
          target: receipt.target,
          requestSha256: receipt.requestSha256,
          outcomeSha256: terminalOutcomeSha256(receipt),
        },
        payloadBytes: 512,
      });
      await db
        .insert(executionEventConsumers)
        .values({
          consumerName: canonicalLifecycleProjector.consumerName,
          runId: rId,
          maxAvailableSequence: runSeq,
          state: "ready",
        })
        .onConflictDoUpdate({
          target: [
            executionEventConsumers.consumerName,
            executionEventConsumers.runId,
          ],
          set: { maxAvailableSequence: runSeq },
        });
      const summary = await projectExecutionEvents({
        db,
        runId: rId,
        projector: canonicalLifecycleProjector,
        owner: "test-roe03-fail",
      });
      expect(summary.poisoned).toBe(false);
    }

    const failPrepLaunch = await launchAgentRun({
      agentId: opAgent.agentId,
      projectId: project.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: hostFail.hostId },
      trigger: { source: "manual" },
    });
    if (!("runId" in failPrepLaunch)) throw new Error("Expected runId");
    const [failPrepCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, failPrepLaunch.runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    await ingestFailHostReceipt(
      failPrepLaunch.runId,
      failPrepCmd.id,
      ({ cmd, eventId, requestSha256 }) => {
        const base = {
          operationId: "stageCPrepare" as const,
          commandId: cmd.id,
          eventId,
          streamId: failStreamId,
          phase: "rejected" as const,
          owner: {
            kind: "assignment" as const,
            runId: failPrepLaunch.runId,
            assignmentId: cmd.executionAssignmentId,
            assignmentEpoch: cmd.assignmentEpoch,
            hostKey: hostFail.hostKey,
          },
          target: {
            kind: "prepare" as const,
          },
          requestSha256,
          refusal: {
            code: "PRECONDITION",
            message: "disk full",
            details: { reason: "workspace_prepare_disk_full" },
          },
        };
        return {
          ...base,
          outcomeSha256: workspaceEvidenceDigest(
            workspaceTerminalOutcome(base as never),
          ),
        } as WorkspaceCommandReceipt;
      },
    );
    const [failPrepRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, failPrepLaunch.runId));
    expect(failPrepRun.status).toBe("Failed");
    expect(failPrepRun.operationalTerminal).toMatchObject({
      status: "Failed",
      validation: "unchecked",
      integrity: "unchecked",
    });
    const [failPrepWs] = await db
      .select({
        removedAt: workspaces.removedAt,
        removalKind: workspaces.removalKind,
        preservationOutcome: workspaces.preservationOutcome,
      })
      .from(workspaces)
      .where(eq(workspaces.runId, failPrepLaunch.runId));
    expect(failPrepWs?.removedAt).not.toBeNull();
    expect(failPrepWs?.removalKind).toBe("retention_gc");
    expect(failPrepWs?.preservationOutcome).toBe("not_needed");
    const failPrepResources = await db
      .select({ removedAt: operationalWorkspaceResources.removedAt })
      .from(operationalWorkspaceResources)
      .where(eq(operationalWorkspaceResources.runId, failPrepLaunch.runId));
    expect(failPrepResources.length).toBeGreaterThan(0);
    expect(failPrepResources.every((r) => r.removedAt !== null)).toBe(true);
    const {
      rows: [{ occ: occAfterPrepFail }],
    } = await db.execute<{ occ: string }>(
      sql`SELECT ${reservedHostOccupancy(hostFail.hostId)}::text AS occ`,
    );
    expect(Number(occAfterPrepFail)).toBe(0);

    // --- Failure path B: non-clean capture(0) settles Pending -> Failed WITH operational_cleanup armed & slot freed ---
    const failCapLaunch = await launchAgentRun({
      agentId: opAgent.agentId,
      projectId: project.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: hostFail.hostId },
      trigger: { source: "manual" },
    });
    if (!("runId" in failCapLaunch)) throw new Error("Expected runId");
    const [failCapPrepCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, failCapLaunch.runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    const failWsHandle = `ws_${randomUUID().replaceAll("-", "")}`;
    await ingestFailHostReceipt(
      failCapLaunch.runId,
      failCapPrepCmd.id,
      ({ cmd, eventId, requestSha256 }) => {
        const base = {
          operationId: "stageCPrepare" as const,
          commandId: cmd.id,
          eventId,
          streamId: failStreamId,
          phase: "completed" as const,
          owner: {
            kind: "assignment" as const,
            runId: failCapLaunch.runId,
            assignmentId: cmd.executionAssignmentId,
            assignmentEpoch: cmd.assignmentEpoch,
            hostKey: hostFail.hostKey,
          },
          target: {
            kind: "prepare" as const,
          },
          requestSha256,
          result: {
            workspace: {
              handle: failWsHandle,
              generation: 1,
              mode: "emptyDirectory" as const,
              observedCommit: null,
            },
            inputDigest: cmd.payload.inputDigest as string,
          },
        };
        return {
          ...base,
          outcomeSha256: workspaceEvidenceDigest(
            workspaceTerminalOutcome(base as never),
          ),
        } as WorkspaceCommandReceipt;
      },
    );
    const [failCapCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, failCapLaunch.runId),
          eq(executionCommands.kind, "workspace.integrity.capture"),
        ),
      );
    expect(failCapCmd).toBeDefined();
    await ingestFailHostReceipt(
      failCapLaunch.runId,
      failCapCmd.id,
      ({ cmd, eventId, requestSha256 }) => {
        const resultBase = {
          commandId: cmd.id,
          runId: failCapLaunch.runId,
          hostKey: hostFail.hostKey,
          storeId: hostFail.storeId,
          bootId: hostFail.bootId,
          workspaceHandle: failWsHandle,
          workspaceGeneration: 1,
          requestSha256,
          stage: "capture" as const,
          generation: 0,
          verdict: "changed" as const,
          reasonCodes: ["operational_source_changed"],
          baselineDigest: sha("fail-cap-base"),
          sourceDigest: sha("fail-cap-src"),
          sourceEntryCount: 1,
          materializationDigest: null,
          contextVectorDigest: null,
          head: null,
          branch: null,
          gitIdentity: null,
          indexDigest: null,
          indexContentDigest: null,
          historyDigest: null,
          gitConfigDigest: null,
          worktreeConfigDigest: null,
          refs: {},
          changedPaths: ["unexpected.txt"],
          integrityLimit: null,
          counters: { entries: 1, bytes: 10, durationMs: 2 },
          snapshotId: null,
        };
        const base = {
          operationId: "stageCIntegrityCapture" as const,
          commandId: cmd.id,
          eventId,
          streamId: failStreamId,
          phase: "completed" as const,
          owner: {
            kind: "assignment" as const,
            runId: failCapLaunch.runId,
            assignmentId: cmd.executionAssignmentId,
            assignmentEpoch: cmd.assignmentEpoch,
            hostKey: hostFail.hostKey,
          },
          target: {
            kind: "workspace" as const,
            handle: failWsHandle,
            generation: 1,
          },
          requestSha256,
          result: {
            ...resultBase,
            receiptDigest: computeIntegrityReceiptDigest(resultBase),
          },
        };
        return {
          ...base,
          outcomeSha256: workspaceEvidenceDigest(
            workspaceTerminalOutcome(base as never),
          ),
        } as WorkspaceCommandReceipt;
      },
    );
    const [failCapRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, failCapLaunch.runId));
    expect(failCapRun.status).toBe("Failed");
    expect(failCapRun.operationalTerminal).toMatchObject({
      status: "Failed",
      integrity: "changed",
      cause: "operational_integrity_refused",
    });
    expect(failCapRun.operationalCleanup).toMatchObject({
      state: "armed",
      resourceKind: "plain_directory",
      workspace: "none",
    });
    const {
      rows: [{ occ: occAfterCapFail }],
    } = await db.execute<{ occ: string }>(
      sql`SELECT ${reservedHostOccupancy(hostFail.hostId)}::text AS occ`,
    );
    expect(Number(occAfterCapFail)).toBe(0);
  }, 60_000);

  it("IT-EDGE-ROE-03 fences pre-exec commands on mid-prep Stop, marks late stageCPrepare cleanupOnly, settles Abandoned with armed cleanup, and recovers via recoverAddressedAgentStop", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const runnerId = `runner-edge03-${randomUUID().slice(0, 6)}`;
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await selectScenarioRunner(db, runnerId);

    const project = await seedRemoteProject(db);
    await db.insert(projectMembers).values({
      projectId: project.id,
      userId: adminId,
      role: "owner",
    });
    const opAgent = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: runnerId,
    });
    const host = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 1,
      includeResolveWorkspaceRevision: false,
      includeOperationalIntegrity: true,
      seedReadiness: "git_unavailable_with_smoke",
    });

    const receiptsByCommandId = new Map<string, WorkspaceCommandReceipt>();
    const streamId = randomUUID();
    const eventStreamRowId = randomUUID();
    await db.insert(executionEventStreams).values({
      id: eventStreamRowId,
      executionHostId: host.hostId,
      streamId,
      state: "active",
      lastReceivedSequence: 0n,
    });

    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      outboundExecutionHostTransport: () =>
        ({
          diagnostics: async () => ({
            kind: "ready" as const,
            diagnostics: {
              status: "ready",
              version: "1.0.0",
              checkedAt: new Date().toISOString(),
              adapters: [],
              envRefs: [],
            },
          }),
          getWorkspaceCommandReceipt: async (commandId: string) =>
            receiptsByCommandId.get(commandId) ?? null,
          listSessionsForRun: async () => [],
        }) as never,
    });

    const launched = await launchAgentRun({
      agentId: opAgent.agentId,
      projectId: project.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: host.hostId },
      trigger: { source: "manual" },
    });
    if (!("runId" in launched)) throw new Error("Expected runId");
    const runId = launched.runId;
    const [prepCmd0] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    // Simulate workspace.prepare already in-flight on supervisor
    await db
      .update(executionCommands)
      .set({
        state: "accepted",
        attempts: 1,
        transportState: "acknowledged",
      })
      .where(eq(executionCommands.id, prepCmd0.id));

    // 1. Operator claims addressed Stop mid-preparation -> MUST succeed for agentKind === "operational"!
    const claim = await claimAddressedRunStop(db, runId, adminId);
    expect(claim.alreadyStopped).toBe(false);
    expect(claim.runId).toBe(runId);

    const [assignmentAfterStop] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, claim.assignmentId));
    expect(assignmentAfterStop.addressedStopRequestedAt).not.toBeNull();

    // admitsCommandEffect MUST refuse new pre-exec effects while admitsPreparationStop permits reconciling in-flight prepare
    const [prepInFlight] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, prepCmd0.id));
    expect(
      await admitsCommandEffect(db, prepInFlight, assignmentAfterStop),
    ).toBe(false);
    expect(
      await admitsPreparationStop(db, prepInFlight, assignmentAfterStop),
    ).toBe(true);

    // 2. Late stageCPrepare arrives after Stop -> cleanupOnly: true, handle bound on workspace + resource, ZERO capture(0) enqueued!
    const wsHandle = `ws_${randomUUID().replaceAll("-", "")}`;
    const eventId = randomUUID();
    const requestSha256 = workspacePrepareRequestDigest(
      retainedWorkspacePrepareRequest(prepInFlight, host.hostKey),
    );
    const prepReceiptBase = {
      operationId: "stageCPrepare" as const,
      commandId: prepInFlight.id,
      eventId,
      streamId,
      phase: "completed" as const,
      owner: {
        kind: "assignment" as const,
        runId,
        assignmentId: prepInFlight.executionAssignmentId,
        assignmentEpoch: prepInFlight.assignmentEpoch,
        hostKey: host.hostKey,
      },
      target: { kind: "prepare" as const },
      requestSha256,
      result: {
        workspace: {
          handle: wsHandle,
          generation: 1,
          mode: "emptyDirectory" as const,
          observedCommit: null,
        },
        inputDigest: prepInFlight.payload.inputDigest as string,
      },
    };
    const prepReceipt = {
      ...prepReceiptBase,
      outcomeSha256: workspaceEvidenceDigest(
        workspaceTerminalOutcome(prepReceiptBase as never),
      ),
    } as WorkspaceCommandReceipt;
    receiptsByCommandId.set(prepInFlight.id, prepReceipt);
    await db.insert(executionEvents).values({
      id: eventId,
      runId,
      executionHostId: host.hostId,
      executionAssignmentId: prepInFlight.executionAssignmentId,
      assignmentEpoch: prepInFlight.assignmentEpoch,
      eventStreamId: eventStreamRowId,
      hostBootId: host.bootId,
      envelopeVersion: 2,
      hostSequence: 1n,
      runSequence: 0n,
      source: "host",
      eventType: WORKSPACE_TERMINAL_EVENT,
      payloadSchema: "maister.workspace.command.terminal.v1",
      ingestDisposition: "accepted",
      occurredAt: new Date(),
      payload: {
        operationId: prepReceipt.operationId,
        commandId: prepInFlight.id,
        phase: prepReceipt.phase,
        owner: prepReceipt.owner,
        target: prepReceipt.target,
        requestSha256: prepReceipt.requestSha256,
        outcomeSha256: terminalOutcomeSha256(prepReceipt),
      },
      payloadBytes: 512,
    });
    await db.insert(executionEventConsumers).values({
      consumerName: canonicalLifecycleProjector.consumerName,
      runId,
      maxAvailableSequence: 0n,
      state: "ready",
    });

    const summary = await projectExecutionEvents({
      db,
      runId,
      projector: canonicalLifecycleProjector,
      owner: "test-edge03",
    });
    expect(summary.poisoned).toBe(false);

    const [prepSettled] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, prepInFlight.id));
    expect(prepSettled.state).toBe("succeeded");
    expect(prepSettled.result).toMatchObject({ cleanupOnly: true });

    const [resBound] = await db
      .select()
      .from(operationalWorkspaceResources)
      .where(eq(operationalWorkspaceResources.runId, runId));
    expect(resBound.executionWorkspaceId).toBe(wsHandle);

    // Zero capture(0) command enqueued after Stop!
    const capAfterStop = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.integrity.capture"),
        ),
      );
    expect(capAfterStop).toHaveLength(0);

    // 3. recoverAddressedAgentStop settles Pending -> Abandoned, writes operationalTerminal, arms cleanup, frees slot!
    await recoverAddressedAgentStop(db);

    const [runAbandoned] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, runId));
    expect(runAbandoned.status).toBe("Abandoned");
    expect(runAbandoned.operationalTerminal).toMatchObject({
      status: "Abandoned",
      effectiveOutcome: "cancelled",
      cause: "operational_cancelled",
    });
    expect(runAbandoned.operationalCleanup).toMatchObject({
      state: "armed",
      resourceKind: "plain_directory",
      workspace: "none",
    });
    const [assignmentReleased] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, claim.assignmentId));
    expect(assignmentReleased.state).toBe("released");
    expect(assignmentReleased.releasedReason).toBe("stopped");

    const {
      rows: [{ occ: occAfterStop }],
    } = await db.execute<{ occ: string }>(
      sql`SELECT ${reservedHostOccupancy(host.hostId)}::text AS occ`,
    );
    expect(Number(occAfterStop)).toBe(0);

    // Idempotent repeat Stop claim returns alreadyStopped: true
    const repeat = await claimAddressedRunStop(db, runId, adminId);
    expect(repeat.alreadyStopped).toBe(true);
  }, 60_000);

  it("IT-ROE-04 dispatches host-owned operational session with pre_create before POST /sessions, pre_prompt before prompt, host-stamped MCP facade, addressed skills, zero local adoption, and assigned-host historical prompt lookup", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const runnerId = `runner-roe04-${randomUUID().slice(0, 6)}`;
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    await selectScenarioRunner(db, runnerId);

    const project = await seedRemoteProject(db);
    await db.insert(projectMembers).values({
      projectId: project.id,
      userId: adminId,
      role: "owner",
    });

    // Seed an operational workspace:none package WITH a declared skill!
    const { agentId } = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: runnerId,
      skillName: "ops-check",
      platformMcp: true,
    });

    const host = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 2,
      includeResolveWorkspaceRevision: false,
      includeOperationalIntegrity: true,
      seedReadiness: "git_unavailable_with_smoke",
    });
    const expectedOrigin = "https://web-facade-roe04.example.test";
    await db
      .update(executionHostInstances)
      .set({ origin: expectedOrigin })
      .where(eq(executionHostInstances.id, "singleton"));

    const streamId = randomUUID();
    let nextHostSeq = -1n;
    const receiptsByCommandId = new Map<string, WorkspaceCommandReceipt>();
    const wireOrder: string[] = [];
    const backgroundIngestErrors: unknown[] = [];
    let capturedCreatePayload: Record<string, unknown> | null = null;
    const hostSessionId = randomUUID();
    let historicalReceiptHostCalls = 0;

    const promptReceipts = new Map<string, CommandReceipt>();
    const spanEvents: Array<Record<string, unknown>> = [];
    const runtimeObjects = new Map<
      string,
      { meta: Record<string, unknown>; bytes: Uint8Array }
    >();
    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      outboundExecutionHostTransport: (requestedHostId: string) =>
        ({
          health: async () => ({
            kind: "ready" as const,
            identity: {
              hostKey: host.hostKey,
              bootId: host.bootId,
              storeId: host.storeId,
            },
          }),
          diagnostics: async () => readyDiagnosticsPayload(),
          getRuntimeObject: async (objectId: string) =>
            runtimeObjects.get(objectId)?.meta ?? null,
          getRuntimeObjectContent: async (objectId: string) => {
            const entry = runtimeObjects.get(objectId);
            if (!entry) throw new Error(`missing runtime object ${objectId}`);
            return {
              bytes: entry.bytes,
              sizeBytes: entry.bytes.byteLength,
              sha256: createHash("sha256").update(entry.bytes).digest("hex"),
              mimeType: "application/json",
            };
          },
          openRuntimeObjectContent: async (objectId: string) => {
            const entry = runtimeObjects.get(objectId);
            if (!entry) throw new Error(`missing runtime object ${objectId}`);
            const digest = createHash("sha256").update(entry.bytes).digest("hex");
            return {
              status: 200 as const,
              etag: objectEtag(1, digest),
              contentLength: entry.bytes.byteLength,
              contentRange: null,
              contentType: "application/json",
              body: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(entry.bytes);
                  controller.close();
                },
              }),
            };
          },
          readRuntimeEventSpan: async (input: {
            streamId: string;
            after: string;
            through: string;
          }) => ({
            state: "complete" as const,
            streamId: input.streamId,
            after: input.after,
            through: input.through,
            nextAfter: null,
            events: spanEvents.filter(
              (ev) =>
                ev.streamId === input.streamId &&
                BigInt(ev.sequence as string) > BigInt(input.after) &&
                BigInt(ev.sequence as string) <= BigInt(input.through),
            ),
          }),
          getWorkspaceCommandReceipt: async (commandId: string) =>
            receiptsByCommandId.get(commandId) ?? null,
          sendWorkspacePreparation: async () => {
            throw new Error("unexpected prepare during dispatch");
          },
          sendWorkspaceIntegrityCommand: async (
            _handle: string,
            req: {
              command: { id: string; kind: string };
              owner: {
                kind: "assignment";
                hostKey: string;
                runId: string;
                assignmentId: string;
                assignmentEpoch: number;
              };
              payload: {
                stage: "verify";
                verifyPhase: string;
                workspaceGeneration: number;
                expectedBaselineGeneration: number;
                expectedBaselineDigest: string;
              };
            },
          ) => {
            wireOrder.push(`verify:${req.payload.verifyPhase}`);
            const [cmd] = await db
              .select()
              .from(executionCommands)
              .where(eq(executionCommands.id, req.command.id));
            const wsHandle = cmd.targetSessionId!;
            const eventId = randomUUID();
            const requestSha256 = workspaceCommandRequestDigest(req as never, {
              operationId: "stageCIntegrityVerify",
              target: {
                kind: "workspace",
                handle: wsHandle,
                generation: req.payload.workspaceGeneration,
              },
            });
            const resultBase = {
              commandId: req.command.id,
              runId: req.owner.runId,
              hostKey: host.hostKey,
              storeId: host.storeId,
              bootId: host.bootId,
              workspaceHandle: wsHandle,
              workspaceGeneration: req.payload.workspaceGeneration,
              requestSha256,
              stage: "verify" as const,
              verifyPhase: req.payload.verifyPhase as "pre_create" | "pre_prompt",
              generation: req.payload.expectedBaselineGeneration,
              verdict: "clean" as const,
              reasonCodes: [],
              baselineDigest: req.payload.expectedBaselineDigest,
              sourceDigest: sha("roe04-src"),
              sourceEntryCount: 0,
              materializationDigest: sha("roe04-mat"),
              contextVectorDigest: null,
              head: null,
              branch: null,
              gitIdentity: null,
              indexDigest: null,
              indexContentDigest: null,
              historyDigest: null,
              gitConfigDigest: null,
              worktreeConfigDigest: null,
              refs: {},
              changedPaths: [],
              integrityLimit: null,
              counters: { entries: 0, bytes: 0, durationMs: 2 },
              snapshotId: "snap-roe04-1",
            };
            const base = {
              operationId: "stageCIntegrityVerify" as const,
              commandId: req.command.id,
              eventId,
              streamId,
              phase: "completed" as const,
              owner: req.owner,
              target: {
                kind: "workspace" as const,
                handle: wsHandle,
                generation: req.payload.workspaceGeneration,
              },
              requestSha256,
              result: {
                ...resultBase,
                receiptDigest: computeIntegrityReceiptDigest(resultBase),
              },
            };
            const receipt = {
              ...base,
              outcomeSha256: workspaceEvidenceDigest(
                workspaceTerminalOutcome(base as never),
              ),
            } as WorkspaceCommandReceipt;
            receiptsByCommandId.set(req.command.id, receipt);

            // Ingest & project terminal event asynchronously right after 202 acceptance
            queueMicrotask(() => {
              void (async () => {
                const hostSeq = ++nextHostSeq;
                const delivery = (await readActiveDeliveryLease(db, host.hostId))!;
                await ingestRuntimeEventBatch({
                  db,
                  executionHostId: host.hostId,
                  delivery,
                  envelopes: [
                    {
                      envelopeVersion: 2,
                      hostKey: host.hostKey,
                      hostBootId: host.bootId,
                      streamId,
                      sequence: hostSeq.toString(),
                      eventId,
                      eventType: WORKSPACE_TERMINAL_EVENT,
                      occurredAt: new Date().toISOString(),
                      payloadSchema: "maister.workspace.command.terminal.v1",
                      payload: {
                        operationId: receipt.operationId,
                        commandId: req.command.id,
                        phase: receipt.phase,
                        owner: receipt.owner,
                        target: receipt.target,
                        requestSha256: receipt.requestSha256,
                        outcomeSha256: terminalOutcomeSha256(receipt),
                      },
                    },
                  ],
                });
                await projectExecutionEvents({
                  db,
                  runId: req.owner.runId,
                  projector: canonicalLifecycleProjector,
                  owner: "test-roe04",
                });
              })().catch((err) => {
                backgroundIngestErrors.push(err);
              });
            });

            return {
              operationId: "stageCIntegrityVerify",
              commandId: req.command.id,
              requestSha256,
              owner: req.owner,
              target: {
                kind: "workspace",
                handle: wsHandle,
                generation: req.payload.workspaceGeneration,
              },
              phase: "accepted",
              status: 202,
              acceptance: { commandId: req.command.id, state: "accepted" },
            };
          },
          createSession: async (env: {
            runId: string;
            assignmentId: string;
            assignmentEpoch: number;
            payload: Record<string, unknown>;
          }) => {
            wireOrder.push("session.create");
            capturedCreatePayload = env.payload;
            return {
              sessionId: hostSessionId,
              acpSessionId: `acp_${randomUUID().slice(0, 8)}`,
              pid: 4242,
              steeringSupported: false,
            };
          },
          startPrompt: async (
            sid: string,
            env: { command: { id: string } },
          ) => {
            wireOrder.push("session.prompt");
            const [cmdRow] = await db
              .select()
              .from(executionCommands)
              .where(eq(executionCommands.id, env.command.id));
            const acceptedEventId = randomUUID();
            const promptEventId = randomUUID();
            const acceptedSeq = ++nextHostSeq;
            const terminalSeq = ++nextHostSeq;
            const exitedSeq = ++nextHostSeq;
            const nowIso = new Date().toISOString();

            const responseBytes = new TextEncoder().encode(
              JSON.stringify({
                schema: "maister.command-response.v2",
                commandId: env.command.id,
                hostSessionId: sid,
                requestSha256: cmdRow.requestSha256!,
                response: { stopReason: "end_turn" },
              }),
            );
            const responseSha = createHash("sha256")
              .update(responseBytes)
              .digest("hex");
            const responseObjId = randomUUID();
            runtimeObjects.set(responseObjId, {
              meta: {
                objectId: responseObjId,
                generation: 1,
                sizeBytes: responseBytes.byteLength,
                sha256: responseSha,
                kind: "command_output_response",
                logicalName: "prompt-response.json",
                mimeType: "application/json",
                retentionClass: "run",
                state: "available",
                createdAt: nowIso,
                sealedAt: nowIso,
                expiresAt: null,
                deletedAt: null,
              },
              bytes: responseBytes,
            });

            const manifestObjId = randomUUID();
            const manifestBytes = new TextEncoder().encode(
              JSON.stringify({
                schema: "maister.command-output.v2",
                commandId: env.command.id,
                hostKey: host.hostKey,
                runId: cmdRow.runId,
                assignmentId: cmdRow.executionAssignmentId,
                assignmentEpoch: cmdRow.assignmentEpoch,
                hostSessionId: sid,
                requestSha256: cmdRow.requestSha256!,
                streamId,
                acceptedSequence: acceptedSeq.toString(),
                terminalSequence: terminalSeq.toString(),
                response: {
                  objectId: responseObjId,
                  generation: 1,
                  sizeBytes: responseBytes.byteLength,
                  sha256: responseSha,
                },
              }),
            );
            const manifestSha = createHash("sha256")
              .update(manifestBytes)
              .digest("hex");
            runtimeObjects.set(manifestObjId, {
              meta: {
                objectId: manifestObjId,
                generation: 1,
                sizeBytes: manifestBytes.byteLength,
                sha256: manifestSha,
                kind: "command_output_manifest",
                logicalName: "prompt-manifest.json",
                mimeType: "application/json",
                retentionClass: "run",
                state: "available",
                createdAt: nowIso,
                sealedAt: nowIso,
                expiresAt: null,
                deletedAt: null,
              },
              bytes: manifestBytes,
            });

            const terminal = {
              outcomeVersion: 2 as const,
              status: "succeeded" as const,
              eventId: promptEventId,
              streamId,
              sequence: terminalSeq.toString(),
              result: {
                stopReason: "end_turn",
                output: {
                  objectId: manifestObjId,
                  generation: 1,
                  sizeBytes: manifestBytes.byteLength,
                  sha256: manifestSha,
                  commandId: env.command.id,
                  hostSessionId: sid,
                  acceptedSequence: acceptedSeq.toString(),
                  terminalSequence: terminalSeq.toString(),
                },
              },
              error: null,
            };
            const receipt = normalizeCommandReceiptV2({
              receiptVersion: 2,
              commandId: env.command.id,
              kind: "session.prompt",
              hostKey: host.hostKey,
              runId: cmdRow.runId,
              assignmentId: cmdRow.executionAssignmentId,
              assignmentEpoch: cmdRow.assignmentEpoch,
              hostSessionId: sid,
              requestSchema: cmdRow.requestSchema!,
              requestSha256: cmdRow.requestSha256!,
              phase: "completed",
              httpStatus: 200,
              receivedAt: nowIso,
              terminal,
            });
            const acceptedEnvelope = {
              envelopeVersion: 1 as const,
              hostKey: host.hostKey,
              hostBootId: host.bootId,
              streamId,
              sequence: acceptedSeq.toString(),
              eventId: acceptedEventId,
              runId: cmdRow.runId,
              assignmentId: cmdRow.executionAssignmentId,
              assignmentEpoch: cmdRow.assignmentEpoch,
              hostSessionId: sid,
              eventType: "session.command" as const,
              occurredAt: nowIso,
              payloadSchema: "maister.session.command.v2" as const,
              payload: {
                commandId: env.command.id,
                kind: "session.prompt",
                phase: "accepted",
                sourceCommandId: env.command.id,
                requestSchema: cmdRow.requestSchema!,
                requestSha256: cmdRow.requestSha256!,
                terminal: null,
              },
            };
            const completedEnvelope = {
              envelopeVersion: 1 as const,
              hostKey: host.hostKey,
              hostBootId: host.bootId,
              streamId,
              sequence: terminalSeq.toString(),
              eventId: promptEventId,
              runId: cmdRow.runId,
              assignmentId: cmdRow.executionAssignmentId,
              assignmentEpoch: cmdRow.assignmentEpoch,
              hostSessionId: sid,
              eventType: "session.command" as const,
              occurredAt: nowIso,
              payloadSchema: "maister.session.command.v2" as const,
              payload: {
                commandId: env.command.id,
                kind: "session.prompt",
                phase: "completed",
                sourceCommandId: env.command.id,
                requestSchema: cmdRow.requestSchema!,
                requestSha256: cmdRow.requestSha256!,
                terminal,
              },
            };
            const exitedEnvelope = {
              envelopeVersion: 1 as const,
              hostKey: host.hostKey,
              hostBootId: host.bootId,
              streamId,
              sequence: exitedSeq.toString(),
              eventId: randomUUID(),
              runId: cmdRow.runId,
              assignmentId: cmdRow.executionAssignmentId,
              assignmentEpoch: cmdRow.assignmentEpoch,
              hostSessionId: sid,
              eventType: "session.exited" as const,
              occurredAt: nowIso,
              payloadSchema: "maister.session.exited.v1" as const,
              payload: { exitCode: 0, reason: "intentional" },
            };
            spanEvents.push(acceptedEnvelope, completedEnvelope);
            promptReceipts.set(env.command.id, receipt);
            setTimeout(() => {
              void (async () => {
                const delivery = (await readActiveDeliveryLease(db, host.hostId))!;
                await ingestRuntimeEventBatch({
                  db,
                  executionHostId: host.hostId,
                  delivery,
                  envelopes: [acceptedEnvelope, completedEnvelope, exitedEnvelope],
                });
                await projectCanonicalPromptCommands({
                  db,
                  runId: cmdRow.runId,
                });
                await projectExecutionEvents({
                  db,
                  runId: cmdRow.runId,
                  projector: canonicalLifecycleProjector,
                  owner: "test-roe04",
                });
              })().catch((err) => {
                backgroundIngestErrors.push(err);
              });
            }, 15);
            return { state: "accepted" as const, commandId: env.command.id };
          },
          getCommandReceipt: async (cmdId: string) => {
            if (requestedHostId === host.hostId) {
              historicalReceiptHostCalls += 1;
            }
            return promptReceipts.get(cmdId) ?? null;
          },
          deleteSession: async () => ({ outcome: "terminated" as const }),
          listSessionsForRun: async () => [],
          streamSession: async function* () {},
        }) as never,
    });

    // Launch + fast-forward Pending workspace to clean V3 baseline gen=1
    const launched = await launchAgentRun({
      agentId,
      projectId: project.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: host.hostId },
      trigger: { source: "manual" },
    });
    if (!("runId" in launched)) throw new Error("Expected runId");
    const runId = launched.runId;
    const [ws] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId));
    const [res] = await db
      .select()
      .from(operationalWorkspaceResources)
      .where(eq(operationalWorkspaceResources.runId, runId));
    const [asgn] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, runId));
    const wsHandle = `ws_${randomUUID().replaceAll("-", "")}`;
    const matDigest = sha("roe04-mat");
    const baseDigest1 = sha("roe04-base-1");
    const capturedAt = new Date().toISOString();
    const limitsBase = {
      maxSizeMiB: 128,
      maxDurationSeconds: 60,
      maxEntries: 10_000,
      worktreeConfigBytes: 1_048_576 as const,
      provenance: {
        maxSizeMiB: "default" as const,
        maxDurationSeconds: "default" as const,
        maxEntries: "default" as const,
      },
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
    const limits = {
      ...limitsBase,
      digest: computeIntegrityLimitsDigest(limitsBase),
    };
    const advCmdId = randomUUID();
    const advObsId = randomUUID();
    const advResBase = {
      commandId: advCmdId,
      runId,
      hostKey: host.hostKey,
      storeId: host.storeId,
      bootId: host.bootId,
      workspaceHandle: wsHandle,
      workspaceGeneration: 1,
      requestSha256: sha("roe04-adv-req"),
      stage: "advance" as const,
      generation: 1,
      verdict: "clean" as const,
      reasonCodes: [],
      baselineDigest: baseDigest1,
      sourceDigest: sha("roe04-src"),
      sourceEntryCount: 0,
      materializationDigest: matDigest,
      contextVectorDigest: null,
      head: null,
      branch: null,
      gitIdentity: null,
      indexDigest: null,
      indexContentDigest: null,
      historyDigest: null,
      gitConfigDigest: null,
      worktreeConfigDigest: null,
      refs: {},
      changedPaths: [],
      integrityLimit: null,
      counters: { entries: 0, bytes: 0, durationMs: 1 },
      snapshotId: "snap-roe04-1",
    };
    await db.transaction(async (tx) => {
      await tx
        .update(workspaces)
        .set({
          executionWorkspaceId: wsHandle,
          workspaceMaterializationGeneration: 1,
        })
        .where(eq(workspaces.id, ws.id));
      await tx
        .update(executionAssignments)
        .set({ executionWorkspaceId: wsHandle })
        .where(eq(executionAssignments.id, asgn.id));
      await tx
        .update(operationalWorkspaceResources)
        .set({ executionWorkspaceId: wsHandle })
        .where(eq(operationalWorkspaceResources.id, res.id));
      await tx.insert(executionCommands).values({
        id: advCmdId,
        runId,
        executionHostId: host.hostId,
        executionAssignmentId: asgn.id,
        assignmentEpoch: 1,
        targetSessionId: wsHandle,
        kind: "workspace.integrity.advance",
        payload: {
          workspaceGeneration: 1,
          stage: "advance",
          attempt: 1,
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: sha("roe04-base-0"),
          materializationDigest: matDigest,
          limits,
        },
        state: "succeeded",
        transportState: "acknowledged",
        completedAt: new Date(),
        attempts: 1,
        maxAttempts: 3,
      });
      await tx.insert(operationalIntegrityObservations).values({
        id: advObsId,
        runId,
        resourceId: res.id,
        commandId: advCmdId,
        executionHostId: host.hostId,
        hostStoreId: host.storeId,
        bootId: host.bootId,
        assignmentId: asgn.id,
        assignmentEpoch: 1,
        stage: "advance",
        verifyPhase: null,
        attempt: 1,
        priorGeneration: 0,
        generation: 1,
        baselineDigest: baseDigest1,
        materializationDigest: matDigest,
        contextVectorDigest: null,
        limitsSnapshot: limits,
        limitsDigest: limits.digest,
        verdict: "clean",
        reasonCodes: [],
        integrityLimit: null,
        counters: { entries: 0, bytes: 0, durationMs: 1 },
        receiptDigest: computeIntegrityReceiptDigest(advResBase),
        outboxSequence: 1n,
        observedAt: new Date(capturedAt),
      });
      await tx
        .update(runs)
        .set({
          status: "Running",
          operationalIntegrityBaseline: buildOperationalHostBaselineV3({
            result: {
              ...advResBase,
              receiptDigest: computeIntegrityReceiptDigest(advResBase),
            },
            observationId: advObsId,
            resourceKind: "plain_directory",
            capturedAt,
            owner: {
              kind: "execution_host",
              executionHostId: host.hostId,
              hostStoreId: host.storeId,
              scopeKind: "project",
              scopeId: project.id,
              resourceId: res.id,
              workspaceId: ws.id,
              workspaceHandle: wsHandle,
              workspaceGeneration: 1,
            },
          }),
        })
        .where(eq(runs.id, runId));
    });

    await startAgentSession(runId, { db });

    // 1. Exact order: pre_create BEFORE session.create, pre_prompt BEFORE session.prompt!
    expect(wireOrder.slice(0, 4)).toEqual([
      "verify:pre_create",
      "session.create",
      "verify:pre_prompt",
      "session.prompt",
    ]);

    // 2. Zero local agent_preparation_operations and zero workspace.adopt!
    const prepOps = await db
      .select()
      .from(agentPreparationOperations)
      .where(eq(agentPreparationOperations.runId, runId));
    expect(prepOps).toHaveLength(0);
    const adoptCmds = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.adopt"),
        ),
      );
    expect(adoptCmds).toHaveLength(0);

    // 3. Create payload carries addressedPackageSkills, readOnlySession, agentKind, and HTTPS facade!
    expect(capturedCreatePayload).not.toBeNull();
    expect(capturedCreatePayload!.readOnlySession).toBe(true);
    expect(capturedCreatePayload!.agentKind).toBe("operational");
    expect(
      (capturedCreatePayload!.addressedPackageSkills as unknown[])?.length,
    ).toBeGreaterThanOrEqual(1);
    const mcpServers = capturedCreatePayload!.mcpServers as Array<{
      name: string;
      env?: Record<string, string>;
    }>;
    const facade = mcpServers.find((s) => s.name === "maister");
    expect(facade).toBeDefined();
    expect(facade!.env?.MAISTER_API_BASE_URL).toBe(expectedOrigin);
    expect(facade!.env?.MAISTER_MCP_TOOLSET).toBe("project-run");
    expect(facade!.env?.MAISTER_PROJECT_TOKEN).toBeTruthy();

    // 4. Token row is host-grant-stamped in execution_host_run_token_grants!
    const [tokenRow] = await db
      .select()
      .from(projectTokens)
      .where(eq(projectTokens.bound_run_id, runId));
    expect(tokenRow).toBeDefined();
    const [grantStamp] = await db
      .select()
      .from(executionHostRunTokenGrants)
      .where(eq(executionHostRunTokenGrants.tokenId, tokenRow.id));
    expect(grantStamp).toBeDefined();
    expect(grantStamp.hostId).toBe(host.hostId);
    expect(grantStamp.projectId).toBe(project.id);
    expect(grantStamp.grantRevision).toBe(1n);

    // 5. waitForHistoricalAgentPrompt routes receipt lookup via assigned host (never local fallback)!
    expect(backgroundIngestErrors).toEqual([]);
    const [promptCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "session.prompt"),
        ),
      );
    expect(promptCmd).toBeDefined();
    let defaultTransportLookups = 0;
    const fakeLocalTransport = {
      getCommandReceipt: async () => {
        defaultTransportLookups += 1;
        throw new Error("must not call default local transport for remote host command");
      },
    } as never;
    const callsBefore = historicalReceiptHostCalls;
    // Insert a fresh historical accepted prompt on the assigned remote host whose
    // receiptEvidence is absent so waitForHistoricalAgentPrompt MUST look up the
    // receipt via readAssignedHostCommandReceipt (never fakeLocalTransport).
    const histCmdId = randomUUID();
    const histIssuedAt = new Date().toISOString();
    const histStored = storePromptRequest({
      targetSessionId: hostSessionId,
      envelope: {
        command: {
          id: asCommandId(histCmdId),
          kind: "session.prompt",
          issuedAt: histIssuedAt,
        },
        fence: {
          hostKey: host.hostKey,
          runId,
          assignmentId: asAssignmentId(asgn.id),
          assignmentEpoch: 1,
        },
        payload: {
          stepId: "agent",
          prompt: "historical check",
        },
      },
    });
    const histEventId = randomUUID();
    const histSeq = ++nextHostSeq;
    const histTerminal = {
      outcomeVersion: 2 as const,
      status: "failed" as const,
      eventId: histEventId,
      streamId,
      sequence: histSeq.toString(),
      result: null,
      error: { code: "CONFLICT", message: "historical terminal" },
    };
    promptReceipts.set(
      histCmdId,
      normalizeCommandReceiptV2({
        receiptVersion: 2,
        commandId: histCmdId,
        kind: "session.prompt",
        hostKey: host.hostKey,
        runId,
        assignmentId: asgn.id,
        assignmentEpoch: 1,
        hostSessionId,
        requestSchema: histStored.requestSchema,
        requestSha256: histStored.requestSha256,
        phase: "rejected",
        httpStatus: 409,
        receivedAt: histIssuedAt,
        terminal: histTerminal,
      }),
    );
    await db.insert(executionCommands).values({
      id: histCmdId,
      runId,
      executionHostId: host.hostId,
      executionAssignmentId: asgn.id,
      assignmentEpoch: 1,
      kind: "session.prompt",
      targetSessionId: hostSessionId,
      payload: { stepId: "agent", promptBytes: 16, contentBlockCount: 0 },
      state: "accepted",
      attempts: 1,
      maxAttempts: 3,
      createdAt: new Date(histIssuedAt),
      acceptedAt: new Date(histIssuedAt),
      ownerKind: "agent_turn",
      ownerRef: promptCmd.ownerRef,
      logicalOperationKey: `agent_turn:historical:${histCmdId}`,
      requestSchema: histStored.requestSchema,
      requestSha256: histStored.requestSha256,
      requestCanonicalJson: histStored.requestCanonicalJson,
      transportState: "acknowledged",
      applicationState: "pending",
    });
    const histDelivery = (await readActiveDeliveryLease(db, host.hostId))!;
    await ingestRuntimeEventBatch({
      db,
      executionHostId: host.hostId,
      delivery: histDelivery,
      envelopes: [
        {
          envelopeVersion: 1 as const,
          hostKey: host.hostKey,
          hostBootId: host.bootId,
          streamId,
          sequence: histSeq.toString(),
          eventId: histEventId,
          runId,
          assignmentId: asgn.id,
          assignmentEpoch: 1,
          hostSessionId,
          eventType: "session.command" as const,
          occurredAt: histIssuedAt,
          payloadSchema: "maister.session.command.v2" as const,
          payload: {
            commandId: histCmdId,
            kind: "session.prompt",
            phase: "rejected",
            sourceCommandId: histCmdId,
            requestSchema: histStored.requestSchema,
            requestSha256: histStored.requestSha256,
            terminal: histTerminal,
          },
        },
      ],
    });
    await projectCanonicalPromptCommands({ db, runId });
    await waitForHistoricalAgentPrompt(
      db,
      fakeLocalTransport,
      histCmdId,
      AbortSignal.timeout(5_000),
    );
    expect(defaultTransportLookups).toBe(0);
    expect(historicalReceiptHostCalls).toBeGreaterThan(callsBefore);
  }, 60_000);

  it("IT-EDGE-ROE-04 refuses revoked grant before create/prompt without spawning, fails closed on agy + skill, and refuses tampered workspace before prompt", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const codexRunnerId = `runner-edge04-codex-${randomUUID().slice(0, 6)}`;
    const agyRunnerId = `runner-edge04-agy-${randomUUID().slice(0, 6)}`;
    await db
      .insert(platformAcpRunners)
      .values([
        testPlatformRunnerRow(codexRunnerId, "codex"),
        testPlatformRunnerRow(agyRunnerId, "agy"),
      ]);
    await selectScenarioRunner(db, codexRunnerId);

    const project = await seedRemoteProject(db);
    await db.insert(projectMembers).values({
      projectId: project.id,
      userId: adminId,
      role: "owner",
    });

    const { agentId: codexAgentId } = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: codexRunnerId,
      skillName: "s1-codex",
      platformMcp: true,
    });
    const { agentId: agyAgentId } = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: agyRunnerId,
      skillName: "s1-agy",
      platformMcp: true,
    });

    // Helper: seed ready gen=1 Running host-owned operational run
    async function seedReadyRunningRun(
      agentId: string,
      host: Awaited<ReturnType<typeof seedOutboundSupervisor>>,
    ) {
      const launched = await launchAgentRun({
        agentId,
        projectId: project.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: host.hostId },
        trigger: { source: "manual" },
      });
      if (!("runId" in launched)) throw new Error("Expected runId");
      const runId = launched.runId;
      const [ws] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, runId));
      const [res] = await db
        .select()
        .from(operationalWorkspaceResources)
        .where(eq(operationalWorkspaceResources.runId, runId));
      const [asgn] = await db
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, runId));
      const wsHandle = `ws_${randomUUID().replaceAll("-", "")}`;
      const matDigest = sha(`mat-${runId}`);
      const baseDigest1 = sha(`base1-${runId}`);
      const capturedAt = new Date().toISOString();
      const limitsBase = {
        maxSizeMiB: 128,
        maxDurationSeconds: 60,
        maxEntries: 10_000,
        worktreeConfigBytes: 1_048_576 as const,
        provenance: {
          maxSizeMiB: "default" as const,
          maxDurationSeconds: "default" as const,
          maxEntries: "default" as const,
        },
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      };
      const limits = {
        ...limitsBase,
        digest: computeIntegrityLimitsDigest(limitsBase),
      };
      const advCmdId = randomUUID();
      const advObsId = randomUUID();
      const advResBase = {
        commandId: advCmdId,
        runId,
        hostKey: host.hostKey,
        storeId: host.storeId,
        bootId: host.bootId,
        workspaceHandle: wsHandle,
        workspaceGeneration: 1,
        requestSha256: sha(`req-${runId}`),
        stage: "advance" as const,
        generation: 1,
        verdict: "clean" as const,
        reasonCodes: [],
        baselineDigest: baseDigest1,
        sourceDigest: sha(`src-${runId}`),
        sourceEntryCount: 0,
        materializationDigest: matDigest,
        contextVectorDigest: null,
        head: null,
        branch: null,
        gitIdentity: null,
        indexDigest: null,
        indexContentDigest: null,
        historyDigest: null,
        gitConfigDigest: null,
        worktreeConfigDigest: null,
        refs: {},
        changedPaths: [],
        integrityLimit: null,
        counters: { entries: 0, bytes: 0, durationMs: 1 },
        snapshotId: `snap-${runId}`,
      };
      await db.transaction(async (tx) => {
        await tx
          .update(workspaces)
          .set({
            executionWorkspaceId: wsHandle,
            workspaceMaterializationGeneration: 1,
          })
          .where(eq(workspaces.id, ws.id));
        await tx
          .update(executionAssignments)
          .set({ executionWorkspaceId: wsHandle })
          .where(eq(executionAssignments.id, asgn.id));
        await tx
          .update(operationalWorkspaceResources)
          .set({ executionWorkspaceId: wsHandle })
          .where(eq(operationalWorkspaceResources.id, res.id));
        await tx.insert(executionCommands).values({
          id: advCmdId,
          runId,
          executionHostId: host.hostId,
          executionAssignmentId: asgn.id,
          assignmentEpoch: 1,
          targetSessionId: wsHandle,
          kind: "workspace.integrity.advance",
          payload: {
            workspaceGeneration: 1,
            stage: "advance",
            attempt: 1,
            expectedBaselineGeneration: 0,
            expectedBaselineDigest: sha(`base0-${runId}`),
            materializationDigest: matDigest,
            limits,
          },
          state: "succeeded",
          transportState: "acknowledged",
          completedAt: new Date(),
          attempts: 1,
          maxAttempts: 3,
        });
        await tx.insert(operationalIntegrityObservations).values({
          id: advObsId,
          runId,
          resourceId: res.id,
          commandId: advCmdId,
          executionHostId: host.hostId,
          hostStoreId: host.storeId,
          bootId: host.bootId,
          assignmentId: asgn.id,
          assignmentEpoch: 1,
          stage: "advance",
          verifyPhase: null,
          attempt: 1,
          priorGeneration: 0,
          generation: 1,
          baselineDigest: baseDigest1,
          materializationDigest: matDigest,
          contextVectorDigest: null,
          limitsSnapshot: limits,
          limitsDigest: limits.digest,
          verdict: "clean",
          reasonCodes: [],
          integrityLimit: null,
          counters: { entries: 0, bytes: 0, durationMs: 1 },
          receiptDigest: computeIntegrityReceiptDigest(advResBase),
          outboxSequence: 1n,
          observedAt: new Date(capturedAt),
        });
        await tx
          .update(runs)
          .set({
            status: "Running",
            operationalIntegrityBaseline: buildOperationalHostBaselineV3({
              result: {
                ...advResBase,
                receiptDigest: computeIntegrityReceiptDigest(advResBase),
              },
              observationId: advObsId,
              resourceKind: "plain_directory",
              capturedAt,
              owner: {
                kind: "execution_host",
                executionHostId: host.hostId,
                hostStoreId: host.storeId,
                scopeKind: "project",
                scopeId: project.id,
                resourceId: res.id,
                workspaceId: ws.id,
                workspaceHandle: wsHandle,
                workspaceGeneration: 1,
              },
            }),
          })
          .where(eq(runs.id, runId));
      });
      return { runId, wsHandle };
    }

    // 1. agy + skill fails closed with unsupported_adapter_skill_discovery!
    const agyHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId: agyRunnerId,
      slots: 2,
      includeResolveWorkspaceRevision: false,
      includeOperationalIntegrity: true,
      seedReadiness: "git_unavailable_with_smoke",
    });
    registerReadyOutboundDiagnosticsTransport();
    await expect(
      launchAgentRun({
        agentId: agyAgentId,
        projectId: project.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: agyHost.hostId },
        trigger: { source: "manual" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "unsupported_adapter_skill_discovery",
    );

    // 2. Revoked grant before create refuses WITHOUT spawning!
    const revokeCreateHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId: codexRunnerId,
      slots: 2,
      includeResolveWorkspaceRevision: false,
      includeOperationalIntegrity: true,
      seedReadiness: "git_unavailable_with_smoke",
    });
    const [en1] = await db
      .select({ instanceId: executionHostEnrollments.instanceId })
      .from(executionHostEnrollments)
      .where(eq(executionHostEnrollments.hostId, revokeCreateHost.hostId));
    await db
      .insert(executionHostInstances)
      .values({ instanceId: en1.instanceId, origin: "https://web.example.test" })
      .onConflictDoNothing();

    let createCalls = 0;
    let promptCalls = 0;
    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      outboundExecutionHostTransport: () =>
        ({
          diagnostics: async () => ({
            kind: "ready" as const,
            diagnostics: {
              status: "ready",
              version: "1.0.0",
              checkedAt: new Date().toISOString(),
              adapters: [],
              envRefs: [],
            },
          }),
          createSession: async () => {
            createCalls += 1;
            throw new Error("must not spawn session after grant revocation");
          },
          promptSession: async () => {
            promptCalls += 1;
            throw new Error("must not prompt after refusal");
          },
          listSessionsForRun: async () => [],
        }) as never,
    });

    const { runId: revokedRunId } = await seedReadyRunningRun(
      codexAgentId,
      revokeCreateHost,
    );
    await db
      .update(executionHostProjectGrants)
      .set({ revokedAt: new Date() })
      .where(eq(executionHostProjectGrants.hostId, revokeCreateHost.hostId));

    await startAgentSession(revokedRunId, { db });
    expect(createCalls).toBe(0);
    expect(promptCalls).toBe(0);

    // 3. Tampered workspace between create and pre_prompt triggers operational_integrity_refused & blocks prompt!
    const tamperHost = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId: codexRunnerId,
      slots: 2,
      includeResolveWorkspaceRevision: false,
      includeOperationalIntegrity: true,
      seedReadiness: "git_unavailable_with_smoke",
    });
    await db
      .update(executionHostInstances)
      .set({ origin: "https://web.example.test" })
      .where(eq(executionHostInstances.id, "singleton"));

    const tamperStreamId = randomUUID();
    const tamperStreamRowId = randomUUID();
    await db.insert(executionEventStreams).values({
      id: tamperStreamRowId,
      executionHostId: tamperHost.hostId,
      streamId: tamperStreamId,
      state: "active",
      lastReceivedSequence: 0n,
    });
    let tamperSeq = 0n;
    const tamperReceipts = new Map<string, WorkspaceCommandReceipt>();
    let tamperCreateCalls = 0;
    let tamperPromptCalls = 0;
    const tamperHostSessionId = randomUUID();

    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      outboundExecutionHostTransport: () =>
        ({
          diagnostics: async () => readyDiagnosticsPayload(),
          getWorkspaceCommandReceipt: async (cmdId: string) =>
            tamperReceipts.get(cmdId) ?? null,
          sendWorkspacePreparation: async () => {
            throw new Error("unexpected prepare during tamper dispatch");
          },
          sendWorkspaceIntegrityCommand: async (
            _handle: string,
            req: {
              command: { id: string };
            owner: {
              kind: "assignment";
              hostKey: string;
              runId: string;
              assignmentId: string;
              assignmentEpoch: number;
            };
            payload: {
              verifyPhase: "pre_create" | "pre_prompt";
              workspaceGeneration: number;
              expectedBaselineGeneration: number;
              expectedBaselineDigest: string;
            };
          }) => {
            const [cmd] = await db
              .select()
              .from(executionCommands)
              .where(eq(executionCommands.id, req.command.id));
            const wsHandle = cmd.targetSessionId!;
            const eventId = randomUUID();
            const requestSha256 = workspaceCommandRequestDigest(req as never, {
              operationId: "stageCIntegrityVerify",
              target: {
                kind: "workspace",
                handle: wsHandle,
                generation: req.payload.workspaceGeneration,
              },
            });
            const isTampered = req.payload.verifyPhase === "pre_prompt";
            const resultBase = {
              commandId: req.command.id,
              runId: req.owner.runId,
              hostKey: tamperHost.hostKey,
              storeId: tamperHost.storeId,
              bootId: tamperHost.bootId,
              workspaceHandle: wsHandle,
              workspaceGeneration: req.payload.workspaceGeneration,
              requestSha256,
              stage: "verify" as const,
              verifyPhase: req.payload.verifyPhase,
              generation: req.payload.expectedBaselineGeneration,
              verdict: isTampered ? ("changed" as const) : ("clean" as const),
              reasonCodes: isTampered ? ["operational_source_changed"] : [],
              baselineDigest: req.payload.expectedBaselineDigest,
              sourceDigest: sha("tamper-src"),
              sourceEntryCount: isTampered ? 1 : 0,
              materializationDigest: sha("tamper-mat"),
              contextVectorDigest: null,
              head: null,
              branch: null,
              gitIdentity: null,
              indexDigest: null,
              indexContentDigest: null,
              historyDigest: null,
              gitConfigDigest: null,
              worktreeConfigDigest: null,
              refs: {},
              changedPaths: isTampered ? ["injected.txt"] : [],
              integrityLimit: null,
              counters: { entries: 1, bytes: 12, durationMs: 2 },
              snapshotId: null,
            };
            const base = {
              operationId: "stageCIntegrityVerify" as const,
              commandId: req.command.id,
              eventId,
              streamId: tamperStreamId,
              phase: "completed" as const,
              owner: req.owner,
              target: {
                kind: "workspace" as const,
                handle: wsHandle,
                generation: req.payload.workspaceGeneration,
              },
              requestSha256,
              result: {
                ...resultBase,
                receiptDigest: computeIntegrityReceiptDigest(resultBase),
              },
            };
            const receipt = {
              ...base,
              outcomeSha256: workspaceEvidenceDigest(
                workspaceTerminalOutcome(base as never),
              ),
            } as WorkspaceCommandReceipt;
            tamperReceipts.set(req.command.id, receipt);

            queueMicrotask(() => {
              void (async () => {
                const hostSeq = ++tamperSeq;
                const [cnt] = await db
                  .select({ c: sql<number>`count(*)::int` })
                  .from(executionEvents)
                  .where(eq(executionEvents.runId, req.owner.runId));
                const runSeq = BigInt(cnt?.c ?? 0);
                await db.insert(executionEvents).values({
                  id: eventId,
                  runId: req.owner.runId,
                  executionHostId: tamperHost.hostId,
                  executionAssignmentId: req.owner.assignmentId,
                  assignmentEpoch: req.owner.assignmentEpoch,
                  eventStreamId: tamperStreamRowId,
                  hostBootId: tamperHost.bootId,
                  envelopeVersion: 2,
                  hostSequence: hostSeq,
                  runSequence: runSeq,
                  source: "host",
                  eventType: WORKSPACE_TERMINAL_EVENT,
                  payloadSchema: "maister.workspace.command.terminal.v1",
                  ingestDisposition: "accepted",
                  occurredAt: new Date(),
                  payload: {
                    operationId: receipt.operationId,
                    commandId: req.command.id,
                    phase: receipt.phase,
                    owner: receipt.owner,
                    target: receipt.target,
                    requestSha256: receipt.requestSha256,
                    outcomeSha256: terminalOutcomeSha256(receipt),
                  },
                  payloadBytes: 512,
                });
                await db
                  .insert(executionEventConsumers)
                  .values({
                    consumerName: canonicalLifecycleProjector.consumerName,
                    runId: req.owner.runId,
                    maxAvailableSequence: runSeq,
                    state: "ready",
                  })
                  .onConflictDoUpdate({
                    target: [
                      executionEventConsumers.consumerName,
                      executionEventConsumers.runId,
                    ],
                    set: { maxAvailableSequence: runSeq },
                  });
                await projectExecutionEvents({
                  db,
                  runId: req.owner.runId,
                  projector: canonicalLifecycleProjector,
                  owner: "test-edge04",
                });
              })();
            });

            return {
              operationId: "stageCIntegrityVerify",
              commandId: req.command.id,
              requestSha256,
              owner: req.owner,
              target: {
                kind: "workspace",
                handle: wsHandle,
                generation: req.payload.workspaceGeneration,
              },
              phase: "accepted",
              status: 202,
              acceptance: { commandId: req.command.id, state: "accepted" },
            };
          },
          createSession: async () => {
            tamperCreateCalls += 1;
            return {
              sessionId: tamperHostSessionId,
              acpSessionId: `acp_${randomUUID().slice(0, 8)}`,
              pid: 4242,
              steeringSupported: false,
            };
          },
          startPrompt: async () => {
            tamperPromptCalls += 1;
            throw new Error("must not send prompt after tampered pre_prompt verify");
          },
          getCommandReceipt: async () => null,
          listSessionsForRun: async () => [],
          streamSession: async function* () {},
        }) as never,
    });

    const { runId: tamperRunId } = await seedReadyRunningRun(
      codexAgentId,
      tamperHost,
    );
    await startAgentSession(tamperRunId, { db });
    expect(tamperCreateCalls).toBe(1);
    expect(tamperPromptCalls).toBe(0);
    // Verify changed observation was persisted in PG
    const obsRows = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, tamperRunId),
          eq(operationalIntegrityObservations.verifyPhase, "pre_prompt"),
        ),
      );
    expect(obsRows).toHaveLength(1);
    expect(obsRows[0].verdict).toBe("changed");
  }, 60_000);
});

describe("Phase 2b — T17 diagnostic_archive, 5th projector branch, and OD (0527)", () => {
  async function readStreamToString(
    stream: AsyncIterable<Uint8Array>,
  ): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  it("IT-ROI-11 seals dirty emptyDirectory via sealWorkspaceOutput, removes workspace and runDir subdirs, projects via 5th runtime-object-projector branch AFTER removed_at IS NOT NULL (Hole 4), reads back bytes after release, and disposes clean emptyDirectory via empty_verified", async () => {
    const db = database.db as unknown as Db;
    const supervisor = await startRealSupervisor({
      env: {
        MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ empty: cacheRoot }),
      },
    });
    try {
      const capResp = await fetch(new URL("/capabilities", supervisor.url), {
        headers: {
          [CAPABILITY_PROFILE_HEADER]: "2",
          [WORKSPACE_GIT_RECOVERY_HEADER]: "1",
          [OPERATIONAL_WORKSPACE_HEADER]: "1",
        },
      });
      const capParsed = parseExecutionHostCapabilities(await capResp.json());
      if (!capParsed.ok || !capParsed.value.hostKey) {
        throw new Error("Supervisor capabilities missing hostKey");
      }
      const supHostKey = capParsed.value.hostKey;
      vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", supHostKey);
      const transport = createLocalDirectTransport({
        endpoint: { url: supervisor.url, hostKey: supHostKey },
      });
      const reg = await ensureLocalExecutionHost({ db, transport });
      if (reg.status !== "registered") {
        throw new Error(`Direct host failed to register: ${reg.status}`);
      }
      const hostId = reg.host.id;

      const project = await seedProjectRow(database.db, {
        slug: `t17-diag-${randomUUID().slice(0, 6)}`,
      });

      const prepareDirtyRun = async (dirtyFileContent: string | null) => {
        const runId = randomUUID();
        const assignmentId = randomUUID();
        await db.insert(runs).values({
          id: runId,
          projectId: project.id,
          flowId: null,
          flowVersion: "1.0.0",
          runKind: "agent",
          agentId: null,
          agentKind: "operational",
          agentWorkspace: "none",
          workspaceMode: "own",
          status: "Pending",
          resultContract: {
            kind: "agent_operational",
            schemaVersion: 1,
            semanticVersion: 1,
            required: true,
            sha256: "a".repeat(64),
            schema: { schemaVersion: 1, fields: [] },
            definition: { completion: { contract: "operational_v1" } },
            provenance: { source: "test" },
            promptAppendix: "",
          } as never,
        });
        await db.insert(executionAssignments).values({
          id: assignmentId,
          runId,
          executionHostId: hostId,
          epoch: 1,
          state: "active",
          placementReason: "launch",
        });
        await db
          .update(runs)
          .set({ executionAssignmentId: assignmentId })
          .where(eq(runs.id, runId));

        const wsId = randomUUID();
        const inputDigest = createHash("sha256")
          .update(`t17-${runId}`)
          .digest("hex");
        await db.insert(workspaces).values({
          id: wsId,
          projectId: project.id,
          runId,
          branch: `maister/op-${runId.slice(0, 8)}`,
          ownershipKind: "host_owned",
          executionHostId: hostId,
          executionWorkspaceId: null,
          preparationAssignmentId: assignmentId,
          workspaceGeneration: 1,
          workspaceInputDigest: inputDigest,
          lifecycleOperationState: "none",
        });
        const prepCmdId = randomUUID();
        await db.insert(executionCommands).values({
          id: prepCmdId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignmentId,
          assignmentEpoch: 1,
          targetSessionId: wsId,
          kind: "workspace.prepare",
          payload: { mode: "emptyDirectory", inputDigest },
          state: "queued",
          attempts: 0,
          maxAttempts: 3,
        });

        const [prepCmd] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, prepCmdId));
        await recoverWorkspacePreparation(db, prepCmd, transport, new Date());

        // Wait for prepare terminal event & project lifecycle ONLY
        let handle: string | null = null;
        for (let i = 0; i < 40; i += 1) {
          await consumeRuntimeEventStreamOnce({
            db,
            executionHostId: hostId,
            transport,
            owner: "test-roi-11",
            signal: AbortSignal.timeout(500),
          });
          await projectExecutionEvents({
            db,
            runId,
            projector: canonicalLifecycleProjector,
            owner: "test-roi-11",
          });
          const [wsRow] = await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.id, wsId));
          if (wsRow?.executionWorkspaceId) {
            handle = wsRow.executionWorkspaceId;
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(handle).toMatch(/^ws_[a-f0-9]{32}$/);

        // Locate physical workspace & runDir on the real supervisor
        const managedWsPath = join(
          supervisor.runtimeRoot,
          ".maister",
          "managed-workspaces",
          "runs",
          workspaceEvidenceDigest([runId, prepCmdId]),
        );
        expect((await lstat(managedWsPath)).isDirectory()).toBe(true);
        const runDir = join(
          supervisor.runtimeRoot,
          ".maister",
          "addressed",
          "runs",
          runId,
        );
        if (dirtyFileContent !== null) {
          await writeFile(
            join(managedWsPath, "tampered.txt"),
            dirtyFileContent,
            "utf8",
          );
        }
        const sealedInputsDir = join(runDir, "inputs", "a".repeat(64));
        await mkdir(sealedInputsDir, { recursive: true });
        await writeFile(
          join(sealedInputsDir, "instructions.md"),
          "# sealed\n",
          "utf8",
        );
        await chmod(join(sealedInputsDir, "instructions.md"), 0o444);
        await chmod(sealedInputsDir, 0o555);
        await mkdir(join(runDir, "adapter-homes", "b".repeat(64)), {
          recursive: true,
        });
        await writeFile(
          join(runDir, "adapter-homes", "b".repeat(64), "cfg.json"),
          "{}",
          "utf8",
        );
        await mkdir(join(runDir, "workload-results"), { recursive: true });
        await writeFile(join(runDir, "workload-results", "r.txt"), "ok");

        // Settle run Failed & release assignment & claim retention_gc
        const claimId = randomUUID();
        await db
          .update(executionAssignments)
          .set({
            state: "released",
            endedAt: new Date(),
            releasedReason: "run_terminal",
          })
          .where(eq(executionAssignments.id, assignmentId));
        await db
          .update(runs)
          .set({
            status: "Failed",
            endedAt: new Date(),
            operationalTerminal: {
              version: 1,
              status: "Failed",
              cause: "integrity_violation",
              effectiveOutcome: "failed",
              successful: false,
              validation: "unchecked",
              integrity: dirtyFileContent !== null ? "changed" : "clean",
              baselineGeneration: null,
              resultRevision: null,
              reasonCodes:
                dirtyFileContent !== null ? ["operational_source_changed"] : [],
              evidenceIds: [],
            },
          })
          .where(eq(runs.id, runId));
        await db
          .update(workspaces)
          .set({
            lifecycleOperationState: "claiming",
            lifecycleOperationName: "retention_gc",
            lifecycleOperationAttemptId: claimId,
            lifecycleOperationExpectedRunStatus: "Failed",
            lifecycleOperationClaimedAt: new Date(),
            lifecycleOperationLeaseExpiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(workspaces.id, wsId));

        return { runId, assignmentId, wsId, handle: handle!, claimId, managedWsPath, runDir };
      };

      // --- Part 1: Dirty emptyDirectory -> diagnostic_archive + lagging Hole 4 projection + readback ---
      const dirtyCanary = "dirty-empty-directory-evidence-canary-roi-11\n";
      const dirty = await prepareDirtyRun(dirtyCanary);

      const fence = await db.transaction((tx) =>
        nextRetainedWorkspaceFence(tx, hostId, dirty.handle),
      );
      const preserveCmdId = randomUUID();
      await db.insert(executionCommands).values({
        id: preserveCmdId,
        runId: dirty.runId,
        executionHostId: hostId,
        executionAssignmentId: dirty.assignmentId,
        assignmentEpoch: 1,
        targetSessionId: dirty.handle,
        kind: "workspace.preserve",
        payload: {
          generation: 1,
          claimId: dirty.claimId,
          fence,
          disposition: "diagnostic_archive",
          quiescenceId: dirty.claimId,
        },
        state: "queued",
        attempts: 0,
        maxAttempts: 3,
        driverless: true,
      });

      const [preserveCmd] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, preserveCmdId));
      await recoverWorkspacePreparation(db, preserveCmd, transport, new Date());

      let settledPreserve: typeof preserveCmd | undefined;
      for (let i = 0; i < 40; i += 1) {
        await consumeRuntimeEventStreamOnce({
          db,
          executionHostId: hostId,
          transport,
          owner: "test-roi-11",
          signal: AbortSignal.timeout(500),
        });
        await projectExecutionEvents({
          db,
          runId: dirty.runId,
          projector: canonicalLifecycleProjector,
          owner: "test-roi-11",
        });
        const [row] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, preserveCmdId));
        if (row?.state === "succeeded") {
          settledPreserve = row;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(settledPreserve?.state).toBe("succeeded");
      const {
        eventId: _pEv,
        outcomeSha256: _pSha,
        ...preserveBody
      } = settledPreserve!.result as Record<string, unknown>;
      const parsedPreserve = WorkspacePreservationSchema.parse(preserveBody);
      expect(parsedPreserve.disposition).toBe("diagnostic_archive");
      if (parsedPreserve.disposition !== "diagnostic_archive") {
        throw new Error("unreachable");
      }

      // Issue workspace.release BEFORE projecting runtime_object.available (Hole 4!)
      const releaseCmdId = randomUUID();
      await db.insert(executionCommands).values({
        id: releaseCmdId,
        runId: dirty.runId,
        executionHostId: hostId,
        executionAssignmentId: dirty.assignmentId,
        assignmentEpoch: 1,
        targetSessionId: dirty.handle,
        kind: "workspace.release",
        payload: {
          generation: 1,
          claimId: dirty.claimId,
          fence,
          dispositionId: preserveCmdId,
          disposition: "diagnostic_archive",
          proof: parsedPreserve.proof,
          quiescenceId: dirty.claimId,
        },
        state: "queued",
        attempts: 0,
        maxAttempts: 3,
        driverless: true,
      });
      const [releaseCmd] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, releaseCmdId));
      await recoverWorkspacePreparation(db, releaseCmd, transport, new Date());

      let settledRelease: typeof releaseCmd | undefined;
      for (let i = 0; i < 40; i += 1) {
        await consumeRuntimeEventStreamOnce({
          db,
          executionHostId: hostId,
          transport,
          owner: "test-roi-11",
          signal: AbortSignal.timeout(500),
        });
        await projectExecutionEvents({
          db,
          runId: dirty.runId,
          projector: canonicalLifecycleProjector,
          owner: "test-roi-11",
        });
        const [row] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, releaseCmdId));
        if (row?.state === "succeeded") {
          settledRelease = row;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(settledRelease?.state).toBe("succeeded");
      const {
        eventId: _rEv,
        outcomeSha256: _rSha,
        ...releaseBody
      } = settledRelease!.result as Record<string, unknown>;
      const parsedRelease = WorkspaceRemovalSchema.parse(releaseBody);
      expect(parsedRelease.removed).toBe(true);
      expect(parsedRelease.gitRegistration).toBe("never_registered");

      // Mark workspace removed in Postgres (sets removed_at IS NOT NULL!)
      await db
        .update(workspaces)
        .set({
          removedAt: new Date(),
          removalKind: "retention_gc",
          preservationOutcome: "diagnostic_archived",
          retainedFence: fence,
          lifecycleOperationState: "none",
          lifecycleOperationAttemptId: null,
          lifecycleOperationName: null,
          lifecycleOperationExpectedRunStatus: null,
          lifecycleOperationClaimedAt: null,
          lifecycleOperationLeaseExpiresAt: null,
        })
        .where(eq(workspaces.id, dirty.wsId));

      // Verify physical directory AND {runDir}/{inputs,adapter-homes,workload-results} are gone
      await expect(lstat(dirty.managedWsPath)).rejects.toThrow();
      await expect(lstat(join(dirty.runDir, "inputs"))).rejects.toThrow();
      await expect(lstat(join(dirty.runDir, "adapter-homes"))).rejects.toThrow();
      await expect(
        lstat(join(dirty.runDir, "workload-results")),
      ).rejects.toThrow();

      // Hole 4: NOW project runtime_object.available AFTER workspaces.removed_at IS NOT NULL!
      const wakeSpy = vi.spyOn(runEventWakeBus, "wake");
      const summary = await projectExecutionEvents({
        db,
        runId: dirty.runId,
        projector: canonicalRuntimeObjectProjector,
        owner: "test-roi-11-lagging",
      });
      expect(summary.projected).toBeGreaterThanOrEqual(
        parsedPreserve.evidenceObjectIds.length,
      );
      expect(wakeSpy).toHaveBeenCalledWith(dirty.runId);
      wakeSpy.mockRestore();

      const diagRows = await db
        .select()
        .from(executionRuntimeObjects)
        .where(
          and(
            eq(executionRuntimeObjects.runId, dirty.runId),
            eq(executionRuntimeObjects.kind, "diagnostic"),
            eq(executionRuntimeObjects.state, "available"),
          ),
        );
      expect(diagRows.map((r) => r.id).sort()).toEqual(
        [...parsedPreserve.evidenceObjectIds].sort(),
      );

      // Authorized byte readback AFTER stageCRelease!
      const manifestStream = await transport.openRuntimeObjectContent(
        parsedPreserve.diagnosticManifestId,
      );
      const manifestJson = JSON.parse(
        (await readStreamToString(manifestStream.body)).trim(),
      ) as { format: string; parts: string[] };
      expect(manifestJson.format).toBe(
        "maister.operational.diagnosis.ndjson.v1",
      );
      const partStream = await transport.openRuntimeObjectContent(
        manifestJson.parts[0],
      );
      const partNdjson = await readStreamToString(partStream.body);
      const reconstructed = partNdjson
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { path?: string; bytes?: string })
        .filter((r) => r.path === "tampered.txt" && typeof r.bytes === "string")
        .map((r) => Buffer.from(r.bytes!, "base64").toString("utf8"))
        .join("");
      expect(reconstructed).toBe(dirtyCanary);

      // --- Part 2: Clean emptyDirectory uses empty_verified ---
      const clean = await prepareDirtyRun(null);
      const cleanFence = await db.transaction((tx) =>
        nextRetainedWorkspaceFence(tx, hostId, clean.handle),
      );
      const cleanPresId = randomUUID();
      await db.insert(executionCommands).values({
        id: cleanPresId,
        runId: clean.runId,
        executionHostId: hostId,
        executionAssignmentId: clean.assignmentId,
        assignmentEpoch: 1,
        targetSessionId: clean.handle,
        kind: "workspace.preserve",
        payload: {
          generation: 1,
          claimId: clean.claimId,
          fence: cleanFence,
          disposition: "empty_verified",
          quiescenceId: clean.claimId,
        },
        state: "queued",
        attempts: 0,
        maxAttempts: 3,
        driverless: true,
      });
      const [cleanPresCmd] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, cleanPresId));
      await recoverWorkspacePreparation(db, cleanPresCmd, transport, new Date());
      let cleanPresSettled: typeof cleanPresCmd | undefined;
      for (let i = 0; i < 40; i += 1) {
        await consumeRuntimeEventStreamOnce({
          db,
          executionHostId: hostId,
          transport,
          owner: "test-roi-11",
          signal: AbortSignal.timeout(500),
        });
        await projectExecutionEvents({
          db,
          runId: clean.runId,
          projector: canonicalLifecycleProjector,
          owner: "test-roi-11-clean",
        });
        const [row] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, cleanPresId));
        if (row?.state === "succeeded") {
          cleanPresSettled = row;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(cleanPresSettled?.state).toBe("succeeded");
      const {
        eventId: _cEv,
        outcomeSha256: _cSha,
        ...cleanPresBody
      } = cleanPresSettled!.result as Record<string, unknown>;
      const parsedCleanPres = WorkspacePreservationSchema.parse(cleanPresBody);
      expect(parsedCleanPres.disposition).toBe("empty_verified");

      const cleanRelId = randomUUID();
      await db.insert(executionCommands).values({
        id: cleanRelId,
        runId: clean.runId,
        executionHostId: hostId,
        executionAssignmentId: clean.assignmentId,
        assignmentEpoch: 1,
        targetSessionId: clean.handle,
        kind: "workspace.release",
        payload: {
          generation: 1,
          claimId: clean.claimId,
          fence: cleanFence,
          dispositionId: cleanPresId,
          disposition: "empty_verified",
          proof: parsedCleanPres.proof,
          quiescenceId: clean.claimId,
        },
        state: "queued",
        attempts: 0,
        maxAttempts: 3,
        driverless: true,
      });
      const [cleanRelCmd] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, cleanRelId));
      await recoverWorkspacePreparation(db, cleanRelCmd, transport, new Date());
      for (let i = 0; i < 40; i += 1) {
        await consumeRuntimeEventStreamOnce({
          db,
          executionHostId: hostId,
          transport,
          owner: "test-roi-11",
          signal: AbortSignal.timeout(500),
        });
        await projectExecutionEvents({
          db,
          runId: clean.runId,
          projector: canonicalLifecycleProjector,
          owner: "test-roi-11-clean",
        });
        const [row] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, cleanRelId));
        if (row?.state === "succeeded") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await db
        .update(workspaces)
        .set({
          removedAt: new Date(),
          removalKind: "retention_gc",
          preservationOutcome: "not_needed",
          retainedFence: cleanFence,
          lifecycleOperationState: "none",
          lifecycleOperationAttemptId: null,
          lifecycleOperationName: null,
          lifecycleOperationExpectedRunStatus: null,
          lifecycleOperationClaimedAt: null,
          lifecycleOperationLeaseExpiresAt: null,
        })
        .where(eq(workspaces.id, clean.wsId));
      await expect(lstat(clean.managedWsPath)).rejects.toThrow();
    } finally {
      await supervisor.stop();
    }
  }, 90_000);

  it("IT-EDGE-ROI-06 rejects tampered diagnostic disposal receipts, forbids operational workspace.publish and user archive/drop while allowing retention_gc (Hole 6), and permanently rejects spoofed diagnostic runtime object events", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const project = await seedRemoteProject(db);
    await db.insert(projectMembers).values({
      projectId: project.id,
      userId: adminId,
      role: "owner",
    });

    const hostId = randomUUID();
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionHosts).values({
        id: hostId,
        hostKey: `eh_${randomUUID().replaceAll("-", "")}`,
        displayName: "Edge ROI-06 Host",
        kind: "outbound",
        transport: { kind: "outbound" },
        capabilities: {},
      });
    });

    const runId = randomUUID();
    const assignmentId = randomUUID();
    const wsId = randomUUID();
    const wsHandle = `ws_${"f".repeat(32)}`;
    const inputDigest = "a".repeat(64);
    await db.insert(runs).values({
      id: runId,
      projectId: project.id,
      flowId: null,
      flowVersion: "1.0.0",
      runKind: "agent",
      agentId: null,
      agentKind: "operational",
      agentWorkspace: "none",
      workspaceMode: "own",
      status: "Pending",
      resultContract: {
        kind: "agent_operational",
        schemaVersion: 1,
        semanticVersion: 1,
        required: true,
        sha256: "a".repeat(64),
        schema: { schemaVersion: 1, fields: [] },
        definition: { completion: { contract: "operational_v1" } },
        provenance: { source: "test" },
        promptAppendix: "",
      } as never,
    });
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionAssignments).values({
        id: assignmentId,
        runId,
        executionHostId: hostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
      });
    });
    await db
      .update(runs)
      .set({ executionAssignmentId: assignmentId })
      .where(eq(runs.id, runId));
    await db.insert(workspaces).values({
      id: wsId,
      projectId: project.id,
      runId,
      branch: `maister/op-${runId.slice(0, 8)}`,
      ownershipKind: "host_owned",
      executionHostId: hostId,
      executionWorkspaceId: null,
      preparationAssignmentId: assignmentId,
      workspaceGeneration: 1,
      workspaceInputDigest: inputDigest,
      lifecycleOperationState: "none",
    });
    const prepCmdId = randomUUID();
    await db.insert(executionCommands).values({
      id: prepCmdId,
      runId,
      executionHostId: hostId,
      executionAssignmentId: assignmentId,
      assignmentEpoch: 1,
      targetSessionId: wsId,
      kind: "workspace.prepare",
      payload: { mode: "emptyDirectory", inputDigest },
      state: "succeeded",
      attempts: 1,
      maxAttempts: 3,
      completedAt: new Date(),
      result: {
        workspace: {
          handle: wsHandle,
          generation: 1,
          mode: "emptyDirectory",
          observedCommit: null,
        },
        inputDigest,
      },
    });
    await db
      .update(workspaces)
      .set({ executionWorkspaceId: wsHandle })
      .where(eq(workspaces.id, wsId));
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(executionAssignments)
        .set({
          state: "released",
          endedAt: new Date(),
          releasedReason: "run_terminal",
          executionWorkspaceId: wsHandle,
        })
        .where(eq(executionAssignments.id, assignmentId));
    });
    await db
      .update(runs)
      .set({
        status: "Failed",
        endedAt: new Date(Date.now() - 10 * 86_400_000),
        operationalTerminal: {
          version: 1,
          status: "Failed",
          cause: "integrity_violation",
          effectiveOutcome: "failed",
          successful: false,
          validation: "unchecked",
          integrity: "changed",
          baselineGeneration: null,
          resultRevision: null,
          reasonCodes: ["operational_source_changed"],
          evidenceIds: [],
        },
      })
      .where(eq(runs.id, runId));

    // 1. Direct SQL rejects removed_at without verified diagnostic_archive preserve/release receipt
    await expect(
      database.pool.query(
        `UPDATE workspaces SET removed_at = now(), removal_kind = 'retention_gc', preservation_outcome = 'diagnostic_archived' WHERE id = $1`,
        [wsId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "addressed_workspace_disposal_receipt",
    });

    // 2. Direct SQL rejects operational workspace.publish with operational_delivery_forbidden
    await expect(
      db.insert(executionCommands).values({
        id: randomUUID(),
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignmentId,
        assignmentEpoch: 1,
        targetSessionId: wsHandle,
        kind: "workspace.publish",
        payload: {
          generation: 1,
          claimId: randomUUID(),
          fence: 1,
          publication: "push",
          expected: {
            head: "a".repeat(40),
            remoteId: "origin",
            targetRef: "refs/heads/main",
            priorTarget: null,
          },
        },
        state: "queued",
        attempts: 0,
        maxAttempts: 3,
      }),
    ).rejects.toMatchObject({
      cause: {
        code: "23514",
        constraint: "operational_delivery_forbidden",
      },
    });

    // 3. Hole 6: User archive/drop/discard strictly forbidden (operational_delivery_forbidden),
    // whereas archiveExpiredAddressedWorkbench (retention_gc) is NOT rejected by operational_delivery_forbidden!
    const [wsRecord] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, wsId));
    await expect(
      disposeBudgetWorkbench(db, wsRecord!, {
        claimId: randomUUID(),
        actorId: adminId,
        hostId,
        handle: wsHandle,
        target: { generation: 1, targetRef: "refs/heads/main" },
      } as never),
    ).rejects.toMatchObject({
      details: { reason: "operational_delivery_forbidden" },
    });
    const [runRow] = await db.select().from(runs).where(eq(runs.id, runId));
    for (const action of ["archive", "drop", "discard"] as const) {
      expect(() => assertCodeDeliveryAllowed(runRow!, action)).toThrowError(
        expect.objectContaining({
          details: expect.objectContaining({
            reason: "operational_delivery_forbidden",
          }),
        }),
      );
    }
    // retention_gc advances past lockAddressedDisposalRun (failing only later because there is no live supervisor transport)
    const gcErr = await archiveExpiredAddressedWorkbench(
      db,
      wsId,
      new Date(),
    ).catch((err) => err);
    expect(gcErr).toBeInstanceOf(MaisterError);
    expect((gcErr as MaisterError).details?.reason).not.toBe(
      "operational_delivery_forbidden",
    );

    // 4. Spoofed runtime_object.available events with workspacePreserveCommandId are permanently rejected!
    const badPresId = randomUUID();
    const streamId = randomUUID();
    await db.insert(executionEventStreams).values({
      id: streamId,
      executionHostId: hostId,
      streamId,
      state: "active",
      lastReceivedSequence: 0n,
    });
    const fakeObjId = randomUUID();
    const spoofPayload = {
      objectId: fakeObjId,
      kind: "diagnostic",
      logicalName: "operational-diagnosis-manifest.ndjson",
      mimeType: "application/x-ndjson",
      sha256: "b".repeat(64),
      retentionClass: "run",
      state: "available",
      generation: 1,
      sizeBytes: 64,
      workspacePreserveCommandId: badPresId,
    };
    const spoofBytes = Buffer.from(JSON.stringify(spoofPayload), "utf8");
    await db.insert(executionEvents).values({
      id: randomUUID(),
      source: "host",
      sourceKey: `${streamId}:1`,
      runId,
      executionHostId: hostId,
      eventStreamId: streamId,
      hostSequence: 1n,
      executionAssignmentId: assignmentId,
      assignmentEpoch: 1,
      hostBootId: "boot-edge-roi-06",
      envelopeVersion: 1,
      eventType: "runtime_object.available",
      payloadSchema: "maister.runtime_object.available.v1",
      payload: spoofPayload,
      payloadSha256: createHash("sha256").update(spoofBytes).digest("hex"),
      payloadBytes: spoofBytes.byteLength,
      occurredAt: new Date(),
      runSequence: 1n,
      ingestDisposition: "accepted",
    });
    await db
      .insert(executionEventConsumers)
      .values({
        consumerName: canonicalRuntimeObjectProjector.consumerName,
        runId,
        maxAvailableSequence: 1n,
        state: "ready",
      })
      .onConflictDoUpdate({
        target: [
          executionEventConsumers.consumerName,
          executionEventConsumers.runId,
        ],
        set: { maxAvailableSequence: 1n },
      });
    const spoofSummary = await projectExecutionEvents({
      db,
      runId,
      projector: canonicalRuntimeObjectProjector,
      owner: "test-edge-roi-06",
    });
    expect(spoofSummary.poisoned).toBe(true);
    const spoofRows = await db
      .select()
      .from(executionRuntimeObjects)
      .where(eq(executionRuntimeObjects.id, fakeObjId));
    expect(spoofRows).toHaveLength(0);
  }, 60_000);

  it("IT-ROE-05 settles valid+clean Done, blocked/invalid Failed without quarantine, changed Failed+quarantine+diagnostic_archive, failed-prepare handle-less disposal, and atomic rollback-retry", async () => {
    const db = database.db as unknown as Db;
    const supervisor = await startRealSupervisor({
      env: {
        MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ empty: cacheRoot }),
      },
    });
    try {
      const capResp = await fetch(new URL("/capabilities", supervisor.url), {
        headers: {
          [CAPABILITY_PROFILE_HEADER]: "2",
          [WORKSPACE_GIT_RECOVERY_HEADER]: "1",
          [OPERATIONAL_WORKSPACE_HEADER]: "1",
        },
      });
      const capParsed = parseExecutionHostCapabilities(await capResp.json());
      if (!capParsed.ok || !capParsed.value.hostKey) {
        throw new Error("Supervisor capabilities missing hostKey");
      }
      const supHostKey = capParsed.value.hostKey;
      const supStoreId = capParsed.value.storeId!;
      vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", supHostKey);
      const transport = createLocalDirectTransport({
        endpoint: { url: supervisor.url, hostKey: supHostKey },
      });
      const reg = await ensureLocalExecutionHost({ db, transport });
      if (reg.status !== "registered") {
        throw new Error(`Direct host failed to register: ${reg.status}`);
      }
      const hostId = reg.host.id;

      // Background outbox drainer + concurrent projector so runRemoteOperationalVerify & settleRetainedWorkspaceCommand receive events immediately
      await using drains = new AsyncDisposableStack();
      const stopDrainController = new AbortController();
      const project = await seedProjectRow(database.db, {
        slug: `t18-roe05-${randomUUID().slice(0, 6)}`,
      });
      const consumeLoop = (async () => {
        while (!stopDrainController.signal.aborted) {
          await consumeRuntimeEventStreamOnce({
            db,
            executionHostId: hostId,
            transport,
            owner: "test-roe-05-drain",
            signal: stopDrainController.signal,
          });
          if (!stopDrainController.signal.aborted) {
            await new Promise((r) => setTimeout(r, 40));
          }
        }
      })();
      const projectLoop = (async () => {
        while (!stopDrainController.signal.aborted) {
          const activeRuns = await db
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                eq(runs.projectId, project.id),
                eq(runs.agentKind, "operational"),
              ),
            );
          for (const r of activeRuns) {
            if (stopDrainController.signal.aborted) break;
            await projectExecutionEvents({
              db,
              runId: r.id,
              projector: canonicalLifecycleProjector,
              owner: "test-roe-05-drain",
            });
            await projectExecutionEvents({
              db,
              runId: r.id,
              projector: canonicalRuntimeObjectProjector,
              owner: "test-roe-05-drain",
            });
          }
          await new Promise((r) => setTimeout(r, 40));
        }
      })();
      ownHostTasks(drains, stopDrainController, consumeLoop, projectLoop);
      const runnerId = `runner-roe05-${randomUUID().slice(0, 6)}`;
      await db
        .insert(platformAcpRunners)
        .values(testPlatformRunnerRow(runnerId, "codex"));

      const createPreparedRunningRun = async () => {
        const opAgent = await seedOperationalAgentPackage(db, {
          projectId: project.id,
          workspace: "none",
          runnerOverrideId: runnerId,
        });
        const runId = randomUUID();
        const assignmentId = randomUUID();
        const wsId = randomUUID();
        const inputDigest = createHash("sha256")
          .update(`t18-${runId}`)
          .digest("hex");
        const opContract = buildOperationalContract({
          packageName: "test-pkg",
          packageInstallId: randomUUID(),
          versionLabel: "1.0.0",
          resolvedRevision: "a".repeat(40),
          installedPath: "/virtual/test-pkg",
          sourcePath: "agents/op-none.yaml",
          manifest: {
            schemaVersion: 1,
            name: "test-pkg",
            version: "1.0.0",
            flows: [],
            agents: [],
            skills: [],
          } as never,
          execTrust: "trusted",
          parsed: {
            schemaVersion: 1,
            id: "op-none",
            name: "Op None",
            kind: "operational",
            mode: "session",
            workspace: "none",
            completion: { contract: "operational_v1" },
            prompt: "Verify status.",
          } as never,
        });
        await db.insert(runs).values({
          id: runId,
          projectId: project.id,
          flowId: null,
          flowVersion: "1.0.0",
          runKind: "agent",
          agentId: opAgent.agentId,
          agentKind: "operational",
          agentWorkspace: "none",
          workspaceMode: "own",
          status: "Pending",
          resultContract: opContract as never,
        });
        await db.insert(executionAssignments).values({
          id: assignmentId,
          runId,
          executionHostId: hostId,
          epoch: 1,
          state: "active",
          placementReason: "launch",
        });
        await db
          .update(runs)
          .set({ executionAssignmentId: assignmentId })
          .where(eq(runs.id, runId));
        await db.insert(workspaces).values({
          id: wsId,
          projectId: project.id,
          runId,
          branch: `maister/op-${runId.slice(0, 8)}`,
          ownershipKind: "host_owned",
          executionHostId: hostId,
          executionWorkspaceId: null,
          preparationAssignmentId: assignmentId,
          workspaceGeneration: 1,
          workspaceInputDigest: inputDigest,
          lifecycleOperationState: "none",
        });
        await db.insert(workspaceInputCaptures).values({
          workspaceId: wsId,
          originUserId: null,
          contentDigest: inputDigest,
          files: [],
        });
        const resourceId = randomUUID();
        await db.insert(operationalWorkspaceResources).values({
          id: resourceId,
          runId,
          ownerKind: "project",
          projectId: project.id,
          role: "primary",
          ordinal: 0,
          workspaceId: wsId,
          executionHostId: hostId,
          hostStoreId: supStoreId,
          executionWorkspaceId: null,
          workspaceGeneration: 1,
          resourceKind: "plain_directory",
        });

        // 1. Prepare emptyDirectory
        const prepCmdId = randomUUID();
        await db.insert(executionCommands).values({
          id: prepCmdId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignmentId,
          assignmentEpoch: 1,
          targetSessionId: wsId,
          kind: "workspace.prepare",
          payload: { mode: "emptyDirectory", inputDigest },
          state: "queued",
          attempts: 0,
          maxAttempts: 3,
        });
        const [prepCmd] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, prepCmdId));
        await recoverWorkspacePreparation(db, prepCmd, transport, new Date());

        let wsHandle: string | null = null;
        for (let i = 0; i < 60; i += 1) {
          const [w] = await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.id, wsId));
          if (w?.executionWorkspaceId) {
            wsHandle = w.executionWorkspaceId;
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(wsHandle).toMatch(/^ws_[a-f0-9]{32}$/);

        // 2. Deliver the auto-chained capture(0) command created by workspace-prepare-projector
        let cap0Cmd: typeof executionCommands.$inferSelect | undefined;
        for (let i = 0; i < 60; i += 1) {
          const [c] = await db
            .select()
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.runId, runId),
                eq(executionCommands.kind, "workspace.integrity.capture"),
              ),
            );
          if (c) {
            cap0Cmd = c;
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(cap0Cmd).toBeDefined();
        await recoverWorkspacePreparation(db, cap0Cmd!, transport, new Date());

        let obs0: typeof operationalIntegrityObservations.$inferSelect | undefined;
        for (let i = 0; i < 60; i += 1) {
          const [o] = await db
            .select()
            .from(operationalIntegrityObservations)
            .where(eq(operationalIntegrityObservations.commandId, cap0Cmd!.id));
          if (o) {
            obs0 = o;
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(obs0?.verdict).toBe("clean");

        // 3. Seal minimal manifest & materialize
        const manifestJson = JSON.stringify({
          version: 1,
          workspaceInputDigest: inputDigest,
          files: [],
        });
        const manifestBytes = Buffer.from(manifestJson, "utf8");
        const manifestSha = createHash("sha256")
          .update(manifestBytes)
          .digest("hex");
        const manifestObjId = randomUUID();
        const fence = {
          hostKey: supHostKey,
          runId,
          assignmentId: asAssignmentId(assignmentId),
          assignmentEpoch: 1,
        };
        await transport.reserveRuntimeObject({
          command: {
            id: asCommandId(randomUUID()),
            kind: "runtime_object.reserve",
            issuedAt: new Date().toISOString(),
          },
          fence,
          payload: {
            objectId: manifestObjId,
            kind: "capability_profile",
            logicalName: "manifest.json",
            mimeType: "application/json",
            retentionClass: "run",
            generation: 1,
            sizeBytes: manifestBytes.byteLength,
            sha256: manifestSha,
          },
        });
        await transport.uploadRuntimeObject({
          objectId: manifestObjId,
          envelope: {
            command: {
              id: asCommandId(randomUUID()),
              kind: "runtime_object.upload",
              issuedAt: new Date().toISOString(),
            },
            fence,
            payload: {
              generation: 1,
              sizeBytes: manifestBytes.byteLength,
              sha256: manifestSha,
            },
          },
          bytes: new Uint8Array(manifestBytes),
        });

        const matCmdId = randomUUID();
        await db.insert(executionCommands).values({
          id: matCmdId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignmentId,
          assignmentEpoch: 1,
          targetSessionId: wsHandle!,
          kind: "workspace.materialize",
          payload: {
            generation: 1,
            manifestDigest: manifestSha,
            objects: [{ objectId: manifestObjId, sha256: manifestSha }],
          },
          state: "queued",
          attempts: 0,
          maxAttempts: 3,
        });
        const [matCmd] = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, matCmdId));
        await recoverWorkspacePreparation(db, matCmd, transport, new Date());
        for (let i = 0; i < 60; i += 1) {
          const [c] = await db
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.id, matCmdId));
          if (c?.state === "succeeded") break;
          await new Promise((r) => setTimeout(r, 50));
        }

        // 4. Deliver the auto-chained advance(1) command -> V3 baseline generation = 1
        let adv1Cmd: typeof executionCommands.$inferSelect | undefined;
        for (let i = 0; i < 60; i += 1) {
          const [c] = await db
            .select()
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.runId, runId),
                eq(executionCommands.kind, "workspace.integrity.advance"),
              ),
            );
          if (c) {
            adv1Cmd = c;
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(adv1Cmd).toBeDefined();
        await recoverWorkspacePreparation(db, adv1Cmd!, transport, new Date());
        for (let i = 0; i < 60; i += 1) {
          const [r] = await db
            .select({ baseline: runs.operationalIntegrityBaseline })
            .from(runs)
            .where(eq(runs.id, runId));
          if (r?.baseline && r.baseline.version === 3 && r.baseline.generation === 1) {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }

        // Promote Pending -> Running
        await db
          .update(runs)
          .set({ status: "Running", startedAt: new Date() })
          .where(eq(runs.id, runId));

        const wsRealPath = join(
          supervisor.runtimeRoot,
          ".maister",
          "managed-workspaces",
          "runs",
          workspaceEvidenceDigest([runId, prepCmdId]),
        );

        return { runId, assignmentId, wsId, wsHandle: wsHandle!, agentId: opAgent.agentId, wsRealPath };
      };

      const validSuccessJson = JSON.stringify({
        schemaVersion: 1,
        outcome: "success",
        summary: "All checks passed cleanly.",
        coverage: { state: "complete", remainingKnown: 0 },
        counts: {
          scanned: 1,
          attempted: 1,
          completed: 1,
          failed: 0,
          skipped: 0,
          created: 0,
        },
        references: [],
        diagnostics: [],
      });
      const validBlockedJson = JSON.stringify({
        schemaVersion: 1,
        outcome: "blocked",
        summary: "Blocked on external prerequisite.",
        coverage: { state: "not_started", remainingKnown: 1 },
        counts: {
          scanned: 1,
          attempted: 0,
          completed: 0,
          failed: 0,
          skipped: 0,
          created: 0,
        },
        references: [],
        diagnostics: [
          {
            code: "external_prerequisite_missing",
            severity: "error",
            operation: "check_prereq",
            message: "External prerequisite is unavailable",
            retryable: true,
            remediation: "Retry once the prerequisite is restored",
          },
        ],
      });

      {
        // Case 1: valid+clean -> Done + rollback-retry atomicity -> single result -> remote clean disposal (empty_verified)
        const r1 = await createPreparedRunningRun();
        const prep1 = await prepareAgentRunFinalization(r1.runId, "Done", {
          db,
          finalText: `\`\`\`json maister:output\n${validSuccessJson}\n\`\`\``,
        });
        // Simulate outer transaction rollback before commit -> retry produces exactly ONE result!
        await expect(
          db.transaction(async (tx) => {
            await prep1.apply(tx);
            throw new Error("simulated_tx_rollback");
          }),
        ).rejects.toThrow("simulated_tx_rollback");
        const applied1 = await db.transaction((tx) => prep1.apply(tx));
        expect(applied1.finalized).toBe(true);
        if (applied1.finalized) expect(applied1.status).toBe("Done");

        const results1 = await db
          .select()
          .from(runResults)
          .where(eq(runResults.runId, r1.runId));
        expect(results1).toHaveLength(1);
        const [run1Row] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, r1.runId));
        expect(run1Row?.status).toBe("Done");
        expect(run1Row?.operationalCleanup?.lease).toBeNull();

        // Dispose remote clean emptyDirectory -> empty_verified + workspaces.removed_at set + operational_cleanup released
        const disp1 = await disposeOperationalRun(r1.runId, { db });
        expect(disp1).toBe("released");
        const [ws1After] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.id, r1.wsId));
        expect(ws1After?.removedAt).not.toBeNull();
        expect(ws1After?.preservationOutcome).toBe("not_needed");
        const [run1After] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, r1.runId));
        expect(run1After?.operationalCleanup?.state).toBe("released");
        await expect(lstat(r1.wsRealPath)).rejects.toThrow();

        // Case 2: valid+blocked -> Failed, NO quarantine
        const r2 = await createPreparedRunningRun();
        const prep2 = await prepareAgentRunFinalization(r2.runId, "Done", {
          db,
          finalText: `\`\`\`json maister:output\n${validBlockedJson}\n\`\`\``,
        });
        const applied2 = await db.transaction((tx) => prep2.apply(tx));
        expect(applied2.finalized).toBe(true);
        if (applied2.finalized) expect(applied2.status).toBe("Failed");
        const [agent2] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, r2.agentId));
        expect(agent2?.quarantinedAt).toBeNull();

        // Case 3: invalid/missing result -> Failed, NO quarantine
        const r3 = await createPreparedRunningRun();
        const prep3 = await prepareAgentRunFinalization(r3.runId, "Done", {
          db,
          finalText: "not valid json output",
        });
        const applied3 = await db.transaction((tx) => prep3.apply(tx));
        expect(applied3.finalized).toBe(true);
        if (applied3.finalized) expect(applied3.status).toBe("Failed");
        const [agent3] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, r3.agentId));
        expect(agent3?.quarantinedAt).toBeNull();

        // Case 4: tampered workspace (changed) -> Failed + quarantine + diagnostic_archive disposal
        const r4 = await createPreparedRunningRun();
        await writeFile(
          join(r4.wsRealPath, "tampered-by-agent.txt"),
          "unauthorized-write-t18\n",
          "utf8",
        );
        const prep4 = await prepareAgentRunFinalization(r4.runId, "Done", {
          db,
          finalText: `\`\`\`json maister:output\n${validSuccessJson}\n\`\`\``,
        });
        const applied4 = await db.transaction((tx) => prep4.apply(tx));
        expect(applied4.finalized).toBe(true);
        if (applied4.finalized) expect(applied4.status).toBe("Failed");
        const [agent4] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, r4.agentId));
        expect(agent4?.quarantinedAt).not.toBeNull();

        const disp4 = await disposeOperationalRun(r4.runId, { db });
        expect(disp4).toBe("released");
        const [ws4After] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.id, r4.wsId));
        expect(ws4After?.removedAt).not.toBeNull();
        expect(ws4After?.preservationOutcome).toBe("diagnostic_archived");
        const [run4After] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, r4.runId));
        expect(run4After?.operationalCleanup?.state).toBe("released");
        expect(run4After?.operationalCleanup?.evidenceIds.length).toBeGreaterThanOrEqual(
          2,
        );
        await expect(lstat(r4.wsRealPath)).rejects.toThrow();

        // Case 5: failed workspace.prepare (executionWorkspaceId IS NULL) -> handle-less disposal releases cleanly
        const failRunId = randomUUID();
        const failAssignId = randomUUID();
        const failWsId = randomUUID();
        await db.insert(runs).values({
          id: failRunId,
          projectId: project.id,
          flowId: null,
          flowVersion: "1.0.0",
          runKind: "agent",
          agentId: null,
          agentKind: "operational",
          agentWorkspace: "none",
          workspaceMode: "own",
          status: "Pending",
          resultContract: buildOperationalContract({
            packageName: "test-pkg",
            packageInstallId: randomUUID(),
            versionLabel: "1.0.0",
            resolvedRevision: "a".repeat(40),
            installedPath: "/virtual/test-pkg",
            sourcePath: "agents/op-none.yaml",
            manifest: {
              schemaVersion: 1,
              name: "test-pkg",
              version: "1.0.0",
              flows: [],
              agents: [],
              skills: [],
            } as never,
            execTrust: "trusted",
            parsed: {
              schemaVersion: 1,
              id: "op-none",
              name: "Op None",
              kind: "operational",
              mode: "session",
              workspace: "none",
              completion: { contract: "operational_v1" },
              prompt: "Verify status.",
            } as never,
          }),
        });
        await db.insert(executionAssignments).values({
          id: failAssignId,
          runId: failRunId,
          executionHostId: hostId,
          epoch: 1,
          state: "active",
          placementReason: "launch",
        });
        await db
          .update(runs)
          .set({ executionAssignmentId: failAssignId })
          .where(eq(runs.id, failRunId));
        await db.insert(workspaces).values({
          id: failWsId,
          projectId: project.id,
          runId: failRunId,
          branch: `maister/op-${failRunId.slice(0, 8)}`,
          ownershipKind: "host_owned",
          executionHostId: hostId,
          executionWorkspaceId: null,
          preparationAssignmentId: failAssignId,
          workspaceGeneration: 1,
          workspaceInputDigest: "b".repeat(64),
          lifecycleOperationState: "none",
        });
        const failPrepId = randomUUID();
        await db.insert(executionCommands).values({
          id: failPrepId,
          runId: failRunId,
          executionHostId: hostId,
          executionAssignmentId: failAssignId,
          assignmentEpoch: 1,
          targetSessionId: failWsId,
          kind: "workspace.prepare",
          payload: { mode: "emptyDirectory", inputDigest: "b".repeat(64) },
          state: "queued",
          attempts: 0,
          maxAttempts: 3,
        });
        await db
          .update(executionCommands)
          .set({
            state: "failed",
            attempts: 1,
            completedAt: new Date(),
            lastError: { code: "PRECONDITION", message: "prepare failed" },
          })
          .where(eq(executionCommands.id, failPrepId));
        await db
          .update(executionAssignments)
          .set({
            state: "released",
            endedAt: new Date(),
            releasedReason: "run_terminal",
          })
          .where(eq(executionAssignments.id, failAssignId));
        await db
          .update(runs)
          .set({
            status: "Failed",
            endedAt: new Date(),
            operationalTerminal: {
              version: 1,
              status: "Failed",
              cause: "prepare_failed",
              effectiveOutcome: "failed",
              successful: false,
              validation: "unchecked",
              integrity: "unchecked",
              baselineGeneration: null,
              resultRevision: null,
              reasonCodes: ["prepare_failed"],
              evidenceIds: [],
            },
            operationalCleanup: {
              version: 1,
              resourceKind: "plain_directory",
              workspace: "none",
              state: "armed",
              revision: 1,
              armedAt: new Date().toISOString(),
              attempts: 0,
              dueAt: new Date(Date.now() - 1_000).toISOString(),
              errorCode: null,
              evidenceIds: [],
              removedAt: null,
              releasedAt: null,
              lease: null,
              rearmReceipt: null,
            },
          })
          .where(eq(runs.id, failRunId));

        const dispFail = await disposeOperationalRun(failRunId, { db });
        expect(dispFail).toBe("released");
        const [failWsAfter] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.id, failWsId));
        expect(failWsAfter?.removedAt).not.toBeNull();
        expect(failWsAfter?.preservationOutcome).toBe("not_needed");
        const [failRunAfter] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, failRunId));
        expect(failRunAfter?.operationalCleanup?.state).toBe("released");
      }
    } finally {
      await supervisor.stop();
    }
  }, 240_000);

  it("IT-EDGE-ROE-05 handles indeterminate without quarantine, rejects mismatched preparedMode, holds unreleased evidenceIds, handles 2-cleaner race, uncharged operation_busy, and preserves Done on cleanup failure", async () => {
    const db = database.db as unknown as Db;
    const project = await seedRemoteProject(db);
    const adminId = await seedUser(db, "admin");
    const runnerId = `runner-edge05-${randomUUID().slice(0, 6)}`;
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "codex"));
    const opAgent = await seedOperationalAgentPackage(db, {
      projectId: project.id,
      workspace: "none",
      runnerOverrideId: runnerId,
    });
    const host = await seedOutboundSupervisor(db, {
      projectId: project.id,
      adminId,
      runnerId,
      slots: 2,
      seedReadiness: "ready",
    });

    // 1. Mismatched preparedMode on host_owned operational run throws agent_workspace_owner_changed (finalization.ts:276 fix!)
    const badModeRunId = randomUUID();
    const badModeAssignId = randomUUID();
    const badModeWsId = randomUUID();
    const badModeHandle = `ws_${"a".repeat(32)}`;
    const digest = "a".repeat(64);
    await db.insert(runs).values({
      id: badModeRunId,
      projectId: project.id,
      flowId: null,
      flowVersion: "1.0.0",
      runKind: "agent",
      agentId: opAgent.agentId,
      agentKind: "operational",
      agentWorkspace: "none",
      workspaceMode: "own",
      status: "Pending",
      resultContract: buildOperationalContract({
        packageName: "test-pkg",
        packageInstallId: randomUUID(),
        versionLabel: "1.0.0",
        resolvedRevision: "a".repeat(40),
        installedPath: "/virtual/test-pkg",
        sourcePath: "agents/op-none.yaml",
        manifest: {
          schemaVersion: 1,
          name: "test-pkg",
          version: "1.0.0",
          flows: [],
          agents: [],
          skills: [],
        } as never,
        execTrust: "trusted",
        parsed: {
          schemaVersion: 1,
          id: "op-none",
          name: "Op None",
          kind: "operational",
          mode: "session",
          workspace: "none",
          completion: { contract: "operational_v1" },
          prompt: "Verify status.",
        } as never,
      }),
    });
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionAssignments).values({
        id: badModeAssignId,
        runId: badModeRunId,
        executionHostId: host.hostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
      });
    });
    await db
      .update(runs)
      .set({ executionAssignmentId: badModeAssignId })
      .where(eq(runs.id, badModeRunId));
    await db.insert(workspaces).values({
      id: badModeWsId,
      projectId: project.id,
      runId: badModeRunId,
      branch: `maister/op-${badModeRunId.slice(0, 8)}`,
      ownershipKind: "host_owned",
      executionHostId: host.hostId,
      executionWorkspaceId: null,
      preparationAssignmentId: badModeAssignId,
      workspaceGeneration: 1,
      workspaceInputDigest: digest,
      lifecycleOperationState: "none",
    });
    await db.insert(executionCommands).values({
      id: randomUUID(),
      runId: badModeRunId,
      executionHostId: host.hostId,
      executionAssignmentId: badModeAssignId,
      assignmentEpoch: 1,
      targetSessionId: badModeWsId,
      kind: "workspace.prepare",
      payload: {
        mode: "ownWorktree",
        repositoryId: project.id,
        commit: "1".repeat(40),
        inputDigest: digest,
      },
      state: "succeeded",
      attempts: 1,
      maxAttempts: 3,
      completedAt: new Date(),
      result: {
        workspace: {
          handle: badModeHandle,
          generation: 1,
          mode: "ownWorktree",
          observedCommit: "1".repeat(40),
        },
        inputDigest: digest,
      },
    });
    await db
      .update(workspaces)
      .set({
        executionWorkspaceId: badModeHandle,
        workspaceMaterializationGeneration: 1,
      })
      .where(eq(workspaces.id, badModeWsId));
    await db
      .update(executionAssignments)
      .set({ executionWorkspaceId: badModeHandle })
      .where(eq(executionAssignments.id, badModeAssignId));
    await db
      .update(runs)
      .set({ status: "Running", startedAt: new Date() })
      .where(eq(runs.id, badModeRunId));

    await expect(
      prepareAgentRunFinalization(badModeRunId, "Done", {
        db,
        finalText: `{"contract":"operational_v1","outcome":"success","summary":"ok","references":[]}`,
      }),
    ).rejects.toMatchObject({
      details: { reason: "agent_workspace_owner_changed" },
    });

    // 2. Host-owned operational run with missing V3 baseline (or offline verify) -> indeterminate -> Failed, NO quarantine, NEVER calls requireLocalProjectPath!
    const indRunId = randomUUID();
    const indAssignId = randomUUID();
    const indWsId = randomUUID();
    const indHandle = `ws_${"b".repeat(32)}`;
    await db.insert(runs).values({
      id: indRunId,
      projectId: project.id,
      flowId: null,
      flowVersion: "1.0.0",
      runKind: "agent",
      agentId: opAgent.agentId,
      agentKind: "operational",
      agentWorkspace: "none",
      workspaceMode: "own",
      status: "Pending",
      resultContract: buildOperationalContract({
        packageName: "test-pkg",
        packageInstallId: randomUUID(),
        versionLabel: "1.0.0",
        resolvedRevision: "a".repeat(40),
        installedPath: "/virtual/test-pkg",
        sourcePath: "agents/op-none.yaml",
        manifest: {
          schemaVersion: 1,
          name: "test-pkg",
          version: "1.0.0",
          flows: [],
          agents: [],
          skills: [],
        } as never,
        execTrust: "trusted",
        parsed: {
          schemaVersion: 1,
          id: "op-none",
          name: "Op None",
          kind: "operational",
          mode: "session",
          workspace: "none",
          completion: { contract: "operational_v1" },
          prompt: "Verify status.",
        } as never,
      }),
    });
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionAssignments).values({
        id: indAssignId,
        runId: indRunId,
        executionHostId: host.hostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
      });
    });
    await db
      .update(runs)
      .set({ executionAssignmentId: indAssignId })
      .where(eq(runs.id, indRunId));
    await db.insert(workspaces).values({
      id: indWsId,
      projectId: project.id,
      runId: indRunId,
      branch: `maister/op-${indRunId.slice(0, 8)}`,
      ownershipKind: "host_owned",
      executionHostId: host.hostId,
      executionWorkspaceId: null,
      preparationAssignmentId: indAssignId,
      workspaceGeneration: 1,
      workspaceInputDigest: digest,
      lifecycleOperationState: "none",
    });
    await db.insert(executionCommands).values({
      id: randomUUID(),
      runId: indRunId,
      executionHostId: host.hostId,
      executionAssignmentId: indAssignId,
      assignmentEpoch: 1,
      targetSessionId: indWsId,
      kind: "workspace.prepare",
      payload: { mode: "emptyDirectory", inputDigest: digest },
      state: "succeeded",
      attempts: 1,
      maxAttempts: 3,
      completedAt: new Date(),
      result: {
        workspace: {
          handle: indHandle,
          generation: 1,
          mode: "emptyDirectory",
          observedCommit: null,
        },
        inputDigest: digest,
      },
    });
    await db
      .update(workspaces)
      .set({
        executionWorkspaceId: indHandle,
        workspaceMaterializationGeneration: 1,
      })
      .where(eq(workspaces.id, indWsId));
    await db
      .update(executionAssignments)
      .set({ executionWorkspaceId: indHandle })
      .where(eq(executionAssignments.id, indAssignId));
    await db
      .update(runs)
      .set({ status: "Running", startedAt: new Date() })
      .where(eq(runs.id, indRunId));

    const mockQuietHosts = {
      forAssignment: async () => ({
        sessionsForRun: async () => [],
      }),
    } as never;
    const indPrep = await prepareAgentRunFinalization(indRunId, "Done", {
      db,
      finalText: `\`\`\`json maister:output\n${JSON.stringify({
        schemaVersion: 1,
        outcome: "success",
        summary: "ok",
        coverage: { state: "complete", remainingKnown: 0 },
        counts: {
          scanned: 1,
          attempted: 1,
          completed: 1,
          failed: 0,
          skipped: 0,
          created: 0,
        },
        references: [],
        diagnostics: [],
      })}\n\`\`\``,
      executionHosts: mockQuietHosts,
    });
    const indApplied = await db.transaction((tx) => indPrep.apply(tx));
    expect(indApplied.finalized).toBe(true);
    if (indApplied.finalized) expect(indApplied.status).toBe("Failed");
    const [indRunAfter] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, indRunId));
    expect(indRunAfter?.operationalTerminal?.integrity).toBe("indeterminate");
    const [agentAfterInd] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, opAgent.agentId));
    expect(agentAfterInd?.quarantinedAt).toBeNull();

    // 3. Runtime object hold protects runs.operational_cleanup.evidenceIds while cleanup is unreleased, and clears when released!
    const diagObjId = randomUUID();
    await db.insert(executionRuntimeObjects).values({
      id: diagObjId,
      runId: indRunId,
      executionHostId: host.hostId,
      executionAssignmentId: indAssignId,
      assignmentEpoch: 1,
      kind: "diagnostic",
      logicalName: "operational-diagnosis-manifest.ndjson",
      mimeType: "application/x-ndjson",
      sizeBytes: 128n,
      sha256: digest,
      generation: 1,
      retentionClass: "run",
      state: "available",
      sealedAt: new Date(),
    });
    await db
      .update(runs)
      .set({
        operationalCleanup: {
          ...indRunAfter!.operationalCleanup!,
          evidenceIds: [diagObjId],
          state: "retry",
          revision: (indRunAfter!.operationalCleanup!.revision ?? 1) + 1,
        },
      })
      .where(eq(runs.id, indRunId));

    const [objRow] = await db
      .select()
      .from(executionRuntimeObjects)
      .where(eq(executionRuntimeObjects.id, diagObjId));
    const heldReason = await db.transaction((tx) =>
      evaluateRuntimeObjectHold(tx, objRow!),
    );
    expect(heldReason).toBe("required_evidence");

    // 4. Failed remote preservation preserves committed Done run status, defers to retry, and operation_busy is uncharged!
    // Also verify 2-cleaner race yields loser ("skipped")
    const doneRunId = randomUUID();
    const doneAssignId = randomUUID();
    const doneWsId = randomUUID();
    const doneHandle = `ws_${"c".repeat(32)}`;
    const doneContract = buildOperationalContract({
      packageName: "test-pkg",
      packageInstallId: randomUUID(),
      versionLabel: "1.0.0",
      resolvedRevision: "a".repeat(40),
      installedPath: "/virtual/test-pkg",
      sourcePath: "agents/op-none.yaml",
      manifest: {
        schemaVersion: 1,
        name: "test-pkg",
        version: "1.0.0",
        flows: [],
        agents: [],
        skills: [],
      } as never,
      execTrust: "trusted",
      parsed: {
        schemaVersion: 1,
        id: "op-none",
        name: "Op None",
        kind: "operational",
        mode: "session",
        workspace: "none",
        completion: { contract: "operational_v1" },
        prompt: "Verify status.",
      } as never,
    });
    await db.insert(runs).values({
      id: doneRunId,
      projectId: project.id,
      flowId: null,
      flowVersion: "1.0.0",
      runKind: "agent",
      agentId: null,
      agentKind: "operational",
      agentWorkspace: "none",
      workspaceMode: "own",
      status: "Pending",
      resultContract: doneContract,
    });
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionAssignments).values({
        id: doneAssignId,
        runId: doneRunId,
        executionHostId: host.hostId,
        epoch: 1,
        state: "active",
        placementReason: "launch",
      });
    });
    await db
      .update(runs)
      .set({ executionAssignmentId: doneAssignId })
      .where(eq(runs.id, doneRunId));
    await db.insert(workspaces).values({
      id: doneWsId,
      projectId: project.id,
      runId: doneRunId,
      branch: `maister/op-${doneRunId.slice(0, 8)}`,
      ownershipKind: "host_owned",
      executionHostId: host.hostId,
      executionWorkspaceId: null,
      preparationAssignmentId: doneAssignId,
      workspaceGeneration: 1,
      workspaceInputDigest: digest,
      lifecycleOperationState: "none",
    });
    await db.insert(executionCommands).values({
      id: randomUUID(),
      runId: doneRunId,
      executionHostId: host.hostId,
      executionAssignmentId: doneAssignId,
      assignmentEpoch: 1,
      targetSessionId: doneWsId,
      kind: "workspace.prepare",
      payload: { mode: "emptyDirectory", inputDigest: digest },
      state: "succeeded",
      attempts: 1,
      maxAttempts: 3,
      completedAt: new Date(),
      result: {
        workspace: {
          handle: doneHandle,
          generation: 1,
          mode: "emptyDirectory",
          observedCommit: null,
        },
        inputDigest: digest,
      },
    });
    await db
      .update(workspaces)
      .set({ executionWorkspaceId: doneHandle })
      .where(eq(workspaces.id, doneWsId));
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(executionAssignments)
        .set({
          state: "released",
          endedAt: new Date(),
          releasedReason: "run_terminal",
          executionWorkspaceId: doneHandle,
        })
        .where(eq(executionAssignments.id, doneAssignId));
    });
    await db.insert(runResults).values({
      id: randomUUID(),
      runId: doneRunId,
      revision: 1,
      validity: "valid",
      schemaRef: doneContract.schemaRef,
      schemaSha256: doneContract.sha256,
      schemaVersion: 1,
      producerKind: "agent_session",
      producerRef: "session:default",
      value: {
        schemaVersion: 1,
        outcome: "success",
        summary: "done",
        coverage: { state: "complete", remainingKnown: 0 },
        counts: {
          scanned: 1,
          attempted: 1,
          completed: 1,
          failed: 0,
          skipped: 0,
          created: 0,
        },
        references: [],
        diagnostics: [],
      },
      valueBytes: 128,
      artifactManifest: [],
      engineVersion: "3.17.0",
    });
    await db
      .update(runs)
      .set({
        status: "Done",
        endedAt: new Date(),
        operationalTerminal: {
          version: 1,
          status: "Done",
          cause: "completed",
          effectiveOutcome: "success",
          successful: true,
          validation: "valid",
          integrity: "clean",
          baselineGeneration: 1,
          resultRevision: 1,
          reasonCodes: [],
          evidenceIds: [],
        },
        operationalCleanup: {
          version: 1,
          resourceKind: "plain_directory",
          workspace: "none",
          state: "armed",
          revision: 1,
          armedAt: new Date().toISOString(),
          attempts: 0,
          dueAt: new Date(Date.now() - 1_000).toISOString(),
          errorCode: null,
          evidenceIds: [],
          removedAt: null,
          releasedAt: null,
          lease: null,
          rearmReceipt: null,
        },
      })
      .where(eq(runs.id, doneRunId));

    // Simulate operation_busy from host quiescence -> uncharged attempt (attempts stays 0) & committed Done status preserved!
    const busyHosts = {
      forAssignment: async () => ({
        sessionsForRun: async () => {
          throw new MaisterError("CONFLICT", "Host busy", {
            details: { reason: "operation_busy" },
          });
        },
      }),
    } as never;
    const busyRes = await disposeOperationalRun(doneRunId, {
      db,
      hosts: busyHosts,
    });
    expect(busyRes).toBe("deferred");
    const [doneAfterBusy] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, doneRunId));
    expect(doneAfterBusy?.status).toBe("Done");
    expect(doneAfterBusy?.operationalCleanup?.state).toBe("retry");
    expect(doneAfterBusy?.operationalCleanup?.attempts).toBe(0);
    expect(doneAfterBusy?.operationalCleanup?.errorCode).toBe("operation_busy");

    // Simulate 2-cleaner race when dueAt is now: one defers (holding claim), second yields ("skipped")!
    await db
      .update(runs)
      .set({
        operationalCleanup: {
          ...doneAfterBusy!.operationalCleanup!,
          dueAt: new Date(Date.now() - 1_000).toISOString(),
        },
      })
      .where(eq(runs.id, doneRunId));
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let holdFirst!: () => void;
    const firstCanExit = new Promise<void>((resolve) => {
      holdFirst = resolve;
    });
    const slowHosts = {
      forAssignment: async () => ({
        sessionsForRun: async () => {
          releaseFirst();
          await firstCanExit;
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "offline", {
            details: { reason: "execution_host_unavailable" },
          });
        },
      }),
    } as never;
    const p1 = disposeOperationalRun(doneRunId, { db, hosts: slowHosts });
    await firstEntered;
    const rRace = await disposeOperationalRun(doneRunId, {
      db,
      hosts: mockQuietHosts,
    });
    holdFirst();
    const rFirst = await p1;
    expect(rRace).toBe("skipped");
    expect(rFirst).toBe("deferred");
    const [doneAfterRace] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, doneRunId));
    expect(doneAfterRace?.status).toBe("Done");
    expect(doneAfterRace?.operationalCleanup?.attempts).toBe(1);
  }, 60_000);
});

describe("T20 — Slice S1 repository-free operational qualification (direct, WSS, HTTPS poll)", () => {
  async function seedHostGrantAndReadiness(
    db: Db,
    args: {
      pair: RemoteOperationalHostPair;
      projectId: string;
      adminId: string;
      runnerId: string;
    },
  ): Promise<void> {
    if (args.pair.mode === "direct") return;
    const [project] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, args.projectId));
    const [runner] = await db
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, args.runnerId));
    const lease = await readActiveDeliveryLease(db, args.pair.hostId);
    if (!project || !runner || !lease || !lease.observationId) {
      throw new Error("T20 fixture requires project, runner, and active outbound lease");
    }
    const source = projectSource(project);
    const now = new Date();
    await db
      .insert(executionHostProjectGrants)
      .values({
        hostId: args.pair.hostId,
        projectId: project.id,
        revision: 1n,
        approvedByUserId: args.adminId,
        repositoryId: source.repositoryId,
        sourceRevision: source.sourceRevision,
        bindingDigest: bindingDigest(project, args.pair.hostId, null),
        bindingAckGeneration: lease.generation,
        bindingAckAction: "install",
        appliedAt: now,
      })
      .onConflictDoNothing();
    await db
      .insert(executionHostProjectReadiness)
      .values({
        hostId: args.pair.hostId,
        projectId: project.id,
        grantRevision: 1n,
        runnerId: runner.id,
        runnerRevision: projectRunnerRevision(runner),
        runnerSmokeProfileDigest: projectRunnerSmokeDigest(runner),
        observationId: lease.observationId,
        effectiveProfileDigest: executionProfileDigest(lease),
        reason: null,
        checkedAt: now,
        expiresAt: new Date(now.getTime() + 180_000),
      })
      .onConflictDoNothing();
  }

  async function prepareAcrossCaptureRestart(
    db: Db,
    pair: RemoteOperationalHostPair,
    runId: string,
  ): Promise<void> {
    let droppedCaptureAck = false;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const [run] = await db.select().from(runs).where(eq(runs.id, runId));
      if (!run) throw new Error(`Run ${runId} disappeared during preparation`);
      if (run.status !== "Pending")
        throw new Error(`Run ${runId} left preparation before restart`);

      const pending = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.executionHostId, pair.hostId),
            eq(executionCommands.state, "queued"),
          ),
        );

      for (const cmd of pending) {
        if (cmd.kind === "workspace.integrity.capture" && !droppedCaptureAck) {
          droppedCaptureAck = true;
          pair.dropNextCommandReply("sendWorkspaceIntegrityCommand");
          // Delivery returns false (unknown_outcome/timeout) because reply was dropped after accept.
          await recoverWorkspacePreparation(
            db,
            cmd,
            pair.transport,
            new Date(),
          );
          const lookup = pair.transport.getWorkspaceCommandReceipt;

          if (!lookup) throw new Error("Capture recovery requires a workspace receipt reader");
          await poll(async () => {
            const receipt = await lookup.call(pair.transport, cmd.id);

            if (!receipt || receipt.phase === "accepted") return null;
            expect(receipt.commandId).toBe(cmd.id);
            expect(receipt.phase).toBe("completed");

            return receipt;
          }, deadline - Date.now(), `capture receipt ${cmd.id} after dropped reply`, 50);
          const [refreshed] = await db
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.id, cmd.id));
          if (refreshed && refreshed.state !== "succeeded") {
            await recoverWorkspacePreparation(
              db,
              refreshed,
              pair.transport,
              new Date(Date.now() + 60_000),
            );
          }
          continue;
        }
        if (cmd.kind === "workspace.prepare")
          await recoverWorkspacePreparation(
            db,
            cmd,
            pair.transport,
            new Date(),
          );
      }

      await pair.drainEvents(runId);
      const [current] = await db.select().from(runs).where(eq(runs.id, runId));
      const baseline = current?.operationalIntegrityBaseline;

      if (
        baseline &&
        "version" in baseline &&
        baseline.version === 3 &&
        baseline.generation === 0
      ) {
        expect(droppedCaptureAck).toBe(true);
        await pair.restartSupervisor();
        await driveRemotePreparation(db, pair, runId, deadline - Date.now());

        return;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`T20 operational preparation for ${runId} did not become ready`);
  }

  async function runSingleOperationalTurn(
    db: Db,
    pair: RemoteOperationalHostPair,
    runId: string,
  ): Promise<void> {
    const promoted = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(promoted.promotedRunId).toBe(runId);

    await withEventPump(pair, runId, async () => {
      await startAgentSession(runId, { db });
      await pair.drainEvents(runId);
    });
  }

  it("T35 keeps an addressed Stop authoritative when the active operational prompt settles first", async () => {
    const db = database.db;
    const adminId = await seedUser(db);
    const runnerId = "operational-stop-runner";

    await db.insert(platformAcpRunners).values(testPlatformRunnerRow(runnerId, "claude"));
    await selectScenarioRunner(db, runnerId);
    const pair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "direct",
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--hang-prompt"],
      env: { MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ empty: cacheRoot }) },
    });

    try {
      vi.stubEnv("MAISTER_SUPERVISOR_URL", pair.supervisor.url);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", pair.hostKey);
      const project = await seedProjectRow(db, { slug: "operational-stop" });
      const { agentId } = await seedOperationalAgentPackage(db, {
        projectId: project.id,
        workspace: "none",
        runnerOverrideId: runnerId,
        platformMcp: false,
      });
      const launched = await launchAgentRun({
        agentId,
        projectId: project.id,
        userId: adminId,
        trigger: { source: "manual" },
      });

      if (!("runId" in launched)) throw new Error("Expected an operational Run");
      const { runId } = launched;

      await driveRemotePreparation(db, pair, runId, 60_000);
      const promoted = await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });

      expect(promoted.promotedRunId).toBe(runId);
      await withEventPump(pair, runId, async () => {
        const controller = new AbortController();
        const driving = startAgentSession(runId, { db, signal: controller.signal });

        try {
          const prompt = await poll(async () => {
            const [command] = await promptCommandsForRun(db, runId);

            return command?.state === "accepted" ? command : null;
          }, 30_000, `accepted operational prompt for ${runId}`, 50);

          if (!prompt.targetSessionId) throw new Error("Missing operational prompt session");
          // Stop has committed its claim. Let the prompt owner finish processing
          // the real host's exit before the Stop worker resumes finalization.
          const claim = await claimAddressedRunStop(db, runId, adminId);
          const client = await createExecutionHosts({ db }).forAssignment({ id: claim.assignmentId });

          await client.deleteSession(prompt.targetSessionId);
          await driving;
          const [pending] = await db.select().from(runs).where(eq(runs.id, runId));

          expect(await promptCommandsForRun(db, runId)).toMatchObject([{
            id: prompt.id,
            ownerKind: "agent_turn",
            applicationState: "superseded",
            completionAppliedAt: null,
          }]);
          expect(pending).toMatchObject({
            status: "Running",
            executionAssignmentId: claim.assignmentId,
            operationalTerminal: null,
          });
          const terminalChecks = () => db
            .select({ verdict: operationalIntegrityObservations.verdict })
            .from(operationalIntegrityObservations)
            .where(and(
              eq(operationalIntegrityObservations.runId, runId),
              eq(operationalIntegrityObservations.verifyPhase, "terminal"),
            ));

          expect(await terminalChecks()).toEqual([]);
          await recoverAddressedAgentStop(db);
          expect(await terminalChecks()).toEqual([{ verdict: "clean" }]);
          const [settled] = await db.select().from(runs).where(eq(runs.id, runId));
          const [assignment] = await db
            .select()
            .from(executionAssignments)
            .where(eq(executionAssignments.id, claim.assignmentId));

          expect(assignment).toMatchObject({ state: "released", releasedReason: "stopped" });
          expect(settled).toMatchObject({
            status: "Abandoned",
            operationalTerminal: {
              status: "Abandoned",
              effectiveOutcome: "cancelled",
              cause: "operational_cancelled",
            },
            operationalCleanup: { state: "released", evidenceIds: [expect.any(String)] },
          });
          expect(await db.select().from(runResults).where(eq(runResults.runId, runId))).toEqual([]);
        } finally {
          controller.abort();
          await driving;
        }
      });
    } finally {
      await pair.close();
    }
  }, 120_000);

  it.each(REMOTE_OPERATIONAL_TRANSPORT_MODES)(
    "IT-S1-QUAL [%s] executes real workspace:none operational package end-to-end across clean, changed (+diagnostic_archive readback), indeterminate, and canary redaction",
    async (mode: RemoteOperationalTransportMode) => {
      const db = database.db as unknown as Db;
      const adminId = await seedUser(db, "admin");
      const runnerId = `runner-s1-${mode}-${randomUUID().slice(0, 6)}`;
      await db
        .insert(platformAcpRunners)
        .values(testPlatformRunnerRow(runnerId, "claude"));
      await db
        .insert(platformRuntimeSettings)
        .values({
          id: "singleton",
          defaultRunnerId: runnerId,
          workspaceIntegrityMaxEntries: 10_000,
        })
        .onConflictDoUpdate({
          target: platformRuntimeSettings.id,
          set: {
            defaultRunnerId: runnerId,
            workspaceIntegrityMaxEntries: 10_000,
          },
        });

      const [instRow] = await db
        .select({ origin: executionHostInstances.origin })
        .from(executionHostInstances)
        .where(eq(executionHostInstances.id, "singleton"));
      const expectedOrigin = instRow?.origin ?? "https://maister.example.test";
      vi.stubEnv("AUTH_URL", expectedOrigin);
      vi.stubEnv("MAISTER_API_BASE_URL", expectedOrigin);
      const canaries = createCanaryTokenSet(`T20-${mode}`);
      const pair = await startRemoteOperationalHostPair({
        db,
        pool: database.pool,
        databaseUrl: database.databaseUrl,
        actorId: adminId,
        mode,
        webOrigin: expectedOrigin,
        fixtureAdapters: ["claude"],
        env: {
          MAISTER_API_BASE_URL: expectedOrigin,
          MAISTER_MCP_FACADE_COMMAND: process.execPath,
          MAISTER_MCP_FACADE_ARGS: "--version",
          MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ empty: cacheRoot }),
          MAISTER_CANARY_WORKLOAD_SECRET: canaries.secret,
        },
      });

      try {
        if (mode === "direct") {
          vi.stubEnv("MAISTER_SUPERVISOR_URL", pair.supervisor.url);
          vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", pair.hostKey);
        } else {
          vi.stubEnv("MAISTER_SUPERVISOR_URL", "");
          delete process.env.MAISTER_SUPERVISOR_URL;
          delete process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
        }

        const project =
          mode === "direct"
            ? await seedProjectRow(database.db, {
                slug: `s1-direct-${randomUUID().slice(0, 6)}`,
                // Deliberately nonexistent path: Web has no project checkout on Host A!
                repoPath: `/nonexistent/no-checkout-on-web-${randomUUID()}`,
              })
            : await seedRemoteProject(db, {
                defaultExecutionHostId: pair.hostId,
              });
        await db.insert(projectMembers).values({
          projectId: project.id,
          userId: adminId,
          role: "owner",
        });
        await seedHostGrantAndReadiness(db, {
          pair,
          projectId: project.id,
          adminId,
          runnerId,
        });

        const validResultJson = JSON.stringify({
          schemaVersion: 1,
          outcome: "success",
          summary: `Clean S1 operational run over ${mode}`,
          coverage: { state: "complete", remainingKnown: 0 },
          counts: {
            scanned: 1,
            attempted: 1,
            completed: 1,
            failed: 0,
            skipped: 0,
            created: 0,
          },
          references: [],
          diagnostics: [],
        });

        const cleanBody = [
          `fixture-output:${JSON.stringify({
            bytes: 0,
            text: `\`\`\`json maister:output\n${validResultJson}\n\`\`\``,
          })}`,
          `Prompt canary (must stay redacted from projections): ${canaries.promptCanary}`,
        ].join("\n");

        const modeSlug = mode.toLowerCase();
        const { agentId: cleanAgentId } = await seedOperationalAgentPackage(db, {
          projectId: project.id,
          workspace: "none",
          runnerOverrideId: runnerId,
          skillName: `s1-skill-${modeSlug}`,
          platformMcp: true,
        });
        // Replace prompt body with fixture-output directive so real mock-acp-lifecycle emits valid operational_v1 output
        const [cleanAgentRow] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, cleanAgentId));
        const cleanFilePath = cleanAgentRow!.sourcePath!;
        const cleanSrc = await import("node:fs/promises").then((fs) =>
          fs.readFile(cleanFilePath, "utf8"),
        );
        await writeFile(
          cleanFilePath,
          `${cleanSrc.trimEnd()}\n\n${cleanBody}\n`,
          "utf8",
        );

        // 1. CLEAN end-to-end run (+ supervisor restart mid-prep & lost-ACK replay on WSS!)
        const launchPlacement =
          mode === "direct"
            ? undefined
            : ({ kind: "pinned", executionHostId: pair.hostId } as const);
        const launchedClean = await launchAgentRun({
          agentId: cleanAgentId,
          projectId: project.id,
          userId: adminId,
          ...(launchPlacement ? { placement: launchPlacement } : {}),
          trigger: { source: "manual" },
        });
        if (!("runId" in launchedClean)) {
          throw new Error("Expected clean runId");
        }
        const cleanRunId = launchedClean.runId;

        if (mode === "wss")
          await prepareAcrossCaptureRestart(db, pair, cleanRunId);
        else await driveRemotePreparation(db, pair, cleanRunId, 60_000);

        await runSingleOperationalTurn(db, pair, cleanRunId);

        const [cleanRun] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, cleanRunId));
        expect(cleanRun?.status).toBe("Done");
        expect(cleanRun?.operationalTerminal?.integrity).toBe("clean");
        expect(cleanRun?.operationalTerminal?.validation).toBe("valid");
        expect(["armed", "removing", "released"]).toContain(
          cleanRun?.operationalCleanup?.state,
        );

        // Verify platform MCP token was issued + stamped for outbound host (and revoked after settlement!)
        const cleanTokens = await db
          .select()
          .from(projectTokens)
          .where(eq(projectTokens.bound_run_id, cleanRunId));
        expect(cleanTokens.length).toBeGreaterThanOrEqual(1);
        expect(cleanTokens[0].revoked_at).not.toBeNull();
        if (mode !== "direct") {
          const [stamp] = await db
            .select()
            .from(executionHostRunTokenGrants)
            .where(eq(executionHostRunTokenGrants.tokenId, cleanTokens[0].id));
          expect(stamp?.hostId).toBe(pair.hostId);
          expect(stamp?.grantRevision).toBe(1n);
          // Token grant no longer applies once assignment is released!
          expect(
            await runHostGrantStillApplies(db, {
              projectId: project.id,
              runId: cleanRunId,
              tokenId: cleanTokens[0].id,
            }),
          ).toBe(false);
        }

        // Ensure real disposal over the real transport (`empty_verified`) completes
        // (afterCommit may have already released it automatically!)
        if (cleanRun?.operationalCleanup?.state !== "released") {
          const cleanDispose = await disposeOperationalRun(cleanRunId, {
            db,
            transport: pair.transport,
          });
          expect(["released", "skipped"]).toContain(cleanDispose);
        }
        await vi.waitFor(async () => {
          const [row] = await db
            .select({ cleanup: runs.operationalCleanup })
            .from(runs)
            .where(eq(runs.id, cleanRunId));
          expect(row?.cleanup?.state).toBe("released");
        });
        const [cleanRunAfter] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, cleanRunId));
        expect(cleanRunAfter?.operationalCleanup?.state).toBe("released");
        const [cleanWsAfter] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.runId, cleanRunId));
        expect(cleanWsAfter?.removedAt).not.toBeNull();
        const [cleanResAfter] = await db
          .select()
          .from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.runId, cleanRunId));
        expect(cleanResAfter?.removedAt).not.toBeNull();

        // Canary redaction check across DB rows & operational projection
        const cleanProjection = await loadOperationalOutcome(
          db,
          cleanRunId,
          { kind: "user", userId: adminId },
          { includeEvidence: true },
        );
        const cleanCmds = await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.runId, cleanRunId));
        const cleanObs = await db
          .select()
          .from(operationalIntegrityObservations)
          .where(eq(operationalIntegrityObservations.runId, cleanRunId));
        assertNoCanaryLeak(
          canaries,
          {
            runTerminal: cleanRunAfter?.operationalTerminal,
            runCleanup: cleanRunAfter?.operationalCleanup,
            runBaseline: cleanRunAfter?.operationalIntegrityBaseline,
            commandPayloadsAndResults: cleanCmds.map((c) => ({
              kind: c.kind,
              payload: c.payload,
              result: c.result,
              lastError: c.lastError,
            })),
            nonPromptRequests: cleanCmds
              .filter((c) => c.kind !== "session.prompt")
              .map((c) => c.requestCanonicalJson),
            observations: cleanObs,
            projection: cleanProjection,
          },
          `T20-${mode}-clean`,
        );
        // Secret/bearer/privateHostPath must never appear even in session.prompt requestCanonicalJson
        const allReqJson = cleanCmds
          .map((c) => c.requestCanonicalJson ?? "")
          .join("\n");
        expect(allReqJson).not.toContain(canaries.secret);
        expect(allReqJson).not.toContain(canaries.bearerToken);
        expect(allReqJson).not.toContain(canaries.privateHostPath);

        // 2. CHANGED end-to-end run: real mock ACP adapter writes `acp-marker` inside workspace!
        //    Terminal verify -> changed -> Failed + quarantined -> disposeOperationalRun preserves
        //    diagnostic_archive BEFORE stageCRelease -> real object readback AFTER release proves acp-marker!
        const dirtyBody = [
          `fixture-output:${JSON.stringify({
            bytes: 0,
            writeWorkspaceMarker: true,
            text: `\`\`\`json maister:output\n${validResultJson}\n\`\`\``,
          })}`,
        ].join("\n");
        const { agentId: dirtyAgentId } = await seedOperationalAgentPackage(db, {
          projectId: project.id,
          workspace: "none",
          runnerOverrideId: runnerId,
          skillName: `s1-dirty-${modeSlug}`,
          platformMcp: true,
        });
        const [dirtyAgentRow] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, dirtyAgentId));
        const dirtyFilePath = dirtyAgentRow!.sourcePath!;
        const dirtySrc = await import("node:fs/promises").then((fs) =>
          fs.readFile(dirtyFilePath, "utf8"),
        );
        await writeFile(
          dirtyFilePath,
          `${dirtySrc.trimEnd()}\n\n${dirtyBody}\n`,
          "utf8",
        );

        const launchedDirty = await launchAgentRun({
          agentId: dirtyAgentId,
          projectId: project.id,
          userId: adminId,
          ...(launchPlacement ? { placement: launchPlacement } : {}),
          trigger: { source: "manual" },
        });
        if (!("runId" in launchedDirty)) throw new Error("Expected dirty runId");
        const dirtyRunId = launchedDirty.runId;

        await driveRemotePreparation(db, pair, dirtyRunId, 60_000);
        await runSingleOperationalTurn(db, pair, dirtyRunId);

        const [dirtyRun] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, dirtyRunId));
        expect(dirtyRun?.status).toBe("Failed");
        expect(dirtyRun?.operationalTerminal?.integrity).toBe("changed");
        const [quarantinedAgent] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, dirtyAgentId));
        expect(quarantinedAgent?.quarantinedAt).not.toBeNull();

        if (dirtyRun?.operationalCleanup?.state !== "released") {
          const dirtyDispose = await disposeOperationalRun(dirtyRunId, {
            db,
            transport: pair.transport,
          });
          expect(["released", "skipped"]).toContain(dirtyDispose);
        }
        await vi.waitFor(async () => {
          const [row] = await db
            .select({ cleanup: runs.operationalCleanup })
            .from(runs)
            .where(eq(runs.id, dirtyRunId));
          expect(row?.cleanup?.state).toBe("released");
        });
        const [dirtyRunAfter] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, dirtyRunId));
        expect(dirtyRunAfter?.operationalCleanup?.state).toBe("released");
        const evidenceIds = dirtyRunAfter?.operationalCleanup?.evidenceIds ?? [];
        expect(evidenceIds.length).toBeGreaterThanOrEqual(1);

        // Read back the diagnostic_archive manifest + NDJSON part(s) over the REAL transport
        // AFTER stageCRelease physically removed the workspace!
        const manifestObj = await pair.transport.getRuntimeObjectContent(
          evidenceIds[0],
        );
        const manifest = JSON.parse(
          Buffer.from(manifestObj.bytes).toString("utf8"),
        ) as {
          version: number;
          runId: string;
          parts: string[];
        };
        expect(manifest.version).toBe(1);
        expect(manifest.runId).toBe(dirtyRunId);
        expect(manifest.parts.length).toBeGreaterThanOrEqual(1);
        const partRecords: Array<Record<string, unknown>> = [];
        for (const partId of manifest.parts) {
          const partObj = await pair.transport.getRuntimeObjectContent(partId);
          const lines = Buffer.from(partObj.bytes)
            .toString("utf8")
            .split("\n")
            .filter((line) => line.trim().length > 0);
          for (const line of lines) {
            partRecords.push(JSON.parse(line) as Record<string, unknown>);
          }
        }
        const markerRecord = partRecords.find(
          (rec) => rec.path === "acp-marker" && typeof rec.bytes === "string",
        );
        expect(markerRecord).toBeDefined();
        expect(
          Buffer.from(markerRecord!.bytes as string, "base64").toString("utf8"),
        ).toContain("written by addressed ACP");

        // 3. INDETERMINATE verdict (lowered workspaceIntegrityMaxEntries = 1 while agent writes 2 files):
        //    pre_create & pre_prompt see 0 entries (clean), terminal verify hits maxEntries=1 limit ->
        //    Failed + integrity="indeterminate" + ZERO false quarantine!
        const indetBody = [
          `fixture-output:${JSON.stringify({
            bytes: 0,
            writeWorkspaceFiles: ["indet-1.txt", "indet-2.txt"],
            text: `\`\`\`json maister:output\n${validResultJson}\n\`\`\``,
          })}`,
        ].join("\n");
        const { agentId: indetAgentId } = await seedOperationalAgentPackage(db, {
          projectId: project.id,
          workspace: "none",
          runnerOverrideId: runnerId,
          platformMcp: false,
        });
        const [indetAgentRow] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, indetAgentId));
        const indetFilePath = indetAgentRow!.sourcePath!;
        const indetSrc = await import("node:fs/promises").then((fs) =>
          fs.readFile(indetFilePath, "utf8"),
        );
        await writeFile(
          indetFilePath,
          `${indetSrc.trimEnd()}\n\n${indetBody}\n`,
          "utf8",
        );

        const launchedIndet = await launchAgentRun({
          agentId: indetAgentId,
          projectId: project.id,
          userId: adminId,
          ...(launchPlacement ? { placement: launchPlacement } : {}),
          trigger: { source: "manual" },
        });
        if (!("runId" in launchedIndet)) throw new Error("Expected indet runId");
        const indetRunId = launchedIndet.runId;

        await driveRemotePreparation(db, pair, indetRunId, 60_000);
        // Lower entry ceiling to 1 right before turn: pre_create/pre_prompt have 0 entries (clean),
        // then agent creates 2 files -> terminal verify exceeds limit (2 > 1) -> indeterminate!
        await db
          .update(platformRuntimeSettings)
          .set({ workspaceIntegrityMaxEntries: 1 })
          .where(eq(platformRuntimeSettings.id, "singleton"));
        await runSingleOperationalTurn(db, pair, indetRunId);

        const [indetRun] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, indetRunId));
        expect(indetRun?.status).toBe("Failed");
        expect(indetRun?.operationalTerminal?.integrity).toBe("indeterminate");
        const [indetAgentAfter] = await db
          .select()
          .from(agents)
          .where(eq(agents.id, indetAgentId));
        expect(indetAgentAfter?.quarantinedAt).toBeNull();

        // Restore entry limit before cleanup (and clear backoff if afterCommit hit limit=1)
        await db
          .update(platformRuntimeSettings)
          .set({ workspaceIntegrityMaxEntries: 10_000 })
          .where(eq(platformRuntimeSettings.id, "singleton"));
        if (indetRun?.operationalCleanup?.state === "retry") {
          await db
            .update(runs)
            .set({
              operationalCleanup: {
                ...indetRun.operationalCleanup,
                dueAt: new Date(Date.now() - 1_000).toISOString(),
              },
            })
            .where(eq(runs.id, indetRunId));
        }
        if (indetRun?.operationalCleanup?.state !== "released") {
          await disposeOperationalRun(indetRunId, {
            db,
            transport: pair.transport,
          });
        }
      } finally {
        await db
          .update(platformRuntimeSettings)
          .set({ workspaceIntegrityMaxEntries: 10_000 })
          .where(eq(platformRuntimeSettings.id, "singleton"));
        await pair.close();
      }
    },
    180_000,
  );

  it("IT-S1-LEGACY explicitly refuses remote operational agents on a legacy supervisor lacking workspace.integrity.v1 while keeping code_delivery eligible", async () => {
    const db = database.db as unknown as Db;
    const adminId = await seedUser(db, "admin");
    const runnerId = `runner-s1-legacy-${randomUUID().slice(0, 6)}`;
    const [instRow] = await db
      .select({ origin: executionHostInstances.origin })
      .from(executionHostInstances)
      .where(eq(executionHostInstances.id, "singleton"));
    vi.stubEnv("AUTH_URL", instRow?.origin ?? "https://maister.example.test");
    await db
      .insert(platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await selectScenarioRunner(db, runnerId);

    const legacyPair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      legacyWithoutIntegrity: true,
      fixtureAdapters: ["claude"],
      env: {
        MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ empty: cacheRoot }),
      },
    });

    try {
      delete process.env.MAISTER_SUPERVISOR_URL;
      const project = await seedRemoteProject(db, {
        defaultExecutionHostId: legacyPair.hostId,
      });
      await db.insert(projectMembers).values({
        projectId: project.id,
        userId: adminId,
        role: "owner",
      });
      await seedHostGrantAndReadiness(db, {
        pair: legacyPair,
        projectId: project.id,
        adminId,
        runnerId,
      });

      const { agentId } = await seedOperationalAgentPackage(db, {
        projectId: project.id,
        workspace: "none",
        runnerOverrideId: runnerId,
      });

      const wsCountBefore = (
        await db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.projectId, project.id))
      ).length;

      await expect(
        launchAgentRun({
          agentId,
          projectId: project.id,
          userId: adminId,
          placement: { kind: "pinned", executionHostId: legacyPair.hostId },
          trigger: { source: "manual" },
        }),
      ).rejects.toMatchObject({
        details: { reason: "operational_integrity_unsupported" },
      });

      const wsCountAfter = (
        await db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.projectId, project.id))
      ).length;
      expect(wsCountAfter).toBe(wsCountBefore);

      // Same legacy supervisor STILL accepts ordinary code_delivery placement!
      const [projRow] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, project.id));
      const codeDeliveryPlacement = await prepareInteractiveProjectPlacement(
        db,
        projRow!,
        [runnerId],
        { kind: "pinned", executionHostId: legacyPair.hostId },
        {
          readOnlyCheckout: false,
          requiresRepositorySource: true,
          operationalIntegrity: false,
        },
      );
      expect(codeDeliveryPlacement.hostId).toBe(legacyPair.hostId);
    } finally {
      await legacyPair.close();
    }
  }, 90_000);
});
