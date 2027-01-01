import "server-only";

import {
  resolveEffectiveRouteWhen,
  type AgentRouteWhenSource,
  type ParsedAgentDefinition,
} from "@/lib/agents/definition";
import type { AgentInstallPin, EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { RunnerCatalogEntry } from "@/lib/acp-runners/resolve";
import type { LoadedRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import type { Db } from "@/lib/execution-host/db";
import type { DeliveryObligation } from "@/lib/runs/delivery-policy";
import type { AgentTaskParticipation } from "./execution-witness-types";
import type { AttachmentEligibilityBlocker } from "./execution-target-schema";
import type { TaskLaunchPlacementPolicy } from "./launch-schema";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { agentBaseOverride, type AgentBaseOverride } from "./agent-base-branch";
import {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  loadTaskAgentAttachmentsAdditionalMcpRefs,
  taskAgentAttachmentDigest,
} from "./agent-attachment-digest";
import {
  canCaptureTaskIsolation,
  previewTaskIsolation,
} from "./launch-isolation";
import { taskAgentFiles, type TaskAgentFiles } from "./launch-agent-files";
import { launchSourceHostIds, type DirectHostResolver } from "./launch-source-authority";

import { loadProjectRunnerCatalog } from "@/lib/acp-runners/catalog";
import { readRunnerIsolationSettings } from "@/lib/acp-runners/isolation-settings";
import {
  resolveAgentConfig,
  validateInstanceConfig,
} from "@/lib/agents/config";
import { projectAgentInstalls, splitQualifiedAgentId } from "@/lib/agents/effective";
import {
  resolveAgentContextExecutionPolicy,
  resolveRunnerForAgent,
} from "@/lib/agents/launch-runtime";
import { retryDigest } from "@/lib/agents/retry-digest";
import { resolveCurrentAgentMcps } from "@/lib/agents/project-instance-profile";
import { getDb } from "@/lib/db/client";
import {
  agentProjectLinks,
  agents,
  platformRuntimeSettings,
  projects,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { interactiveProjectPlacementPolicy } from "@/lib/execution-host/project-placement";
import { projectNeedsDependencySetup } from "@/lib/execution-host/project-setup-demand";
import {
  offlineAgentIsolationDecision,
  resolveOfflineAgentAuthority,
} from "@/lib/execution-isolation/agent-authority-pure";

export * from "./execution-target-schema";
export * from "./execution-witness-types";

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
  if (parsed.workspaceRef === "trigger") blockers.push("workspace_ref_requires_event");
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
  "enabled", "taskParticipation", "runnerOverrideId", "config", "selectedSkillPins",
  "toolAuthorityOverride", "nativeSubagentPolicy", "executionPolicyOverride", "deliveryPolicyOverride",
] as const;
type AssignmentSettings = Pick<typeof agentProjectLinks.$inferSelect, typeof assignmentFields[number]>;

/** Preview and save must evaluate the same complete post-edit grants.
 * A missing change preserves the stored value. Null and [] are explicit edits. */
export function proposedAssignmentSettings(
  current: Pick<AssignmentSettings, "enabled" | "taskParticipation">,
  patch: Partial<AssignmentSettings> & { additionalMcpRefs?: readonly string[] },
): { candidate: Partial<AssignmentSettings>; preloadedAdditionalMcpRefs?: readonly string[] } | null {
  const changed = assignmentFields.filter((field) => patch[field] !== undefined);
  if (!changed.length && patch.additionalMcpRefs === undefined) return null;
  if (!(patch.enabled ?? current.enabled) ||
    (patch.taskParticipation ?? current.taskParticipation) === "off") return null;
  const candidate = Object.fromEntries(changed.map((field) => [field, patch[field]]));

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
    return { effective: null, resolvedConfig: null, blockers: ["package_unattached"] };
  }
  if (pin.packageStatus !== "Installed") blockers.push("package_not_installed");
  if (pin.trustStatus !== "trusted" && pin.trustStatus !== "trusted_by_policy")
    blockers.push("package_untrusted");
  if (blockers.length > 0) return { effective: null, resolvedConfig: null, blockers };

  let effective: EffectiveAgentDefinition;

  try {
    effective = await files.definition(agentId, pin);
  } catch (error) {
    if (!isMaisterError(error) || !["PRECONDITION", "CONFIG"].includes(error.code))
      throw error;
    return { effective: null, resolvedConfig: null, blockers: ["definition_unavailable"] };
  }
  blockers.push(...classifyAgentDefinitionForTaskAssignment(effective.parsed));
  const resolvedConfig = resolveAgentConfig(effective.parsed.config, config);

  if (validateInstanceConfig(effective.parsed.config, resolvedConfig))
    blockers.push("config_invalid");

  return { effective, resolvedConfig, blockers };
}

async function evaluateOneAttachment(
  db: Db,
  input: Readonly<{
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
  }>,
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

  const { effective, resolvedConfig, blockers: pinBlockers } = await evaluateAssignmentPin(
    agent.id, pin, link.config, input.agentFiles,
  );

  structuralBlockers.push(...pinBlockers);
  let resolvedRunnerId: string | null =
    effectiveRunnerOverride ?? effective?.parsed.runner ?? null;

  if (effective) {
    // Only check runner, host and isolation when the definition itself is a
    // launchable code_delivery session (worktree, repo_read, or none).
    if (
      effective.parsed.mode === "session" &&
      effective.parsed.kind === "code_delivery" &&
      (effective.parsed.workspace === "worktree" ||
        effective.parsed.workspace === "repo_read" ||
        effective.parsed.workspace === "none") &&
      effective.parsed.flow === null &&
      effective.parsed.taskQualification === null &&
      effective.parsed.specialist === undefined
    ) {
      const targetWorkspace = effective.parsed.workspace;
      const candidateLink = {
        ...link,
        runnerOverrideId: effectiveRunnerOverride,
      };
      const loadedContext = {
        agent,
        effective,
        link: candidateLink,
        project,
      };

      try {
        const resolution = await resolveRunnerForAgent(
          db,
          loadedContext,
          null,
          targetWorkspace,
          input.runnerCatalog,
          input.preloadedPlatformDefaultRunnerId,
        );

        resolvedRunnerId = resolution.runnerId;

        // Host support check (capacity contention yields a wait, NOT ineligibility).
        if (input.placementPolicy || project.sourceKind === "remote") {
          const requiresRepositorySource = targetWorkspace !== "none";
          const preloaded = requiresRepositorySource
            ? input.preloadedHostIds?.withRepo
            : input.preloadedHostIds?.withoutRepo;
          const hostIds =
            preloaded !== undefined && preloaded !== null
              ? preloaded
              : await launchSourceHostIds(
                  db,
                  project.id,
                  input.placementPolicy ?? { kind: "anyEligible" },
                  { requiresRepositorySource, directHostIds: input.directHostIds },
                );

          if (hostIds.length === 0) {
            structuralBlockers.push("host_unavailable");
          }
        }

        // Required execution isolation check mirrors launch-agent-resolution.ts.
        const runnerIsolation = input.isolationSettings.runners.get(
          resolution.runnerId,
        );
        const isolationRequired = Boolean(
          input.isolationSettings.platform.policy?.required ||
            input.isolationSettings.project?.policy?.required ||
            runnerIsolation?.policy?.required,
        );

        if (isolationRequired) {
          const executionPolicy =
            resolveAgentContextExecutionPolicy(loadedContext);
          const digestPromise = input.packageDigestCache?.get(
            effective.installedPath,
          );
          const packageContentDigest = await (digestPromise ??
            (() => {
              const p = (input.agentFiles ?? taskAgentFiles).digest(effective.installedPath);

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
              db, candidateLink, effective.parsed.capabilityProfile?.mcps ?? [], additionalMcpRefs,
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
            canCaptureTaskIsolation(
              input.isolationSettings,
              resolution.runnerId,
            ) &&
            !input.needsDependencySetup
              ? offlineAgentIsolationDecision(input.isolationSettings, {
                  slotKey: "default",
                  runner: resolution.runnerSnapshot,
                  workspace: targetWorkspace,
                  authorization,
                  executionPolicy,
                })
              : null;

          if (!decision) {
            structuralBlockers.push("isolation_unsupported");
          } else {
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

            if (!preview.slots[0]?.eligible) {
              structuralBlockers.push("isolation_unsupported");
            }
          }
        }
      } catch (error) {
        if (
          !isMaisterError(error) ||
          !["PRECONDITION", "CONFIG", "EXECUTOR_UNAVAILABLE"].includes(
            error.code,
          )
        ) {
          throw error;
        }
        structuralBlockers.push("runner_unavailable");
      }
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
      workspaceRef: resolvedWorkspace === "repo_read" ? effective?.parsed.workspaceRef ?? null : null,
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

/**
 * Shared batch eligibility evaluator for all attached agents in a project.
 * Reused identically by picker, project catalog, settings panel, and review.
 */
export async function evaluateProjectAttachmentsTaskEligibility(
  projectId: string,
  db: Db = getDb(),
  options?: Readonly<{
    requireOptIn?: boolean;
    placementPolicy?: TaskLaunchPlacementPolicy;
    directHostIds?: DirectHostResolver;
  }>,
): Promise<Map<string, AttachmentTaskEligibility>> {
  const requireOptIn = options?.requireOptIn ?? true;
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));

  if (!project) return new Map();

  const linkRows = await db
    .select({ link: agentProjectLinks, agent: agents })
    .from(agentProjectLinks)
    .innerJoin(agents, eq(agentProjectLinks.agentId, agents.id))
    .where(eq(agentProjectLinks.projectId, projectId));

  if (linkRows.length === 0) return new Map();

  const pinRows = await projectAgentInstalls(db, projectId);
  const [platformRuntimeRow] = await db
    .select({ defaultRunnerId: platformRuntimeSettings.defaultRunnerId })
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const preloadedPlatformDefaultRunnerId =
    (platformRuntimeRow?.defaultRunnerId as string | undefined) ?? null;
  const packageDigestCache = new Map<string, Promise<string>>();
  const placementPolicy = options?.placementPolicy ?? await interactiveProjectPlacementPolicy(db, project);
  const rawRunners = await loadProjectRunnerCatalog(db, project, { placement: placementPolicy ?? undefined });
  const needsDependencySetup = await projectNeedsDependencySetup(db, projectId);

  const pinsByPackage = new Map<string, AgentInstallPin>(
    pinRows.map((row) => [row.packageName, row]),
  );
  const runnerIds = rawRunners.map((r) => r.id);
  const effectivePlacement = placementPolicy ?? { kind: "anyEligible" as const };
  const needsHostCheck =
    placementPolicy !== null || project.sourceKind === "remote";
  const [
    isolationSettings,
    additionalMcpRefsByLinkId,
    hostIdsWithRepo,
    hostIdsWithoutRepo,
  ] = await Promise.all([
    readRunnerIsolationSettings({ projectId, runnerIds }, db),
    loadTaskAgentAttachmentsAdditionalMcpRefs(
      db,
      linkRows.map(({ link }) => link.id),
    ),
    needsHostCheck
      ? launchSourceHostIds(db, project.id, effectivePlacement, {
          requiresRepositorySource: true,
          directHostIds: options?.directHostIds,
        })
      : Promise.resolve(null),
    needsHostCheck
      ? launchSourceHostIds(db, project.id, effectivePlacement, {
          requiresRepositorySource: false,
          directHostIds: options?.directHostIds,
        })
      : Promise.resolve(null),
  ]);
  const preloadedHostIds = {
    withRepo: hostIdsWithRepo,
    withoutRepo: hostIdsWithoutRepo,
  };

  const evaluations = await Promise.all(
    linkRows.map(async ({ link, agent }) => {
      const { packageName } = splitQualifiedAgentId(agent.id);
      const evaluation = await evaluateOneAttachment(db, {
        project,
        link,
        agent,
        pin: pinsByPackage.get(packageName),
        runnerCatalog: rawRunners,
        placementPolicy,
        isolationSettings,
        needsDependencySetup,
        requireOptIn,
        preloadedPlatformDefaultRunnerId,
        packageDigestCache,
        preloadedHostIds,
        directHostIds: options?.directHostIds,
        preloadedAdditionalMcpRefs: additionalMcpRefsByLinkId.get(link.id) ?? [],
      });

      return [link.id, evaluation] as const;
    }),
  );

  return new Map<string, AttachmentTaskEligibility>(evaluations);
}

/**
 * Evaluate a single project attachment (by `linkId` or `agentId`) with optional
 * candidate settings overrides (used by settings opt-in, preview, write, and dispatch).
 */
export async function evaluateAttachmentTaskEligibility(
  db: Db,
  input: Readonly<{
    projectId: string;
    linkId?: string;
    agentId?: string;
    requireOptIn?: boolean;
    placementPolicy?: TaskLaunchPlacementPolicy;
    directHostIds?: DirectHostResolver;
    runnerOverrideId?: string | null;
    candidate?: Partial<AssignmentSettings>;
    preloadedAdditionalMcpRefs?: readonly string[];
    agentFiles?: TaskAgentFiles;
    /** Acquire `FOR SHARE` on `agent_project_links` inside a write tx (strictly after `projects`/`tasks` locks). */
    lockLinkShare?: boolean;
  }>,
): Promise<AttachmentTaskEligibility> {
  const requireOptIn = input.requireOptIn ?? true;
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, input.projectId));

  if (!project || project.archivedAt !== null) {
    return {
      linkId: input.linkId ?? "",
      agentId: input.agentId ?? "",
      name: "",
      description: "",
      packageName: "",
      packageVersionLabel: null,
      routeWhen: null,
      routeWhenSource: "none",
      linkRevision: 0,
      taskParticipation: "off",
      workspace: null,
      deliveryObligation: null,
      runnerId: null,
      runnerOverrideId: null,
      packageInstallId: null,
      canParticipate: false,
      eligible: false,
      blockers: [project ? "project_archived" : "link_not_found"],
    };
  }

  const linkWhere = input.linkId
    ? and(
        eq(agentProjectLinks.projectId, input.projectId),
        eq(agentProjectLinks.id, input.linkId),
      )
    : input.agentId
      ? and(
          eq(agentProjectLinks.projectId, input.projectId),
          eq(agentProjectLinks.agentId, input.agentId),
        )
      : null;

  if (!linkWhere) {
    throw new MaisterError(
      "CONFIG",
      "evaluateAttachmentTaskEligibility requires linkId or agentId",
    );
  }

  const linkQuery = db
    .select({ link: agentProjectLinks, agent: agents })
    .from(agentProjectLinks)
    .innerJoin(agents, eq(agentProjectLinks.agentId, agents.id))
    .where(linkWhere);
  const [row] = input.lockLinkShare
    ? await linkQuery.for("share", { of: agentProjectLinks })
    : await linkQuery;

  if (!row) {
    return {
      linkId: input.linkId ?? "",
      agentId: input.agentId ?? "",
      name: "",
      description: "",
      packageName: "",
      packageVersionLabel: null,
      routeWhen: null,
      routeWhenSource: "none",
      linkRevision: 0,
      taskParticipation: "off",
      workspace: null,
      deliveryObligation: null,
      runnerId: null,
      runnerOverrideId: null,
      packageInstallId: null,
      canParticipate: false,
      eligible: false,
      blockers: ["link_not_found"],
    };
  }

  return evaluateAttachmentCandidate(db, {
    ...input,
    project,
    link: { ...row.link, ...input.candidate },
    agent: row.agent,
    requireOptIn,
  });
}

/** A prospective attachment has no persisted identity or additional MCP grants. */
export async function previewNewAttachmentTaskEligibility(
  db: Db,
  candidate: Pick<
    typeof agentProjectLinks.$inferSelect,
    | "agentId"
    | "projectId"
    | "taskParticipation"
    | "runnerOverrideId"
    | "config"
    | "selectedSkillPins"
    | "toolAuthorityOverride"
    | "nativeSubagentPolicy"
    | "deliveryPolicyOverride"
  >,
): Promise<AttachmentTaskEligibility> {
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, candidate.projectId));
  const [agent] = await db
    .select()
    .from(agents)
    .where(eq(agents.id, candidate.agentId));

  if (!project || !agent) {
    throw new MaisterError(
      "CONFLICT",
      "Attachment target changed during preview",
    );
  }
  const now = new Date();

  return evaluateAttachmentCandidate(db, {
    project,
    agent,
    requireOptIn: false,
    preloadedAdditionalMcpRefs: [],
    link: {
      ...candidate,
      id: "",
      linkRevision: 0,
      schedulesRevision: 0,
      createdAt: now,
      updatedAt: now,
      enabled: true,
      branchBase: null,
      executionPolicyOverride: null,
      canReadBrain: false,
      canWriteBrain: false,
      memoryEnabled: false,
      memoryWritePolicy: "auto",
      crossProjectReach: false,
      contextRepos: null,
      promptOverride: null,
      routeWhenOverride: null,
      maxConcurrentRuns: null,
    },
  });
}

async function evaluateAttachmentCandidate(
  db: Db,
  input: Omit<
    Parameters<typeof evaluateOneAttachment>[1],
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
  const placementPolicy = input.placementPolicy ?? await interactiveProjectPlacementPolicy(db, project);
  const runnerCatalog = await loadProjectRunnerCatalog(db, project, { placement: placementPolicy ?? undefined });
  const needsDependencySetup = await projectNeedsDependencySetup(
    db,
    project.id,
  );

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

export async function assertAttachmentEligibleForTaskAssignment(
  db: Db,
  input: Parameters<typeof evaluateAttachmentTaskEligibility>[1],
): Promise<AttachmentTaskEligibility> {
  const result = await evaluateAttachmentTaskEligibility(db, input);
  const ok =
    input.requireOptIn === false ? result.canParticipate : result.eligible;

  if (!ok) {
    throw new MaisterError(
      "PRECONDITION",
      "The selected project agent attachment is not eligible for direct task assignment",
      {
        details: {
          reason: "target_ineligible",
          blockers: [...result.blockers],
        },
      },
    );
  }

  return result;
}
