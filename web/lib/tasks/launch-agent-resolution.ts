import "server-only";

import { taskAgentFiles, type TaskAgentFiles } from "./launch-agent-files";
import { agentBaseOverride } from "./agent-base-branch";
import { isMaisterError } from "@/lib/errors";
import { requireLocalProjectPath } from "@/lib/project-source";
import {
  readAddressedSharedRoot,
  resolveAddressedSnapshotRevision,
  resolveAddressedWorkspaceRevision,
  observeSelectedWorkspaceRevision,
} from "@/lib/execution-host/workspace-preparation";
import {
  configuredSelectedExecutionEndpoint,
  selectedEndpointAllowsProject,
} from "@/lib/execution-host/selected-endpoint";

import type { Db } from "@/lib/execution-host/db";
import { transportForSelectedHostId } from "@/lib/execution-host/default-transport";
import type { Run } from "@/lib/db/schema";
import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";
import type { TaskLaunchPlacementPolicy, TaskLaunchRequest, TaskLaunchV2Request } from "./launch-schema";
import type { TaskLaunchSettingsV2Snapshot } from "./launch-types";
import type { TaskLaunchServerSourceSnapshot } from "./launch-server-source";
import type { LaunchAgentRunInput } from "@/lib/agents/launch-types";

import { and, eq, isNotNull } from "drizzle-orm";

import {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
  inheritedHelperAttachmentDigest,
  taskAgentPackageChanged,
  taskAgentPackageContentDigest,
} from "./agent-attachment-digest";
import { assertAssignedPrimaryAgentDeliveryPolicy } from "./launch-target-assignment";
import { launchRefusal, taskLaunchSelectedConfiguration } from "@/lib/tasks/launch-refusal";
import { loadTaskQualificationInput } from "./qualification";
import { canCaptureTaskIsolation, taskIsolationRevisionFence } from "./launch-isolation";
import { taskIsolationMetadataToken } from "./launch-isolation-capture";
import { captureConcurrentTaskLaunchRelaunchSource } from "./launch-continuation";
import { assertStoredTaskLaunchServerSource } from "./launch-server-source";
import { launchSourceHostIds } from "./launch-source-authority";

import { loadAttachedPackagesAndReadyImports } from "@/lib/capabilities/selected-skills";
import {
  resolveAgentContextExecutionPolicy,
  resolveAgentLaunchRuntime,
} from "@/lib/agents/launch-runtime";
import { sharedAgentWorktreeBranchName } from "@/lib/agents/workspace-paths";
import { resolveWorkspaceRefCommittish } from "@/lib/agents/workspace-ref";
import { eligibleProjectImport } from "@/lib/project-dependencies/eligible-imports";
import {
  projects,
  tasks,
  capabilityImports,
  capabilityRecords,
  agentProjectLinks,
  agents,
  packageInstalls,
  projectPackageAttachments,
  platformRuntimeSettings,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { retryDigest } from "@/lib/agents/retry-digest";
import {
  resolveAgentConfig,
  validateInstanceConfig,
} from "@/lib/agents/config";
import { loadProjectMcpBindings, loadProjectMcpOverlays } from "@/lib/mcp/binding-service";
import { readPackageMcpScopes } from "@/lib/packages/mcp-scope";
import { resolveCurrentAgentMcps } from "@/lib/agents/project-instance-profile";
import {
  type DeliveryPolicy,
  deliveryPolicyForLaunch,
  snapshotResolvesTask,
  resolveLayeredDeliveryPolicy,
  supportsDirectAgentAutomaticDelivery,
  legacyPromotionModeFromStrategy,
} from "@/lib/runs/delivery-policy";
import { assertNoBlindShip } from "@/lib/runs/execution-policy";
import { MaisterError } from "@/lib/errors";
import { localDirectoryContentDigest } from "@/lib/flows";
import {
  assertAddressedScratchBaseVisible,
  listVisibleProjectBranches,
  resolveVisibleProjectBase,
} from "@/lib/scratch-runs/project-git-visibility";
import {
  resolveBaseCommit,
  assertBaseCommitReachable,
  fetchRemote,
  remoteBranchHead,
  statusPorcelain,
} from "@/lib/worktree";
import {
  assertValidBranchContinuationWitness,
  type BranchContinuationWitnessV1,
} from "@/lib/workbench-git/branch-continuation";
import { loadProjectRunnerCatalog } from "@/lib/acp-runners/catalog";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { splitQualifiedAgentId } from "@/lib/agents/effective";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { offlineAgentIsolationDecision, resolveOfflineAgentAuthority } from "@/lib/execution-isolation/agent-authority";
import { buildOptionalTaskIsolationCapture } from "@/lib/execution-isolation/optional-capture";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import { findSharedTreeWorkspace } from "@/lib/runs/shared-tree";

export {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
  taskAgentPackageChanged,
  taskAgentPackageContentDigest,
};

export type TaskAgentLaunchSnapshot = Readonly<{
  version: 1;
  linkId?: string;
  packageInstallId: string;
  definitionSha256: string;
  configurationDigest: string;
  attachmentDigest: string;
  metadataDigest: string;
  selection: Readonly<{
    executionHostId?: string;
    placement?: TaskLaunchPlacementPolicy;
    runnerId: string | null;
    workspace: "none" | "repo_read" | "worktree" | null;
  }>;
  packageContentDigest: string;
  manifestDigest: string;
  branchBase: string;
  workspaceRef: string | null;
  sharedRoot?: Readonly<{
    rootRunId: string;
    workspaceId: string | null;
    baseCommit: string;
    branch: string;
    targetBranch: string;
    address?: Readonly<{ hostId: string; handle: string; generation: number }>;
  }>;
  project: Readonly<{ mainBranch: string; branchPrefix: string | null }>;
}>;

export type ResolvedAgentLaunchSettings = Omit<
  Extract<TaskLaunchSettingsV2Snapshot, { kind: "agent" }>,
  "baseCommit" | "deliveryPolicy"
> &
  Readonly<{ agentSnapshot: TaskAgentLaunchSnapshot; deliveryPolicy: DeliveryPolicy }>;

export function taskAgentIsolationCapture(settings: ResolvedAgentLaunchSettings): StoredIsolationCapture | null {
  const decision = settings.sessions[0]?.isolationDecision;

  return decision ? { slots: [decision], workspace: null } : null;
}

/** Only reference identities and digests are retained; MCP credentials never enter an intent. */
export async function agentTaskLaunchCapabilityDigest(
  db: Db,
  projectId: string,
): Promise<string> {
  const [bindings, overlays, scopes, imports, records] = await Promise.all([
    loadProjectMcpBindings(projectId, db),
    loadProjectMcpOverlays(projectId, db),
    readPackageMcpScopes(db, projectId),
    db
      .select({
        id: capabilityImports.id,
        revision: capabilityImports.resolvedRevision,
        manifestDigest: capabilityImports.manifestDigest,
        installedPath: capabilityImports.installedPath,
        packageStatus: capabilityImports.packageStatus,
        setupStatus: capabilityImports.setupStatus,
        trustStatus: capabilityImports.trustStatus,
      })
      .from(capabilityImports)
      .where(eligibleProjectImport(projectId)),
    db
      .select({
        id: capabilityRecords.id,
        refId: capabilityRecords.capabilityRefId,
        kind: capabilityRecords.kind,
        source: capabilityRecords.source,
        revision: capabilityRecords.revision,
        material: capabilityRecords.material,
        enforceability: capabilityRecords.enforceability,
        disabled: isNotNull(capabilityRecords.disabledAt),
      })
      .from(capabilityRecords)
      .where(eq(capabilityRecords.projectId, projectId)),
  ]);

  return retryDigest({
    bindings: [...bindings].sort((a, b) => a.refId.localeCompare(b.refId)),
    ...(overlays.size ? {
      overlays: [...overlays].sort(([a], [b]) => a.localeCompare(b))
        .map(([refId, overlay]) => ({ refId, digest: retryDigest(overlay) })),
    } : {}),
    ...(scopes.length ? { scopes } : {}),
    imports: imports.sort((a, b) => a.id.localeCompare(b.id)),
    records: records.sort((a, b) => a.id.localeCompare(b.id)),
  });
}

// `taskAgentAttachmentDigest` is defined in `./agent-attachment-digest` and re-exported above.

function selectedAgentHost(selection: Partial<TaskLaunchV2Request>): string | undefined {
  return selection.placement?.kind === "pinned"
    ? selection.placement.executionHostId
    : selection.executionHostId;
}

type AgentMetadataTokens = Readonly<{ current: string; legacy: string | null }>;

function checkedHelperDigest(value: string | null): string {
  if (value === null) throw launchRefusal("launch_settings_changed");

  return value;
}

/** Only current tokens are issued. Replay checks derive both formats from one locked read. */
export async function agentTargetMetadataToken(
  ...args: Parameters<typeof agentTargetMetadataTokens>
): Promise<string> {
  return (await agentTargetMetadataTokens(...args)).current;
}

export async function agentTargetMetadataTokens(
  db: Db,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  agentFiles: TaskAgentFiles = taskAgentFiles,
): Promise<AgentMetadataTokens> {
  if (!selection.agentId)
    throw launchRefusal("launch_agent_target_invalid", "CONFIG");
  const { packageName } = splitQualifiedAgentId(selection.agentId);
  const [agent] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, selection.agentId));
  const [link] = await db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.agentId, selection.agentId),
        eq(agentProjectLinks.projectId, project.id),
      ),
    );
  const [installed] = await db
    .select({ install: packageInstalls })
    .from(projectPackageAttachments)
    .innerJoin(
      packageInstalls,
      eq(packageInstalls.id, projectPackageAttachments.packageInstallId),
    )
    .where(
      and(
        eq(projectPackageAttachments.projectId, project.id),
        eq(projectPackageAttachments.packageName, packageName),
      ),
    );
  const [runtime] = await db
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));

  if (
    !agent?.enabled ||
    agent.quarantinedAt ||
    !link?.enabled ||
    !installed ||
    project.archivedAt ||
    installed.install.packageStatus !== "Installed" ||
    !["trusted", "trusted_by_policy"].includes(installed.install.trustStatus)
  )
    throw launchRefusal("launch_agent_unavailable", "PRECONDITION");
  const catalog = await loadProjectRunnerCatalog(db, project, {
    executionHostId: selectedAgentHost(selection),
    placement: selection.placement,
  });
  const chosenRunner = selection.runnerId
    ? catalog.find((runner) => runner.id === selection.runnerId)
    : null;

  if (selection.runnerId && (!chosenRunner?.enabled || !chosenRunner.ready))
    throw launchRefusal("launch_runner_unavailable", "PRECONDITION");

  const additionalMcpRefs = await loadTaskAgentAttachmentAdditionalMcpRefs(
    db,
    link.id,
  );

  if (link.selectedSkillPins !== null) {
    const sources = await loadAttachedPackagesAndReadyImports(db, project.id);
    await agentFiles.validateSkills(db, {
      projectId: project.id,
      agentId: selection.agentId,
      providerPackageName: packageName,
      providerPackageInstallId: installed.install.id,
      selectedSkillPins: link.selectedSkillPins,
    }, sources);
  }

  const metadata = {
    project: {
      id: project.id,
      repository:
        (selection.workspace ?? agent.workspace) === "none"
          ? null
          : project.sourceKind === "remote"
            ? {
                revision: project.executionHostSourceRevision.toString(),
                locator: project.sourceLocatorDigest,
              }
            : project.repoPath,
      mainBranch: project.mainBranch,
      defaultRunnerId: project.defaultRunnerId,
      promotionMode: project.promotionMode,
      deliveryPolicy: project.deliveryPolicyDefault,
      ...(project.deliveryPolicyRestrictions
        ? { deliveryPolicyRestrictions: project.deliveryPolicyRestrictions }
        : {}),
      executionPolicy: project.executionPolicyDefault,
    },
    selection: {
      agentId: selection.agentId,
      runnerId: selection.runnerId ?? null,
      workspace: selection.workspace ?? null,
    },
    agent: {
      id: agent.id,
      enabled: agent.enabled,
      kind: agent.kind,
      workspace: agent.workspace,
      mode: agent.mode,
      triggers: agent.triggers,
      sourcePath: agent.sourcePath,
      flowRef: agent.flowRef,
      runnerId: agent.runnerId,
      recommended: agent.recommended,
    },
    install: {
      id: installed.install.id,
      revision: installed.install.resolvedRevision,
      manifestDigest: installed.install.manifestDigest,
      manifest: installed.install.manifest,
      path: installed.install.installedPath,
      trust: installed.install.trustStatus,
    },
    platformRunner: runtime?.defaultRunnerId ?? null,
    ...(await taskIsolationRevisionFence(db, project.id, catalog.map(({ id }) => id))),
    runners: catalog
      .map((runner) => ({ id: runner.id, digest: retryDigest(runner) }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    capabilities: await agentTaskLaunchCapabilityDigest(db, project.id),
  };
  const legacy = inheritedHelperAttachmentDigest(link, additionalMcpRefs);

  return {
    current: retryDigest({ ...metadata, attachmentDigest: taskAgentAttachmentDigest(link, { additionalMcpRefs }) }),
    legacy: legacy && retryDigest({ ...metadata, attachmentDigest: legacy }),
  };
}

/** Combine current task settings and source authority with the checked package inputs. */
export async function agentTaskLaunchMetadataToken(
  ...args: Parameters<typeof agentTaskLaunchMetadataTokens>
): Promise<string> {
  return (await agentTaskLaunchMetadataTokens(...args)).current;
}

export async function agentTaskLaunchMetadataTokens(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  agentFiles: TaskAgentFiles = taskAgentFiles,
): Promise<AgentMetadataTokens> {
  const target = await agentTargetMetadataTokens(db, project, selection, agentFiles);
  const metadata = {
    task: taskLaunchSelectedConfiguration(task),
    relaunchSource: selection.relaunchOfRunId
      ? await captureConcurrentTaskLaunchRelaunchSource(db, {
          sourceRunId: selection.relaunchOfRunId,
          projectId: project.id,
          taskId: task.id,
        })
      : null,
  };

  return {
    current: retryDigest({ ...metadata, target: target.current }),
    legacy: target.legacy && retryDigest({ ...metadata, target: target.legacy }),
  };
}

function agentResolutionToken(
  metadataDigest: string,
  snapshot: TaskAgentLaunchSnapshot,
): string {
  return retryDigest({
    metadataDigest,
    definitionSha256: snapshot.definitionSha256,
    configurationDigest: snapshot.configurationDigest,
    packageContentDigest: snapshot.packageContentDigest,
    manifestDigest: snapshot.manifestDigest,
    ...(snapshot.sharedRoot ? { sharedRoot: snapshot.sharedRoot } : {}),
  });
}

/** A borrower may observe a later-created root row only when it matches the accepted seed and branch. */
export async function assertTaskAgentSharedRootCurrent(
  db: Db,
  settings:
    | ResolvedAgentLaunchSettings
    | Extract<TaskLaunchSettingsV2Snapshot, { kind: "agent" }>,
  boundRunId: string | null,
): Promise<void> {
  const witness = settings.agentSnapshot?.sharedRoot;

  if (!witness) {
    if (
      settings.workspace === "worktree" &&
      settings.serverExecution?.execution.workspaceMode === "shared"
    )
      throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");

    return;
  }
  if (witness.address) {
    const row = await readAddressedSharedRoot(db, witness.rootRunId);
    if (
      !row ||
      row.id !== witness.workspaceId ||
      row.projectId !== settings.serverExecution?.projectId ||
      row.executionHostId !== witness.address.hostId ||
      row.executionWorkspaceId !== witness.address.handle ||
      row.workspaceGeneration !== witness.address.generation ||
      row.baseCommit !== witness.baseCommit ||
      row.branch !== witness.branch ||
      row.targetBranch !== witness.targetBranch
    )
      throw launchRefusal("launch_workspace_changed", "PRECONDITION");
    return;
  }
  const shared = await findSharedTreeWorkspace(db, witness.rootRunId);
  const [row] = shared
    ? await db.select().from(workspaces).where(eq(workspaces.id, shared.id))
    : [];

  if (!row) {
    if (witness.workspaceId || boundRunId)
      throw launchRefusal("launch_workspace_changed", "PRECONDITION");

    return;
  }
  if (
    (witness.workspaceId && row.id !== witness.workspaceId) ||
    row.baseCommit !== witness.baseCommit ||
    row.branch !== witness.branch ||
    row.targetBranch !== witness.targetBranch
  )
    throw launchRefusal("launch_workspace_changed", "PRECONDITION");
}

/** Reuses verified preflight bytes while rechecking every mutable SQL setting under the task lock. */
export async function resolvePreparedAgentTaskLaunchSettings(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchRequest>,
  prepared: ResolvedAgentLaunchSettings,
  agentFiles: TaskAgentFiles = taskAgentFiles,
  attachmentFormat: keyof AgentMetadataTokens = "current",
): Promise<ResolvedAgentLaunchSettings> {
  const tokens = await agentTaskLaunchMetadataTokens(
    db,
    task,
    project,
    selection,
    agentFiles,
  );
  const metadataDigest = checkedHelperDigest(tokens[attachmentFormat]);

  if (metadataDigest !== prepared.agentSnapshot.metadataDigest)
    throw launchRefusal("launch_settings_changed");
  await assertTaskAgentSharedRootCurrent(db, prepared, null);

  return {
    ...prepared,
    taskSettingsDigest: retryDigest(taskLaunchSelectedConfiguration(task)),
    resolutionToken: taskIsolationMetadataToken(
      agentResolutionToken(metadataDigest, prepared.agentSnapshot),
      taskAgentIsolationCapture(prepared),
    ),
  };
}

/** A stored source keeps its mechanical trigger separate from the intent admission basis. */
export function storedTaskAgentLaunchTrigger(
  source: TaskLaunchServerSourceSnapshot,
): LaunchAgentRunInput["trigger"] {
  const triggerSource = source.execution.triggerSource;

  if (
    !triggerSource ||
    !["manual", "cron", "domain_event", "webhook", "flow"].includes(
      triggerSource,
    )
  )
    throw launchRefusal("launch_source_snapshot_incomplete", "PRECONDITION");

  return {
    source: triggerSource as LaunchAgentRunInput["trigger"]["source"],
    eventId: source.execution.triggerEventId ?? null,
    payload: source.execution.triggerPayload ?? null,
  };
}

type TaskAgentResolutionOptions = Readonly<{
  assignedPrimary?: boolean;
  attachmentFormat?: keyof AgentMetadataTokens;
  agentFiles?: TaskAgentFiles;
  branchContinuation?: BranchContinuationWitnessV1 | null;
}>;

/** Same registered definition, attachment, trust, runner and read-only capability checks as direct agent launch. */
export async function resolveAgentTaskLaunchSettings(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchRequest>,
  options?: TaskAgentResolutionOptions,
): Promise<ResolvedAgentLaunchSettings> {
  return resolveAgentTaskLaunchSettingsForTrigger(
    db,
    task,
    project,
    selection,
    { source: "manual" },
    "board",
    options,
  );
}

/** Only a verified server source supplies noninteractive trigger provenance. */
export async function resolveServerAgentTaskLaunchSettings(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  source: TaskLaunchServerSourceSnapshot,
  options?: TaskAgentResolutionOptions,
): Promise<ResolvedAgentLaunchSettings> {
  if (
    source.projectId !== project.id ||
    source.taskId !== task.id ||
    source.execution.agentId !== selection.agentId ||
    (source.agentWorkspace !== undefined &&
      source.agentWorkspace !== selection.workspace)
  )
    throw launchRefusal("launch_source_changed", "PRECONDITION");
  await assertStoredTaskLaunchServerSource(db, source);

  const settings = await resolveAgentTaskLaunchSettingsForTrigger(
    db,
    task,
    project,
    selection,
    storedTaskAgentLaunchTrigger(source),
    "server",
    options,
  );

  if (
    settings.workspace !== "worktree" ||
    source.execution.workspaceMode !== "shared"
  )
    return { ...settings, serverExecution: source };
  const rootRunId = source.execution.rootRunId;

  if (!rootRunId || !source.execution.parentRunId)
    throw launchRefusal("launch_source_snapshot_incomplete", "PRECONDITION");
  const addressed = await readAddressedSharedRoot(db, rootRunId);
  if (
    addressed ||
    (configuredSelectedExecutionEndpoint() && selectedEndpointAllowsProject(project.id))
  ) {
    if (
      addressed?.projectId !== project.id ||
      !addressed.executionHostId ||
      !addressed.executionWorkspaceId ||
      !addressed.workspaceGeneration ||
      !addressed.workspaceMaterializationGeneration ||
      !addressed.baseCommit ||
      !addressed.branch ||
      !addressed.targetBranch
    )
      throw launchRefusal("shared_root_host_unavailable", "PRECONDITION");
    const agentSnapshot: TaskAgentLaunchSnapshot = {
      ...settings.agentSnapshot,
      sharedRoot: {
        rootRunId,
        workspaceId: addressed.id,
        baseCommit: addressed.baseCommit,
        branch: addressed.branch,
        targetBranch: addressed.targetBranch,
        address: {
          hostId: addressed.executionHostId,
          handle: addressed.executionWorkspaceId,
          generation: addressed.workspaceGeneration,
        },
      },
    };
    return {
      ...settings,
      agentSnapshot,
      baseBranch: addressed.targetBranch,
      serverExecution: source,
      resolutionToken: taskIsolationMetadataToken(
        agentResolutionToken(agentSnapshot.metadataDigest, agentSnapshot),
        taskAgentIsolationCapture(settings),
      ),
    };
  }
  const shared = await findSharedTreeWorkspace(db, rootRunId);
  const [row] = shared
    ? await db.select().from(workspaces).where(eq(workspaces.id, shared.id))
    : [];

  if (row && !row.baseCommit)
    throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");
  let resolvedSharedBaseCommit = row?.baseCommit ?? null;
  if (!resolvedSharedBaseCommit) {
    const pinnedHostId =
      selection.placement?.kind === "pinned"
        ? selection.placement.executionHostId
        : selection.executionHostId ?? project.defaultExecutionHostId ?? null;
    const remoteSource =
      project.sourceKind === "remote" ||
      project.repoPath === null ||
      pinnedHostId !== null;
    if (remoteSource) {
      const candidateHostIds = pinnedHostId
        ? [pinnedHostId]
        : await launchSourceHostIds(db, project.id, { kind: "anyEligible" });
      for (const hostId of candidateHostIds) {
        try {
          const transport = await transportForSelectedHostId(db, hostId);
          resolvedSharedBaseCommit = await observeSelectedWorkspaceRevision(
            project.id,
            settings.baseBranch,
            transport,
          );
          break;
        } catch (error) {
          if (
            isMaisterError(error) &&
            (error.code === "EXECUTOR_UNAVAILABLE" ||
              error.details?.reason === "project_binding_required")
          ) {
            continue;
          }
          throw error;
        }
      }
      if (!resolvedSharedBaseCommit) {
        if (project.sourceKind === "remote" || project.repoPath === null) {
          throw launchRefusal("shared_root_host_unavailable", "PRECONDITION");
        }
        resolvedSharedBaseCommit = await resolveBaseCommit({
          projectRepoPath: requireLocalProjectPath(
            project.repoPath,
            "tasks/launch-agent-resolution",
          ),
          baseRef: settings.baseBranch,
          preferRemote: "origin",
        });
      }
    } else {
      resolvedSharedBaseCommit = await resolveBaseCommit({
        projectRepoPath: requireLocalProjectPath(
          project.repoPath,
          "tasks/launch-agent-resolution",
        ),
        baseRef: settings.baseBranch,
        preferRemote: "origin",
      });
    }
  }
  const sharedRoot = {
    rootRunId,
    workspaceId: row?.id ?? null,
    baseCommit: resolvedSharedBaseCommit,
    branch:
      row?.branch ??
      sharedAgentWorktreeBranchName({
        prefix: project.branchPrefix,
        rootRunId,
      }),
    targetBranch: row?.targetBranch ?? settings.baseBranch,
  };
  const agentSnapshot = { ...settings.agentSnapshot, sharedRoot };

  return {
    ...settings,
    agentSnapshot,
    baseBranch: sharedRoot.targetBranch,
    serverExecution: source,
    resolutionToken: taskIsolationMetadataToken(
      agentResolutionToken(
        agentSnapshot.metadataDigest,
        agentSnapshot,
      ),
      taskAgentIsolationCapture(settings),
    ),
  };
}

/** Read-only handoff preview retains the original mechanical trigger without minting launch authority. */
export async function resolveInteractiveTaskAgentHandoffSettings(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchRequest>,
  originalRun: Run,
  options?: TaskAgentResolutionOptions,
): Promise<ResolvedAgentLaunchSettings> {
  const [source] = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.id, originalRun.id),
        eq(runs.projectId, project.id),
        eq(runs.taskId, task.id),
      ),
    );

  if (
    !source ||
    source.runKind !== "agent" ||
    source.agentKind !== "code_delivery" ||
    source.agentId !== selection.agentId ||
    source.agentWorkspace !== selection.workspace ||
    selection.relaunchOfRunId !== source.id ||
    !source.triggerSource ||
    !["manual", "cron", "domain_event", "webhook", "flow"].includes(
      source.triggerSource,
    )
  )
    throw launchRefusal("launch_source_changed", "PRECONDITION");

  return resolveAgentTaskLaunchSettingsForTrigger(
    db,
    task,
    project,
    selection,
    {
      source: source.triggerSource as LaunchAgentRunInput["trigger"]["source"],
      eventId: source.triggerEventId,
      payload: source.triggerPayload,
    },
    "handoff",
    options,
  );
}

async function resolveAgentTaskLaunchSettingsForTrigger(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  trigger: LaunchAgentRunInput["trigger"],
  source: "board" | "server" | "handoff",
  options?: TaskAgentResolutionOptions,
): Promise<ResolvedAgentLaunchSettings> {
  if (
    Object.values(selection.packageVersions ?? {}).some(
      (choice) => choice !== "keep",
    )
  )
    throw launchRefusal("launch_request_setup_required", "PRECONDITION");
  if (!selection.agentId || selection.flowId)
    throw launchRefusal("launch_agent_target_invalid", "CONFIG");
  const attachmentFormat = options?.attachmentFormat ?? "current";
  const tokens = await agentTaskLaunchMetadataTokens(
    db,
    task,
    project,
    selection,
    options?.agentFiles,
  );
  const metadataDigest = checkedHelperDigest(tokens[attachmentFormat]);
  const runtime = await resolveAgentLaunchRuntime({
    agentId: selection.agentId,
    projectId: project.id,
    taskId: task.id,
    workspace: selection.workspace,
    launchOverrideRunnerId: selection.runnerId,
    placement: selection.placement ?? (selection.executionHostId
      ? { kind: "pinned", executionHostId: selection.executionHostId } : undefined),
    trigger,
    db,
  });

  if (
    runtime.effective.parsed.kind !== "code_delivery" ||
    runtime.effective.parsed.flow
  )
    throw launchRefusal("launch_agent_target_unsupported", "PRECONDITION");
  const requiredMcps = runtime.effective.parsed.capabilityProfile?.mcps ?? [];

  const additionalMcpRefs = await loadTaskAgentAttachmentAdditionalMcpRefs(
    db,
    runtime.link.id,
  );
  const effectiveExternalMcps = await resolveCurrentAgentMcps(
    db, runtime.link, requiredMcps, additionalMcpRefs,
  );
  const configuration = resolveAgentConfig(
    runtime.effective.parsed.config,
    runtime.link.config ?? null,
  );
  const configError = validateInstanceConfig(
    runtime.effective.parsed.config,
    configuration,
  );

  if (configError)
    throw launchRefusal("launch_agent_configuration_invalid", "CONFIG");
  const workspace = selection.workspace ?? runtime.effective.parsed.workspace;
  const declaredRef =
    workspace === "repo_read" ? runtime.effective.parsed.workspaceRef : null;

  // A fixed read-only source also owns the branch used for reachability at dispatch.
  if (declaredRef && declaredRef !== "trigger" && selection.baseBranch && selection.baseBranch !== declaredRef)
    throw launchRefusal("launch_target_unavailable", "PRECONDITION");

  const resolvedWorkspaceRef =
    declaredRef === "trigger"
      ? await resolveWorkspaceRefCommittish(db, {
          agentId: selection.agentId,
          projectId: project.id,
          workspaceRef: declaredRef,
          ...(project.sourceKind === "remote"
            ? {
                observeRevision: async (ref: string) =>
                  assertAddressedScratchBaseVisible({
                    db,
                    projectId: project.id,
                    viewerUserId: null,
                    baseBranch: ref,
                  }),
              }
            : {
                resolveLocalBase: async (ref: string) =>
                  resolveVisibleProjectBase(
                    {
                      db,
                      projectId: project.id,
                      repoPath: requireLocalProjectPath(
                        project.repoPath,
                        "tasks/launch-agent-resolution",
                      ),
                      viewerUserId: null,
                    },
                    ref,
                  ),
              }),
          trigger,
        })
      : declaredRef;
  const override = agentBaseOverride({
    workspaceRef: declaredRef === "trigger"
      ? project.sourceKind === "remote"
        ? resolvedWorkspaceRef
        : null
      : declaredRef,
    branchBase: runtime.link.branchBase ?? null,
    recommended: runtime.effective.parsed.recommended?.branch_base,
  });
  const baseBranch = selection.baseBranch ?? override?.branch ?? task.baseBranch ?? project.mainBranch;
  const explicitTargetBranch =
    selection.targetBranch ??
    selection.deliveryPolicy?.targetBranch ??
    task.targetBranch ??
    null;
  const isNonCodeReport = workspace !== "worktree";
  const branchContinuation = options?.branchContinuation
    ? assertValidBranchContinuationWitness(options.branchContinuation)
    : null;
  const [predecessor] = branchContinuation
    ? await db
        .select({ ownership: workspaces.ownershipKind, policy: runs.deliveryPolicySnapshot })
        .from(workspaces)
        .innerJoin(runs, eq(runs.id, workspaces.runId))
        .where(
          and(
            eq(workspaces.id, branchContinuation.predecessor.workspaceId),
            eq(workspaces.runId, branchContinuation.predecessor.runId),
            eq(workspaces.projectId, project.id),
          ),
        )
    : [];
  if (branchContinuation && (!predecessor || selection.relaunchOfRunId !== branchContinuation.predecessor.runId))
    throw launchRefusal("launch_settings_changed");
  const reportPolicy = { strategy: "merge", push: "never", trigger: "manual" } as const;
  // Reports inherit branch context, but an explicit Git effect cannot be fulfilled.
  const requestedPolicy = selection.deliveryPolicy;

  if (
    isNonCodeReport && requestedPolicy &&
    (requestedPolicy.strategy !== reportPolicy.strategy ||
      requestedPolicy.push !== reportPolicy.push ||
      requestedPolicy.trigger !== reportPolicy.trigger)
  )
    throw launchRefusal("delivery_policy_inconsistent", "PRECONDITION");
  const requireManualReview = Boolean(options?.assignedPrimary) &&
    !supportsDirectAgentAutomaticDelivery(project.sourceKind);
  const layeredDelivery = resolveLayeredDeliveryPolicy({
    projectDefault: project.deliveryPolicyDefault,
    projectPromotionMode: project.promotionMode,
    projectMainBranch: project.mainBranch,
    projectRestrictions: isNonCodeReport
      ? null
      : project.deliveryPolicyRestrictions,
    linkOverride: runtime.link.deliveryPolicyOverride,
    launchOverride: {
      ...(isNonCodeReport ? reportPolicy : selection.deliveryPolicy),
      ...(explicitTargetBranch !== null ? { targetBranch: explicitTargetBranch } : {}),
    },
    baseFallbackBranch: baseBranch,
    isDirectAgent: Boolean(options?.assignedPrimary),
    isBranchContinuation: branchContinuation !== null,
    isAddressedWorkspace: requireManualReview || predecessor?.ownership === "host_owned",
  });
  const deliveryPolicy = isNonCodeReport
    ? {
        ...reportPolicy,
        targetBranch: layeredDelivery.policy.targetBranch,
        targetBranchOrigin: layeredDelivery.origins.targetBranch,
        deliveryObligation: "non_code_report" as const,
      }
    : {
        ...deliveryPolicyForLaunch(layeredDelivery.policy, {
          requireManualBranchContinuation: branchContinuation !== null,
          requireManualReview,
        }),
        targetBranchOrigin: layeredDelivery.origins.targetBranch,
        deliveryObligation: "code_delivery" as const,
        // The original PR body already commits to this resolution decision.
        ...(branchContinuation?.predecessor.pr
          ? { resolvesTask: snapshotResolvesTask(predecessor?.policy) }
          : {}),
      };
  const targetBranch = deliveryPolicy.targetBranch;
  const executionPolicy =
    selection.executionPolicy ?? resolveAgentContextExecutionPolicy(runtime);

  const autoPromote = branchContinuation
    ? false
    : options?.assignedPrimary
      ? (selection.autoPromote ?? deliveryPolicy.trigger === "auto_on_ready")
      : (selection.autoPromote ?? true);

  if (options?.assignedPrimary) {
    assertAssignedPrimaryAgentDeliveryPolicy(deliveryPolicy, autoPromote);
  }

  assertNoBlindShip(executionPolicy);
  const {
    env: _environment,
    provider: _provider,
    ...identity
  } = runtime.resolution.runnerSnapshot;
  const executionHostId = selectedAgentHost(selection);
  const agentSnapshot: TaskAgentLaunchSnapshot = {
    version: 1,
    linkId: runtime.link.id,
    packageInstallId: runtime.effective.packageInstallId,
    definitionSha256: buildAgentActivitySnapshot(
      selection.agentId,
      runtime.effective,
    ).definitionSha256,
    configurationDigest: retryDigest(configuration),
    attachmentDigest: attachmentFormat === "legacy"
      ? checkedHelperDigest(inheritedHelperAttachmentDigest(runtime.link, additionalMcpRefs))
      : taskAgentAttachmentDigest(runtime.link, { additionalMcpRefs }),
    metadataDigest,
    selection: {
      ...(executionHostId ? { executionHostId } : {}),
      ...(selection.placement?.kind === "anyEligible" ? { placement: selection.placement } : {}),
      runnerId: selection.runnerId ?? null,
      workspace: selection.workspace ?? null,
    },
    packageContentDigest: await taskAgentPackageContentDigest(
      runtime.effective.installedPath,
    ),
    manifestDigest: retryDigest(runtime.effective.manifest),
    branchBase: baseBranch,
    workspaceRef: resolvedWorkspaceRef,
    project: {
      mainBranch: project.mainBranch,
      branchPrefix: project.branchPrefix,
    },
  };
  const authorization =
    source === "board" && !selection.relaunchOfRunId
      ? resolveOfflineAgentAuthority({
          projectId: project.id,
          agentId: selection.agentId,
          effective: runtime.effective,
          selectedSkillCount: runtime.link.selectedSkillPins?.length ?? 0,
          effectiveExternalMcps,
          runner: runtime.resolution.runnerSnapshot,
          workspace,
          packageContentDigest: agentSnapshot.packageContentDigest,
          attachmentDigest: agentSnapshot.attachmentDigest,
          configurationDigest: agentSnapshot.configurationDigest,
        })
      : null;
  const currentIsolationSettings = await readRunnerIsolationSettings(
    {
      projectId: project.id,
      runnerIds: [identity.id],
    },
    db,
  );
  let isolationDecision =
    authorization &&
    canCaptureTaskIsolation(currentIsolationSettings, identity.id) &&
    !(await projectNeedsDependencySetup(db, project.id))
      ? offlineAgentIsolationDecision(currentIsolationSettings, {
          slotKey: "default",
          runner: identity,
          workspace,
          authorization,
          executionPolicy,
        })
      : null;

  if (!isolationDecision) {
    isolationDecision =
      buildOptionalTaskIsolationCapture(currentIsolationSettings, {
        slots: [{ slotKey: "default", runnerId: identity.id }],
        authoritySource: [
          "optional-task-agent.v1",
          project.id,
          selection.agentId,
          workspace,
          agentSnapshot.definitionSha256,
        ],
      })?.slots[0] ?? null;
  }
  const settings = {
    version: 2 as const,
    kind: "agent" as const,
    workspace,
    agentId: selection.agentId,
    definitionSha256: agentSnapshot.definitionSha256,
    agentSnapshot,
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    packageInstallId: runtime.effective.packageInstallId,
    sessions: [
      {
        sessionName: "default",
        runnerId: runtime.resolution.runnerId,
        runnerResolutionTier: runtime.resolution.runnerResolutionTier,
        runnerSnapshot: identity,
        runnerConfigDigest: retryDigest(runtime.resolution.runnerSnapshot),
        ...(isolationDecision ? { isolationDecision } : {}),
      },
    ],
    ...(isolationDecision ? { isolationWorkspaceDecision: null } : {}),
    baseBranch,
    targetBranch,
    deliveryPolicy,
    executionPolicy,
    promotionMode: legacyPromotionModeFromStrategy(deliveryPolicy.strategy),
    autoPromote,
    brainContext: selection.brainContext ?? null,
    packageVersions: selection.packageVersions ?? {},
    relaunchSource: selection.relaunchOfRunId
      ? await captureConcurrentTaskLaunchRelaunchSource(db, {
          sourceRunId: selection.relaunchOfRunId,
          projectId: project.id,
          taskId: task.id,
        })
      : null,
    resolvedCapabilitySet: null,
    capabilityResolutionDigest: await agentTaskLaunchCapabilityDigest(
      db,
      project.id,
    ),
    taskSettingsDigest: retryDigest(taskLaunchSelectedConfiguration(task)),
  };

  if (
    (await agentTaskLaunchMetadataTokens(db, task, project, selection, options?.agentFiles))[attachmentFormat] !==
    metadataDigest
  )
    throw launchRefusal("launch_settings_changed");

  return {
    ...settings,
    resolutionToken: taskIsolationMetadataToken(
      agentResolutionToken(metadataDigest, agentSnapshot),
      isolationDecision ? { slots: [isolationDecision], workspace: null } : null,
    ),
  };
}

export async function agentTaskLaunchSettingsToken(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchRequest>,
  options?: Readonly<{ assignedPrimary?: boolean }>,
): Promise<string> {
  return (
    await resolveAgentTaskLaunchSettings(db, task, project, selection, options)
  ).resolutionToken;
}

/** A local reader without a workspace ref runs directly in the parent checkout. */
export async function assertTaskAgentParentCheckout(
  projectRepoPath: string,
  baseCommit: string,
): Promise<void> {
  if (
    (await resolveBaseCommit({ projectRepoPath, baseRef: "HEAD" })) !== baseCommit ||
    (await statusPorcelain({ worktreePath: projectRepoPath })).trim()
  )
    throw launchRefusal("launch_workspace_changed", "PRECONDITION");
}

/** The branch list must be complete and scoped to project-visible refs. */
export function taskLaunchBranchesVisible(
  branches: readonly string[],
  source: string,
  deliveryTarget?: string,
): boolean {
  return branches.includes(source) &&
    (deliveryTarget === undefined || branches.includes(deliveryTarget));
}

/** None has no repository requirement; automatic qualification evidence remains a separate real repository fact. */
export async function resolveTaskLaunchBase(
  db: Db,
  project: typeof projects.$inferSelect,
  settings: {
    workspace: "none" | "repo_read" | "worktree";
    baseBranch: string;
    targetBranch: string;
    agentSnapshot?: TaskAgentLaunchSnapshot;
    serverExecution?: TaskLaunchServerSourceSnapshot;
  },
  request: Partial<TaskLaunchRequest>,
  addressedHostId?: string,
  preservedSnapshotRef?: string | null,
  branchContinuation?: BranchContinuationWitnessV1 | null,
): Promise<{ baseCommit: string | null; currentBaseCommit: string | null }> {
  if (settings.workspace === "none") {
    if (request.baseCommit)
      throw launchRefusal("launch_agent_target_invalid", "CONFIG");

    return { baseCommit: null, currentBaseCommit: null };
  }
  // A read-only report has a source commit, but never writes to a delivery branch.
  const needsDeliveryTarget = settings.workspace === "worktree" && settings.targetBranch !== settings.baseBranch;
  const verifiedContinuation = branchContinuation
    ? assertValidBranchContinuationWitness(branchContinuation)
    : null;

  if (verifiedContinuation) {
    if (settings.targetBranch !== verifiedContinuation.target.branch) {
      throw new MaisterError(
        "CONFLICT",
        "Integration target branch changed after existing-branch continuation was previewed",
        { details: { reason: "target_branch_changed" } },
      );
    }
    if (settings.baseBranch === verifiedContinuation.published.branch) {
      throw new MaisterError(
        "PRECONDITION",
        "Preparation branch must stay separated from workspace baseBranch",
        { details: { reason: "ref_separation_violated" } },
      );
    }
  }
  if (addressedHostId) {
    const shared = settings.agentSnapshot?.sharedRoot;
    if (shared?.address) {
      if (addressedHostId !== shared.address.hostId)
        throw launchRefusal("shared_root_host_conflict", "PRECONDITION");
      if (request.baseCommit && request.baseCommit !== shared.baseCommit)
        throw launchRefusal("launch_settings_changed");
      return { baseCommit: shared.baseCommit, currentBaseCommit: shared.baseCommit };
    }
    const transport = await transportForSelectedHostId(db, addressedHostId);
    const visible = (baseBranch: string) =>
      assertAddressedScratchBaseVisible({
        db,
        projectId: project.id,
        viewerUserId: null,
        baseBranch,
      });
    if (verifiedContinuation) {
      await visible(verifiedContinuation.target.branch);
      const targetObs = await observeSelectedWorkspaceRevision(
        project.id,
        verifiedContinuation.target.branch,
        transport,
      );
      const prepObs = await resolveAddressedWorkspaceRevision(
        project.id,
        verifiedContinuation.preparation.ref,
        verifiedContinuation.preparation.commitSha,
        transport,
      );
      if (prepObs.commit.toLowerCase() !== verifiedContinuation.published.expectedPriorHead.toLowerCase()) {
        throw new MaisterError(
          "CONFLICT",
          "The published branch advanced after correction review",
          {
            details: {
              reason: "prior_head_changed",
              expectedPriorHead: verifiedContinuation.published.expectedPriorHead,
              observedRemoteHead: prepObs.commit,
            },
          },
        );
      }
      if (
        !prepObs.pinnedCommit ||
        prepObs.pinnedCommit.toLowerCase() !==
          verifiedContinuation.preparation.commitSha.toLowerCase()
      ) {
        throw new MaisterError(
          "CONFLICT",
          "Approved existing-branch preparation commit is unavailable on the assigned host",
          { details: { reason: "seed_preservation_unavailable" } },
        );
      }

      return {
        baseCommit: prepObs.pinnedCommit.toLowerCase(),
        currentBaseCommit: targetObs.toLowerCase(),
      };
    }
    if (request.baseCommit && preservedSnapshotRef) {
      const preservedObs = await resolveAddressedSnapshotRevision(
        project.id,
        preservedSnapshotRef,
        request.baseCommit,
        transport,
      );
      if (
        !preservedObs.pinnedCommit ||
        preservedObs.pinnedCommit.toLowerCase() !==
          request.baseCommit.toLowerCase()
      ) {
        throw new MaisterError(
          "PRECONDITION",
          "Preserved handoff seed commit is unavailable on the assigned host",
          { details: { reason: "seed_preservation_unavailable" } },
        );
      }
      const targetObs = await observeSelectedWorkspaceRevision(
        project.id,
        settings.baseBranch,
        transport,
      );
      return {
        baseCommit: preservedObs.pinnedCommit.toLowerCase(),
        currentBaseCommit: targetObs.toLowerCase(),
      };
    }
    const observeBase = async (ref: string) => {
      await visible(ref);
      const base = await resolveAddressedWorkspaceRevision(project.id, ref, request.baseCommit, transport);
      if (request.baseCommit && !base.pinnedCommit)
        throw new MaisterError("ACP_PROTOCOL", "The supervisor did not verify the requested base commit");
      return { baseCommit: base.pinnedCommit ?? base.commit, currentBaseCommit: base.commit };
    };
    if (needsDeliveryTarget) {
      await visible(settings.targetBranch);
      await observeSelectedWorkspaceRevision(project.id, settings.targetBranch, transport);
    }
    const workspaceRef = settings.workspace === "repo_read" && settings.agentSnapshot?.workspaceRef;
    if (!workspaceRef) return observeBase(settings.baseBranch);
    let observed: Awaited<ReturnType<typeof observeBase>> | undefined;
    await resolveWorkspaceRefCommittish(db, {
      agentId: request.agentId ?? "",
      projectId: project.id,
      workspaceRef,
      trigger: settings.serverExecution
        ? storedTaskAgentLaunchTrigger(settings.serverExecution)
        : { source: "manual" },
      observeRevision: async (ref) => {
        observed = await observeBase(ref);
        return observed.baseCommit;
      },
    });
    if (!observed) throw launchRefusal("launch_target_unavailable", "PRECONDITION");
    return observed;
  }
  const gitSource = {
    db,
    projectId: project.id,
    repoPath: requireLocalProjectPath(project.repoPath, "tasks/launch-agent-resolution"),
    viewerUserId: null,
  };
  const branches = await listVisibleProjectBranches(gitSource);

  if (!taskLaunchBranchesVisible(
    branches, settings.baseBranch, needsDeliveryTarget ? settings.targetBranch : undefined,
  ))
    throw launchRefusal("launch_target_unavailable", "PRECONDITION");
  const currentBaseCommit = await resolveVisibleProjectBase(
    gitSource,
    settings.workspace === "repo_read" && settings.agentSnapshot
      ? (settings.agentSnapshot.workspaceRef ?? settings.baseBranch)
      : settings.baseBranch,
    "origin",
  );
  const sharedSeed = settings.agentSnapshot?.sharedRoot?.baseCommit;

  if (sharedSeed && request.baseCommit && request.baseCommit !== sharedSeed)
    throw launchRefusal("launch_settings_changed");
  const selectedCommit = sharedSeed ?? request.baseCommit;
  const projectRepoPath = requireLocalProjectPath(
    project.repoPath,
    "tasks/launch-agent-resolution",
  );
  let baseCommit: string;

  if (verifiedContinuation) {
    const liveHead = await remoteBranchHead({
      projectRepoPath,
      remote: verifiedContinuation.preparation.remote,
      branch: verifiedContinuation.published.branch,
    });

    if (
      !liveHead ||
      liveHead.toLowerCase() !==
        verifiedContinuation.preparation.commitSha.toLowerCase()
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Approved existing-branch preparation head changed on remote before preparation",
        {
          details: {
            reason: liveHead ? "prior_head_changed" : "target_ref_missing",
            expectedPriorHead: verifiedContinuation.preparation.commitSha,
            observedRemoteHead: liveHead,
          },
        },
      );
    }

    let resolvedCommit = await resolveBaseCommit({
      projectRepoPath,
      baseRef: verifiedContinuation.preparation.commitSha,
    }).catch(() => null);

    if (!resolvedCommit) {
      await fetchRemote({
        projectRepoPath,
        name: verifiedContinuation.preparation.remote,
      });
      resolvedCommit = await resolveBaseCommit({
        projectRepoPath,
        baseRef: verifiedContinuation.preparation.commitSha,
      }).catch(() => null);
    }

    if (
      !resolvedCommit ||
      resolvedCommit.toLowerCase() !==
        verifiedContinuation.preparation.commitSha.toLowerCase()
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Approved existing-branch preparation commit could not be resolved locally",
        { details: { reason: "seed_preservation_unavailable" } },
      );
    }

    baseCommit = resolvedCommit.toLowerCase();
  } else if (selectedCommit && preservedSnapshotRef) {
    let resolvedRefSha: string;

    try {
      resolvedRefSha = await resolveBaseCommit({
        projectRepoPath,
        baseRef: preservedSnapshotRef,
      });
    } catch {
      throw new MaisterError(
        "PRECONDITION",
        "Preserved return seed ref is no longer reachable in the repository",
        { details: { reason: "seed_preservation_unavailable" } },
      );
    }
    if (resolvedRefSha.toLowerCase() !== selectedCommit.toLowerCase()) {
      throw new MaisterError(
        "PRECONDITION",
        "Preserved return seed ref no longer matches the reviewed commit",
        { details: { reason: "seed_preservation_unavailable" } },
      );
    }
    baseCommit = resolvedRefSha.toLowerCase();
  } else {
    baseCommit = selectedCommit
      ? await assertBaseCommitReachable({
          projectRepoPath,
          baseRef: settings.baseBranch,
          baseCommit: selectedCommit,
          preferRemote: "origin",
        })
      : currentBaseCommit;
  }

  if (
    settings.workspace === "repo_read" &&
    settings.agentSnapshot &&
    !settings.agentSnapshot.workspaceRef
  )
    await assertTaskAgentParentCheckout(projectRepoPath, baseCommit);

  return { baseCommit, currentBaseCommit };
}

/** Qualification evidence is independent of a repository-less execution workspace. */
export async function resolveTaskLaunchAutomaticEvidenceCommit(
  db: Db,
  project: typeof projects.$inferSelect,
  taskId: string,
  addressedHostId?: string | null,
): Promise<string> {
  const qualification = await loadTaskQualificationInput(
    db,
    project.id,
    taskId,
  );

  if (addressedHostId) {
    await assertAddressedScratchBaseVisible({
      db,
      projectId: project.id,
      viewerUserId: null,
      baseBranch: qualification.target,
    });
    return observeSelectedWorkspaceRevision(
      project.id,
      qualification.target,
      await transportForSelectedHostId(db, addressedHostId),
    );
  }

  return resolveBaseCommit({
    projectRepoPath: requireLocalProjectPath(project.repoPath, "tasks/launch-agent-resolution"),
    baseRef: qualification.target,
    preferRemote: "origin",
  });
}
