import "server-only";

import type { CapabilityRefIdSets } from "@/lib/config";
import type {
  Flow,
  FlowRevision,
  PlatformAcpRunner,
  PlatformRuntimeSettings,
  Project,
  Task,
} from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";
import type { TaskLaunchRequest, taskLaunchPlacementSchema } from "@/lib/tasks/launch-schema";
import type { z } from "zod";
import type { requireActiveSession } from "@/lib/authz";

import { and, eq, inArray } from "drizzle-orm";
import pino from "pino";

import { loadFlowRunnerBindings, runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { toConsensusRunnerSlotPreview } from "@/lib/acp-runners/consensus-preflight";
import {
  declaredFlowRunnerUnavailable,
  readFlowRunnerBinding,
} from "@/lib/acp-runners/declared-flow-runner";
import { assertFlowStaticEnforcement } from "@/lib/acp-runners/enforcement-preflight";
import {
  inspectFlowRunners,
  toFlowRunnerSlotPreviews,
} from "@/lib/acp-runners/flow-preflight";
import {
  resolveRunner,
  type RunnerCatalogEntry,
  type RunnerResolutionTier,
  type RunnerResolutionWarning,
} from "@/lib/acp-runners/resolve";
import { flowRevisions, flows, platformAcpRunners } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { LAUNCHABLE_FLOW_ENABLEMENT_STATES } from "@/lib/flows/enablement-states";
import { nodeEnforcementRefusalSchema } from "@/lib/flows/enforcement-refusal";
import {
  isEngineCompatible,
  isSchemaVersionSupported,
} from "@/lib/flows/engine-version";
import { classifyStoredFlowManifest } from "@/lib/flows/manifest-parser";
import {
  emptyCapabilityRefs,
  missingFlowCapability,
  readProjectCapabilityRefs,
} from "@/lib/flows/project-capability-refs";
import { selectedTaskLaunchRevision } from "@/lib/tasks/launch-package-selection";
import {
  agentSettingsPreviewRefusal,
  type AssignedPreviewRefusal,
} from "@/lib/tasks/launch-preview-refusal";
import { launchRefusal } from "@/lib/tasks/launch-resolution";

const log = pino({
  name: "api-runs-launch-options",
  level: process.env.LOG_LEVEL ?? "info",
});

export type LaunchSelection = Partial<TaskLaunchRequest> & {
  taskId: string;
  editorTarget?: string;
  branchCursor?: string;
  placement?: z.infer<typeof taskLaunchPlacementSchema>;
};

export type LaunchViewer = Awaited<ReturnType<typeof requireActiveSession>>;

export type ProjectFlowRow = Pick<
  Flow,
  "enabledRevisionId" | "enablementState" | "trustStatus"
> & { runnerUnavailable: boolean };

export type FlowLaunchIssue =
  | "unconfigured"
  | "flow_missing"
  | "no_revision"
  | "not_enabled"
  | "not_installed"
  | "setup_failed"
  | "setup_pending"
  | "unsupported_schema"
  | "incompatible"
  | "runner_unresolved"
  | "flow_capability_unavailable"
  | "untrusted"
  | "target_ineligible";

export type SessionPreviewResolution = {
  readonly sessionName: string;
  readonly runnerId: string | null;
  readonly tier: RunnerResolutionTier | null;
  readonly warning: RunnerResolutionWarning | null;
  readonly declaresRunner: boolean;
};

export function runnerPreviewErrorFields(err: unknown): {
  readonly code: string;
  readonly message: string;
} {
  if (isMaisterError(err)) return { code: err.code, message: err.message };
  if (err instanceof Error) return { code: "CRASH", message: err.message };

  return { code: "CRASH", message: String(err) };
}

export function runnerProviderKind(provider: unknown): string {
  if (
    provider &&
    typeof provider === "object" &&
    "kind" in provider &&
    typeof provider.kind === "string"
  ) {
    return provider.kind;
  }

  throw new MaisterError(
    "CONFIG",
    `platform ACP runner has invalid provider payload: ${JSON.stringify(provider)}`,
  );
}

export function assignedPreviewRefusal(
  error: unknown,
  task: Readonly<{ id: string; projectId: string }>,
): AssignedPreviewRefusal {
  const failure = agentSettingsPreviewRefusal(error);

  if (!failure) throw error;

  log.warn(
    { projectId: task.projectId, taskId: task.id, ...failure },
    "Assigned settings unavailable, returning editable options and authorized launch tracking",
  );

  return failure.refusal;
}

export function revisionLaunchIssue(
  revision: FlowRevision,
  refs: CapabilityRefIdSets,
): FlowLaunchIssue | null {
  if (revision.packageStatus !== "Installed") {
    return "not_installed";
  }
  if (revision.setupStatus === "pending") {
    return "setup_pending";
  }
  if (revision.setupStatus === "failed") {
    return "setup_failed";
  }
  if (!isSchemaVersionSupported(revision.schemaVersion)) {
    return "unsupported_schema";
  }

  const compat = isEngineCompatible(
    revision.engineMin ?? undefined,
    revision.engineMax ?? undefined,
  );

  if (!compat.compatible) {
    return "incompatible";
  }

  const stored = classifyStoredFlowManifest(revision.manifest);

  if (!stored.compatible) {
    return "incompatible";
  }

  return missingFlowCapability(stored.manifest, refs)
    ? "flow_capability_unavailable"
    : null;
}

export function projectFlowLaunchIssue(args: {
  projectFlow: ProjectFlowRow;
  refs: CapabilityRefIdSets;
  revisionById: Map<string, FlowRevision>;
}): FlowLaunchIssue | null {
  const enabledRevisionId = args.projectFlow.enabledRevisionId;

  if (!enabledRevisionId) {
    return "no_revision";
  }
  if (!LAUNCHABLE_FLOW_ENABLEMENT_STATES.has(args.projectFlow.enablementState)) {
    return "not_enabled";
  }

  if (args.projectFlow.trustStatus === "untrusted") return "untrusted";
  const projectRevision = args.revisionById.get(enabledRevisionId);

  if (!projectRevision) {
    return "no_revision";
  }

  return (
    revisionLaunchIssue(projectRevision, args.refs) ??
    (args.projectFlow.runnerUnavailable ? "runner_unresolved" : null)
  );
}

export async function inspectLaunchFlowsAndRunners(args: {
  client: Db;
  project: Project;
  task: Task;
  savedTaskFlowId: string | null;
  selection: LaunchSelection;
  selectedFlowId: string | null;
  selectedRunnerId: string | null;
  assignedAgent: Readonly<{ eligible: boolean; runnerId: string | null }> | null;
  platformRuntime: PlatformRuntimeSettings | undefined;
  versioned: boolean;
}) {
  const {
    client,
    project,
    task,
    savedTaskFlowId,
    selection,
    selectedFlowId,
    selectedRunnerId,
    assignedAgent,
    platformRuntime,
    versioned,
  } = args;
  const { editorTarget } = selection;

  const flowRows = selectedFlowId
    ? await client
        .select()
        .from(flows)
        .where(
          and(eq(flows.id, selectedFlowId), eq(flows.projectId, project.id)),
        )
    : [];
  const flow = flowRows.find((row) => row.id === selectedFlowId) ?? null;

  if (editorTarget && selectedFlowId && selectedFlowId !== savedTaskFlowId && !flow) {
    throw launchRefusal("launch_not_found", "PRECONDITION");
  }

  const refs =
    (await readProjectCapabilityRefs(client, [project.id])).get(project.id) ??
    emptyCapabilityRefs;
  let revision: FlowRevision | null = null;
  let flowIssue: FlowLaunchIssue | null = assignedAgent
    ? assignedAgent.eligible
      ? null
      : "target_ineligible"
    : selectedFlowId
      ? flow
        ? null
        : "flow_missing"
      : "unconfigured";

  if (flow) {
    if (!flow.enabledRevisionId) {
      flowIssue = "no_revision";
    } else if (!LAUNCHABLE_FLOW_ENABLEMENT_STATES.has(flow.enablementState)) {
      flowIssue = "not_enabled";
    } else if (flow.trustStatus === "untrusted") {
      flowIssue = "untrusted";
    } else {
      revision = (
        await selectedTaskLaunchRevision(client, project.id, flow, selection)
      ).revision;

      if (!revision) {
        flowIssue = "no_revision";
      } else {
        flowIssue = revisionLaunchIssue(revision, refs);
      }
    }
  }

  const [runnerRows, runnerBinding, bindings, flowRowsForProject] =
    await Promise.all([
      client.select().from(platformAcpRunners),
      flow ? readFlowRunnerBinding(client, flow.id) : Promise.resolve(null),
      revision && flowIssue === null
        ? loadFlowRunnerBindings(client, project.id, revision.id)
        : Promise.resolve([]),
      client
        .select({
          id: flows.id,
          flowRefId: flows.flowRefId,
          enabledRevisionId: flows.enabledRevisionId,
          enablementState: flows.enablementState,
          version: flows.version,
          trustStatus: flows.trustStatus,
          runnerUnavailable: declaredFlowRunnerUnavailable(flows.id),
        })
        .from(flows)
        .where(eq(flows.projectId, project.id)),
    ]);
  const manifestCompatibility = revision
    ? classifyStoredFlowManifest(revision.manifest)
    : null;
  const compatibleManifest = manifestCompatibility?.compatible
    ? manifestCompatibility.manifest
    : null;
  const flowIssueReason =
    manifestCompatibility && !manifestCompatibility.compatible
      ? manifestCompatibility.reason.message
      : null;

  const projectEnabledRevisionIds = Array.from(
    new Set(
      flowRowsForProject
        .map((projectFlow) => projectFlow.enabledRevisionId)
        .filter(
          (enabledRevisionId: unknown): enabledRevisionId is string =>
            typeof enabledRevisionId === "string" &&
            enabledRevisionId.length > 0,
        ),
    ),
  );
  const projectRevisionRows =
    projectEnabledRevisionIds.length > 0
      ? await client
          .select()
          .from(flowRevisions)
          .where(inArray(flowRevisions.id, projectEnabledRevisionIds))
      : [];
  const projectRevisionById = new Map<string, FlowRevision>(
    projectRevisionRows.map((projectRevision) => [
      projectRevision.id,
      projectRevision,
    ]),
  );

  if (!platformRuntime) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "platform default ACP runner is not configured",
    );
  }

  const draft = selection.flowRunnerDraft;

  if (draft && draft.flowRevisionId !== revision?.id) {
    throw launchRefusal("launch_settings_changed");
  }
  const catalog: RunnerCatalogEntry[] = runnerRows.map(runnerCatalogEntry);
  // A versioned launch resolves configured runners first and gates dispatch on the addressed host.
  const runnerCatalog: RunnerCatalogEntry[] = versioned
    ? catalog.map((runner) => ({ ...runner, ready: runner.enabled }))
    : catalog;
  const defaultChain = {
    projectFlow: {
      defaultRunnerId: runnerBinding?.defaultRunnerId ?? null,
    },
    platformFlow: { defaultRunnerId: revision?.defaultRunnerId ?? null },
    project: { defaultRunnerId: project.defaultRunnerId },
    platform: { defaultRunnerId: platformRuntime.defaultRunnerId },
  } as const;
  const runnerInspection =
    compatibleManifest && flow && revision && flowIssue === null
      ? inspectFlowRunners({
          manifest: compatibleManifest,
          draft,
          bindings,
          taskRunnerId: task.runnerId,
          launchOverrideRunnerId: selection.runnerId,
          ...defaultChain,
          runners: runnerCatalog,
        })
      : null;
  const sessionResolutions: SessionPreviewResolution[] =
    runnerInspection?.sessions.map((session) => {
      if (session.status === "unresolved") {
        log.warn(
          {
            err: runnerPreviewErrorFields(session.error),
            taskId: task.id,
            projectId: project.id,
            flowId: flow?.id ?? null,
            revisionId: revision?.id ?? null,
            sessionName: session.sessionName,
            declaresRunner: session.declaresRunner,
          },
          "runner session preview resolution failed",
        );
      }

      return {
        sessionName: session.sessionName,
        runnerId:
          session.status === "resolved" ? session.resolution.runnerId : null,
        tier:
          session.status === "resolved"
            ? session.resolution.runnerResolutionTier
            : null,
        warning:
          session.status === "resolved"
            ? (session.resolution.resolutionWarning ?? null)
            : null,
        declaresRunner: session.declaresRunner,
      };
    }) ?? [];
  const defaultSession = sessionResolutions.find(
    (session) => session.sessionName === runnerInspection?.primarySessionName,
  );
  const defaultResolution = assignedAgent
    ? {
        runnerId:
          assignedAgent.runnerId ?? (selectedRunnerId as string | null) ?? null,
        runnerResolutionTier: (selectedRunnerId
          ? "launchOverride"
          : "agentDefault") as RunnerResolutionTier,
        warning: null as RunnerResolutionWarning | null,
      }
    : defaultSession
      ? {
          runnerId: defaultSession.runnerId,
          runnerResolutionTier: defaultSession.tier,
          warning: defaultSession.warning,
        }
      : {
          ...resolveRunner({
            launchOverrideRunnerId: selectedRunnerId,
            step: { runnerId: null },
            ...defaultChain,
            runners: runnerCatalog,
          }),
          warning: null,
        };
  const runnerSlots = runnerInspection
    ? toFlowRunnerSlotPreviews(runnerInspection)
    : [];
  const consensusRunnerSlots =
    runnerInspection?.consensus.map(toConsensusRunnerSlotPreview) ?? [];
  const runnerIssue =
    runnerBinding?.unavailable ||
    (runnerInspection &&
      [...runnerInspection.sessions, ...runnerInspection.consensus].some(
        (slot) => slot.status === "unresolved",
      ))
      ? "runner_unresolved"
      : null;
  let enforcementRefusal: NodeEnforcementRefusal | null = null;

  if (compatibleManifest && runnerInspection && !runnerIssue) {
    try {
      assertFlowStaticEnforcement(compatibleManifest, runnerInspection);
    } catch (error) {
      const refusal = nodeEnforcementRefusalSchema.safeParse(
        isMaisterError(error) ? error.details : null,
      );

      if (!refusal.success) throw error;
      enforcementRefusal = refusal.data;
    }
  }
  const enforcementIssue = enforcementRefusal
    ? "flow_settings_enforcement_refused"
    : null;
  const safeRunners = runnerRows.map((runner: PlatformAcpRunner) => ({
    id: runner.id,
    label: runner.id,
    adapter: runner.adapter,
    capabilityAgent: runner.capabilityAgent,
    model: runner.model,
    providerKind: runnerProviderKind(runner.provider),
    permissionPolicy: runner.permissionPolicy,
    readinessStatus: versioned ? "Unknown" : runner.readinessStatus,
    readinessReasons: versioned ? [] : runner.readinessReasons,
    enabled: runner.enabled,
    pinnedModel: {
      model: runner.model,
      source:
        runner.id === defaultResolution.runnerId
          ? defaultResolution.runnerResolutionTier
          : "runner",
    },
  }));
  const projectFlows = flowRowsForProject.map((projectFlow) => {
    const disabledReason = projectFlowLaunchIssue({
      projectFlow,
      refs,
      revisionById: projectRevisionById,
    });

    return {
      id: projectFlow.id,
      refId: projectFlow.flowRefId,
      name: projectFlow.flowRefId,
      version: projectFlow.version ?? null,
      enabled: disabledReason === null,
      disabledReason,
      disabledReasonMessage:
        disabledReason === "incompatible"
          ? (() => {
              const projectRevision = projectFlow.enabledRevisionId
                ? projectRevisionById.get(projectFlow.enabledRevisionId)
                : null;
              const compatibility = projectRevision
                ? classifyStoredFlowManifest(projectRevision.manifest)
                : null;

              return compatibility && !compatibility.compatible
                ? compatibility.reason.message
                : null;
            })()
          : null,
      isTaskDefault: projectFlow.id === savedTaskFlowId,
    };
  });

  return {
    flow,
    revision,
    flowIssue,
    flowIssueReason,
    compatibleManifest,
    draft,
    runnerCatalog,
    runnerInspection,
    sessionResolutions,
    defaultResolution,
    runnerSlots,
    consensusRunnerSlots,
    runnerIssue,
    enforcementRefusal,
    enforcementIssue,
    safeRunners,
    projectFlows,
  };
}
