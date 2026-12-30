import "server-only";

import type { FlowRunnerSlotPreview } from "@/lib/acp-runners/flow-preflight";
import type { ConsensusRunnerSlotPreview } from "@/lib/acp-runners/consensus-preflight";
import type {
  RunnerCatalogEntry,
  RunnerResolutionTier,
} from "@/lib/acp-runners/resolve";
import type {
  DeliveryPolicy,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";

import { eq } from "drizzle-orm";

import { LAUNCHABLE_FLOW_ENABLEMENT_STATES } from "@/lib/flows/enablement-states";
import { readFlowRunnerBinding } from "@/lib/acp-runners/declared-flow-runner";
import { loadFlowRunnerBindings } from "@/lib/acp-runners/catalog";
import { toConsensusRunnerSlotPreview } from "@/lib/acp-runners/consensus-preflight";
import {
  inspectFlowRunners,
  toFlowRunnerSlotPreviews,
} from "@/lib/acp-runners/flow-preflight";
import { isMaisterError } from "@/lib/errors";
import { resolveAgentTaskLaunchSettings } from "@/lib/tasks/launch-agent-resolution";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import {
  isEngineCompatible,
  isSchemaVersionSupported,
} from "@/lib/flows/engine-version";
import { classifyStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { resolveDeliveryPolicy } from "@/lib/runs/delivery-policy";
import { resolveExecutionPolicy } from "@/lib/runs/execution-policy";
import {
  classifyManualTaskLaunchability,
  getLatestPrimaryRun,
} from "@/lib/runs/launchability";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { evaluateAttachmentTaskEligibility } from "@/lib/tasks/execution-target";

const {
  flowRevisions,
  flows,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  tasks,
} = schemaModule;

export type TaskLaunchConfig = {
  flow: { id: string; refId: string } | null;
  assignedAgent?: {
    linkId: string;
    agentId: string;
    name: string;
    eligible: boolean;
    workspace: "worktree" | "repo_read" | "none" | null;
    blockers: readonly string[];
  } | null;
  // `null` when fully launchable; otherwise a typed reason the page can label.
  flowIssue:
    | "unconfigured"
    | "flow_missing"
    | "no_revision"
    | "not_enabled"
    | "not_installed"
    | "unsupported_schema"
    | "incompatible"
    | "target_ineligible"
    | null;
  flowIssueReason: string | null;
  runner: { id: string; model: string; adapter: string } | null;
  runnerTier: RunnerResolutionTier | "task" | null;
  runnerSlots: FlowRunnerSlotPreview[];
  consensusRunnerSlots: ConsensusRunnerSlotPreview[];
  baseBranch: string;
  targetBranch: string;
  deliveryPolicy: DeliveryPolicy;
  launchable: boolean;
  launchReason: string;
  executionPolicy: ExecutionPolicy;
};

function providerKind(provider: unknown): string {
  if (
    provider &&
    typeof provider === "object" &&
    "kind" in provider &&
    typeof (provider as { kind?: unknown }).kind === "string"
  ) {
    return (provider as { kind: string }).kind;
  }

  return "unknown";
}

function runnerCatalogEntry(row: Record<string, any>): RunnerCatalogEntry {
  return {
    id: row.id,
    adapter: row.adapter,
    capabilityAgent: row.capabilityAgent,
    model: row.model,
    env: row.env,
    providerKind: providerKind(row.provider),
    permissionPolicy: row.permissionPolicy,
    enabled: row.enabled,
    ready: row.readinessStatus === "Ready",
  };
}

// Read-only mirror of the launch resolution in
// `app/api/runs/launch-options/route.ts` (the source of truth for what a launch
// uses). Unlike that route it NEVER throws on a non-launchable flow/runner — it
// degrades to a typed `flowIssue` / `runner: null` so the task page renders the
// config it can resolve. Keep the runner-tier order and delivery-policy layering
// in sync with that route.
export async function resolveTaskLaunchConfig(
  taskId: string,
): Promise<TaskLaunchConfig | null> {
  const db = getDb();

  const task = (await db.select().from(tasks).where(eq(tasks.id, taskId)))[0];

  if (!task) return null;

  const project = (
    await db.select().from(projects).where(eq(projects.id, task.projectId))
  )[0];

  if (!project) return null;

  const mainBranch = project.mainBranch ?? "main";
  let assignedSettings: Awaited<ReturnType<typeof resolveAgentTaskLaunchSettings>> | null = null;

  let flowRow: Record<string, any> | null = null;
  let revision: Record<string, any> | null = null;
  let assignedAgent: TaskLaunchConfig["assignedAgent"] = null;
  let assignedAgentRunnerId: string | null = null;
  let flowIssue: TaskLaunchConfig["flowIssue"] =
    task.flowId || task.assignedAgentLinkId ? null : "unconfigured";

  if (task.assignedAgentLinkId) {
    const evaluation = await evaluateAttachmentTaskEligibility(db, {
      projectId: project.id,
      linkId: task.assignedAgentLinkId,
      requireOptIn: true,
      runnerOverrideId: task.runnerId ?? undefined,
    });

    assignedAgent = {
      linkId: evaluation.linkId,
      agentId: evaluation.agentId,
      name: evaluation.name || evaluation.agentId,
      eligible: evaluation.eligible,
      workspace: evaluation.workspace,
      blockers: evaluation.blockers,
    };
    assignedAgentRunnerId = evaluation.runnerId;
    if (evaluation.eligible && evaluation.workspace) {
      try {
        assignedSettings = await resolveAgentTaskLaunchSettings(
          db, task, project, {
            agentId: evaluation.agentId,
            workspace: evaluation.workspace,
            runnerId: task.runnerId ?? undefined,
          }, { assignedPrimary: true },
        );
      } catch (error) {
        if (!isMaisterError(error) || !["CONFIG", "PRECONDITION", "EXECUTOR_UNAVAILABLE"].includes(error.code))
          throw error;

        const reason = error.details?.reason;

        assignedAgent = {
          ...assignedAgent, eligible: false,
          blockers: [typeof reason === "string" ? reason : "target_ineligible"],
        };
      }
    }
    if (!assignedSettings) {
      flowIssue = "target_ineligible";
    }
  } else if (task.flowId) {
    flowRow =
      (await db.select().from(flows).where(eq(flows.id, task.flowId)))[0] ??
      null;

    if (!flowRow) {
      flowIssue = "flow_missing";
    } else if (!flowRow.enabledRevisionId) {
      flowIssue = "no_revision";
    } else if (
      !LAUNCHABLE_FLOW_ENABLEMENT_STATES.has(flowRow.enablementState)
    ) {
      flowIssue = "not_enabled";
    } else {
      revision =
        (
          await db
            .select()
            .from(flowRevisions)
            .where(eq(flowRevisions.id, flowRow.enabledRevisionId))
        )[0] ?? null;

      if (!revision) {
        flowIssue = "no_revision";
      } else if (revision.packageStatus !== "Installed") {
        flowIssue = "not_installed";
      } else if (!isSchemaVersionSupported(revision.schemaVersion)) {
        flowIssue = "unsupported_schema";
      } else if (
        !isEngineCompatible(
          revision.engineMin ?? undefined,
          revision.engineMax ?? undefined,
        ).compatible
      ) {
        flowIssue = "incompatible";
      } else if (!classifyStoredFlowManifest(revision.manifest).compatible) {
        flowIssue = "incompatible";
      }
    }
  }

  const [runtimeRows, runnerRows, runnerBinding, bindings] = await Promise.all([
    db
      .select()
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton")),
    db.select().from(platformAcpRunners),
    flowRow ? readFlowRunnerBinding(db, flowRow.id) : Promise.resolve(null),
    revision
      ? loadFlowRunnerBindings(db, project.id, revision.id)
      : Promise.resolve([]),
  ]);
  const platformRuntime = runtimeRows[0];
  const runnerCatalog = runnerRows.map(runnerCatalogEntry);

  const manifestCompatibility = revision
    ? classifyStoredFlowManifest(revision.manifest)
    : null;
  const compatibleManifest = manifestCompatibility?.compatible
    ? manifestCompatibility.manifest
    : null;
  const runnerInspection =
    platformRuntime?.defaultRunnerId &&
    revision &&
    flowRow &&
    compatibleManifest &&
    flowIssue === null
      ? inspectFlowRunners({
          manifest: compatibleManifest,
          bindings,
          taskRunnerId: task.runnerId,
          projectFlow: {
            defaultRunnerId: runnerBinding?.defaultRunnerId ?? null,
          },
          platformFlow: { defaultRunnerId: revision.defaultRunnerId ?? null },
          project: { defaultRunnerId: project.defaultRunnerId },
          platform: { defaultRunnerId: platformRuntime.defaultRunnerId },
          runners: runnerCatalog,
        })
      : null;
  const primarySession = runnerInspection?.sessions.find(
    (session) => session.sessionName === runnerInspection.primarySessionName,
  );
  const resolvedDefaultId =
    primarySession?.status === "resolved"
      ? primarySession.resolution.runnerId
      : null;
  const resolvedTier =
    primarySession?.status === "resolved"
      ? primarySession.resolution.runnerResolutionTier
      : null;
  const effectiveRunnerId =
    (task.runnerId as string | null) ??
    (assignedAgent ? assignedAgentRunnerId : resolvedDefaultId);
  const runnerSlots = runnerInspection
    ? toFlowRunnerSlotPreviews(runnerInspection)
    : [];
  const consensusRunnerSlots =
    runnerInspection?.consensus.map(toConsensusRunnerSlotPreview) ?? [];
  const runnerIssue =
    flowIssue === null &&
    !assignedAgent &&
    (runnerBinding?.unavailable ||
      !runnerInspection ||
      [...runnerInspection.sessions, ...runnerInspection.consensus].some(
        (slot) => slot.status === "unresolved",
      ))
      ? "runner_unresolved"
      : flowIssue === null && assignedAgent && !effectiveRunnerId
        ? "runner_unresolved"
        : null;
  const effectiveRunnerRow = effectiveRunnerId
    ? (runnerRows.find(
        (row: Record<string, any>) => row.id === effectiveRunnerId,
      ) ?? null)
    : null;
  const runner = effectiveRunnerRow
    ? {
        id: effectiveRunnerRow.id,
        model: effectiveRunnerRow.model,
        adapter: effectiveRunnerRow.adapter,
      }
    : null;

  const projectPolicy = resolveDeliveryPolicy({
    projectDefault:
      project.deliveryPolicyDefault as StoredDeliveryPolicy | null,
    projectPromotionMode: project.promotionMode,
    projectMainBranch: mainBranch,
  });
  const baseBranch = assignedSettings?.baseBranch ?? task.baseBranch ?? mainBranch;
  const targetBranch = assignedSettings?.targetBranch ?? task.targetBranch ?? baseBranch;
  const deliveryPolicy: DeliveryPolicy = assignedSettings
    ? { ...assignedSettings.deliveryPolicy, targetBranch }
    : {
    ...projectPolicy,
    ...(task.promotionMode
      ? {
          strategy:
            task.promotionMode === "pull_request"
              ? ("pull_request" as const)
              : ("merge" as const),
        }
      : {}),
    targetBranch,
  };
  const executionPolicy = assignedSettings?.executionPolicy ?? resolveExecutionPolicy({
    taskDefault: (task.executionPolicy as ExecutionPolicy | null) ?? null,
    projectDefault:
      (project.executionPolicyDefault as ExecutionPolicy | null) ?? null,
  });

  const latestPrimaryRun = await getLatestPrimaryRun(task.id, db);
  const openBlockers =
    (await getOpenRelationBlockers([task.id], db)).get(task.id) ?? [];
  const openBlocking = await countOpenBlockingClarifications(task.id, db);
  const manual = classifyManualTaskLaunchability(
    {
      status: task.status ?? "Backlog",
      triageStatus: (task.triageStatus as "triaged" | "flagged" | null) ?? null,
      triageFlagOrigin: task.triageFlagOrigin,
      queuePaused: task.queuePaused,
    },
    latestPrimaryRun,
    { openBlockers },
    { openBlocking },
  );
  const flowIssueReason =
    manifestCompatibility && !manifestCompatibility.compatible
      ? manifestCompatibility.reason.message
      : null;
  const launchReason =
    manual === "launchable"
      ? (flowIssue ?? runnerIssue ?? "launchable")
      : manual;

  return {
    flow: flowRow ? { id: flowRow.id, refId: flowRow.flowRefId } : null,
    ...(assignedAgent ? { assignedAgent } : {}),
    flowIssue,
    flowIssueReason,
    runner,
    runnerTier: task.runnerId ? "task" : resolvedTier,
    runnerSlots,
    consensusRunnerSlots,
    baseBranch,
    targetBranch,
    deliveryPolicy,
    launchable:
      manual === "launchable" && flowIssue === null && runnerIssue === null,
    launchReason,
    executionPolicy,
  };
}
