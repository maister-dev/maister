import "server-only";

import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { RunnerCatalogEntry } from "@/lib/acp-runners/resolve";
import type {
  AgentRouteWhenSource,
  ParsedAgentDefinition,
} from "@/lib/agents/definition";
import type {
  AgentInstallPin,
  EffectiveAgentDefinition,
} from "@/lib/agents/effective";
import type { Db } from "@/lib/execution-host/db";
import type { DeliveryObligation } from "@/lib/runs/delivery-policy";
import type { AgentBaseOverride } from "./agent-base-branch";
import type { AttachmentEligibilityBlocker } from "./execution-target-schema";
import type { AgentTaskParticipation } from "./execution-witness-types";
import type { TaskAgentFiles } from "./launch-agent-files";
import type { TaskLaunchPlacementPolicy } from "./launch-schema";
import type { DirectHostResolver } from "./launch-source-authority";

import pino from "pino";

import { loadProjectRunnerCatalog } from "@/lib/acp-runners/catalog";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import {
  resolveAgentConfig,
  validateInstanceConfig,
} from "@/lib/agents/config";
import { resolveEffectiveRouteWhen } from "@/lib/agents/definition";
import {
  projectAgentInstalls,
  splitQualifiedAgentId,
} from "@/lib/agents/effective";
import {
  resolveAgentContextExecutionPolicy,
  resolveRunnerForAgent,
} from "@/lib/agents/launch-runtime";
import { resolveCurrentAgentMcps } from "@/lib/agents/project-instance-profile";
import { retryDigest } from "@/lib/agents/retry-digest";
import { agentProjectLinks, agents, projects } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { interactiveProjectPlacementPolicy } from "@/lib/execution-host/project-placement";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import {
  offlineAgentIsolationDecision,
  resolveOfflineAgentAuthority,
} from "@/lib/execution-isolation/agent-authority-pure";
import {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
} from "./agent-attachment-digest";
import { agentBaseOverride } from "./agent-base-branch";
import { taskAgentFiles } from "./launch-agent-files";
import {
  canCaptureTaskIsolation,
  previewTaskIsolation,
} from "./launch-isolation";
import { launchSourceHostIds } from "./launch-source-authority";

const log = pino({
  name: "task-execution-target",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AttachmentTaskEligibility = Readonly<{
  linkId: string;
  agentId: string;
  name: string;
  description: string;
  packageName: string;
  packageVersionLabel: string | null;
  routeWhen: string | null;
  routeWhenSource: AgentRouteWhenSource;
  linkRevision: number;
  taskParticipation: AgentTaskParticipation;
  workspace: "none" | "repo_read" | "worktree" | null;
  baseOverrideOrigin?: AgentBaseOverride["origin"];
  deliveryObligation: DeliveryObligation | null;
  runnerId: string | null;
  runnerOverrideId: string | null;
  packageInstallId: string | null;
  /** True when the attachment satisfies every structural, package, config, runner, host and isolation gate (independent of task_participation='off'). */
  canParticipate: boolean;
  /** True when `canParticipate` AND `taskParticipation` permits manual assignment (`manual` or `automatic`). */
  eligible: boolean;
  blockers: readonly AttachmentEligibilityBlocker[];
}>;

/**
 * Pure structural classifier for DTA-02 & P7/DAD-09: finite `mode=session`,
 * `kind=code_delivery`, no Flow binding, manual trigger, permitted risk,
 * non-qualifier, non-specialist, and supported session workspace
 * (`worktree` for code delivery or `repo_read`/`none` for non-code reports).
 */
export function classifyAgentDefinitionForTaskAssignment(
  parsed: ParsedAgentDefinition,
): AttachmentEligibilityBlocker[] {
  const blockers: AttachmentEligibilityBlocker[] = [];

  if (parsed.mode !== "session") blockers.push("mode_not_session");
  if (parsed.kind !== "code_delivery") blockers.push("kind_not_code_delivery");
  if (parsed.flow !== null) blockers.push("flow_bound");
  if (!parsed.triggers.includes("manual"))
    blockers.push("manual_trigger_required");
  // Assignment has neither a triggering Run nor a webhook payload to supply the ref.
  if (parsed.workspaceRef === "trigger")
    blockers.push("workspace_ref_requires_event");
  if (parsed.riskTier === "destructive") blockers.push("risk_tier_destructive");
  if (parsed.taskQualification !== null) blockers.push("qualifier_excluded");
  if (parsed.specialist !== undefined) blockers.push("specialist_excluded");
  if (
    parsed.workspace !== "worktree" &&
    parsed.workspace !== "repo_read" &&
    parsed.workspace !== "none"
  ) {
    blockers.push("workspace_not_worktree");
  }

  return blockers;
}

function dedupeBlockers(
  blockers: readonly AttachmentEligibilityBlocker[],
): AttachmentEligibilityBlocker[] {
  return [...new Set(blockers)];
}

const assignmentFields = [
  "enabled",
  "taskParticipation",
  "runnerOverrideId",
  "config",
  "selectedSkillPins",
  "toolAuthorityOverride",
  "nativeSubagentPolicy",
  "executionPolicyOverride",
  "deliveryPolicyOverride",
] as const;

export type AssignmentSettings = Pick<
  typeof agentProjectLinks.$inferSelect,
  (typeof assignmentFields)[number]
>;

/** Preview and save must evaluate the same complete post-edit grants.
 * A missing change preserves the stored value. Null and [] are explicit edits. */
export function proposedAssignmentSettings(
  current: Pick<AssignmentSettings, "enabled" | "taskParticipation">,
  patch: Partial<AssignmentSettings> & { additionalMcpRefs?: readonly string[] },
): {
  candidate: Partial<AssignmentSettings>;
  preloadedAdditionalMcpRefs?: readonly string[];
} | null {
  const changed = assignmentFields.filter((field) => patch[field] !== undefined);

  if (!changed.length && patch.additionalMcpRefs === undefined) return null;
  if (
    !(patch.enabled ?? current.enabled) ||
    (patch.taskParticipation ?? current.taskParticipation) === "off"
  ) {
    return null;
  }
  const candidate = Object.fromEntries(
    changed.map((field) => [field, patch[field]]),
  );

  return { candidate, preloadedAdditionalMcpRefs: patch.additionalMcpRefs };
}

/** The effective project pin, not the shared catalog definition, owns routing eligibility. */
export async function evaluateAssignmentPin(
  agentId: string,
  pin: AgentInstallPin | undefined,
  config: typeof agentProjectLinks.$inferSelect.config,
  files: TaskAgentFiles = taskAgentFiles,
): Promise<{
  effective: EffectiveAgentDefinition | null;
  resolvedConfig: ReturnType<typeof resolveAgentConfig> | null;
  blockers: AttachmentEligibilityBlocker[];
}> {
  const blockers: AttachmentEligibilityBlocker[] = [];

  if (!pin) {
    return {
      effective: null,
      resolvedConfig: null,
      blockers: ["package_unattached"],
    };
  }
  if (pin.packageStatus !== "Installed") blockers.push("package_not_installed");
  if (pin.trustStatus !== "trusted" && pin.trustStatus !== "trusted_by_policy")
    blockers.push("package_untrusted");
  if (blockers.length > 0) {
    return { effective: null, resolvedConfig: null, blockers };
  }

  let effective: EffectiveAgentDefinition;

  try {
    effective = await files.definition(agentId, pin);
  } catch (error) {
    if (
      !isMaisterError(error) ||
      !["PRECONDITION", "CONFIG"].includes(error.code)
    ) {
      throw error;
    }

    return {
      effective: null,
      resolvedConfig: null,
      blockers: ["definition_unavailable"],
    };
  }
  blockers.push(...classifyAgentDefinitionForTaskAssignment(effective.parsed));
  const resolvedConfig = resolveAgentConfig(effective.parsed.config, config);

  if (validateInstanceConfig(effective.parsed.config, resolvedConfig)) {
    blockers.push("config_invalid");
  }

  return { effective, resolvedConfig, blockers };
}

export type EvaluateOneAttachmentInput = Readonly<{
  project: typeof projects.$inferSelect;
  link: typeof agentProjectLinks.$inferSelect;
  agent: typeof agents.$inferSelect;
  pin: AgentInstallPin | undefined;
  runnerCatalog: readonly RunnerCatalogEntry[];
  placementPolicy: Awaited<
    ReturnType<typeof interactiveProjectPlacementPolicy>
  >;
  isolationSettings: LoadedRunnerIsolationSettings;
  needsDependencySetup: boolean;
  requireOptIn: boolean;
  preloadedPlatformDefaultRunnerId?: string | null;
  directHostIds?: DirectHostResolver;
  packageDigestCache?: Map<string, Promise<string>>;
  preloadedHostIds?: Readonly<{
    withRepo: readonly string[] | null;
    withoutRepo: readonly string[] | null;
  }>;
  preloadedAdditionalMcpRefs?: readonly string[];
  runnerOverrideId?: string | null;
  agentFiles?: TaskAgentFiles;
}>;

function isAssignableCodeDeliverySession(
  parsed: ParsedAgentDefinition,
): parsed is ParsedAgentDefinition & {
  workspace: "worktree" | "repo_read" | "none";
} {
  return (
    parsed.mode === "session" &&
    parsed.kind === "code_delivery" &&
    (parsed.workspace === "worktree" ||
      parsed.workspace === "repo_read" ||
      parsed.workspace === "none") &&
    parsed.flow === null &&
    parsed.taskQualification === null &&
    parsed.specialist === undefined
  );
}

async function checkAttachmentHostSupport(
  db: Db,
  input: EvaluateOneAttachmentInput,
  targetWorkspace: "worktree" | "repo_read" | "none",
): Promise<AttachmentEligibilityBlocker | null> {
  if (!input.placementPolicy && input.project.sourceKind !== "remote") {
    return null;
  }
  const requiresRepositorySource = targetWorkspace !== "none";
  const preloaded = requiresRepositorySource
    ? input.preloadedHostIds?.withRepo
    : input.preloadedHostIds?.withoutRepo;
  const hostIds =
    preloaded !== undefined && preloaded !== null
      ? preloaded
      : await launchSourceHostIds(
          db,
          input.project.id,
          input.placementPolicy ?? { kind: "anyEligible" },
          { requiresRepositorySource, directHostIds: input.directHostIds },
        );

  return hostIds.length === 0 ? "host_unavailable" : null;
}

async function checkAttachmentRequiredIsolation(
  db: Db,
  input: EvaluateOneAttachmentInput,
  candidateLink: typeof agentProjectLinks.$inferSelect,
  effective: EffectiveAgentDefinition,
  resolution: Awaited<ReturnType<typeof resolveRunnerForAgent>>,
  resolvedConfig: ReturnType<typeof resolveAgentConfig> | null,
  targetWorkspace: "worktree" | "repo_read" | "none",
): Promise<AttachmentEligibilityBlocker | null> {
  const { project, link, agent } = input;
  const runnerIsolation = input.isolationSettings.runners.get(
    resolution.runnerId,
  );
  const isolationRequired = Boolean(
    input.isolationSettings.platform.policy?.required ||
      input.isolationSettings.project?.policy?.required ||
      runnerIsolation?.policy?.required,
  );

  if (!isolationRequired) return null;

  const executionPolicy = resolveAgentContextExecutionPolicy({
    agent,
    effective,
    link: candidateLink,
    project,
  });
  const digestPromise = input.packageDigestCache?.get(effective.installedPath);
  const packageContentDigest = await (digestPromise ??
    (() => {
      const p = (input.agentFiles ?? taskAgentFiles).digest(
        effective.installedPath,
      );

      input.packageDigestCache?.set(effective.installedPath, p);

      return p;
    })());
  const additionalMcpRefs =
    input.preloadedAdditionalMcpRefs !== undefined
      ? input.preloadedAdditionalMcpRefs
      : await loadTaskAgentAttachmentAdditionalMcpRefs(db, link.id);
  const authorization = resolveOfflineAgentAuthority({
    selectedSkillCount: candidateLink.selectedSkillPins?.length ?? 0,
    effectiveExternalMcps: await resolveCurrentAgentMcps(
      db,
      candidateLink,
      effective.parsed.capabilityProfile?.mcps ?? [],
      additionalMcpRefs,
    ),
    projectId: project.id,
    agentId: agent.id,
    effective,
    runner: resolution.runnerSnapshot,
    workspace: targetWorkspace,
    packageContentDigest,
    attachmentDigest: taskAgentAttachmentDigest(candidateLink, {
      additionalMcpRefs,
    }),
    configurationDigest: retryDigest(resolvedConfig),
  });
  const decision =
    authorization &&
    canCaptureTaskIsolation(input.isolationSettings, resolution.runnerId) &&
    !input.needsDependencySetup
      ? offlineAgentIsolationDecision(input.isolationSettings, {
          slotKey: "default",
          runner: resolution.runnerSnapshot,
          workspace: targetWorkspace,
          authorization,
          executionPolicy,
        })
      : null;

  if (!decision) return "isolation_unsupported";

  const preview = await previewTaskIsolation(db, {
    projectId: project.id,
    directHostIds: input.directHostIds,
    placement: input.placementPolicy ?? { kind: "anyEligible" },
    agentId: agent.id,
    slots: [
      {
        slotKey: "default",
        runner: resolution.runnerSnapshot,
        workspace: targetWorkspace,
        decision,
        authorization: authorization ?? undefined,
      },
    ],
  });

  return preview.slots[0]?.eligible ? null : "isolation_unsupported";
}

export async function evaluateOneAttachment(
  db: Db,
  input: EvaluateOneAttachmentInput,
): Promise<AttachmentTaskEligibility> {
  const { project, link, agent, pin, requireOptIn } = input;
  const effectiveParticipation = link.taskParticipation;
  const effectiveRunnerOverride =
    input.runnerOverrideId !== undefined
      ? input.runnerOverrideId
      : link.runnerOverrideId;

  const structuralBlockers: AttachmentEligibilityBlocker[] = [];

  if (project.archivedAt !== null) structuralBlockers.push("project_archived");
  if (!link.enabled) structuralBlockers.push("link_disabled");
  if (!agent.enabled) structuralBlockers.push("agent_disabled");
  if (agent.quarantinedAt !== null) structuralBlockers.push("agent_quarantined");

  const {
    effective,
    resolvedConfig,
    blockers: pinBlockers,
  } = await evaluateAssignmentPin(agent.id, pin, link.config, input.agentFiles);

  structuralBlockers.push(...pinBlockers);
  let resolvedRunnerId: string | null =
    effectiveRunnerOverride ?? effective?.parsed.runner ?? null;

  if (effective && isAssignableCodeDeliverySession(effective.parsed)) {
    const targetWorkspace = effective.parsed.workspace;
    const candidateLink = {
      ...link,
      runnerOverrideId: effectiveRunnerOverride,
    };

    try {
      const resolution = await resolveRunnerForAgent(
        db,
        { agent, effective, link: candidateLink, project },
        null,
        targetWorkspace,
        input.runnerCatalog,
        input.preloadedPlatformDefaultRunnerId,
      );

      resolvedRunnerId = resolution.runnerId;

      const hostBlocker = await checkAttachmentHostSupport(
        db,
        input,
        targetWorkspace,
      );

      if (hostBlocker) structuralBlockers.push(hostBlocker);

      const isolationBlocker = await checkAttachmentRequiredIsolation(
        db,
        input,
        candidateLink,
        effective,
        resolution,
        resolvedConfig,
        targetWorkspace,
      );

      if (isolationBlocker) structuralBlockers.push(isolationBlocker);
    } catch (error) {
      if (
        !isMaisterError(error) ||
        !["PRECONDITION", "CONFIG", "EXECUTOR_UNAVAILABLE"].includes(error.code)
      ) {
        throw error;
      }
      structuralBlockers.push("runner_unavailable");
    }
  }

  const dedupedStructural = dedupeBlockers(structuralBlockers);
  const canParticipate = dedupedStructural.length === 0;
  const optedIn =
    effectiveParticipation === "manual" ||
    effectiveParticipation === "automatic";
  const blockers = dedupeBlockers([
    ...dedupedStructural,
    ...(requireOptIn && !optedIn ? (["task_participation_off"] as const) : []),
  ]);
  const eligible = canParticipate && optedIn;

  if (blockers.length > 0) {
    log.debug(
      {
        projectId: project.id,
        linkId: link.id,
        agentId: agent.id,
        taskParticipation: effectiveParticipation,
        blockers,
      },
      "project attachment excluded from task assignment",
    );
  }

  const resolvedRoute = resolveEffectiveRouteWhen({
    definitionRouteWhen: effective ? effective.parsed.routeWhen : agent.routeWhen,
    linkRouteWhenOverride: link.routeWhenOverride,
  });

  const resolvedWorkspace: "none" | "repo_read" | "worktree" | null =
    effective?.parsed.workspace ??
    (agent.workspace === "worktree" ||
    agent.workspace === "repo_read" ||
    agent.workspace === "none"
      ? agent.workspace
      : null);
  const resolvedObligation: DeliveryObligation | null =
    resolvedWorkspace === "worktree"
      ? "code_delivery"
      : resolvedWorkspace === "repo_read" || resolvedWorkspace === "none"
        ? "non_code_report"
        : null;

  return {
    linkId: link.id,
    agentId: agent.id,
    name: effective?.parsed.name ?? agent.name,
    description: effective?.parsed.description ?? agent.description,
    packageName: agent.packageName,
    packageVersionLabel: effective?.versionLabel ?? agent.versionLabel ?? null,
    routeWhen: resolvedRoute.routeWhen,
    routeWhenSource: resolvedRoute.source,
    linkRevision: link.linkRevision,
    taskParticipation: effectiveParticipation,
    workspace: resolvedWorkspace,
    baseOverrideOrigin: agentBaseOverride({
      workspaceRef:
        resolvedWorkspace === "repo_read"
          ? (effective?.parsed.workspaceRef ?? null)
          : null,
      branchBase: link.branchBase,
      recommended: effective?.parsed.recommended?.branch_base,
    })?.origin,
    deliveryObligation: resolvedObligation,
    runnerId: resolvedRunnerId,
    runnerOverrideId: effectiveRunnerOverride,
    packageInstallId: effective?.packageInstallId ?? pin?.packageInstallId ?? null,
    canParticipate,
    eligible,
    blockers,
  };
}

export async function evaluateAttachmentCandidate(
  db: Db,
  input: Omit<
    EvaluateOneAttachmentInput,
    | "pin"
    | "runnerCatalog"
    | "placementPolicy"
    | "isolationSettings"
    | "needsDependencySetup"
  > & { placementPolicy?: TaskLaunchPlacementPolicy },
): Promise<AttachmentTaskEligibility> {
  const { project, agent } = input;
  const { packageName } = splitQualifiedAgentId(agent.id);
  const [pin] = await projectAgentInstalls(db, project.id, packageName);
  const placementPolicy =
    input.placementPolicy ??
    (await interactiveProjectPlacementPolicy(db, project));
  const runnerCatalog = await loadProjectRunnerCatalog(db, project, {
    placement: placementPolicy ?? undefined,
  });
  const needsDependencySetup = await projectNeedsDependencySetup(db, project.id);
  const isolationSettings = await readRunnerIsolationSettings(
    { projectId: project.id, runnerIds: runnerCatalog.map((r) => r.id) },
    db,
  );

  return evaluateOneAttachment(db, {
    ...input,
    pin,
    runnerCatalog,
    placementPolicy,
    isolationSettings,
    needsDependencySetup,
  });
}
