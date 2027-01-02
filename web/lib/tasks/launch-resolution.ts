import "server-only";

import type { TaskAgentFiles } from "./launch-agent-files";
import {
  bindTaskLaunchPlacementToken,
  resolveTaskLaunchPlacement,
} from "@/lib/execution-host/project-preference";
import { projectFlowSetupOwner } from "@/lib/execution-host/selected-endpoint";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";
import type { TaskLaunchServerSourceSnapshot } from "./launch-server-source";
import type { Db } from "@/lib/execution-host/db";
import type {
  FlowRunnerDraft,
  TaskLaunchRequest,
  TaskLaunchV2Request,
} from "./launch-schema";
import type { TaskLaunchSettingsV2Snapshot } from "./launch-types";
import type { ResolvedAgentLaunchSettings } from "./launch-agent-resolution";
import type { TaskLaunchFlowAssetsSnapshot } from "./launch-flow-assets";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";
import type { PackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";

import { and, eq, isNull } from "drizzle-orm";

import { normalizePublicationOrigin } from "../../../runtime/workspace-publication";

import { captureConcurrentTaskLaunchRelaunchSource } from "./launch-continuation";
import { canCaptureTaskIsolation, flowIsolationPreviewSlots, taskIsolationRevisionFence, type TaskIsolationPreviewSlot } from "./launch-isolation";
import { resolveTaskLaunchCapabilities } from "./launch-capabilities";
import { selectedTaskLaunchRevision } from "./launch-package-selection";
import { captureTaskLaunchFlowAssets } from "./launch-flow-assets";
import { taskIsolationMetadataToken } from "./launch-isolation-capture";
import {
  agentTaskLaunchMetadataToken,
  agentTaskLaunchSettingsToken,
  resolveAgentTaskLaunchSettings,
  resolveServerAgentTaskLaunchSettings,
  taskAgentIsolationCapture,
} from "./launch-agent-resolution";
import { resolveAssignedTaskLaunchSelection } from "./launch-target-assignment";

import {
  readFlowRunnerBinding,
  requireReadyDeclaredFlowRunner,
} from "@/lib/acp-runners/declared-flow-runner";
import { assertProjectFlowCapabilities } from "@/lib/flows/project-capability-refs";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import { offlineAgentIsolationDecision } from "@/lib/execution-isolation/agent-authority";
import { hasWorkspaceCommands } from "@/lib/execution-isolation/offline-commands";
import {
  effectiveOfflineFlowSessionName,
  offlineWorkspaceDecision,
  resolveFlowNodePlatformMcp,
  resolveOfflineFlowAuthority,
  resolveProjectApprovedHttpMcps,
} from "@/lib/execution-isolation/flow-authority";
import {
  approvedEgressFromSettings,
  isApprovedOfflineNetworkPolicy,
} from "@/lib/execution-isolation/policy-helpers";
import { buildOptionalTaskIsolationCapture } from "@/lib/execution-isolation/optional-capture";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import { eligibleProjectImport } from "@/lib/project-dependencies/eligible-imports";
import {
  capabilityImports,
  executionHosts,
  flows,
  flowRevisions,
  projects,
  tasks,
  platformRuntimeSettings,
} from "@/lib/db/schema";
import {
  loadFlowRunnerBindings,
  loadProjectRunnerCatalog,
} from "@/lib/acp-runners/catalog";
import {
  inspectFlowRunners,
  type FlowRunnerInspection,
} from "@/lib/acp-runners/flow-preflight";
import { flowLaunchAutoPromote } from "@/lib/runs/delivery-trigger";
import { assertFlowStaticEnforcement } from "@/lib/acp-runners/enforcement-preflight";
import { runnerAdmissionError } from "@/lib/flows/runner-admission-error";
import { resolveConsensusAgentSlots } from "@/lib/flows/graph/consensus/agent-slots";
import { classifyStoredFlowManifest, parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { resolveFlowRef } from "@/lib/flows/resolve-flow-ref";
import { assertFlowLaunchable, evaluateFlowLaunchability } from "@/lib/flows/launchability-gate";
import {
  assertDeliveryPolicyRestrictions,
  resolveFlowDeliveryPolicy,
  legacyPromotionModeFromStrategy,
  strategyFromLegacyPromotionMode,
} from "@/lib/runs/delivery-policy";
import {
  resolveExecutionPolicy,
  assertNoBlindShip,
  autonomousCompletionFromSnapshot,
} from "@/lib/runs/execution-policy";
import {
  completionSettingsSchema,
  type CompletionGrant,
} from "@/lib/auto-promotion/completion-policy";
import {
  evaluationFlowInstall,
  resolvePinnedFlowRevisionForRefId,
} from "@/lib/packages/pin";
import { resolveAgentExecutionPolicy } from "@/lib/agents/execution-policy";
import { applyDefaultBudgetForUnattended } from "@/lib/runs/budget-default";
import {
  launchRefusal,
  taskLaunchSelectedConfiguration,
} from "./launch-refusal";
import { retryDigest } from "@/lib/agents/retry-digest";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { preparePackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";

export { launchRefusal, taskLaunchSelectedConfiguration };

/** Reuse the project's UUID/ref contract, including its documented deterministic UUID precedence. */
export async function resolveTaskLaunchFlow(
  db: Db,
  projectId: string,
  selector: string,
  evaluationRevisionId?: string,
): Promise<typeof flows.$inferSelect> {
  const resolved = await resolveFlowRef(
    projectId,
    selector,
    db,
    null,
    evaluationRevisionId,
  );

  if (!resolved.ok) throw launchRefusal("flow_unavailable", "PRECONDITION");
  const [flow] = await db
    .select()
    .from(flows)
    .where(and(eq(flows.id, resolved.flowId), eq(flows.projectId, projectId)));

  if (!flow) throw launchRefusal("flow_unavailable", "PRECONDITION");

  return flow;
}

export function taskLaunchConfiguration(
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
): object {
  return {
    version: 1,
    task: {
      flowId: task.flowId,
      runnerId: task.runnerId,
      baseBranch: task.baseBranch,
      targetBranch: task.targetBranch,
      promotionMode: task.promotionMode,
      executionPolicy: task.executionPolicy,
    },
    project: {
      mainBranch: project.mainBranch,
      defaultRunnerId: project.defaultRunnerId,
      promotionMode: project.promotionMode,
      deliveryPolicy: project.deliveryPolicyDefault,
      ...(project.deliveryPolicyRestrictions
        ? { deliveryPolicyRestrictions: project.deliveryPolicyRestrictions }
        : {}),
      executionPolicy: project.executionPolicyDefault,
    },
  };
}

async function readTaskLaunchMetadataFlow(
  db: Db,
  projectId: string,
  taskFlowId: string | null,
  selection: Partial<TaskLaunchRequest>,
  serverSource?: TaskLaunchServerSourceSnapshot,
) {
  const selectedFlowId =
    serverSource?.execution.flowId ?? selection.flowId ?? taskFlowId;
  const flow = selectedFlowId
    ? await resolveTaskLaunchFlow(
        db,
        projectId,
        selectedFlowId,
        serverSource?.execution.evaluationFlowRevisionId,
      )
    : null;
  const selected = flow
    ? await selectedTaskLaunchRevision(db, projectId, flow, selection)
    : null;
  const execution = serverSource?.execution;
  const pinned =
    flow && execution?.packagePin
      ? await resolvePinnedFlowRevisionForRefId(db, {
          flowRowId: flow.id,
          flowRefId: flow.flowRefId,
          packageInstallId: execution.packagePin.packageInstallId,
        })
      : null;
  const pinnedRevisionId =
    execution?.evaluationFlowRevisionId ??
    execution?.scheduledFlowRevisionId ??
    pinned?.id;
  const [controlledRevision] = pinnedRevisionId
    ? await db
        .select()
        .from(flowRevisions)
        .where(eq(flowRevisions.id, pinnedRevisionId))
    : [];
  const effectiveRevision = pinnedRevisionId
    ? controlledRevision
    : selected?.revision;
  const evaluationInstallId =
    execution?.evaluationFlowRevisionId &&
    flow?.packageInstallId &&
    effectiveRevision
      ? await evaluationFlowInstall(db, flow, effectiveRevision)
      : null;
  if (
    execution?.evaluationFlowRevisionId &&
    flow?.packageInstallId &&
    !evaluationInstallId
  )
    throw launchRefusal("flow_unavailable", "PRECONDITION");
  const effectivePackageInstallId =
    evaluationInstallId ??
    execution?.packagePin?.packageInstallId ??
    selected?.packageInstallId;

  return {
    flow,
    selected,
    effectiveRevision,
    effectivePackageInstallId,
  };
}

/** Capture package bytes before the preview's read-only snapshot begins. */
export async function prepareTaskLaunchPreviewPackageDelivery(
  db: Db,
  projectId: string,
  selection: Partial<TaskLaunchRequest> & { taskId: string },
  captureDelivery: PackageDeliveryCapture,
): Promise<void> {
  const [task] = await db
    .select({ flowId: tasks.flowId })
    .from(tasks)
    .where(and(eq(tasks.id, selection.taskId), eq(tasks.projectId, projectId)));

  if (!task) throw launchRefusal("launch_settings_changed");
  const { selected } = await readTaskLaunchMetadataFlow(
    db,
    projectId,
    task.flowId,
    selection,
  );
  const revision = selected?.revision;

  if (revision)
    await resolveTaskLaunchCapabilities(
      db,
      {
        projectId,
        flowRevisionId: revision.id,
        flowSource: revision.source,
        flowPackageInstallId: selected.packageInstallId,
        flowManifest: revision.manifest,
      },
      captureDelivery,
    );
}

/** Read-only config fence, including the current immutable Flow and runner identities. */
export async function taskLaunchSettingsMetadataToken(
  db: Db,
  taskId: string,
  selection: Partial<TaskLaunchRequest> = {},
  captureDelivery?: PackageDeliveryCapture,
  serverSource?: TaskLaunchServerSourceSnapshot,
  options?: TaskLaunchPreviewAuthority,
): Promise<string> {
  const [row] = await db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));

  if (!row) throw launchRefusal("launch_task_missing", "PRECONDITION");
  const targetResolution = await resolveAssignedTaskLaunchSelection(
    db,
    row.task,
    selection,
    { serverSource, helperAuxiliary: options?.helperAuxiliary, agentFiles: options?.agentFiles },
  );
  const effectiveSelection = targetResolution.effectiveSelection;

  if (effectiveSelection.agentId && !serverSource?.execution.flowId)
    return agentTaskLaunchSettingsToken(
      db,
      row.task,
      row.project,
      effectiveSelection,
      { assignedPrimary: targetResolution.isAssignedPrimaryAgent },
    );
  const { flow, effectiveRevision, effectivePackageInstallId } =
    await readTaskLaunchMetadataFlow(
      db,
      row.project.id,
      row.task.flowId,
      effectiveSelection,
      serverSource,
    );
  const revision = effectiveRevision;
  const catalog = await loadProjectRunnerCatalog(db, row.project, {
    executionHostId: selection.executionHostId,
  });
  const [runtime] = await db
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const bindings = revision
    ? await loadFlowRunnerBindings(db, row.project.id, revision.id)
    : [];
  const flowRunner = flow ? await readFlowRunnerBinding(db, flow.id) : null;
  const capabilities = revision
    ? await resolveTaskLaunchCapabilities(
        db,
        {
          projectId: row.project.id,
          flowRevisionId: revision.id,
          flowSource: revision.source,
          flowPackageInstallId: effectivePackageInstallId ?? null,
          flowManifest: revision.manifest,
        },
        captureDelivery,
      )
    : null;

  return retryDigest({
    configuration: taskLaunchConfiguration(row.task, row.project),
    relaunchSource: selection.relaunchOfRunId
      ? await captureConcurrentTaskLaunchRelaunchSource(db, {
          sourceRunId: selection.relaunchOfRunId,
          projectId: row.project.id,
          taskId: row.task.id,
        })
      : null,
    flow: flow
      ? {
          id: flow.id,
          revision: revision?.id ?? null,
          manifestDigest: revision ? retryDigest(revision.manifest) : null,
          state: flow.enablementState,
          packageInstallId: effectivePackageInstallId ?? null,
        }
      : null,
    revisionRunner: revision?.defaultRunnerId ?? null,
    capabilityResolutionDigest:
      capabilities?.capabilityResolutionDigest ?? null,
    runtimeRunner: runtime?.defaultRunnerId ?? null,
    flowRunner: flowRunner?.defaultRunnerId ?? null,
    ...(await taskIsolationRevisionFence(db, row.project.id, catalog.map(({ id }) => id))),
    bindings: [...bindings].sort((a, b) => a.slotKey.localeCompare(b.slotKey)),
    runners: catalog
      .map((runner) => ({ id: runner.id, digest: retryDigest(runner) }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  });
}

export function draftLaunchSettingsMetadataToken(
  legacyToken: string,
  draft: FlowRunnerDraft,
  inspection: FlowRunnerInspection,
): string {
  return retryDigest({
    legacyToken,
    draft,
    slots: [...inspection.sessions, ...inspection.consensus].map((slot) => ({
      key: slot.slotKey,
      runner:
        slot.status === "resolved"
          ? retryDigest(slot.resolution.runnerSnapshot)
          : null,
      tier:
        slot.status === "resolved"
          ? slot.resolution.runnerResolutionTier
          : null,
    })),
  });
}

export function composeTaskLaunchSettingsToken(
  metadataToken: string,
  flowAssets: TaskLaunchFlowAssetsSnapshot | null,
): string {
  return retryDigest({ version: 1, metadataToken, flowAssets });
}

type TaskLaunchPreviewAuthority = Readonly<{
  helperAuxiliary?: boolean;
  attachmentFormat?: "legacy" | "current";
  agentFiles?: TaskAgentFiles;
  branchContinuation?: BranchContinuationWitnessV1 | null;
}>;

/** Preview includes the actual directory identity; filesystem access stays outside the acceptance transaction. */
export async function taskLaunchSettingsPreview(
  db: Db,
  taskId: string,
  selection: Partial<TaskLaunchRequest> = {},
  options?: TaskLaunchPreviewAuthority,
) {
  const { metadataToken, project, isolationSlots, isolationFlowRevisionId } = await taskLaunchPolicyNeutralPreview(db, taskId, selection, undefined, options);
  const placement = await resolveTaskLaunchPlacement(db, project, selection.executionHostId);
  return { metadataToken, placement, projectId: project.id, isolationSlots, isolationFlowRevisionId };
}

/** Recheck the SQL-owned rows without reopening the already prepared agent package. */
export async function taskLaunchPolicyRawMetadataToken(
  db: Db,
  taskId: string,
  selection: Partial<TaskLaunchRequest>,
  serverSource?: TaskLaunchServerSourceSnapshot,
  options?: TaskLaunchPreviewAuthority,
): Promise<string> {
  const [row] = await db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(eq(tasks.id, taskId));

  if (!row) throw launchRefusal("launch_task_missing", "PRECONDITION");
  const targetResolution = await resolveAssignedTaskLaunchSelection(
    db,
    row.task,
    selection,
    { serverSource, helperAuxiliary: options?.helperAuxiliary, agentFiles: options?.agentFiles },
  );
  const effectiveSelection = targetResolution.effectiveSelection;

  if (!effectiveSelection.agentId || serverSource?.execution.flowId)
    return taskLaunchSettingsMetadataToken(
      db,
      taskId,
      effectiveSelection,
      undefined,
      serverSource,
      options,
    );

  return agentTaskLaunchMetadataToken(
    db,
    row.task,
    row.project,
    effectiveSelection,
    options?.agentFiles,
  );
}

async function resolveFlowWorkspacePlacement(
  db: Db,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
): Promise<
  Readonly<{
    effectiveHostId: string | null;
    autoPlacement: boolean;
    hostPreparesWorkspace: boolean;
  }>
> {
  const placement = selection.placement;
  const effectiveHostId =
    placement?.kind === "pinned"
      ? placement.executionHostId
      : placement?.kind === "anyEligible"
        ? null
        : (selection.executionHostId ?? project.defaultExecutionHostId ?? null);
  const autoPlacement =
    placement?.kind === "anyEligible" ||
    (!placement &&
      !selection.executionHostId &&
      !project.defaultExecutionHostId &&
      project.executionHostAutoPlacement);
  let hostPreparesWorkspace: boolean;
  if (project.sourceKind === "remote" || autoPlacement) {
    hostPreparesWorkspace = true;
  } else if (effectiveHostId) {
    const [selectedHost] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, effectiveHostId))
      .limit(1);
    hostPreparesWorkspace = selectedHost
      ? usesHostWorkspacePreparation(selectedHost)
      : projectFlowSetupOwner(project.id, project) === "selectedHost";
  } else {
    hostPreparesWorkspace =
      projectFlowSetupOwner(project.id, project) === "selectedHost";
  }

  return { effectiveHostId, autoPlacement, hostPreparesWorkspace };
}

function manifestDeclaresMcps(manifest: FlowYamlV1): boolean {
  if (manifest.mcps?.length) return true;
  return manifest.nodes.some((node) => {
    const settings = node.settings;
    if (!settings || typeof settings !== "object" || !("mcps" in settings))
      return false;
    const mcps = (settings as { mcps?: unknown }).mcps;
    return mcps !== undefined && mcps !== null;
  });
}

export async function taskLaunchPolicyNeutralPreview(
  db: Db,
  taskId: string,
  selection: Partial<TaskLaunchV2Request> = {},
  serverSource?: TaskLaunchServerSourceSnapshot,
  options?: TaskLaunchPreviewAuthority,
) {
  const [row] = await db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));

  if (!row) throw launchRefusal("launch_task_missing", "PRECONDITION");
  const { task, project } = row;
  const targetResolution = await resolveAssignedTaskLaunchSelection(
    db,
    task,
    selection,
    {
      serverSource,
      placementPolicy: selection.placement,
      agentFiles: options?.agentFiles,
      helperAuxiliary: options?.helperAuxiliary,
    },
  );
  const effectiveSelection = targetResolution.effectiveSelection;

  if (effectiveSelection.agentId && !serverSource?.execution.flowId) {
    const settings = serverSource
      ? await resolveServerAgentTaskLaunchSettings(
          db,
          task,
          project,
          effectiveSelection,
          serverSource,
          {
            assignedPrimary: targetResolution.isAssignedPrimaryAgent,
            attachmentFormat: options?.attachmentFormat,
            agentFiles: options?.agentFiles,
            branchContinuation: options?.branchContinuation,
          },
        )
      : await resolveAgentTaskLaunchSettings(
          db,
          task,
          project,
          effectiveSelection,
          {
            assignedPrimary: targetResolution.isAssignedPrimaryAgent,
            attachmentFormat: options?.attachmentFormat,
            agentFiles: options?.agentFiles,
            branchContinuation: options?.branchContinuation,
          },
        );
    const isolationSlots = settings.sessions.map((session): TaskIsolationPreviewSlot => ({
      slotKey: session.sessionName,
      runner: session.runnerSnapshot,
      workspace: settings.workspace,
      decision: session.isolationDecision,
    }));

    return {
      metadataToken: settings.resolutionToken,
      rawMetadata: settings.agentSnapshot.metadataDigest,
      project,
      task,
      resolvedAgentId: effectiveSelection.agentId,
      resolvedWorkspace: settings.workspace,
      resolvedAgentBase: settings.baseBranch,
      resolvedAgentDeliveryPolicy: settings.deliveryPolicy,
      resolvedFlowId: null,
      isolationSlots,
      isolationFlowRevisionId: undefined,
      isolationCapture: taskAgentIsolationCapture(settings),
      isolationFlowAssets: null,
    };
  }
  const metadataToken = await taskLaunchSettingsMetadataToken(
    db,
    taskId,
    selection,
    undefined,
    serverSource,
    options,
  );
  const { flow, effectiveRevision, effectivePackageInstallId } =
    await readTaskLaunchMetadataFlow(
      db,
      task.projectId,
      task.flowId,
      selection,
      serverSource,
    );
  const assets = effectiveRevision
    ? await captureTaskLaunchFlowAssets(db, {
        flowRevisionId: effectiveRevision.id,
      })
    : null;
  const {
    slots: isolationSlots,
    capture: isolationCapture,
    inspection,
  } = await taskFlowIsolationPreview(
    db,
    task,
    project,
    selection,
    flow,
    effectiveRevision,
    effectivePackageInstallId,
    assets,
    serverSource,
  );
  const isolatedToken = taskIsolationMetadataToken(
    metadataToken,
    isolationCapture,
  );
  const baseToken =
    selection.flowRunnerDraft && inspection
      ? draftLaunchSettingsMetadataToken(
          isolatedToken,
          selection.flowRunnerDraft,
          inspection,
        )
      : isolatedToken;

  return {
    metadataToken: composeTaskLaunchSettingsToken(baseToken, assets),
    rawMetadata: metadataToken,
    project,
    task,
    resolvedAgentId: null,
    resolvedWorkspace: "worktree" as const,
    resolvedAgentBase: null,
    resolvedAgentDeliveryPolicy: null,
    resolvedFlowId: flow?.id ?? null,
    isolationSlots,
    isolationFlowRevisionId: effectiveRevision?.id,
    isolationCapture,
    isolationFlowAssets: assets,
  };
}

async function taskFlowIsolationPreview(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  flow: typeof flows.$inferSelect | null,
  revision: typeof flowRevisions.$inferSelect | null | undefined,
  packageInstallId: string | null | undefined,
  flowAssets: TaskLaunchFlowAssetsSnapshot | null,
  serverSource?: TaskLaunchServerSourceSnapshot | null,
): Promise<{
  slots: readonly TaskIsolationPreviewSlot[];
  capture: StoredIsolationCapture | null;
  inspection: FlowRunnerInspection | null;
}> {
  const [runtime] = await db
    .select({ defaultRunnerId: platformRuntimeSettings.defaultRunnerId })
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const { effectiveHostId, autoPlacement, hostPreparesWorkspace } =
    await resolveFlowWorkspacePlacement(db, project, selection);
  const catalog = await loadProjectRunnerCatalog(
    db,
    {
      sourceKind: project.sourceKind,
      defaultExecutionHostId: effectiveHostId,
      executionHostAutoPlacement: autoPlacement,
    },
    { executionHostId: effectiveHostId },
  );
  const stored = revision
    ? classifyStoredFlowManifest(revision.manifest)
    : null;
  if (flow && revision && stored?.compatible) {
    const binding = await readFlowRunnerBinding(db, flow.id);
    const inspection = inspectFlowRunners({
      manifest: stored.manifest,
      bindings: await loadFlowRunnerBindings(db, project.id, revision.id),
      draft: selection.flowRunnerDraft,
      taskRunnerId: task.runnerId,
      sessionRunnerOverrides: serverSource?.execution.sessionRunnerOverrides,
      launchOverrideRunnerId: selection.runnerId,
      projectFlow: { defaultRunnerId: binding?.defaultRunnerId },
      platformFlow: { defaultRunnerId: revision.defaultRunnerId },
      project: { defaultRunnerId: project.defaultRunnerId },
      platform: { defaultRunnerId: runtime?.defaultRunnerId ?? null },
      runners: catalog,
    });
    const agentRoles = hostPreparesWorkspace
      ? await resolveConsensusAgentSlots(
          db,
          stored.manifest,
          project.id,
          task.id,
          catalog,
        )
      : [];
    const approvedHttpMcpRefs = manifestDeclaresMcps(stored.manifest)
      ? await (async () => {
          const check = await resolveProjectApprovedHttpMcps(
            db,
            project.id,
            stored.manifest,
            null,
          );
          return check.ok
            ? new Set(check.httpMcps.map((entry) => entry.refId))
            : undefined;
        })()
      : undefined;

    const slots = flowIsolationPreviewSlots(stored.manifest, inspection, {
      ...(approvedHttpMcpRefs ? { approvedHttpMcpRefs } : {}),
      ...(agentRoles.length > 0 ? { extraConsensus: agentRoles } : {}),
    });
    let capture =
      !serverSource &&
      flowAssets &&
      !packageInstallId &&
      inspection.consensus.length === 0 &&
      agentRoles.length === 0
        ? await offlineFlowIsolationCapture(db, {
            project,
            flow,
            revision,
            flowAssets,
            selection,
            inspection,
            manifest: stored.manifest,
            executionPolicy: flowLaunchExecutionPolicy(
              task,
              project,
              selection,
            ),
            readCapabilities: async () =>
              (
                await resolveTaskLaunchCapabilities(db, {
                  projectId: project.id,
                  flowRevisionId: revision.id,
                  flowSource: revision.source,
                  flowPackageInstallId: null,
                  flowManifest: revision.manifest,
                })
              ).resolvedCapabilitySet,
          })
        : null;

    if (!capture) {
      capture = await optionalTaskFlowIsolationCapture(db, {
        projectId: project.id,
        flowId: flow.id,
        revisionId: revision.id,
        slots: slots
          .filter(
            (
              slot,
            ): slot is TaskIsolationPreviewSlot & {
              runner: NonNullable<TaskIsolationPreviewSlot["runner"]>;
            } => slot.runner !== null,
          )
          .map((slot) => ({
            slotKey: slot.slotKey,
            runnerId: slot.runner.id,
          })),
        expectedSlotCount: slots.length,
      });
    }

    return {
      slots: capture
        ? slots.map((slot, index) => ({
            ...slot,
            ...(capture.slots[index]
              ? {
                  slotKey: capture.slots[index].slot,
                  decision: capture.slots[index],
                }
              : {}),
            ...(index === 0 ? { workspaceDecision: capture.workspace } : {}),
          }))
        : slots,
      capture,
      inspection,
    };
  }
  const runnerId =
    selection.runnerId ??
    task.runnerId ??
    project.defaultRunnerId ??
    runtime?.defaultRunnerId;

  return {
    slots: [
      {
        slotKey: "default",
        runner: catalog.find(({ id }) => id === runnerId) ?? null,
        workspace: "worktree",
      },
    ],
    capture: null,
    inspection: null,
  };
}

function flowLaunchExecutionPolicy(
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  source?: TaskLaunchServerSourceSnapshot | null,
): ResolvedFlowLaunchSettings["executionPolicy"] {
  const base = resolveExecutionPolicy({
    launchOverride: selection.executionPolicy,
    taskDefault: task.executionPolicy,
    projectDefault: project.executionPolicyDefault,
  });
  const overlay = source?.execution.agentPolicyOverlay;

  return applyDefaultBudgetForUnattended(
    overlay
      ? resolveAgentExecutionPolicy({ instanceOverride: overlay, base })
      : base,
  );
}

async function optionalTaskFlowIsolationCapture(
  db: Db,
  input: Readonly<{
    projectId: string;
    flowId: string;
    revisionId: string;
    slots: readonly Readonly<{ slotKey: string; runnerId: string }>[];
    expectedSlotCount: number;
  }>,
): Promise<StoredIsolationCapture | null> {
  if (
    input.slots.length === 0 ||
    input.slots.length !== input.expectedSlotCount
  )
    return null;
  const runnerIds = [...new Set(input.slots.map((s) => s.runnerId))];
  const settings = await readRunnerIsolationSettings(
    { projectId: input.projectId, runnerIds },
    db,
  );

  return buildOptionalTaskIsolationCapture(settings, {
    slots: input.slots,
    authoritySource: [
      "optional-task-flow.v1",
      input.projectId,
      input.flowId,
      input.revisionId,
      input.slots.map((s) => [s.slotKey, s.runnerId]),
    ],
  });
}

async function offlineFlowIsolationCapture(
  db: Db,
  input: Readonly<{
    project: typeof projects.$inferSelect;
    flow: typeof flows.$inferSelect;
    revision: typeof flowRevisions.$inferSelect;
    flowAssets: TaskLaunchFlowAssetsSnapshot;
    manifest: FlowYamlV1;
    selection: Partial<TaskLaunchV2Request>;
    inspection: FlowRunnerInspection;
    executionPolicy: ResolvedFlowLaunchSettings["executionPolicy"];
    readCapabilities: () => Promise<
      ResolvedFlowLaunchSettings["resolvedCapabilitySet"]
    >;
  }>,
): Promise<StoredIsolationCapture | null> {
  const { project, flow, revision, selection, inspection } = input;
  const [session] = inspection.sessions;
  if (
    inspection.sessions.length !== 1 ||
    inspection.consensus.length ||
    session?.status !== "resolved" ||
    session.sessionName !== "default" ||
    flow.enabledRevisionId !== revision.id ||
    !evaluateFlowLaunchability(flow, revision).ok ||
    selection.relaunchOfRunId ||
    selection.flowRunnerDraft ||
    selection.brainContext ||
    selection.allowFlowPublication ||
    Object.keys(selection.packageVersions ?? {}).length
  )
    return null;

  const { runnerSnapshot: runner } = session.resolution;
  const settings = await readRunnerIsolationSettings(
    { projectId: project.id, runnerIds: [runner.id] },
    db,
  );
  if (
    !canCaptureTaskIsolation(settings, runner.id) ||
    (await projectNeedsDependencySetup(db, project.id))
  )
    return null;
  const [bundle] = await db
    .select({ id: capabilityImports.id })
    .from(capabilityImports)
    .where(eligibleProjectImport(project.id))
    .limit(1);
  if (bundle) return null;
  const resolvedCapabilitySet = await input.readCapabilities();
  const httpMcpCheck = await resolveProjectApprovedHttpMcps(
    db,
    project.id,
    input.manifest,
    resolvedCapabilitySet,
  );

  if (!httpMcpCheck.ok) return null;
  const egress = approvedEgressFromSettings(settings, runner.id);

  const platformMcp = await resolveFlowNodePlatformMcp(db, {
    projectId: project.id,
    manifest: input.manifest,
    platformPolicy: settings.platform.policy,
  });

  const effectiveSessionName = effectiveOfflineFlowSessionName(
    input.manifest,
    resolvedCapabilitySet,
  );

  const authorization = resolveOfflineFlowAuthority({
    projectId: project.id,
    flowId: flow.id,
    revision,
    manifest: input.manifest,
    flowAssets: input.flowAssets,
    runner,
    sessionName: effectiveSessionName,
    resolvedCapabilitySet,
    executionPolicy: input.executionPolicy,
    ...(platformMcp ? { platformMcp } : {}),
    ...(httpMcpCheck.httpMcps.length > 0
      ? { httpMcps: httpMcpCheck.httpMcps }
      : {}),
    ...(egress ? { egress } : {}),
  });
  if (!authorization) return null;

  try {
    const decision = offlineAgentIsolationDecision(settings, {
      slotKey: effectiveSessionName,
      runner,
      workspace: "worktree",
      authorization,
      executionPolicy: input.executionPolicy,
    });

    if (!decision || !isApprovedOfflineNetworkPolicy(decision.policy))
      return null;
    const workspace = offlineWorkspaceDecision(settings, decision, input.manifest);
    if (hasWorkspaceCommands(input.manifest) && !workspace) return null;
    return { slots: [decision], workspace };
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "launch_isolation_access_exceeds_ceiling"
    )
      return null;
    throw error;
  }
}

export async function taskLaunchSettingsToken(
  db: Db,
  taskId: string,
  selection: Partial<TaskLaunchRequest> = {},
  options?: TaskLaunchPreviewAuthority,
): Promise<string> {
  const { metadataToken, placement } = await taskLaunchSettingsPreview(
    db,
    taskId,
    selection,
    options,
  );

  return bindTaskLaunchPlacementToken(metadataToken, placement);
}

export type ResolvedFlowLaunchSettings = Omit<
  Extract<TaskLaunchSettingsV2Snapshot, { kind: "flow" }>,
  "baseCommit"
>;

export type ResolvedTaskLaunchSettings =
  ResolvedFlowLaunchSettings | ResolvedAgentLaunchSettings;

/** Target selection changes admission settings without inventing a Flow for a standalone agent. */
export async function resolveTaskLaunchSettings(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  captureDelivery?: PackageDeliveryCapture,
  flowAssets?: TaskLaunchFlowAssetsSnapshot,
  options?: Readonly<{
    assignedPrimary?: boolean;
    helperAuxiliary?: boolean;
    attachmentFormat?: "legacy" | "current";
    agentFiles?: TaskAgentFiles;
    branchContinuation?: BranchContinuationWitnessV1 | null;
  }>,
): Promise<ResolvedTaskLaunchSettings> {
  return selection.agentId
    ? resolveAgentTaskLaunchSettings(db, task, project, selection, options)
    : resolveFlowLaunchSettings(db, task, project, selection, captureDelivery, flowAssets, options);
}

/** Resolve through the existing Flow runner/policy authorities; never materialize or launch. */
export async function resolveFlowLaunchSettings(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  captureDelivery = preparePackageDeliveryCapture().prepare,
  flowAssets?: TaskLaunchFlowAssetsSnapshot,
  options?: TaskLaunchPreviewAuthority,
): Promise<ResolvedFlowLaunchSettings> {
  return resolveFlowLaunchSettingsForSource(
    db,
    task,
    project,
    selection,
    null,
    captureDelivery,
    flowAssets,
    options,
  );
}

/** A database-owned source may pin a controlled target; no transport accepts these extras. */
export async function resolveServerFlowLaunchSettings(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  source: TaskLaunchServerSourceSnapshot,
  captureDelivery = preparePackageDeliveryCapture().prepare,
): Promise<ResolvedFlowLaunchSettings> {
  return resolveFlowLaunchSettingsForSource(
    db,
    task,
    project,
    selection,
    source,
    captureDelivery,
  );
}

async function resolveFlowLaunchSettingsForSource(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  selection: Partial<TaskLaunchV2Request>,
  source: TaskLaunchServerSourceSnapshot | null,
  captureDelivery: PackageDeliveryCapture,
  flowAssets?: TaskLaunchFlowAssetsSnapshot,
  options?: TaskLaunchPreviewAuthority,
): Promise<ResolvedFlowLaunchSettings> {
  const flowId = selection.flowId ?? task.flowId;

  if (!flowId) throw launchRefusal("unconfigured", "PRECONDITION");
  const flow = await resolveTaskLaunchFlow(
    db,
    project.id,
    flowId,
    source?.execution.evaluationFlowRevisionId,
  );
  const selected = await selectedTaskLaunchRevision(
    db,
    project.id,
    flow,
    selection,
  );

  const execution = source?.execution;
  const pinned = execution?.packagePin
    ? await resolvePinnedFlowRevisionForRefId(db, {
        flowRowId: flow.id,
        flowRefId: flow.flowRefId,
        packageInstallId: execution.packagePin.packageInstallId,
      })
    : null;
  const pinnedRevisionId =
    execution?.evaluationFlowRevisionId ??
    execution?.scheduledFlowRevisionId ??
    pinned?.id;
  const [controlledRevision] = pinnedRevisionId
    ? await db
        .select()
        .from(flowRevisions)
        .where(eq(flowRevisions.id, pinnedRevisionId))
    : [];
  const candidateRevision = pinnedRevisionId
    ? controlledRevision
    : selected.revision;
  // Acceptance keeps this row stable through its intent INSERT; an updater then sees the durable reference.
  const [revision] = candidateRevision
    ? await db
        .select()
        .from(flowRevisions)
        .where(eq(flowRevisions.id, candidateRevision.id))
        .for("share")
    : [];
  const evaluationInstallId =
    execution?.evaluationFlowRevisionId && flow.packageInstallId && revision
      ? await evaluationFlowInstall(db, flow, revision)
      : null;
  if (
    execution?.evaluationFlowRevisionId &&
    flow.packageInstallId &&
    !evaluationInstallId
  )
    throw launchRefusal("flow_unavailable", "PRECONDITION");
  const packageInstallId =
    evaluationInstallId ??
    execution?.packagePin?.packageInstallId ??
    selected.packageInstallId;

  const { effectiveHostId, autoPlacement, hostPreparesWorkspace } =
    await resolveFlowWorkspacePlacement(db, project, selection);

  const legacyPackagePin =
    !execution?.evaluationFlowRevisionId &&
    !execution?.scheduledFlowRevisionId &&
    (pinned?.id === revision?.id ||
      (selected.packageInstallId !== flow.packageInstallId &&
        selected.revision?.id === revision?.id));
  if (
    revision &&
    revision.flowRefId !== flow.flowRefId &&
    !evaluationInstallId &&
    !legacyPackagePin
  )
    throw launchRefusal("flow_unavailable", "PRECONDITION");
  assertFlowLaunchable(
    flow.flowRefId,
    flow,
    revision ?? null,
    hostPreparesWorkspace ? "selectedHost" : "manager",
  );
  if (!revision) throw launchRefusal("flow_unavailable", "PRECONDITION");
  const manifest = parseExecutableStoredFlowManifest(revision.manifest, {
    code: "CONFIG",
    surface: "launch-service",
    manifestLabel: `flow revision ${revision.id}`,
    flowRefId: flow.flowRefId,
    revision: revision.resolvedRevision,
  });

  await assertProjectFlowCapabilities(db, project.id, manifest);
  const flowDefaultRunnerId = await requireReadyDeclaredFlowRunner(db, flow.id);

  const [runtime] = await db
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));

  if (!runtime?.defaultRunnerId)
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "No platform runner is configured",
    );
  if (
    selection.flowRunnerDraft &&
    selection.flowRunnerDraft.flowRevisionId !== revision.id
  )
    throw launchRefusal("launch_settings_changed");
  const launchCatalog = await loadProjectRunnerCatalog(
    db,
    {
      sourceKind: project.sourceKind,
      defaultExecutionHostId: effectiveHostId,
      executionHostAutoPlacement: autoPlacement,
    },
    { executionHostId: effectiveHostId },
  );
  const inspection = inspectFlowRunners({
    draft: selection.flowRunnerDraft,
    manifest,
    bindings: await loadFlowRunnerBindings(db, project.id, revision.id),
    taskRunnerId: task.runnerId,
    sessionRunnerOverrides: execution?.sessionRunnerOverrides,
    launchOverrideRunnerId: selection.runnerId,
    projectFlow: { defaultRunnerId: flowDefaultRunnerId },
    platformFlow: { defaultRunnerId: revision.defaultRunnerId },
    project: { defaultRunnerId: project.defaultRunnerId },
    platform: { defaultRunnerId: runtime.defaultRunnerId },
    runners: launchCatalog,
  });
  const sessions = inspection.sessions.map((session) => {
    if (session.status === "unresolved")
      throw runnerAdmissionError({
        taskId: task.id,
        projectId: project.id,
        slotKey: session.slotKey,
        label: session.label,
        error: session.error,
      });
    const {
      env: _environment,
      provider: _provider,
      ...identity
    } = session.resolution.runnerSnapshot;

    return {
      sessionName: session.sessionName,
      runnerId: session.resolution.runnerId,
      runnerSnapshot: identity,
      runnerConfigDigest: retryDigest(session.resolution.runnerSnapshot),
      runnerResolutionTier: session.resolution.runnerResolutionTier,
    };
  });
  const agentRoles = hostPreparesWorkspace
    ? await resolveConsensusAgentSlots(
        db,
        manifest,
        project.id,
        task.id,
        launchCatalog,
      )
    : [];
  const consensus = [...inspection.consensus, ...agentRoles].map((slot) => {
    if (slot.status === "unresolved")
      throw runnerAdmissionError({
        taskId: task.id,
        projectId: project.id,
        slotKey: slot.slotKey,
        label: slot.label,
        error: slot.error,
      });
    const {
      env: _environment,
      provider: _provider,
      ...identity
    } = slot.resolution.runnerSnapshot;

    return {
      sessionName: slot.slotKey,
      runnerId: slot.resolution.runnerId,
      runnerSnapshot: identity,
      runnerConfigDigest: retryDigest(slot.resolution.runnerSnapshot),
      runnerResolutionTier: slot.resolution.runnerResolutionTier,
    };
  });

  assertFlowStaticEnforcement(manifest, inspection);
  const baseBranch =
    selection.baseBranch ?? task.baseBranch ?? project.mainBranch;
  const deliveryPolicy = resolveFlowDeliveryPolicy({
    project,
    baseBranch,
    agentDeliveryPolicyOverride: source?.execution.agentDeliveryPolicyOverride,
    launchOverride: {
      ...(task.promotionMode
        ? { strategy: strategyFromLegacyPromotionMode(task.promotionMode) }
        : {}),
      ...selection.deliveryPolicy,
      targetBranch: selection.targetBranch ?? selection.deliveryPolicy?.targetBranch ?? task.targetBranch,
    },
  });
  const { targetBranch } = deliveryPolicy;

  assertDeliveryPolicyRestrictions({
    policy: deliveryPolicy,
    projectMainBranch: project.mainBranch,
    projectRestrictions: project.deliveryPolicyRestrictions ?? null,
  });
  const executionPolicy = flowLaunchExecutionPolicy(task, project, selection, source);

  assertNoBlindShip(executionPolicy);
  const hasPublication = manifest.nodes.some((node) => node.type === "publish");
  const repoIdentity =
    selection.allowFlowPublication && project.repoUrl
      ? normalizePublicationOrigin(project.repoUrl)
      : null;

  if (
    selection.allowFlowPublication &&
    (!hasPublication || !repoIdentity || revision.id !== flow.enabledRevisionId)
  )
    throw launchRefusal(
      "flow_publication_destination_unavailable",
      "PRECONDITION",
    );
  let autonomousCompletionGrant: CompletionGrant | undefined;

  if (autonomousCompletionFromSnapshot(executionPolicy) === "evidence_gated") {
    const bounds = completionSettingsSchema.safeParse(
      project.autonomousCompletion,
    );
    const [platform] = await db
      .select({
        enabled: platformRuntimeSettings.autonomousCompletionEnabled,
        revision: platformRuntimeSettings.autonomousCompletionRevision,
      })
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const declaration = manifest.autonomous_completion;
    const ci = manifest.nodes.find((node) => node.id === declaration?.ci);

    if (
      !declaration ||
      revision.id !== flow.enabledRevisionId ||
      !repoIdentity ||
      !platform?.enabled ||
      !bounds.success ||
      !bounds.data.enabled ||
      ci?.type !== "wait" ||
      ci.on.kind !== "ci" ||
      !bounds.data.approvedCiSources.includes(ci.on.issuer) ||
      (ci.on.transport === "push" &&
        (!ci.on.provider_issuer ||
          !bounds.data.approvedCiSources.includes(ci.on.provider_issuer)))
    )
      throw launchRefusal("autonomy_grant_unavailable", "PRECONDITION");
    autonomousCompletionGrant = {
      flowRevisionId: revision.id,
      projectRevision: project.autonomousCompletionRevision,
      platformRevision: platform.revision,
      bounds: bounds.data,
      declaration,
    };
  }

  const capabilities = await resolveTaskLaunchCapabilities(db, {
    projectId: project.id, flowRevisionId: revision.id, flowSource: revision.source,
    flowPackageInstallId: packageInstallId, flowManifest: revision.manifest,
  }, captureDelivery);
  if (flowAssets && (flowAssets.flowRevisionId !== revision.id ||
      flowAssets.manifestDigest !== revision.manifestDigest))
    throw launchRefusal("launch_settings_changed");
  const effectiveFlowAssets =
    flowAssets ??
    (!source && !packageInstallId && !consensus.length
      ? await captureTaskLaunchFlowAssets(db, { flowRevisionId: revision.id })
      : null);
  let isolationCapture = !source && !packageInstallId && effectiveFlowAssets && !consensus.length
    ? await offlineFlowIsolationCapture(db, {
        project, flow, revision, manifest, flowAssets: effectiveFlowAssets, selection, inspection, executionPolicy,
        readCapabilities: async () => capabilities.resolvedCapabilitySet,
      })
    : null;
  const allSessions = [...sessions, ...consensus];

  if (!isolationCapture) {
    isolationCapture = await optionalTaskFlowIsolationCapture(db, {
      projectId: project.id,
      flowId: flow.id,
      revisionId: revision.id,
      slots: allSessions.map((slot) => ({
        slotKey: slot.sessionName,
        runnerId: slot.runnerId,
      })),
      expectedSlotCount: allSessions.length,
    });
  }

  const settingsToken = await taskLaunchSettingsMetadataToken(
    db, task.id, selection, captureDelivery, source ?? undefined, options,
  );

  return {
    version: 2,
    kind: "flow",
    workspace: "worktree",
    agentId: null,
    definitionSha256: null,
    flowId: flow.id,
    flowRefId: revision.flowRefId,
    flowRevisionId: revision.id,
    packageInstallId,
    sessions: isolationCapture
      ? allSessions.map((slot, index) => ({
          ...slot,
          ...(isolationCapture.slots[index]
            ? {
                sessionName: isolationCapture.slots[index].slot,
                isolationDecision: isolationCapture.slots[index],
              }
            : {}),
        }))
      : allSessions,
    ...(isolationCapture ? { isolationWorkspaceDecision: isolationCapture.workspace } : {}),
    baseBranch,
    targetBranch,
    deliveryPolicy,
    executionPolicy,
    ...(autonomousCompletionGrant ? { autonomousCompletionGrant } : {}),
    ...(hasPublication ? { flowPublicationRequired: true as const } : {}),
    ...(repoIdentity
      ? {
          flowPublicationGrant: {
            flowRevisionId: revision.id,
            repoIdentity,
            targetBranch,
            branchTemplate: project.publicBranchTemplate,
          },
        }
      : {}),
    promotionMode: legacyPromotionModeFromStrategy(deliveryPolicy.strategy),
    autoPromote: flowLaunchAutoPromote({
      agentId: execution?.agentId,
      autoPromote: selection.autoPromote,
      deliveryPolicy,
    }),
    brainContext: selection.brainContext ?? null,
    packageVersions: selection.packageVersions ?? {},
    ...(source ? { serverExecution: source } : {}),
    relaunchSource: selection.relaunchOfRunId
      ? await captureConcurrentTaskLaunchRelaunchSource(db, {
          sourceRunId: selection.relaunchOfRunId,
          projectId: project.id,
          taskId: task.id,
        })
      : null,
    ...capabilities,
    taskSettingsDigest: retryDigest(taskLaunchSelectedConfiguration(task)),
    ...(effectiveFlowAssets ? { flowAssets: effectiveFlowAssets } : {}),
    resolutionToken: source
      ? retryDigest({
          version: 1,
          settingsToken,
          source,
          revision: {
            id: revision.id,
            manifestDigest: revision.manifestDigest,
            manifestContentDigest: retryDigest(revision.manifest),
            packageStatus: revision.packageStatus,
          },
          sessions: [...sessions, ...consensus],
          executionPolicy,
          deliveryPolicy,
          baseBranch,
          targetBranch,
        })
      : selection.flowRunnerDraft
        ? draftLaunchSettingsMetadataToken(
            taskIsolationMetadataToken(settingsToken, isolationCapture),
            selection.flowRunnerDraft,
            inspection,
          )
        : taskIsolationMetadataToken(settingsToken, isolationCapture),
  };
}
