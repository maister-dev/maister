import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchOptionsRequest } from "./launch-schema";
import type { TaskLaunchReceipt } from "./launch-types";
import type { TaskQualificationSummary } from "./qualification-queries";
import type { StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type {
  TaskLaunchHostOptions,
  TaskLaunchHostSelection,
} from "@/lib/execution-host/project-preference";
import type { TaskLaunchPlacementPolicy } from "./launch-schema";
import type { TaskLaunchLifecycle } from "./launch-v2-receipt";

import { and, eq } from "drizzle-orm";

import { supportsAssignedSessionResume } from "@/lib/acp-runners/adapter-support";
import { requireLocalProjectPath } from "@/lib/project-source";
import { listVisibleProjectBranches } from "@/lib/scratch-runs/project-git-visibility";
import { taskLaunchBranchesVisible } from "./launch-agent-resolution";
import { createAgentFlowTaskLaunchSource } from "@/lib/agents/flow-launch-authority";
import { loadAgentContext } from "@/lib/agents/launch-runtime";
import { launchRefusal } from "./launch-refusal";

import {
  previewTaskIsolation,
  type TaskIsolationPreview,
} from "./launch-isolation";
import { taskLaunchOptionsSchema } from "./launch-schema";
import { taskLaunchPreview, taskLaunchPreviewPurpose, taskLaunchPreviewState } from "./launch-preview";
import {
  resolveTaskLaunchSettings,
  resolveServerFlowLaunchSettings,
  taskLaunchPolicyRawMetadataToken,
} from "./launch-resolution";
import { resolveAssignedTaskLaunchSelection } from "./launch-target-assignment";
import { requiresVersionedTaskLaunchPlacement, serverTaskLaunchRequest } from "./launch-intent";
import {
  projectEnrolledLaunchChoices,
  taskLaunchV2Preview,
} from "./launch-v2";

import { tasks, projects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { deliveryPolicyForRequest } from "@/lib/runs/delivery-policy";
import { loadProjectRunnerCatalog } from "@/lib/acp-runners/catalog";
import {
  bindTaskLaunchPlacementToken,
  previewDirectLaunchChoices,
  resolveTaskLaunchPlacement,
} from "@/lib/execution-host/project-preference";

/** Query parsing is shared by session and bearer adapters after authentication. */
export function readTaskLaunchOptions(
  request: Request,
): TaskLaunchOptionsRequest {
  const params = new URL(request.url).searchParams;

  if ([...params.keys()].some((key) => params.getAll(key).length !== 1))
    throw new MaisterError(
      "CONFIG",
      "Launch options must not repeat query parameters",
      { details: { reason: "launch_options_invalid" } },
    );
  const raw = Object.fromEntries(params);
  let packageVersions: unknown;

  if (raw.packageVersions !== undefined) {
    if (raw.packageVersions.length > 32_768)
      throw new MaisterError("CONFIG", "Package selection is too large", {
        details: { reason: "launch_options_invalid" },
      });
    try {
      packageVersions = JSON.parse(raw.packageVersions);
    } catch (cause) {
      throw new MaisterError(
        "CONFIG",
        "Package selection must be a JSON object",
        { cause, details: { reason: "launch_options_invalid" } },
      );
    }
  }
  let deliveryPolicy: unknown;

  if (raw.deliveryPolicy !== undefined) {
    try {
      deliveryPolicy = JSON.parse(raw.deliveryPolicy);
    } catch (cause) {
      throw new MaisterError(
        "CONFIG",
        "Delivery policy must be a JSON object",
        {
          cause,
          details: { reason: "launch_options_invalid" },
        },
      );
    }
  }
  const result = taskLaunchOptionsSchema.safeParse({
    ...raw,
    ...(raw.packageVersions !== undefined ? { packageVersions } : {}),
    ...(raw.deliveryPolicy !== undefined ? { deliveryPolicy } : {}),
  });

  if (!result.success)
    throw new MaisterError("CONFIG", "Launch options are invalid", {
      details: { reason: "launch_options_invalid" },
    });

  return result.data;
}

export type TaskLaunchOptionsTarget = Readonly<{
  kind: "flow" | "agent";
  agentId: string;
  workspace: "none" | "repo_read" | "worktree";
  flowId: string | null;
  flowRefId: string | null;
  targetBranch: string;
  runnerIds: ReadonlyArray<string>;
  sessions: ReadonlyArray<
    Readonly<{ sessionName: string; runnerId: string; model: string }>
  >;
  runners: ReadonlyArray<
    Readonly<{ id: string; capabilityAgent: string; model: string }>
  >;
  deliveryPolicy: StoredDeliveryPolicy;
  executionPolicy: ExecutionPolicy;
  autoPromote: boolean;
  continuationSupport?: Readonly<{
    humanQuestionsSupported: boolean;
    writableResumeSupported: boolean;
    notice: string | null;
  }>;
}>;
export type TaskLaunchDiscovery = Readonly<{
  taskId: string;
  activeLaunch: TaskLaunchReceipt | null;
  activeVersionedLaunch?: TaskLaunchLifecycle | null;
  activeLaunchPlacement?: TaskLaunchPlacementPolicy;
  competingLaunch?: true;
}>;

export type TaskHelperTracking = TaskLaunchDiscovery & Readonly<{ trackingOnly: true }>;

export type TaskLaunchOptionsSnapshot = TaskLaunchDiscovery & Readonly<{
  taskRevision: number;
  settingsToken: string;
  qualification: TaskQualificationSummary | null;
  target: TaskLaunchOptionsTarget | null;
  executionHostSelection?: TaskLaunchHostSelection;
  executionHostOptions?: TaskLaunchHostOptions;
  enrolledChoices?: ReadonlyArray<Readonly<{ id: string; displayName: string }>>;
  enrolledChoicesCursor?: string;
  placementV2?: TaskLaunchPlacementPolicy;
  isolation: TaskIsolationPreview;
}>;

type AgentLaunchPlacementPreview = Readonly<{
  placement?: TaskLaunchPlacementPolicy;
  activeLaunch: TaskLaunchLifecycle | null;
}>;

/** Authorization belongs to the adapter; reads never create an intent or resolve repository HEAD. */
export async function taskLaunchOptionsSnapshot(
  db: Db,
  projectId: string,
  selection: TaskLaunchOptionsRequest,
  agentPlacement?: AgentLaunchPlacementPreview,
  viewer?: Readonly<{ actorId?: string; helperAuxiliary?: boolean }>,
): Promise<TaskLaunchOptionsSnapshot> {
  const [row] = await db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(tasks.id, selection.taskId), eq(tasks.projectId, projectId)));

  if (!row) throw launchRefusal("launch_not_found", "PRECONDITION");
  const targetResolution = await resolveAssignedTaskLaunchSelection(
    db,
    row.task,
    selection,
    {
      placementPolicy: agentPlacement?.placement,
      helperAuxiliary: viewer?.helperAuxiliary,
    },
  );
  const effectiveSelection = targetResolution.effectiveSelection;
  const purpose = viewer?.actorId
    ? taskLaunchPreviewPurpose(row.task.assignedAgentLinkId, selection.agentId, viewer.helperAuxiliary)
    : "any";

  if (!effectiveSelection.agentId)
    return {
      taskId: row.task.id,
      taskRevision: row.task.revision,
      ...(await taskLaunchPreview(db, row.task.id, effectiveSelection, purpose)),
      target: null,
    };
  const useVersionedPlacement =
    agentPlacement &&
    (agentPlacement.placement ||
      (await requiresVersionedTaskLaunchPlacement(
        db,
        row.project,
        effectiveSelection.executionHostId,
      )));
  const placement = useVersionedPlacement
    ? null
    : await resolveTaskLaunchPlacement(
        db,
        row.project,
        effectiveSelection.executionHostId,
      );
  const launchInput = {
    agentId: effectiveSelection.agentId,
    projectId,
    taskId: row.task.id,
    launchOverrideRunnerId: effectiveSelection.runnerId,
    trigger: { source: "manual" as const },
    db,
  };
  const context = await loadAgentContext(db, launchInput);
  const { settings, settingsToken } = await (async () => {
    if (!context.effective.parsed.flow) {
      const settings = await resolveTaskLaunchSettings(
        db,
        row.task,
        row.project,
        effectiveSelection,
        undefined,
        undefined,
        { assignedPrimary: targetResolution.isAssignedPrimaryAgent },
      );

      return {
        settings,
        settingsToken: bindTaskLaunchPlacementToken(
          settings.resolutionToken,
          placement,
        ),
      };
    }
    if (effectiveSelection.workspace)
      throw launchRefusal("launch_agent_target_invalid", "CONFIG");
    const source = await createAgentFlowTaskLaunchSource(db, launchInput);
    const {
      agentId: _agentId,
      workspace: _workspace,
      ...flowSelection
    } = effectiveSelection;
    const selection = {
      ...flowSelection,
      flowId: source.snapshot.execution.flowId,
      ...(source.snapshot.branchBase ? { baseBranch: source.snapshot.branchBase } : {}),
    };
    const request = useVersionedPlacement
      ? { ...selection, placement: agentPlacement.placement }
      : await serverTaskLaunchRequest(db, source, selection);

    const settings = await resolveServerFlowLaunchSettings(
      db,
      row.task,
      row.project,
      request,
      source.snapshot,
    );

    return { settings, settingsToken: "expectedSettingsToken" in request ? request.expectedSettingsToken : null };
  })();
  // Addressed sources belong to the selected supervisor. A local fixed source
  // can be checked against visible refs without resolving or pinning HEAD.
  if (
    !placement && !useVersionedPlacement && row.project.sourceKind !== "remote" &&
    settings.kind === "agent" && settings.workspace === "repo_read" &&
    settings.agentSnapshot.workspaceRef
  ) {
    const branches = await listVisibleProjectBranches({
      db, projectId, viewerUserId: null,
      repoPath: requireLocalProjectPath(row.project.repoPath, "tasks/launch-options"),
    });

    if (!taskLaunchBranchesVisible(branches, settings.baseBranch))
      throw launchRefusal("launch_target_unavailable", "PRECONDITION");
  }
  const state = await taskLaunchPreviewState(db, row.task.id, purpose);
  const runners = await loadProjectRunnerCatalog(db, row.project, {
    executionHostId: effectiveSelection.executionHostId,
  });
  const executionHostOptions = useVersionedPlacement
    ? await previewDirectLaunchChoices(db, row.project)
    : placement?.hostOptions;
  const previewSelection = {
    projectId,
    flowRevisionId: settings.flowRevisionId ?? undefined,
    agentId: effectiveSelection.agentId,
    slots: settings.sessions.map((slot) => ({
      slotKey: slot.sessionName,
      runner: slot.runnerSnapshot,
      workspace: settings.workspace,
      decision: slot.isolationDecision,
    })),
    placement: placement
      ? {
          kind: "pinned" as const,
          executionHostId: placement.selection.effectiveExecutionHostId,
        }
      : null,
  };
  const legacyIsolation = useVersionedPlacement
    ? null
    : await previewTaskIsolation(db, previewSelection);
  // A standalone agent's captured isolation policy requires an addressed
  // host even if the slot is eligible for legacy execution.
  const captured = settings.sessions.some(({ isolationDecision }) => isolationDecision !== undefined);
  const versioned =
    agentPlacement &&
    (settings.kind === "agent" || viewer?.helperAuxiliary) &&
    (useVersionedPlacement ||
      (captured && (settings.kind === "agent" || placement !== null)) ||
      (placement && legacyIsolation?.slots.some(({ class: isolationClass }) => isolationClass === "isolated")))
      ? await taskLaunchV2Preview(
          db,
          effectiveSelection.taskId,
          {
            ...effectiveSelection,
            placement: agentPlacement.placement,
          },
          { helperAuxiliary: viewer?.helperAuxiliary },
        )
      : null;

  if (
    versioned &&
    settings.kind === "agent" &&
    (versioned.taskRevision !== row.task.revision ||
      (await taskLaunchPolicyRawMetadataToken(
        db,
        effectiveSelection.taskId,
        effectiveSelection,
        undefined,
        { helperAuxiliary: viewer?.helperAuxiliary },
      )) !== settings.agentSnapshot.metadataDigest)
  )
    throw launchRefusal("launch_settings_changed");
  const isolation = versioned?.isolation ?? legacyIsolation;

  const token = versioned?.settingsToken ?? settingsToken;
  if (!isolation || !token) throw launchRefusal("launch_options_invalid", "CONFIG");
  const enrolled =
    agentPlacement && viewer?.actorId && (settings.kind === "agent" || versioned)
      ? await projectEnrolledLaunchChoices(db, row.project, viewer.actorId)
      : null;

  return {
    taskId: row.task.id,
    taskRevision: row.task.revision,
    settingsToken: token,
    ...(versioned ? { placementV2: versioned.placement } : {}),
    ...(agentPlacement?.activeLaunch
      ? { activeVersionedLaunch: agentPlacement.activeLaunch }
      : {}),
    ...(placement ? { executionHostSelection: placement.selection } : {}),
    ...(executionHostOptions ? { executionHostOptions } : {}),
    ...(enrolled?.hosts.length
      ? {
          enrolledChoices: enrolled.hosts,
          ...(enrolled.nextCursor
            ? { enrolledChoicesCursor: enrolled.nextCursor }
            : {}),
        }
      : {}),
    isolation,
    ...state,
    target: {
      kind: settings.kind,
      agentId: effectiveSelection.agentId,
      workspace: settings.workspace,
      flowId: settings.flowId,
      flowRefId: settings.flowRefId,
      targetBranch: settings.targetBranch,
      runnerIds: [...new Set(settings.sessions.map((slot) => slot.runnerId))],
      sessions: settings.sessions.map((slot) => ({
        sessionName: slot.sessionName,
        runnerId: slot.runnerId,
        model: slot.runnerSnapshot.model,
      })),
      runners: runners
        .filter((runner) => runner.enabled && runner.ready)
        .map((runner) => ({
          id: runner.id,
          capabilityAgent: runner.capabilityAgent,
          model: runner.model,
        })),
      deliveryPolicy: deliveryPolicyForRequest(settings.deliveryPolicy),
      executionPolicy: settings.executionPolicy,
      autoPromote: settings.autoPromote,
      ...(targetResolution.isAssignedPrimaryAgent
        ? (() => {
            const primaryAdapter = settings.sessions[0]?.runnerSnapshot.adapter;
            const writableResumeSupported = supportsAssignedSessionResume(primaryAdapter);

            return {
              continuationSupport: {
                humanQuestionsSupported: true,
                writableResumeSupported,
                notice: writableResumeSupported
                  ? null
                  : "This adapter cannot resume the same session after a question. The answer can be recorded without resuming.",
              },
            };
          })()
        : {}),
    },
  };
}
