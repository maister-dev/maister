import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { RunnerIsolationContext } from "@/lib/acp-runners/isolation-policy";
import type { FlowRunnerInspection } from "@/lib/acp-runners/flow-preflight";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { StoredIsolationDecision } from "@/lib/db/isolation-storage-types";
import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchPlacementPolicy } from "./launch-schema";
import type {
  IsolationPolicyLayer,
  IsolationWorkspace,
} from "../../../runtime/isolation-access-policy";

import { eq } from "drizzle-orm";

import {
  type DirectHostResolver,
  launchSourceHostIds,
  readLaunchSourceHost,
} from "./launch-source-authority";

import {
  loadRunnerIsolationSettings,
  readRunnerIsolationSettings,
} from "@/lib/acp-runners/isolation-settings";
import { projectRunnerIsolation } from "@/lib/acp-runners/isolation-policy";
import { executionHosts, platformAcpRunners } from "@/lib/db/schema";
import { readQualifiedIsolationCapability } from "@/lib/execution-host/capability-evidence";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";
import { evaluateOperationDemand } from "@/lib/execution-host/operation-demand";
import { flowCompanionRefusal, requireProtectedRunnerReadiness, type ProtectedCompanionInventory } from "@/lib/execution-isolation/preflight";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { compileManifest } from "@/lib/flows/graph/compile";

/**
 * Keep the settings fence in a draining preview, but do not mint a required
 * decision. The preview reports the limiting layer and admission refuses it.
 * Optional work still needs its normal capture during drain.
 */
export function canCaptureTaskIsolation(
  settings: LoadedRunnerIsolationSettings,
  runnerId: string,
): boolean {
  if (settings.admissionState === "prepare") return false;
  if (settings.admissionState === "active") return true;

  return !(
    settings.platform.policy?.required ||
    settings.project?.policy?.required ||
    settings.runners.get(runnerId)?.policy?.required
  );
}

export async function taskIsolationRevisionFence(
  db: Db,
  projectId: string,
  runnerIds: readonly string[],
) {
  const settings = await readRunnerIsolationSettings(
    { projectId, runnerIds },
    db,
  );

  return isolationRevisionFence(settings);
}

function isolationRevisionFence(settings: LoadedRunnerIsolationSettings) {
  const { admissionState, platform, project, runners } = settings;
  const editedRunners = [...runners.values()]
    .filter(({ revision }) => revision > 0)
    .map(({ id, revision }) => ({ id, revision }));
  const projectRevision = project?.revision ?? 0;

  if (
    admissionState === "prepare" &&
    platform.revision === 0 &&
    projectRevision === 0 &&
    editedRunners.length === 0
  ) {
    return {};
  }

  return {
    isolation: {
      version: 1,
      admissionState,
      platformRevision: platform.revision,
      projectRevision,
      runners: editedRunners,
    },
  };
}

/** Called under the reservation owner before recomputing the metadata fence. */
export async function lockTaskLaunchIsolationSettings(
  db: Db,
  projectId: string,
): Promise<LoadedRunnerIsolationSettings> {
  const runners = await db
    .select({ id: platformAcpRunners.id })
    .from(platformAcpRunners);

  return loadRunnerIsolationSettings(
    { projectId, runnerIds: runners.map(({ id }) => id) },
    db,
  );
}

type FlowWorkspaceAccess = "none" | "read" | "write";
const WORKSPACE_MODE = {
  none: "none",
  read: "repo_read",
  write: "worktree",
} as const;
const ACCESS_BY_SCOPE = ["none", "read", "write"] as const;
const LIMITING_LAYERS: readonly IsolationPolicyLayer[] = [
  "platform",
  "runner",
  "project",
  "company",
  "personal",
  "workload",
  "workspace",
];
const PREVIEW_SLOT_KEY = /^[^\u0000-\u001f\u007f]{1,256}$/u;

export type TaskIsolationPreviewSlot = Readonly<{
  slotKey: string;
  runner: Readonly<{ id: string; capabilityAgent: string }> | null;
  workspace: IsolationWorkspace;
  decision?: StoredIsolationDecision;
  workspaceDecision?: StoredIsolationDecision | null;
  flowWorkspaceAccess?: FlowWorkspaceAccess;
  unqualifiedCompanion?: keyof ProtectedCompanionInventory;
  authorization?: Readonly<{
    authority: RunnerIsolationContext["authority"];
    workload: RunnerIsolationContext["workload"];
  }>;
}>;

type PreviewReason =
  | "launch_isolation_unavailable"
  | "launch_isolation_access_exceeds_ceiling"
  | "launch_isolation_executor_unavailable";
type PreviewSlot = Readonly<{
  slotKey: string;
  class: "isolated" | "legacy";
  eligible: boolean;
  limitingLayer: IsolationPolicyLayer | "host" | null;
  reason: PreviewReason | null;
  action: "adjust_settings" | "choose_host" | "wait_for_host" | null;
}>;
export type TaskIsolationPreview = Readonly<{
  version: 1;
  slots: readonly PreviewSlot[];
}>;

/** Read workload demand from the compiled launcher slots, including the Flow's workspace ceilings. */
export function flowIsolationPreviewSlots(
  manifest: FlowYamlV1,
  inspection: FlowRunnerInspection,
  options?: Readonly<{
    approvedHttpMcpRefs?: ReadonlySet<string>;
    extraConsensus?: readonly (
      | Readonly<{
          slotKey: string;
          status: "resolved";
          resolution: Readonly<{
            runnerSnapshot: Readonly<{ id: string; capabilityAgent: string }>;
          }>;
        }>
      | Readonly<{
          slotKey: string;
          status: "unresolved";
        }>
    )[];
  }>,
): readonly TaskIsolationPreviewSlot[] {
  const modes = new Map<string, FlowWorkspaceAccess[]>();
  const unqualifiedCompanion =
    flowCompanionRefusal(
      manifest,
      false,
      undefined,
      options?.approvedHttpMcpRefs
        ? { approvedHttpMcpRefs: options.approvedHttpMcpRefs }
        : undefined,
    ) ?? undefined;

  for (const node of compileManifest(manifest).nodes.values()) {
    if (!node.session) continue;
    const settings = node.settings;
    const access =
      settings && typeof settings === "object" && "workspaceAccess" in settings
        ? settings.workspaceAccess
        : undefined;
    const mode = access === "read" || access === "none" ? access : "write";

    modes.set(node.session, [...(modes.get(node.session) ?? []), mode]);
  }

  return [
    ...inspection.sessions.map((slot): TaskIsolationPreviewSlot => {
      const declared = modes.get(slot.sessionName) ?? ["write"];
      const bounds = declared.map((access) => ACCESS_BY_SCOPE.indexOf(access));

      return {
        slotKey: slot.sessionName,
        runner:
          slot.status === "resolved" ? slot.resolution.runnerSnapshot : null,
        workspace: WORKSPACE_MODE[ACCESS_BY_SCOPE[Math.max(...bounds)]],
        flowWorkspaceAccess: ACCESS_BY_SCOPE[Math.min(...bounds)],
        unqualifiedCompanion,
      };
    }),
    ...[...inspection.consensus, ...(options?.extraConsensus ?? [])].map(
      (slot): TaskIsolationPreviewSlot => ({
        slotKey: slot.slotKey,
        runner:
          slot.status === "resolved" ? slot.resolution.runnerSnapshot : null,
        workspace: "worktree",
        unqualifiedCompanion,
      }),
    ),
  ];
}

/** Advisory read only. The command owner must independently authorize and capture actual grants. */
export async function previewTaskIsolation(
  db: Db,
  input: Readonly<{
    projectId: string;
    slots: readonly TaskIsolationPreviewSlot[];
    placement: TaskLaunchPlacementPolicy | null;
    directHostIds?: DirectHostResolver;
    flowRevisionId?: string;
    agentId?: string;
  }>,
): Promise<TaskIsolationPreview> {
  const { projectId, placement } = input;
  const { slots } = input;

  if (
    slots.length > 64 ||
    slots.some(({ slotKey }) => !PREVIEW_SLOT_KEY.test(slotKey)) ||
    new Set(slots.map(({ slotKey }) => slotKey)).size !== slots.length
  ) {
    throw new MaisterError(
      "CONFIG",
      "Execution isolation preview has malformed or too many slots",
      {
        details: { reason: "launch_request_invalid" },
      },
    );
  }
  const settings = await readRunnerIsolationSettings(
    {
      projectId,
      runnerIds: slots.flatMap(({ runner }) => (runner ? [runner.id] : [])),
    },
    db,
  );
  const protectedDecisions: StoredIsolationDecision[] = [];
  const results = slots.map((slot): PreviewSlot => {
    const runnerSettings = slot.runner ? settings.runners.get(slot.runner.id) : null;
    const runnerPolicy = runnerSettings?.policy;
    const captured = slot.decision;
    if (captured && (
      settings.admissionState === "prepare" ||
      (captured.required && settings.admissionState !== "active") ||
      captured.sourceRevisions.platform !== settings.platform.revision ||
      captured.sourceRevisions.project?.id !== settings.project?.id ||
      captured.sourceRevisions.project?.revision !== settings.project?.revision ||
      captured.sourceRevisions.runner?.id !== runnerSettings?.id ||
      captured.sourceRevisions.runner?.revision !== runnerSettings?.revision
    )) throw new MaisterError("CONFLICT", "Launch settings have changed", {
      details: { reason: "launch_settings_changed" },
    });
    const workload = slot.authorization?.workload;
    const requiredBy =
      workload?.demand.required || workload?.restriction?.required
        ? "workload"
        : settings.project?.policy?.required
          ? "project"
          : runnerPolicy?.required
            ? "runner"
            : settings.platform.policy?.required
              ? "platform"
              : null;

    const hasSlotDecision =
      captured !== undefined &&
      captured.slot === slot.slotKey &&
      captured.runnerId === slot.runner?.id;
    const legacyEligible =
      requiredBy === null &&
      (settings.admissionState === "prepare" ||
        ((settings.admissionState === "active" ||
          settings.admissionState === "drain") &&
          hasSlotDecision &&
          captured.required === false));

    if (legacyEligible) {
      return {
        slotKey: slot.slotKey,
        class: "legacy",
        eligible: true,
        limitingLayer: null,
        reason: null,
        action: null,
      };
    }
    const unavailable: PreviewSlot = {
      slotKey: slot.slotKey,
      class: requiredBy === null ? "legacy" : "isolated",
      eligible: false,
      limitingLayer: requiredBy,
      reason: "launch_isolation_unavailable",
      action: null,
    } as const;

    if (
      settings.admissionState !== "active" ||
      !slot.runner ||
      (slot.unqualifiedCompanion !== undefined &&
        !((slot.unqualifiedCompanion === "requirement_probe" || slot.unqualifiedCompanion === "flow_command" ||
            slot.unqualifiedCompanion === "flow_setup") &&
          hasSlotDecision &&
          captured.required && slot.workspaceDecision?.required))
    )
      return unavailable;
    if (hasSlotDecision && captured.required) {
      protectedDecisions.push(captured);

      return { ...unavailable, limitingLayer: "host", action: "choose_host" };
    }
    if (!slot.authorization) return unavailable;
    const { authority, workload: authorizedWorkload } = slot.authorization;
    const workspaceCeilings = [
      authorizedWorkload.flowWorkspaceAccess,
      slot.flowWorkspaceAccess,
    ].flatMap((access) =>
      access === undefined ? [] : [ACCESS_BY_SCOPE.indexOf(access)],
    );
    const flowWorkspaceAccess =
      workspaceCeilings.length === 0
        ? undefined
        : ACCESS_BY_SCOPE[Math.min(...workspaceCeilings)];

    try {
      const { isolationDecision } = projectRunnerIsolation(
        slot.runner,
        slot.slotKey,
        {
          settings,
          authority,
          workload: { ...authorizedWorkload, flowWorkspaceAccess },
        },
        slot.workspace,
      );

      if (isolationDecision?.required !== true) return unavailable;
      protectedDecisions.push(isolationDecision);

      return { ...unavailable, limitingLayer: "host", action: "choose_host" };
    } catch (error) {
      if (!isMaisterError(error)) throw error;
      if (error.details?.reason === "launch_isolation_access_exceeds_ceiling") {
        return {
          ...unavailable,
          limitingLayer:
            LIMITING_LAYERS.find(
              (layer) => layer === error.details?.limitingLayer,
            ) ?? requiredBy,
          reason: "launch_isolation_access_exceeds_ceiling",
          action: "adjust_settings",
        };
      }
      if (error.details?.reason !== "launch_isolation_unavailable") throw error;

      return unavailable;
    }
  });

  if (
    placement &&
    slots.every(({ runner }) => runner !== null) &&
    protectedDecisions.length &&
    (await hasQualifiedIsolationHost(db, {
      projectId,
      placement,
      directHostIds: input.directHostIds,
      flowRevisionId: input.flowRevisionId,
      agentId: input.agentId,
      slots: protectedDecisions,
      workspace: slots[0]?.workspaceDecision,
      sessionRunners: Object.fromEntries(
        slots.flatMap(({ slotKey, runner }) =>
          runner ? [[slotKey, runner.id] as const] : [],
        ),
      ),
    }))
  ) {
    return {
      version: 1,
      slots: results.map((slot) =>
        slot.limitingLayer === "host"
          ? {
              ...slot,
              eligible: true,
              limitingLayer: null,
              reason: null,
              action: null,
            }
          : slot,
      ),
    };
  }

  return { version: 1, slots: results };
}

type IsolationHostDemand = Readonly<{
  projectId: string;
  slots: readonly StoredIsolationDecision[];
  workspace?: StoredIsolationDecision | null;
  flowRevisionId?: string;
  agentId?: string;
  sessionRunners: Readonly<Record<string, string>>;
}>;

async function hasQualifiedIsolationHost(
  db: Db,
  target: IsolationHostDemand &
    Readonly<{ placement: TaskLaunchPlacementPolicy; directHostIds?: DirectHostResolver }>,
): Promise<boolean> {
  const { projectId, placement, slots } = target;
  const requiresRepositorySource = slots.some(
    ({ policy }) => policy.workspace !== "none",
  );
  const sourceOptions = { requiresRepositorySource, directHostIds: target.directHostIds };
  const candidates = await launchSourceHostIds(db, projectId, placement, sourceOptions);

  for (const hostId of candidates) {
    try {
      await readLaunchSourceHost(db, projectId, hostId, sourceOptions);
    } catch (error) {
      if (
        isMaisterError(error) &&
        error.details?.reason === "launch_source_host_unavailable"
      )
        continue;
      throw error;
    }
    if (await qualifiesTaskLaunchIsolationHost(db, hostId, target)) return true;
  }

  return false;
}

/** Check the exact source candidate using the same authority as the launch preview. */
export async function qualifiesTaskLaunchIsolationHost(
  db: Db,
  hostId: string,
  {
    projectId,
    slots,
    workspace = null,
    flowRevisionId,
    agentId,
    sessionRunners,
  }: IsolationHostDemand,
): Promise<boolean> {
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  if (
    !host ||
    host.kind !== "local_direct" ||
    (workspace?.required && !usesHostWorkspacePreparation(host)) ||
    readQualifiedIsolationCapability(host, null)?.capability.driver !==
      "darwin_seatbelt"
  )
    return false;

  const runnerIds = [...new Set(Object.values(sessionRunners))];
  const isolation = { slots, workspace };
  const result = await evaluateOperationDemand(db, host, null, {
    projectId,
    runnerIds,
    flowRevisionId,
    agentId,
    requiresRepositorySource: slots.some(
      ({ policy }) => policy.workspace !== "none",
    ),
    sessionRunners,
    isolation,
  });
  if (result.reason) return false;
  try {
    await requireProtectedRunnerReadiness(db, host, { runnerIds, isolation });

    return true;
  } catch (error) {
    if (
      !isMaisterError(error) ||
      error.details?.reason !== "isolation_unavailable"
    )
      throw error;

    return false;
  }
}
