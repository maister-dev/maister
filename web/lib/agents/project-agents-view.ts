import "server-only";

import type {
  AgentRecommendedView,
  AttachedAgentRow,
} from "@/components/board/panels/agents-attach-panel";
import type {
  AttachedAgentProjectDeliveryContext,
  AttachedAgentSkillDriftView,
} from "@/components/board/panels/agents-attach-capability-controls";
import type { ActivityReader, AgentActivitySummary } from "@/lib/agents/activity-queries";
import type { BindingReview } from "@/lib/agents/binding-review";
import type { AgentSelectedSkillPin } from "@/lib/agents/capability-controls-schema";
import type {
  AgentConfigParam,
  AgentRouteWhenSource,
  ParsedAgentDefinition,
} from "@/lib/agents/definition";
import type { AgentEventMatchFilters } from "@/lib/agents/event-match";
import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";

import { resolveEffectiveRouteWhen } from "@/lib/agents/definition";
import { projectAgentDefinitionReader } from "@/lib/agents/effective";
import { inspectNativeProhibition } from "@/lib/agents/activity-access";
import { resolveAgentMcpAuthorityView } from "@/lib/agents/tool-authority";
import {
  connectedAgentMcpRefs,
  readDivergentAgentIds,
} from "@/lib/agents/project-instance-profile";
import { reviewedProjectAgents } from "@/lib/agents/project-links";
import {
  listAvailableProjectPackageSkills,
  loadAttachedPackagesAndReadyImports,
  resolveAgentSelectedSkills,
} from "@/lib/capabilities/selected-skills";
import { getDb } from "@/lib/db/client";
import { platformAcpRunners, platformRuntimeSettings, projects } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { flowEventRefs, publicFlowRef } from "@/lib/flows/package-flow-ref";
import { readProjectFlowReferences } from "@/lib/flows/resolve-flow-ref";
import { readPackageMcpScopes } from "@/lib/packages/mcp-scope";
import { resolveDeliveryPolicy } from "@/lib/runs/delivery-policy";
import {
  canonicalSelectedSkillPins,
  loadTaskAgentAttachmentsAdditionalMcpRefs,
} from "@/lib/tasks/agent-attachment-digest";
import { evaluateProjectAttachmentsTaskEligibility } from "@/lib/tasks/execution-target";

export type ProjectAgentsMcpRequirement = {
  refId: string;
  declaredBy: string[];
  classification: string;
};

export type AvailableProjectAgentRow = {
  id: string;
  flowRef: string | null;
  kind: ParsedAgentDefinition["kind"];
  workspace: ParsedAgentDefinition["workspace"];
  workspaceRef: ParsedAgentDefinition["workspaceRef"];
  review?: BindingReview;
  name: string;
  packageName: string;
  recommended: AgentRecommendedView | null;
  configSchema: AgentConfigParam[] | null;
  availableSkills?: AgentSelectedSkillPin[];
  optionalMcpRefs?: string[];
  projectDelivery?: AttachedAgentProjectDeliveryContext;
};

export type ProjectAgentsPanelData = {
  attached: AttachedAgentRow[];
  available: AvailableProjectAgentRow[];
  availableFlows: Array<{ id: string; label: string }>;
};

export function toRecommendedView(rec: unknown): AgentRecommendedView | null {
  if (!rec || typeof rec !== "object") return null;
  const r = rec as {
    runner?: string;
    branch_base?: string;
    cron?: { expr: string; timezone: string };
    events?: string[];
    eventFilters?: AgentEventMatchFilters;
    mention?: boolean;
    executionPolicy?: {
      autoApply?: "off" | "permissions" | "full";
      onBudgetBreach?: "escalate" | "terminate" | "terminate_restorable";
    };
  };

  return {
    ...(r.runner !== undefined ? { runner: r.runner } : {}),
    ...(r.branch_base !== undefined ? { branchBase: r.branch_base } : {}),
    ...(r.cron !== undefined ? { cron: r.cron } : {}),
    ...(r.events !== undefined ? { events: r.events } : {}),
    ...(r.eventFilters !== undefined ? { eventFilters: r.eventFilters } : {}),
    ...(r.mention !== undefined ? { mention: r.mention } : {}),
    ...(r.executionPolicy !== undefined
      ? { executionPolicy: r.executionPolicy }
      : {}),
  };
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asIsoDateOrNull(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") {
    return new Date(value).toISOString();
  }

  return null;
}

export async function loadProjectAgentsPanelData(
  input: ActivityReader & {
    projectId: string;
    mcpRequirements: ReadonlyArray<ProjectAgentsMcpRequirement>;
    agentId?: string;
  },
  db: Db = getDb(),
): Promise<ProjectAgentsPanelData> {
  const { projectId, canReadRepoFiles, mcpRequirements, agentId } = input;
  const [
    view,
    projectFlows,
    taskEligibility,
    projectRows,
    skillSource,
    readDefinition,
    packageMcpScopes,
    connectedMcps,
    runnerRows,
    platformRows,
  ] = await Promise.all([
    reviewedProjectAgents(projectId, input, db),
    readProjectFlowReferences(db, projectId),
    evaluateProjectAttachmentsTaskEligibility(projectId, db),
    db
      .select({
        mainBranch: projects.mainBranch,
        defaultRunnerId: projects.defaultRunnerId,
        defaultExecutionHostId: projects.defaultExecutionHostId,
        promotionMode: projects.promotionMode,
        deliveryPolicyDefault: projects.deliveryPolicyDefault,
        deliveryPolicyRestrictions: projects.deliveryPolicyRestrictions,
      })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1),
    loadAttachedPackagesAndReadyImports(db, projectId),
    projectAgentDefinitionReader(db, projectId),
    readPackageMcpScopes(db, projectId),
    connectedAgentMcpRefs(db, projectId),
    db.select({ id: platformAcpRunners.id }).from(platformAcpRunners)
      .where(eq(platformAcpRunners.enabled, true)),
    db.select({ defaultRunnerId: platformRuntimeSettings.defaultRunnerId }).from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton")),
  ]);

  const availablePackageSkills = await listAvailableProjectPackageSkills(db, projectId, skillSource);
  const availableSkills: AgentSelectedSkillPin[] = availablePackageSkills.map(
    (skill) => ({
      packageName: skill.packageName,
      attachmentId: skill.attachmentId,
      packageInstallId: skill.packageInstallId,
      resolvedRevision: skill.resolvedRevision,
      bundleId: skill.bundleId,
      slug: skill.slug,
      treeDigest: skill.treeDigest,
    }),
  );
  const projectRow = projectRows[0];
  let projectDelivery: AttachedAgentProjectDeliveryContext | undefined;

  if (projectRow) {
    const resolvedBase = resolveDeliveryPolicy({
      projectDefault: projectRow.deliveryPolicyDefault,
      projectPromotionMode: projectRow.promotionMode,
      projectMainBranch: projectRow.mainBranch,
    });
    const restrictions = projectRow.deliveryPolicyRestrictions;

    projectDelivery = {
      mainBranch: projectRow.mainBranch,
      allowedTargetBranches: restrictions?.allowedTargetBranches,
      requirePullRequestForProtectedTargets: restrictions?.requirePullRequestForProtectedTargets,
      strategy: resolvedBase.strategy,
      push: resolvedBase.push,
      trigger: resolvedBase.trigger,
      targetBranch: projectRow.deliveryPolicyDefault?.targetBranch ?? null,
      allowedStrategies: restrictions?.allowedStrategies ?? null,
      allowAutoPush: restrictions?.allowAutoPush !== false,
      allowAutoTrigger: restrictions?.allowAutoTrigger !== false,
    };
  }
  const connectedMcpSet = new Set(connectedMcps);
  const sharedMcpRefs = packageMcpScopes
    .filter((entry) => entry.sharedWithAgents && connectedMcpSet.has(entry.refId))
    .map((entry) => entry.refId);

  const visibleRows = view.attached.filter(
    (row) => agentId === undefined || asString(row.agent.id) === agentId,
  );
  // Batch every selectable runner against one host diagnostics observation.
  const runnerKey = (linkId: string, runnerId: string) => JSON.stringify([linkId, runnerId]);
  const nativeAvailability = await inspectNativeProhibition(
    db,
    projectId,
    projectRow?.defaultExecutionHostId ?? null,
    visibleRows.flatMap((row) => runnerRows.map(({ id }) => ({
      key: runnerKey(row.linkId, id),
      runnerId: id,
      toolAuthorityOverride: row.toolAuthorityOverride,
    }))),
  );
  const additionalMcpByLink = await loadTaskAgentAttachmentsAdditionalMcpRefs(
    db,
    visibleRows.map((row) => row.linkId),
  );
  const diverged = canReadRepoFiles
    ? await readDivergentAgentIds(
        db,
        projectId,
        visibleRows.map((row) => asString(row.agent.id)),
        readDefinition,
      )
    : new Set<string>();

  // R18 / F19: Project effective MCPs for the Agents table through the shared
  // `resolveAgentMcpAuthorityView` owner so sharedWithAgents, additionalMcps,
  // withheldOptionalMcps, and allowedMcpServers always agree with admission/runtime.
  const requirementClassByRef = new Map<string, string>(
    mcpRequirements.map((r) => [r.refId, r.classification]),
  );
  const effectiveMcpsFor = (args: {
    declaredMcps: readonly string[];
    additionalMcps: readonly string[];
    toolAuthorityOverride: AttachedAgentRow["toolAuthorityOverride"];
    platformMcp: boolean;
  }): {
    rows: Array<{ refId: string; classification: string }>;
    effectiveRefs: string[];
    requiredRefs: string[];
  } => {
    const authority = resolveAgentMcpAuthorityView({
      declaredRequired: args.declaredMcps,
      sharedWithAgents: sharedMcpRefs,
      additionalRefs: args.additionalMcps,
      toolAuthorityOverride: args.toolAuthorityOverride ?? null,
      platformFacade: { enabled: args.platformMcp, scopes: [] },
      connectedRefs: connectedMcpSet,
      mode: "inspect",
    });

    return {
      rows: authority.effectiveExternalMcps.map((refId) => ({
        refId,
        classification:
          requirementClassByRef.get(refId) ??
          (connectedMcpSet.has(refId) ? "ready" : "missing"),
      })),
      effectiveRefs: authority.effectiveExternalMcps,
      requiredRefs: authority.declaredRequired,
    };
  };

  const effectivePins = new Map<
    string,
    {
      definition: ParsedAgentDefinition;
      versionLabel: string;
      declaredMcps: string[];
      platformMcp: boolean;
      inheritedSkillPins: AgentSelectedSkillPin[];
      selectedSkillDrift: AttachedAgentSkillDriftView[];
    }
  >();

  const candidates = agentId === undefined ? view.available : [];
  const bindings = [
    ...visibleRows.map((row) => ({ id: asString(row.agent.id), pins: row.selectedSkillPins })),
    ...candidates.map((agent) => ({ id: asString(agent.id), pins: null })),
  ];

  await Promise.all(
    bindings.map(async ({ id, pins }) => {
      try {
        const eff = await readDefinition(id);
        const selected = canonicalSelectedSkillPins(pins);
        const skillRes =
          selected === null
            ? null
            : await resolveAgentSelectedSkills(db, {
                projectId,
                agentId: id,
                providerPackageName: eff.packageName,
                providerPackageInstallId: eff.packageInstallId,
                declaredSkills: eff.parsed.capabilityProfile?.skills,
                selectedSkillPins: selected,
                mode: "inspect",
              }, skillSource);

        effectivePins.set(id, {
          definition: eff.parsed,
          versionLabel: eff.versionLabel,
          declaredMcps: [...new Set(eff.parsed.capabilityProfile?.mcps ?? [])],
          platformMcp: Boolean(eff.parsed.platformMcp),
          inheritedSkillPins: availableSkills.filter(
            (skill) =>
              skill.packageName === eff.packageName &&
              skill.packageInstallId === eff.packageInstallId &&
              (eff.parsed.capabilityProfile?.skills?.includes(skill.slug) ??
                true),
          ),
          selectedSkillDrift: (skillRes?.drift ?? []).map((entry) => ({
            kind: entry.kind,
            packageName: entry.packageName,
            bundleId: entry.bundleId,
            slug: entry.slug,
          })),
        });
      } catch (error) {
        // Keep existing links visible for recovery. A catalog release cannot
        // supply the controls for an unreadable or untrusted project pin.
        if (!isMaisterError(error) || !["PRECONDITION", "CONFIG"].includes(error.code)) throw error;
      }
    }),
  );

  const attached: AttachedAgentRow[] = visibleRows.map((row) => {
    const id = asString(row.agent.id);
    const reviewEntry = view.reviews.get(id);
    const eligibility = taskEligibility.get(row.linkId);
    const pin = effectivePins.get(id);
    const definition = pin?.definition;
    const inheritedRunner = definition?.runner ?? projectRow?.defaultRunnerId ?? platformRows[0]?.defaultRunnerId;
    const byRunner = Object.fromEntries(runnerRows.map(({ id }) => [
      id, definition?.flow === null && nativeAvailability.get(runnerKey(row.linkId, id))?.available === true,
    ]));
    byRunner[""] = inheritedRunner ? byRunner[inheritedRunner] === true : false;
    const definitionRouteWhen = definition?.routeWhen ?? null;
    const effectiveRoute = resolveEffectiveRouteWhen({
      definitionRouteWhen,
      linkRouteWhenOverride: row.routeWhenOverride,
    });
    const routeWhenSource: AgentRouteWhenSource = effectiveRoute.source;
    const declaredFromRequirements = mcpRequirements
      .filter((r) => r.declaredBy.includes(`agent:${id}`) &&
        !additionalMcpByLink.get(row.linkId)?.includes(r.refId))
      .map((r) => r.refId);
    const declaredMcps = [
      ...new Set([...(pin?.declaredMcps ?? []), ...declaredFromRequirements]),
    ];
    const mcpProjection = effectiveMcpsFor({
      declaredMcps,
      additionalMcps: additionalMcpByLink.get(row.linkId) ?? [],
      toolAuthorityOverride: row.toolAuthorityOverride,
      platformMcp: pin?.platformMcp ?? false,
    });

    return {
      linkId: row.linkId,
      linkRevision: row.linkRevision,
      definitionUnavailable: !definition,
      taskParticipation: row.taskParticipation,
      maxConcurrentRuns: row.maxConcurrentRuns,
      routeWhenOverride: row.routeWhenOverride,
      selectedSkillPins: row.selectedSkillPins,
      toolAuthorityOverride: row.toolAuthorityOverride,
      nativeSubagentPolicy: row.nativeSubagentPolicy,
      nativeSubagentProhibitionAvailable: byRunner[row.runnerOverrideId ?? ""] === true,
      nativeSubagentProhibitionByRunner: byRunner,
      deliveryPolicyOverride: row.deliveryPolicyOverride,
      availableSkills,
      inheritedSkillPins: pin?.inheritedSkillPins ?? [],
      selectedSkillDrift: pin?.selectedSkillDrift ?? [],
      requiredMcpRefs: mcpProjection.requiredRefs,
      effectiveMcpRefs: mcpProjection.effectiveRefs,
      optionalMcpRefs: [
        ...new Set([
          ...sharedMcpRefs,
          ...(additionalMcpByLink.get(row.linkId) ?? []).filter((ref) =>
            connectedMcpSet.has(ref),
          ),
        ]),
      ]
        .filter((ref) => !declaredMcps.includes(ref))
        .sort(),
      projectDelivery,
      definitionRouteWhen,
      effectiveRouteWhen: effectiveRoute.routeWhen,
      routeWhenSource,
      packageVersionLabel:
        pin?.versionLabel ?? asNullableString(row.agent.versionLabel),
      taskAssignment: {
        eligible: eligibility?.eligible ?? false,
        canParticipate: eligibility?.canParticipate ?? false,
        blockers: eligibility?.blockers ?? ["definition_unavailable"],
        assignedTaskCount: reviewEntry?.assignedTaskIds.length ?? 0,
        activeAssignedTaskCount: reviewEntry?.activeAssignedTaskIds.length ?? 0,
      },
      review: reviewEntry?.guard,
      promptDiverged: diverged.has(id),
      activity: row.agent.activity as AgentActivitySummary | undefined,
      enabled: row.enabled,
      runnerOverrideId: row.runnerOverrideId,
      branchBase: row.branchBase,
      executionPolicyOverride: row.executionPolicyOverride,
      config: row.config,
      canReadBrain: row.canReadBrain,
      canWriteBrain: row.canWriteBrain,
      memoryEnabled: row.memoryEnabled,
      memoryWritePolicy: row.memoryWritePolicy,
      crossProjectReach: row.crossProjectReach,
      schedulesRevision: row.schedulesRevision,
      schedules: canReadRepoFiles
        ? row.schedules
        : row.schedules.map(
            ({
              requestAtLaunch: _request,
              assignmentReview: _review,
              ...schedule
            }) => schedule,
          ),
      agent: {
        id,
        name: asString(row.agent.name),
        packageName: asString(row.agent.packageName),
        kind: definition?.kind ?? (row.agent.kind === "operational" ? "operational" : "code_delivery"),
        workspace: definition?.workspace ?? asString(row.agent.workspace),
        workspaceRef: definition?.workspaceRef ?? null,
        mode: definition?.mode ?? asString(row.agent.mode),
        triggers: definition?.triggers ?? [],
        riskTier: definition?.riskTier ?? asString(row.agent.riskTier),
        enabled: Boolean(row.agent.enabled),
        quarantinedAt: asIsoDateOrNull(row.agent.quarantinedAt),
        flowRef: definition?.flow ?? null,
        recommended: toRecommendedView(definition?.recommended),
        configSchema: definition?.config ?? null,
        effectiveMcps: mcpProjection.rows,
      },
    };
  });

  const available: AvailableProjectAgentRow[] = candidates.flatMap((agent) => {
    const id = asString(agent.id);
    const definition = effectivePins.get(id)?.definition;

    if (!definition) return [];

    return {
      id,
      review: view.reviews.get(id)?.guard,
      name: asString(agent.name),
      packageName: asString(agent.packageName),
      flowRef: definition.flow,
      kind: definition.kind,
      workspace: definition.workspace,
      workspaceRef: definition.workspaceRef,
      recommended: toRecommendedView(definition.recommended),
      configSchema: definition.config,
      availableSkills,
      optionalMcpRefs: sharedMcpRefs,
      projectDelivery,
    };
  });

  return {
    attached,
    available,
    availableFlows: projectFlows.map((flow) => {
      // Preserve existing physical selections when they remain unambiguous.
      const [ref] = flowEventRefs(projectFlows, flow.id);

      return {
        id: ref.length <= 128 ? ref : flow.id,
        label: publicFlowRef(flow),
      };
    }),
  };
}
