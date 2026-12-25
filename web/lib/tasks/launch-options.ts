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

import { loadAgentContext } from "@/lib/agents/launch-runtime";
import { launchRefusal } from "./launch-refusal";

import {
  previewTaskIsolation,
  type TaskIsolationPreview,
} from "./launch-isolation";
import { taskLaunchOptionsSchema } from "./launch-schema";
import { taskLaunchPreview, taskLaunchPreviewState } from "./launch-preview";
import {
  resolveTaskLaunchSettings,
  resolveServerFlowLaunchSettings,
  taskLaunchPolicyRawMetadataToken,
} from "./launch-resolution";
import { requiresVersionedTaskLaunchPlacement } from "./launch-intent";
import {
  projectEnrolledLaunchChoices,
  taskLaunchV2Preview,
} from "./launch-v2";

import { tasks, projects } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { loadProjectRunnerCatalog } from "@/lib/acp-runners/catalog";
import {
  bindTaskLaunchPlacementToken,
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
}>;
export type TaskLaunchOptionsSnapshot = Readonly<{
  taskId: string;
  taskRevision: number;
  settingsToken: string;
  qualification: TaskQualificationSummary | null;
  activeLaunch: TaskLaunchReceipt | null;
  target: TaskLaunchOptionsTarget | null;
  executionHostSelection?: TaskLaunchHostSelection;
  executionHostOptions?: TaskLaunchHostOptions;
  enrolledChoices?: ReadonlyArray<Readonly<{ id: string; displayName: string }>>;
  enrolledChoicesCursor?: string;
  placementV2?: TaskLaunchPlacementPolicy;
  activeVersionedLaunch?: TaskLaunchLifecycle | null;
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
  viewer?: Readonly<{ actorId?: string }>,
): Promise<TaskLaunchOptionsSnapshot> {
  const [row] = await db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .where(and(eq(tasks.id, selection.taskId), eq(tasks.projectId, projectId)));

  if (!row) throw launchRefusal("launch_not_found", "PRECONDITION");
  if (!selection.agentId)
    return {
      taskId: row.task.id,
      taskRevision: row.task.revision,
      ...(await taskLaunchPreview(db, row.task.id, selection)),
      target: null,
    };
  const useVersionedPlacement =
    agentPlacement &&
    (agentPlacement.placement ||
      (await requiresVersionedTaskLaunchPlacement(
        db,
        row.project,
        selection.executionHostId,
      )));
  const placement = useVersionedPlacement
    ? null
    : await resolveTaskLaunchPlacement(
        db,
        row.project,
        selection.executionHostId,
      );
  const launchInput = {
    agentId: selection.agentId,
    projectId,
    taskId: row.task.id,
    launchOverrideRunnerId: selection.runnerId,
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
        selection,
      );

      return {
        settings,
        settingsToken: bindTaskLaunchPlacementToken(
          settings.resolutionToken,
          placement,
        ),
      };
    }
    if (selection.workspace)
      throw launchRefusal("launch_agent_target_invalid", "CONFIG");
    const { createAgentFlowTaskLaunchSource } =
      await import("@/lib/agents/flow-launch-authority");
    const { serverTaskLaunchRequest } = await import("./launch-intent");
    const source = await createAgentFlowTaskLaunchSource(db, launchInput);
    const {
      agentId: _agentId,
      workspace: _workspace,
      ...flowSelection
    } = selection;
    const request = await serverTaskLaunchRequest(db, source, {
      ...flowSelection,
      flowId: context.effective.parsed.flow,
    });

    const settings = await resolveServerFlowLaunchSettings(
      db,
      row.task,
      row.project,
      request,
      source.snapshot,
    );

    return { settings, settingsToken: request.expectedSettingsToken };
  })();
  const state = await taskLaunchPreviewState(db, row.task.id);
  const runners = await loadProjectRunnerCatalog(db, row.project, {
    executionHostId: selection.executionHostId,
  });
  let directFallbackPlacement: Awaited<
    ReturnType<typeof resolveTaskLaunchPlacement>
  > | null = null;
  if (!placement) {
    try {
      directFallbackPlacement = await resolveTaskLaunchPlacement(
        db,
        row.project,
        undefined,
      );
    } catch (error) {
      const reason = isMaisterError(error) ? error.details?.reason : undefined;
      if (
        reason !== "host_ineligible" &&
        reason !== "launch_policy_requires_v2" &&
        reason !== "launch_execution_host_unavailable"
      )
        throw error;
    }
  }
  const enrolled =
    agentPlacement && settings.kind === "agent" && viewer?.actorId
      ? await projectEnrolledLaunchChoices(db, row.project, viewer.actorId)
      : null;
  const executionHostOptions =
    placement?.hostOptions ?? directFallbackPlacement?.hostOptions;
  const previewSelection = {
    projectId,
    flowRevisionId: settings.flowRevisionId ?? undefined,
    agentId: selection.agentId,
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
  // An eligible legacy slot can still carry a decision that v2 admission must retain.
  const versioned =
    agentPlacement &&
    settings.kind === "agent" &&
    (useVersionedPlacement ||
      settings.sessions.some(
        ({ isolationDecision }) => isolationDecision !== undefined,
      ) ||
      (placement &&
        legacyIsolation?.slots.some(
          ({ class: isolationClass }) => isolationClass === "isolated",
        )))
      ? await taskLaunchV2Preview(db, selection.taskId, {
          ...selection,
          placement: agentPlacement.placement,
        })
      : null;

  if (
    versioned &&
    settings.kind === "agent" &&
    (versioned.taskRevision !== row.task.revision ||
      (await taskLaunchPolicyRawMetadataToken(
        db,
        selection.taskId,
        selection,
      )) !== settings.agentSnapshot.metadataDigest)
  )
    throw launchRefusal("launch_settings_changed");
  const isolation = versioned?.isolation ?? legacyIsolation;

  if (!isolation) throw launchRefusal("launch_options_invalid", "CONFIG");

  return {
    taskId: row.task.id,
    taskRevision: row.task.revision,
    settingsToken: versioned?.settingsToken ?? settingsToken,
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
      agentId: selection.agentId,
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
      deliveryPolicy: settings.deliveryPolicy,
      executionPolicy: settings.executionPolicy,
      autoPromote: settings.autoPromote,
    },
  };
}
