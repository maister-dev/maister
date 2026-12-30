import "server-only";

import type { Db as ActivityDb } from "@/lib/execution-host/db";
import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { ContextRepoDecl } from "@/lib/context-mounts/types";
import type { AgentExecutionPolicyRecommendation } from "@/lib/db/schema";
import type { ProjectSourceReview } from "@/lib/agents/project-source-review-types";
import type { ProjectSourceContent } from "@/lib/agents/project-source-review";

import { createHash } from "node:crypto";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { agentFlowPredicate } from "./agent-flow-ref";
import {
  bindingChanged,
  lockBindingImpact,
  readBindingImpacts,
  type BindingReview,
} from "./binding-review";

import {
  agentSelectedSkillPinsSchema,
  agentToolAuthorityOverrideSchema,
  nativeSubagentPolicySchema,
} from "@/lib/agents/capability-controls-schema";
import { resolveAgentSelectedSkills } from "@/lib/capabilities/selected-skills";
import {
  deliveryPolicyOverrideSchema,
  resolveLayeredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import { resolveScheduledRequestFlowRevision } from "@/lib/agents/scheduled-request-flow";
import {
  assertAgentPackageAttachable,
  listEnabledPackageRefs,
  resolveEffectiveAgentDefinition,
  splitQualifiedAgentId,
} from "@/lib/agents/effective";
import { getAgentActivitySummaries } from "@/lib/agents/activity-queries";
import {
  agentRouteWhenSchema,
  resolveEffectiveRouteWhen,
} from "@/lib/agents/definition";
import { validateInstanceConfig } from "@/lib/agents/config";
import { requireProjectActionForUser } from "@/lib/authz";
import { revokeAgentProjectTokens } from "@/lib/agents/tokens";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import {
  agentEventMatchFiltersSchema,
  areAgentEventFiltersEqual,
  normalizeAgentEventMatch,
  type AgentEventMatchFilters,
} from "@/lib/agents/event-match";
import { isAgentTriggerEventKind } from "@/lib/domain-events/taxonomy";
import { MaisterError } from "@/lib/errors";
import { normalizeScheduledRequest } from "@/lib/agents/scheduled-request";
import {
  nextFireAt,
  validateCronExpression,
  validateTimezone,
} from "@/lib/run-schedules/cron";
import {
  additionalMcpRefsSchema,
  connectedAgentMcpRefs,
  promptOverrideSchema,
} from "@/lib/agents/project-instance-profile";
import { resolveAgentMcpAuthorityView } from "@/lib/agents/tool-authority";
import { readPackageMcpScopes } from "@/lib/packages/mcp-scope";
import { loadTaskAgentAttachmentAdditionalMcpRefs } from "@/lib/tasks/agent-attachment-digest";
import { assertAgentQualificationPolicy } from "@/lib/agents/qualification-policy";
import { parseProjectSourceReview } from "@/lib/agents/project-source-review-types";
import {
  authorizeProjectSourceReview,
  projectSourceContentDigest,
  captureProjectEventCursor,
} from "@/lib/agents/project-source-review";

import {
  assertAttachmentEligibleForTaskAssignment,
  assertValidMaxConcurrentRuns,
  assertValidTaskParticipation,
  type AgentTaskParticipation,
} from "@/lib/tasks/execution-target";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { effectivePoolCap } from "@/lib/scheduler/capacity";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  agentProjectLinks,
  agentProjectMcpAdditions,
  agents,
  agentSchedules,
  platformAcpRunners,
  projects,
  flows,
  tasks,
} = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "agent-project-links",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AgentScheduleInput = {
  id?: string;
  triggerType: "cron" | "event" | "mention";
  cronExpr?: string;
  timezone?: string;
  eventKinds?: string[];
  eventFilters?: AgentEventMatchFilters | null;
  enabled?: boolean;
  requestAtLaunch?: string | null;
  reviewForAssignments?: boolean;
  shareEventContext?: boolean;
};

export type AttachedAgentView = {
  agent: Record<string, unknown>;
  linkId: string;
  linkRevision: number;
  enabled: boolean;
  runnerOverrideId: string | null;
  // (ADR-106) Per-instance overrides; null → fall back to the agent
  // `recommended` (then project/platform default). Effective resolution +
  // launch snapshot live in lib/agents/execution-policy.ts (Phase 5).
  branchBase: string | null;
  executionPolicyOverride: AgentExecutionPolicyRecommendation | null;
  // (ADR-111) Per-instance config values; null → all declared defaults.
  config: Record<string, unknown> | null;
  // ADR-122 (T5.3): per-link Project Brain axes. `can_read_brain` gates
  // memory_recall, `can_write_brain` gates memory_retain (separate axis — read
  // never grants write; memory-poisoning guard). Both default false.
  canReadBrain: boolean;
  canWriteBrain: boolean;
  // ADR-152: per-link agent-memory axis. A SEPARATE store from Brain — neither
  // Brain axis implies it. Seeded on attach from the effective definition's
  // `memory:` field, effective thereafter.
  memoryEnabled: boolean;
  memoryWritePolicy: "auto" | "review";
  // ADR-156: per-link cross-project reach grant. On an ENABLED link it admits an
  // agent token minted for ANOTHER project, bounded by CROSS_PROJECT_AGENT_SCOPES.
  crossProjectReach: boolean;
  // ADR-255: explicit opt-in for direct task assignment (`off | manual` in P1).
  taskParticipation: AgentTaskParticipation;
  // ADR-255 (P2): optional positive integer cap on concurrent project
  // standalone sessions attributed to this link; null inherits pool cap.
  maxConcurrentRuns: number | null;
  // ADR-255 (P4/DAR-01): nullable per-project routing guidance replacement.
  routeWhenOverride: string | null;
  // ADR-255 (P6): sparse capability controls.
  selectedSkillPins: AgentSelectedSkillPin[] | null;
  toolAuthorityOverride: AgentToolAuthorityOverride | null;
  nativeSubagentPolicy: NativeSubagentPolicy;
  // ADR-255 (P7/DAD-07): sparse per-attachment delivery policy override.
  deliveryPolicyOverride: DeliveryPolicyOverride | null;
  schedulesRevision: number;
  schedules: Array<{
    id: string;
    triggerType: "cron" | "event" | "mention";
    cronExpr?: string;
    timezone?: string;
    eventKinds?: string[];
    eventFilters?: AgentEventMatchFilters | null;
    enabled: boolean;
    requestAtLaunch: string | null;
    assignmentReview: ProjectSourceReview | null;
  }>;
};

export async function validateRunnerOverride(
  db: any,
  runnerId: string,
): Promise<void> {
  const rows = await db
    .select({ id: platformAcpRunners.id })
    .from(platformAcpRunners)
    .where(
      and(
        eq(platformAcpRunners.id, runnerId),
        eq(platformAcpRunners.enabled, true),
      ),
    );

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFIG",
      `runner ${runnerId} is not an enabled catalog runner`,
    );
  }
}

// Validates one trigger binding and computes the cron next_fire_at (the
// dispatcher claims off it). Throws CONFIG — the route maps it to 422.
export function normalizeSchedule(
  input: AgentScheduleInput,
  now: Date,
): ProjectSourceContent & { nextFireAt: Date | null; enabled: boolean } {
  const requestAtLaunch =
    input.requestAtLaunch === undefined
      ? undefined
      : normalizeScheduledRequest(input.requestAtLaunch);

  if (input.triggerType !== "cron" && requestAtLaunch != null) {
    throw new MaisterError(
      "CONFIG",
      "Request at launch is supported only for cron schedules",
    );
  }
  if (input.triggerType !== "event" && input.eventFilters !== undefined) {
    throw new MaisterError(
      "CONFIG",
      "eventFilters is only supported on event schedules",
    );
  }
  // ADR-151: a mention binding is a bare grant — it carries no cron and no
  // event columns. Stray fields are refused rather than dropped so an author
  // never believes a schedule or kind filter is in effect.
  if (input.triggerType === "mention") {
    if (input.cronExpr || input.timezone || input.eventKinds) {
      throw new MaisterError(
        "CONFIG",
        "mention schedules take no cronExpr, timezone, or eventKinds",
      );
    }

    return {
      triggerType: "mention",
      requestAtLaunch,
      cronExpr: null,
      timezone: null,
      nextFireAt: null,
      eventMatch: null,
      enabled: input.enabled ?? true,
    };
  }

  if (input.triggerType === "cron") {
    if (!input.cronExpr || !input.timezone) {
      throw new MaisterError(
        "CONFIG",
        "cron schedules require cronExpr and timezone",
      );
    }
    validateTimezone(input.timezone);
    validateCronExpression(input.cronExpr, input.timezone);

    return {
      triggerType: "cron",
      requestAtLaunch,
      cronExpr: input.cronExpr,
      timezone: input.timezone,
      nextFireAt: nextFireAt(input.cronExpr, input.timezone, now),
      eventMatch: null,
      enabled: input.enabled ?? true,
    };
  }

  const kinds = input.eventKinds ?? [];

  if (kinds.length === 0) {
    throw new MaisterError(
      "CONFIG",
      "event schedules require at least one eventKind",
    );
  }
  for (const kind of kinds) {
    if (!isAgentTriggerEventKind(kind)) {
      throw new MaisterError("CONFIG", `unknown domain-event kind: ${kind}`);
    }
  }

  let parsedFilters: AgentEventMatchFilters | undefined;

  if (input.eventFilters != null) {
    const parsed = agentEventMatchFiltersSchema.safeParse(input.eventFilters);

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        `invalid eventFilters: ${parsed.error.message}`,
      );
    }
    parsedFilters = parsed.data;
  }

  return {
    triggerType: "event",
    requestAtLaunch,
    cronExpr: null,
    timezone: null,
    nextFireAt: null,
    eventMatch: normalizeAgentEventMatch({ kinds, filters: parsedFilters }),
    enabled: input.enabled ?? true,
  };
}

function scheduleToView(row: Record<string, any>): {
  id: string;
  triggerType: "cron" | "event" | "mention";
  cronExpr?: string;
  timezone?: string;
  eventKinds?: string[];
  eventFilters?: AgentEventMatchFilters | null;
  enabled: boolean;
  requestAtLaunch: string | null;
  assignmentReview: ProjectSourceReview | null;
} {
  const assignmentReview = parseProjectSourceReview(row.projectSourceReview);

  if (row.triggerType === "mention") {
    return {
      assignmentReview,
      id: row.id as string,
      requestAtLaunch: (row.requestAtLaunch as string | null) ?? null,
      triggerType: "mention",
      enabled: row.enabled as boolean,
    };
  }

  if (row.triggerType === "cron") {
    return {
      assignmentReview,
      id: row.id as string,
      requestAtLaunch: (row.requestAtLaunch as string | null) ?? null,
      triggerType: "cron",
      cronExpr: row.cronExpr as string,
      timezone: row.timezone as string,
      enabled: row.enabled as boolean,
    };
  }

  const eventFilters =
    (row.eventMatch?.filters as AgentEventMatchFilters | undefined) ?? null;

  return {
    assignmentReview,
    id: row.id as string,
    requestAtLaunch: null,
    triggerType: "event",
    eventKinds: (row.eventMatch?.kinds ?? []) as string[],
    ...(eventFilters ? { eventFilters } : {}),
    enabled: row.enabled as boolean,
  };
}

export async function getProjectAgentsView(
  projectId: string,
  db?: Db,
): Promise<{
  attached: AttachedAgentView[];
  available: Array<Record<string, unknown>>;
}> {
  const _db = (db ?? getDb()) as unknown as { select: any };

  const linkRows = (await _db
    .select({ link: agentProjectLinks, agent: agents })
    .from(agentProjectLinks)
    .innerJoin(agents, eq(agentProjectLinks.agentId, agents.id))
    .where(eq(agentProjectLinks.projectId, projectId))) as Array<{
    link: Record<string, any>;
    agent: Record<string, any>;
  }>;

  const scheduleRows = (await _db
    .select()
    .from(agentSchedules)
    .where(eq(agentSchedules.projectId, projectId))) as Array<
    Record<string, any>
  >;

  const activity = await getAgentActivitySummaries(
    (db ?? getDb()) as ActivityDb,
    projectId,
    linkRows.map(({ agent }) => agent.id as string),
  );
  const attached: AttachedAgentView[] = linkRows.map(({ link, agent }) => ({
    agent: { ...agent, activity: activity.get(agent.id as string) },
    linkId: link.id as string,
    linkRevision: link.linkRevision as number,
    enabled: link.enabled as boolean,
    runnerOverrideId: (link.runnerOverrideId ?? null) as string | null,
    branchBase: (link.branchBase ?? null) as string | null,
    executionPolicyOverride: (link.executionPolicyOverride ??
      null) as AgentExecutionPolicyRecommendation | null,
    config: (link.config ?? null) as Record<string, unknown> | null,
    canReadBrain: Boolean(link.canReadBrain),
    canWriteBrain: Boolean(link.canWriteBrain),
    memoryEnabled: Boolean(link.memoryEnabled),
    memoryWritePolicy: link.memoryWritePolicy,
    crossProjectReach: Boolean(link.crossProjectReach),
    taskParticipation: (link.taskParticipation ??
      "off") as AgentTaskParticipation,
    maxConcurrentRuns:
      link.maxConcurrentRuns === null || link.maxConcurrentRuns === undefined
        ? null
        : Number(link.maxConcurrentRuns),
    routeWhenOverride: (link.routeWhenOverride ?? null) as string | null,
    selectedSkillPins: (link.selectedSkillPins ??
      null) as AgentSelectedSkillPin[] | null,
    toolAuthorityOverride: (link.toolAuthorityOverride ??
      null) as AgentToolAuthorityOverride | null,
    nativeSubagentPolicy: (link.nativeSubagentPolicy ??
      "inherited") as NativeSubagentPolicy,
    deliveryPolicyOverride: (link.deliveryPolicyOverride ??
      null) as DeliveryPolicyOverride | null,
    schedulesRevision: link.schedulesRevision as number,
    schedules: scheduleRows
      .filter((s) => s.agentId === agent.id)
      .map(scheduleToView),
  }));

  const linkedIds = new Set(attached.map((a) => a.agent.id as string));

  // Attachable = catalog agents whose providing package is attached to THIS
  // project (ADR-106: attachment IS the enable) and that are not already
  // linked here. enabledRefs is the set of attached package names.
  const enabledRefs = await listEnabledPackageRefs(projectId, _db);
  const catalogAgents = (await _db.select().from(agents)) as Array<
    Record<string, any>
  >;
  const available = catalogAgents.filter(
    (a) =>
      // Exclude catalog rows disabled by resyncAgents (their `.md` vanished from
      // the newest install) — attaching one would only fail at launch resolution.
      a.enabled !== false &&
      !linkedIds.has(a.id) &&
      enabledRefs.has(a.packageName as string),
  );

  return { attached, available };
}

export async function reviewedProjectAgents(
  projectId: string,
  db?: Db,
): Promise<{
  attached: AttachedAgentView[];
  available: Array<Record<string, unknown>>;
  reviews: Awaited<ReturnType<typeof readBindingImpacts>>;
}> {
  const handle = (db ?? getDb()) as ReturnType<typeof getDb>;

  return handle.transaction(
    async (tx) => {
      const view = await getProjectAgentsView(projectId, tx);
      const ids = [
        ...view.attached.map((row) => String(row.agent.id)),
        ...view.available.map((row) => String(row.id)),
      ];
      const reviews = await readBindingImpacts(tx, projectId, ids);

      return { ...view, reviews };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function attachAgent(
  input: {
    projectId: string;
    agentId: string;
    review?: BindingReview;
    config?: Record<string, unknown>;
    enabled?: boolean;
    runnerOverrideId?: string | null;
    taskParticipation?: AgentTaskParticipation;
    maxConcurrentRuns?: number | null;
    routeWhenOverride?: string | null;
    selectedSkillPins?: AgentSelectedSkillPin[] | null;
    toolAuthorityOverride?: AgentToolAuthorityOverride | null;
    nativeSubagentPolicy?: NativeSubagentPolicy;
    deliveryPolicyOverride?: DeliveryPolicyOverride | null;
  },
  db?: Db,
): Promise<{ linkId: string }> {
  const _db = db ?? getDb();
  const validatedParticipation =
    input.taskParticipation !== undefined
      ? assertValidTaskParticipation(input.taskParticipation)
      : "off";
  const validatedMaxConcurrentRuns =
    input.maxConcurrentRuns !== undefined
      ? assertValidMaxConcurrentRuns(input.maxConcurrentRuns)
      : null;
  const validatedRouteWhenOverride =
    input.routeWhenOverride === undefined
      ? null
      : agentRouteWhenSchema.nullable().parse(input.routeWhenOverride);
  const validatedSelectedSkillPins =
    input.selectedSkillPins === undefined
      ? null
      : agentSelectedSkillPinsSchema.nullable().parse(input.selectedSkillPins);
  const validatedToolAuthorityOverride =
    input.toolAuthorityOverride === undefined
      ? null
      : agentToolAuthorityOverrideSchema
          .nullable()
          .parse(input.toolAuthorityOverride);
  const validatedNativeSubagentPolicy =
    input.nativeSubagentPolicy === undefined
      ? ("inherited" as const)
      : nativeSubagentPolicySchema.parse(input.nativeSubagentPolicy);
  const validatedDeliveryPolicyOverride =
    input.deliveryPolicyOverride === undefined
      ? null
      : deliveryPolicyOverrideSchema
          .nullable()
          .parse(input.deliveryPolicyOverride);

  const agentRows = await _db
    .select()
    .from(agents)
    .where(eq(agents.id, input.agentId));
  const agent = agentRows[0];

  if (!agent) {
    throw new MaisterError(
      "PRECONDITION",
      `agent ${input.agentId} is not registered`,
    );
  }

  // RD4 attach gate: the providing package must be configured + enabled in
  // the target project, so the attachment can always name its effective
  // definition source.
  await assertAgentPackageAttachable(
    { agentId: input.agentId, projectId: input.projectId },
    _db,
  );

  if (input.runnerOverrideId != null) {
    await validateRunnerOverride(_db, input.runnerOverrideId);
  }

  // ADR-152 D21': the memory default is applied SERVER-side, not by the panel's
  // client prefill — a bare POST bypasses `rowFromAvailable` entirely, and an
  // attachment that looks configured but is not is worse than a failed attach.
  // Ordering matters: this runs AFTER assertAgentPackageAttachable, which is
  // what guarantees the project pin exists — reading first would surface pin
  // problems as the wrong error. A resolver throw (pin divergence) therefore
  // FAILS the attach rather than silently landing `false`.
  const effective = await resolveEffectiveAgentDefinition(
    { projectId: input.projectId, agentId: input.agentId },
    _db,
  );

  await assertAgentQualificationPolicy(_db, input.projectId, effective.parsed);
  const memoryEnabled =
    effective.parsed.memory === "enabled" &&
    effective.parsed.mode === "session";

  log.debug(
    {
      agentId: input.agentId,
      projectId: input.projectId,
      definitionDefault: effective.parsed.memory,
      flowBound: Boolean(effective.parsed.flow),
      effective: memoryEnabled,
    },
    "[agents.attach] memory axis prefilled",
  );

  if (
    input.config &&
    validateInstanceConfig(effective.parsed.config, input.config)
  )
    throw new MaisterError("CONFIG", "Invalid agent configuration");
  const inserted = await _db.transaction(async (tx: ActivityDb) => {
    const { guard } = await lockBindingImpact(tx, input, input.review);

    if (guard.linkId || guard.installRevision !== effective.packageInstallId)
      bindingChanged();

    if (
      validatedSelectedSkillPins !== null &&
      validatedSelectedSkillPins.length > 0
    ) {
      await resolveAgentSelectedSkills(tx, {
        projectId: input.projectId,
        agentId: input.agentId,
        providerPackageName: effective.packageName,
        providerPackageInstallId: effective.packageInstallId,
        declaredSkills: effective.parsed.capabilityProfile?.skills,
        selectedSkillPins: validatedSelectedSkillPins,
        mode: "enforce",
      });
    }

    if (validatedToolAuthorityOverride !== null) {
      const [scopes, connectedList] = await Promise.all([
        readPackageMcpScopes(tx, input.projectId),
        connectedAgentMcpRefs(tx, input.projectId),
      ]);
      const declaredRequired = [
        ...new Set(effective.parsed.capabilityProfile?.mcps ?? []),
      ];
      const sharedWithAgents = scopes
        .filter((entry) => entry.sharedWithAgents)
        .map((entry) => entry.refId);
      const connectedSet = new Set(connectedList);
      const candidateRefs = new Set([...declaredRequired, ...sharedWithAgents]);

      for (const ref of validatedToolAuthorityOverride.withheldOptionalMcps ??
        []) {
        if (declaredRequired.includes(ref)) {
          throw new MaisterError(
            "CONFIG",
            `Cannot withhold required declared MCP "${ref}"`,
            { details: { reason: "cannot_withhold_required_mcp", refId: ref } },
          );
        }
      }
      if (validatedToolAuthorityOverride.allowedMcpServers !== undefined) {
        for (const ref of validatedToolAuthorityOverride.allowedMcpServers) {
          if (ref !== "maister" && !candidateRefs.has(ref)) {
            throw new MaisterError(
              "CONFIG",
              `MCP allowlist exceeds authorized project grants: "${ref}"`,
              {
                details: {
                  reason: "tool_authority_exceeds_ceiling",
                  refId: ref,
                },
              },
            );
          }
        }
      }
      resolveAgentMcpAuthorityView({
        declaredRequired,
        sharedWithAgents,
        additionalRefs: [],
        toolAuthorityOverride: validatedToolAuthorityOverride,
        platformFacade: {
          enabled: effective.parsed.platformMcp,
          scopes: [],
        },
        connectedRefs: connectedSet,
        mode: "inspect",
      });
    }

    if (validatedDeliveryPolicyOverride !== null) {
      const [projectRow] = await tx
        .select({
          mainBranch: projects.mainBranch,
          promotionMode: projects.promotionMode,
          deliveryPolicyDefault: projects.deliveryPolicyDefault,
          deliveryPolicyRestrictions: projects.deliveryPolicyRestrictions,
        })
        .from(projects)
        .where(eq(projects.id, input.projectId));

      if (!projectRow) {
        throw new MaisterError(
          "PRECONDITION",
          `project not found: ${input.projectId}`,
        );
      }
      resolveLayeredDeliveryPolicy({
        projectDefault: projectRow.deliveryPolicyDefault,
        projectPromotionMode: projectRow.promotionMode,
        projectMainBranch: projectRow.mainBranch,
        projectRestrictions: projectRow.deliveryPolicyRestrictions,
        linkOverride: validatedDeliveryPolicyOverride,
        isDirectAgent: true,
      });
    }

    const rows = await tx
      .insert(agentProjectLinks)
      .values({
        agentId: input.agentId,
        projectId: input.projectId,
        enabled: input.enabled ?? true,
        runnerOverrideId: input.runnerOverrideId ?? null,
        taskParticipation: validatedParticipation,
        maxConcurrentRuns: validatedMaxConcurrentRuns,
        routeWhenOverride: validatedRouteWhenOverride,
        selectedSkillPins: validatedSelectedSkillPins,
        toolAuthorityOverride: validatedToolAuthorityOverride,
        nativeSubagentPolicy: validatedNativeSubagentPolicy,
        deliveryPolicyOverride: validatedDeliveryPolicyOverride,
        memoryEnabled,
        config: input.config,
      })
      .onConflictDoNothing()
      .returning({ id: agentProjectLinks.id });

    if (
      rows.length > 0 &&
      validatedParticipation !== "off" &&
      (input.enabled ?? true)
    ) {
      await assertAttachmentEligibleForTaskAssignment(tx, {
        projectId: input.projectId,
        linkId: rows[0].id as string,
        requireOptIn: false,
      });
    }

    return rows;
  });

  if (inserted.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `agent ${input.agentId} is already attached`,
    );
  }

  log.info(
    {
      agentId: input.agentId,
      projectId: input.projectId,
      linkId: inserted[0].id as string,
      maxConcurrentRuns: validatedMaxConcurrentRuns,
    },
    "agent attached to project",
  );
  if (validatedMaxConcurrentRuns !== null) {
    const { cap: agentPoolCap } = await effectivePoolCap(
      _db as Parameters<typeof effectivePoolCap>[0],
      "agent",
    );

    log.debug(
      {
        agentId: input.agentId,
        projectId: input.projectId,
        linkId: inserted[0].id as string,
        maxConcurrentRuns: validatedMaxConcurrentRuns,
        agentPoolCap,
        effectiveCeiling: Math.min(validatedMaxConcurrentRuns, agentPoolCap),
      },
      "agent attachment effective concurrency ceiling",
    );
  }

  return { linkId: inserted[0].id as string };
}

// ADR-157 D11: every declared sibling must be an ACTIVE registered project the
// acting admin can actually read. Refuses PRECONDITION naming the offending
// slug — a declaration that silently yields no mount at launch is worse than a
// save that says why.
async function authorizeContextRepos(
  tx: unknown,
  actorUserId: string | null | undefined,
  decls: ContextRepoDecl[] | null,
): Promise<ContextRepoDecl[] | null> {
  if (decls === null || decls.length === 0) return null;

  for (const decl of decls) {
    const rows = (await (tx as { select: any })
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(eq(projects.slug, decl.project), isNull(projects.archivedAt)),
      )) as Array<{ id: string }>;
    const sibling = rows[0];

    if (!sibling) {
      throw new MaisterError(
        "PRECONDITION",
        `contextRepos: project "${decl.project}" is not a registered active project`,
      );
    }

    if (!actorUserId) {
      throw new MaisterError(
        "PRECONDITION",
        `contextRepos: declaring "${decl.project}" requires an authenticated operator`,
      );
    }

    try {
      await requireProjectActionForUser(
        actorUserId,
        sibling.id,
        "readRepoFiles",
      );
    } catch {
      throw new MaisterError(
        "PRECONDITION",
        `contextRepos: you lack readRepoFiles on project "${decl.project}"`,
      );
    }
  }

  return decls;
}

export async function updateAgentLink(
  input: {
    projectId: string;
    agentId: string;
    // ADR-157 D11: the acting operator, needed because contextRepos is
    // authorized at WRITE time against each sibling project (there is no
    // launching user for an agent run, so attach IS the consent event).
    actorUserId?: string | null;
    review?: BindingReview;
    retainScheduleIds?: ReadonlySet<string>;
    patch: {
      enabled?: boolean;
      runnerOverrideId?: string | null;
      branchBase?: string | null;
      executionPolicyOverride?: AgentExecutionPolicyRecommendation | null;
      // (ADR-111) Per-instance config values; explicit null clears → fall back
      // to the declared defaults at resolve time.
      config?: Record<string, unknown> | null;
      // ADR-122 (T5.3): per-link Project Brain axes — read gates recall, write
      // gates retain (separate axis). Absent = untouched.
      canReadBrain?: boolean;
      canWriteBrain?: boolean;
      // ADR-152: per-link agent-memory axis. Only an explicit true/false
      // writes, mirroring the Brain axes — absent means untouched.
      memoryEnabled?: boolean;
      memoryWritePolicy?: "auto" | "review";
      // ADR-156: per-link cross-project reach grant. Same idiom as the Brain
      // axes — explicit true grants, explicit false revokes, absent is untouched.
      crossProjectReach?: boolean;
      // ADR-255: explicit opt-in for direct task assignment (`off | manual` in P1).
      taskParticipation?: AgentTaskParticipation;
      // ADR-255 (P2): optional positive integer cap on concurrent sessions;
      // explicit null clears to inherit the agent pool cap.
      maxConcurrentRuns?: number | null;
      // ADR-255 (P4/DAR-01): nullable per-project routing guidance replacement;
      // explicit null restores package definition `route_when`.
      routeWhenOverride?: string | null;
      // ADR-255 (P6): sparse per-attachment capability controls.
      selectedSkillPins?: AgentSelectedSkillPin[] | null;
      toolAuthorityOverride?: AgentToolAuthorityOverride | null;
      nativeSubagentPolicy?: NativeSubagentPolicy;
      // ADR-255 (P7/DAD-07): sparse per-attachment delivery policy override.
      deliveryPolicyOverride?: DeliveryPolicyOverride | null;
      expectedLinkRevision?: number;
      contextRepos?: ContextRepoDecl[] | null;
      schedules?: AgentScheduleInput[];
      schedulesRevision?: number;
      expectedInstallId?: string;
      promptOverride?: string | null;
      additionalMcpRefs?: string[];
    };
  },
  db?: Db,
): Promise<void> {
  const _db = db ?? getDb();

  const validatedParticipation =
    input.patch.taskParticipation !== undefined
      ? assertValidTaskParticipation(input.patch.taskParticipation)
      : undefined;
  const validatedMaxConcurrentRuns =
    input.patch.maxConcurrentRuns !== undefined
      ? assertValidMaxConcurrentRuns(input.patch.maxConcurrentRuns)
      : undefined;
  let validatedRouteWhenOverride: string | null | undefined = undefined;

  if (input.patch.routeWhenOverride !== undefined) {
    const parsedRouteWhen = agentRouteWhenSchema
      .nullable()
      .safeParse(input.patch.routeWhenOverride);

    if (!parsedRouteWhen.success) {
      throw new MaisterError(
        "CONFIG",
        `Invalid routing guidance: ${parsedRouteWhen.error.issues.map((i) => i.message).join("; ")}`,
        { details: { reason: "invalid_route_when" } },
      );
    }
    validatedRouteWhenOverride = parsedRouteWhen.data;
  }

  let validatedSelectedSkillPins:
    | AgentSelectedSkillPin[]
    | null
    | undefined = undefined;

  if (input.patch.selectedSkillPins !== undefined) {
    const parsedPins = agentSelectedSkillPinsSchema
      .nullable()
      .safeParse(input.patch.selectedSkillPins);

    if (!parsedPins.success) {
      throw new MaisterError(
        "CONFIG",
        `Invalid selected skill pins: ${parsedPins.error.issues.map((i) => i.message).join("; ")}`,
        { details: { reason: "invalid_selected_skill_pins" } },
      );
    }
    validatedSelectedSkillPins = parsedPins.data;
  }

  let validatedToolAuthorityOverride:
    | AgentToolAuthorityOverride
    | null
    | undefined = undefined;

  if (input.patch.toolAuthorityOverride !== undefined) {
    const parsedAuthority = agentToolAuthorityOverrideSchema
      .nullable()
      .safeParse(input.patch.toolAuthorityOverride);

    if (!parsedAuthority.success) {
      throw new MaisterError(
        "CONFIG",
        `Invalid tool authority override: ${parsedAuthority.error.issues.map((i) => i.message).join("; ")}`,
        { details: { reason: "invalid_tool_authority_override" } },
      );
    }
    validatedToolAuthorityOverride = parsedAuthority.data;
  }

  let validatedNativeSubagentPolicy: NativeSubagentPolicy | undefined =
    undefined;

  if (input.patch.nativeSubagentPolicy !== undefined) {
    const parsedPolicy = nativeSubagentPolicySchema.safeParse(
      input.patch.nativeSubagentPolicy,
    );

    if (!parsedPolicy.success) {
      throw new MaisterError(
        "CONFIG",
        `Invalid native subagent policy: ${parsedPolicy.error.issues.map((i) => i.message).join("; ")}`,
        { details: { reason: "invalid_native_subagent_policy" } },
      );
    }
    validatedNativeSubagentPolicy = parsedPolicy.data;
  }

  let validatedDeliveryPolicyOverride:
    | DeliveryPolicyOverride
    | null
    | undefined = undefined;

  if (input.patch.deliveryPolicyOverride !== undefined) {
    const parsedDelivery = deliveryPolicyOverrideSchema
      .nullable()
      .safeParse(input.patch.deliveryPolicyOverride);

    if (!parsedDelivery.success) {
      log.warn(
        {
          projectId: input.projectId,
          agentId: input.agentId,
          issues: parsedDelivery.error.issues.map((i) => i.message),
        },
        "invalid-agent-delivery-policy-override",
      );
      throw new MaisterError(
        "CONFIG",
        `Invalid delivery policy override: ${parsedDelivery.error.issues.map((i) => i.message).join("; ")}`,
        { details: { reason: "delivery_policy_inconsistent" } },
      );
    }
    validatedDeliveryPolicyOverride = parsedDelivery.data;
  }

  if (input.review?.installRevision === null) bindingChanged();
  if (input.patch.enabled === true) {
    const effective = await resolveEffectiveAgentDefinition(
      { projectId: input.projectId, agentId: input.agentId },
      _db,
    );

    await assertAgentQualificationPolicy(
      _db,
      input.projectId,
      effective.parsed,
    );
  }

  const linkRows = await _db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.agentId, input.agentId),
        eq(agentProjectLinks.projectId, input.projectId),
      ),
    );

  if (linkRows.length === 0) {
    throw new MaisterError(
      "PRECONDITION",
      `agent ${input.agentId} is not attached`,
    );
  }

  if (input.patch.runnerOverrideId != null) {
    await validateRunnerOverride(_db, input.patch.runnerOverrideId);
  }

  // ADR-111 + version-skew guard (F1): validate per-instance config against the
  // EFFECTIVE project-pinned definition launch actually runs — NOT the mutable
  // global `agents` catalog row (projected from the package's NEWEST install, so
  // a catalog resync can diverge it from this project's pinned version). The same
  // resolver the launch path uses reads the pinned install's
  // maister-agents/<stem>.md, so a config valid for the pinned agent is never
  // wrongly rejected, nor a newer-schema-only config persisted then silently
  // defaulted at spawn. The wire type is `z.record(z.unknown())`, so an
  // out-of-range enum / wrong-typed scalar / unknown key would otherwise reach
  // the immutable launch snapshot + the agent prompt. A null clear is always
  // valid (falls back to declared defaults).
  if (input.patch.config != null) {
    const effective = await resolveEffectiveAgentDefinition(
      { projectId: input.projectId, agentId: input.agentId },
      _db,
    );
    const configError = validateInstanceConfig(
      effective.parsed.config,
      input.patch.config,
    );

    if (configError) {
      throw new MaisterError("CONFIG", configError);
    }
  }

  if (input.patch.memoryEnabled === true) {
    const agentRows = await _db
      .select({ mode: agents.mode })
      .from(agents)
      .where(eq(agents.id, input.agentId));

    if (agentRows[0]?.mode === "subagent") {
      throw new MaisterError(
        "CONFIG",
        "A shared subagent session cannot hold an independent vault credential",
      );
    }
  }

  const now = new Date();
  const normalizedSchedules = input.patch.schedules?.map((schedule) => ({
    id: schedule.id,
    reviewForAssignments: schedule.reviewForAssignments ?? false,
    shareEventContext: schedule.shareEventContext ?? false,
    values: normalizeSchedule(schedule, now),
  }));
  const reviewsNativeSources =
    normalizedSchedules?.some((schedule) => schedule.reviewForAssignments) ??
    false;

  if (
    normalizedSchedules?.some(
      (schedule) =>
        schedule.shareEventContext &&
        (!schedule.reviewForAssignments ||
          schedule.values.triggerType !== "event"),
    )
  )
    throw new MaisterError(
      "CONFIG",
      "Event context sharing requires explicit review of an event source",
    );

  if (reviewsNativeSources) {
    if (input.actorUserId == null)
      throw new MaisterError(
        "UNAUTHENTICATED",
        "Source review requires an identified current operator",
      );
    if (
      normalizedSchedules?.some(
        (schedule) =>
          schedule.reviewForAssignments &&
          schedule.values.triggerType === "mention",
      )
    )
      throw new MaisterError(
        "CONFIG",
        "Mention sources use the comment author's authority and cannot carry automation reviews",
      );
    const effective = await resolveEffectiveAgentDefinition(
      { projectId: input.projectId, agentId: input.agentId },
      _db,
    );

    if (effective.parsed.specialist == null)
      throw new MaisterError(
        "CONFIG",
        "Only a declared pinned specialist can receive assignment source approval",
      );
  }

  if (
    normalizedSchedules?.some(({ values }) => Boolean(values.requestAtLaunch))
  ) {
    const definition = await resolveEffectiveAgentDefinition(
      { projectId: input.projectId, agentId: input.agentId },
      _db,
    );

    if (definition.parsed.mode !== "session") {
      throw new MaisterError(
        "CONFIG",
        "A scheduled request requires a launchable session agent",
      );
    }
    if (definition.parsed.flow) {
      const [flow] = await _db
        .select()
        .from(flows)
        .where(agentFlowPredicate(input.projectId, definition, definition.parsed.flow));

      if (!flow)
        throw new MaisterError(
          "CONFIG",
          "Scheduled request Flow is not configured in this project",
        );
      await resolveScheduledRequestFlowRevision(_db, flow);
    }
  }

  const profileWrite =
    input.patch.promptOverride !== undefined ||
    input.patch.additionalMcpRefs !== undefined;

  if (profileWrite) {
    if (!input.actorUserId)
      throw new MaisterError("UNAUTHORIZED", "A repository reader is required");
    await requireProjectActionForUser(
      input.actorUserId,
      input.projectId,
      "readRepoFiles",
    );
  }
  const revisioned = normalizedSchedules !== undefined || profileWrite;

  if (
    profileWrite &&
    (!input.patch.expectedInstallId || !input.patch.schedulesRevision)
  )
    throw new MaisterError(
      "CONFIG",
      "Agent profile edits require the loaded install and link revision",
    );
  if (
    revisioned &&
    input.patch.schedulesRevision !== linkRows[0].schedulesRevision
  ) {
    log.warn(
      {
        projectId: input.projectId,
        agentId: input.agentId,
        linkId: linkRows[0].id as string,
        expectedSchedulesRevision: input.patch.schedulesRevision,
        actualSchedulesRevision: linkRows[0].schedulesRevision as number,
      },
      "stale-agent-link-settings-rejected",
    );
    throw new MaisterError(
      "CONFLICT",
      "agent instance settings have changed; reload before saving",
    );
  }
  if (
    input.patch.expectedLinkRevision !== undefined &&
    input.patch.expectedLinkRevision !== linkRows[0].linkRevision
  ) {
    log.warn(
      {
        projectId: input.projectId,
        agentId: input.agentId,
        linkId: linkRows[0].id as string,
        expectedLinkRevision: input.patch.expectedLinkRevision,
        actualLinkRevision: linkRows[0].linkRevision as number,
      },
      "stale-agent-link-settings-rejected",
    );
    throw new MaisterError(
      "CONFLICT",
      "agent instance settings have changed; reload before saving",
    );
  }

  await (_db as any).transaction(async (tx: any) => {
    const { guard } = await lockBindingImpact(tx, input, input.review);

    if (
      !guard.installRevision ||
      guard.linkId !== linkRows[0].id ||
      guard.expectedRevision !== linkRows[0].linkRevision ||
      (input.patch.expectedLinkRevision !== undefined &&
        input.patch.expectedLinkRevision !== guard.expectedRevision) ||
      (input.patch.schedulesRevision !== undefined &&
        input.patch.schedulesRevision !== guard.schedulesRevision) ||
      (input.patch.expectedInstallId !== undefined &&
        input.patch.expectedInstallId !== guard.installRevision)
    ) {
      log.warn(
        {
          projectId: input.projectId,
          agentId: input.agentId,
          linkId: linkRows[0].id as string,
          expectedLinkRevision: input.patch.expectedLinkRevision ?? null,
          actualLinkRevision: guard.expectedRevision,
          expectedSchedulesRevision: input.patch.schedulesRevision ?? null,
          actualSchedulesRevision: guard.schedulesRevision,
          expectedInstallId: input.patch.expectedInstallId ?? null,
          actualInstallId: guard.installRevision,
        },
        "stale-agent-link-settings-rejected",
      );
      bindingChanged();
    }

    const nextEnabled =
      input.patch.enabled !== undefined
        ? input.patch.enabled
        : Boolean(linkRows[0].enabled);
    const previousTaskParticipation: AgentTaskParticipation =
      (linkRows[0].taskParticipation ?? "off") as AgentTaskParticipation;
    const nextTaskParticipation: AgentTaskParticipation =
      validatedParticipation ?? previousTaskParticipation;

    if (
      nextEnabled &&
      nextTaskParticipation !== "off" &&
      (validatedParticipation === "manual" ||
        validatedParticipation === "automatic" ||
        input.patch.enabled === true ||
        input.patch.runnerOverrideId !== undefined ||
        input.patch.config !== undefined)
    ) {
      await assertAttachmentEligibleForTaskAssignment(tx, {
        projectId: input.projectId,
        linkId: linkRows[0].id as string,
        requireOptIn: false,
        runnerOverrideId: input.patch.runnerOverrideId,
        candidateConfig: input.patch.config,
        candidateEnabled: nextEnabled,
        candidateTaskParticipation: nextTaskParticipation,
      });
    }
    if (reviewsNativeSources && input.actorUserId != null) {
      await authorizeProjectSourceReview(
        tx,
        input.actorUserId,
        input.projectId,
      );
    }
    const eventCursor = normalizedSchedules?.some(
      (schedule) =>
        schedule.reviewForAssignments &&
        schedule.values.triggerType === "event",
    )
      ? await captureProjectEventCursor(tx, input.projectId)
      : null;
    // ADR-255 (P6/T31): `agent_link_writer_revision` trigger advances
    // `link_revision` on every row update (invalidating stale binding reviews),
    // while `schedules_revision` only advances on schedule or v1 profile edits.
    // Non-execution schedule edits preserve all other link fields and leave
    // `taskAgentAttachmentDigest` unchanged.
    const set: Record<string, unknown> = {
      updatedAt: now,
      linkRevision: sql`link_revision + 1`,
    };

    if (profileWrite) {
      const { packageName } = splitQualifiedAgentId(input.agentId);
      const {
        rows: [pin],
      } = await tx.execute(sql`
        SELECT package_install_id FROM project_package_attachments
        WHERE project_id = ${input.projectId} AND package_name = ${packageName} FOR SHARE
      `);

      if (pin?.package_install_id !== input.patch.expectedInstallId)
        throw new MaisterError(
          "CONFLICT",
          "The adopted agent package changed. Reload its definition before saving.",
        );
      if (input.patch.promptOverride !== undefined) {
        const result = promptOverrideSchema
          .nullable()
          .safeParse(input.patch.promptOverride);

        if (!result.success)
          throw new MaisterError("CONFIG", "Invalid project agent prompt");
        set.promptOverride = result.data;
      }
    }

    if (input.patch.enabled !== undefined) set.enabled = input.patch.enabled;
    if (input.patch.runnerOverrideId !== undefined) {
      set.runnerOverrideId = input.patch.runnerOverrideId;
    }
    // SET/CLEAR symmetry (ADR-106 instance overrides): an explicit value sets,
    // explicit null clears → effective resolution falls back to the agent
    // `recommended` then project/platform default.
    if (input.patch.branchBase !== undefined) {
      set.branchBase = input.patch.branchBase;
    }
    if (input.patch.executionPolicyOverride !== undefined) {
      set.executionPolicyOverride = input.patch.executionPolicyOverride;
    }
    // (ADR-111) SET/CLEAR symmetry: an object sets the per-instance config,
    // explicit null clears it → resolve falls back to the declared defaults.
    if (input.patch.config !== undefined) {
      set.config = input.patch.config;
    }
    // ADR-122 (T5.3): brain axes are not-null booleans (no clear) — only an
    // explicit true/false writes.
    if (input.patch.canReadBrain !== undefined) {
      set.canReadBrain = input.patch.canReadBrain;
    }
    if (input.patch.memoryEnabled !== undefined) {
      set.memoryEnabled = input.patch.memoryEnabled;
    }
    if (input.patch.memoryWritePolicy !== undefined) {
      set.memoryWritePolicy = input.patch.memoryWritePolicy;
    }
    // ADR-156: not-null boolean (no clear) — an explicit true grants reach,
    // an explicit false revokes it, and an absent field leaves the grant
    // untouched. It shares the UPDATE below with `schedulesRevision`, so under
    // a schedules replacement the CAS predicate fences the grant too.
    if (input.patch.crossProjectReach !== undefined) {
      set.crossProjectReach = input.patch.crossProjectReach;
    }
    if (validatedParticipation !== undefined) {
      set.taskParticipation = validatedParticipation;
    }
    if (validatedMaxConcurrentRuns !== undefined) {
      set.maxConcurrentRuns = validatedMaxConcurrentRuns;
    }
    if (validatedRouteWhenOverride !== undefined) {
      set.routeWhenOverride = validatedRouteWhenOverride;
      const resolved = resolveEffectiveRouteWhen({
        definitionRouteWhen: null,
        linkRouteWhenOverride: validatedRouteWhenOverride,
      });

      log.debug(
        {
          projectId: input.projectId,
          agentId: input.agentId,
          linkId: linkRows[0].id as string,
          routeWhenOrigin: resolved.source,
          routeWhenDigest:
            resolved.routeWhen !== null
              ? createHash("sha256")
                  .update(resolved.routeWhen, "utf8")
                  .digest("hex")
              : null,
        },
        "agent-link-route-when-updated",
      );
    }
    // ADR-157 D11: there is no launching user for an agent run, so the ATTACH
    // action is the consent event — authorization happens HERE, at write time,
    // not at launch. SET and CLEAR are symmetric: an explicit null clears the
    // declaration, an array replaces it wholesale, and an absent field leaves
    // it untouched. Never an `if (!x) continue` skip.
    if (input.patch.contextRepos !== undefined) {
      set.contextRepos = await authorizeContextRepos(
        tx,
        input.actorUserId,
        input.patch.contextRepos,
      );
    }

    if (input.patch.canWriteBrain !== undefined) {
      set.canWriteBrain = input.patch.canWriteBrain;
    }
    if (validatedSelectedSkillPins !== undefined) {
      if (
        validatedSelectedSkillPins !== null &&
        validatedSelectedSkillPins.length > 0
      ) {
        const effective = await resolveEffectiveAgentDefinition(
          { projectId: input.projectId, agentId: input.agentId },
          tx,
        );

        await resolveAgentSelectedSkills(tx, {
          projectId: input.projectId,
          agentId: input.agentId,
          providerPackageName: effective.packageName,
          providerPackageInstallId: effective.packageInstallId,
          declaredSkills: effective.parsed.capabilityProfile?.skills,
          selectedSkillPins: validatedSelectedSkillPins,
          mode: "enforce",
        });
      }
      set.selectedSkillPins = validatedSelectedSkillPins;
    }
    if (validatedToolAuthorityOverride !== undefined) {
      if (validatedToolAuthorityOverride !== null) {
        const effective = await resolveEffectiveAgentDefinition(
          { projectId: input.projectId, agentId: input.agentId },
          tx,
        );
        const [scopes, existingAdditional, connectedList] = await Promise.all([
          readPackageMcpScopes(tx, input.projectId),
          input.patch.additionalMcpRefs !== undefined
            ? Promise.resolve(input.patch.additionalMcpRefs)
            : loadTaskAgentAttachmentAdditionalMcpRefs(
                tx,
                linkRows[0].id as string,
              ),
          connectedAgentMcpRefs(tx, input.projectId),
        ]);
        const declaredRequired = [
          ...new Set(effective.parsed.capabilityProfile?.mcps ?? []),
        ];
        const sharedWithAgents = scopes
          .filter((entry) => entry.sharedWithAgents)
          .map((entry) => entry.refId);
        const connectedSet = new Set(connectedList);
        const candidateRefs = new Set([
          ...declaredRequired,
          ...sharedWithAgents,
          ...existingAdditional.filter((ref) => connectedSet.has(ref)),
        ]);

        for (const ref of validatedToolAuthorityOverride.withheldOptionalMcps ??
          []) {
          if (declaredRequired.includes(ref)) {
            throw new MaisterError(
              "CONFIG",
              `Cannot withhold required declared MCP "${ref}"`,
              {
                details: { reason: "cannot_withhold_required_mcp", refId: ref },
              },
            );
          }
        }
        if (validatedToolAuthorityOverride.allowedMcpServers !== undefined) {
          for (const ref of validatedToolAuthorityOverride.allowedMcpServers) {
            if (ref !== "maister" && !candidateRefs.has(ref)) {
              throw new MaisterError(
                "CONFIG",
                `MCP allowlist exceeds authorized project grants: "${ref}"`,
                {
                  details: {
                    reason: "tool_authority_exceeds_ceiling",
                    refId: ref,
                  },
                },
              );
            }
          }
          const allowedSet = new Set(
            validatedToolAuthorityOverride.allowedMcpServers,
          );
          const excludedRequired = declaredRequired.filter(
            (ref) => !allowedSet.has(ref),
          );

          if (excludedRequired.length > 0) {
            throw new MaisterError(
              "CONFIG",
              `MCP allowlist cannot exclude required declared MCP(s): ${excludedRequired.join(", ")}`,
              {
                details: {
                  reason: "cannot_withhold_required_mcp",
                  refIds: excludedRequired,
                },
              },
            );
          }
        }
      }
      set.toolAuthorityOverride = validatedToolAuthorityOverride;
    }
    if (validatedNativeSubagentPolicy !== undefined) {
      set.nativeSubagentPolicy = validatedNativeSubagentPolicy;
    }
    if (validatedDeliveryPolicyOverride !== undefined) {
      if (validatedDeliveryPolicyOverride !== null) {
        const [projectRow] = await tx
          .select({
            mainBranch: projects.mainBranch,
            promotionMode: projects.promotionMode,
            deliveryPolicyDefault: projects.deliveryPolicyDefault,
            deliveryPolicyRestrictions: projects.deliveryPolicyRestrictions,
          })
          .from(projects)
          .where(eq(projects.id, input.projectId));

        if (!projectRow) {
          throw new MaisterError(
            "PRECONDITION",
            `project not found: ${input.projectId}`,
          );
        }
        try {
          const resolved = resolveLayeredDeliveryPolicy({
            projectDefault: projectRow.deliveryPolicyDefault,
            projectPromotionMode: projectRow.promotionMode,
            projectMainBranch: projectRow.mainBranch,
            projectRestrictions: projectRow.deliveryPolicyRestrictions,
            linkOverride: validatedDeliveryPolicyOverride,
            isDirectAgent: true,
          });

          log.debug(
            {
              projectId: input.projectId,
              agentId: input.agentId,
              linkId: linkRows[0].id as string,
              origins: resolved.origins,
              strategy: resolved.policy.strategy,
              push: resolved.policy.push,
              trigger: resolved.policy.trigger,
            },
            "agent-delivery-policy-override-resolved",
          );
        } catch (err) {
          log.warn(
            {
              projectId: input.projectId,
              agentId: input.agentId,
              linkId: linkRows[0].id as string,
              reason:
                err instanceof MaisterError ? err.details?.reason : "invalid",
            },
            "agent-delivery-policy-override-rejected",
          );
          throw err;
        }
      }
      set.deliveryPolicyOverride = validatedDeliveryPolicyOverride;
    }
    if (revisioned) {
      set.schedulesRevision = (linkRows[0].schedulesRevision as number) + 1;
    }

    const predicates = [eq(agentProjectLinks.id, linkRows[0].id)];

    if (revisioned) {
      predicates.push(
        eq(agentProjectLinks.schedulesRevision, linkRows[0].schedulesRevision),
      );
    }
    if (input.patch.expectedLinkRevision !== undefined) {
      predicates.push(
        eq(agentProjectLinks.linkRevision, input.patch.expectedLinkRevision),
      );
    }

    const updatedLinks = await tx
      .update(agentProjectLinks)
      .set(set)
      .where(and(...predicates))
      .returning({ id: agentProjectLinks.id });

    if (
      (revisioned || input.patch.expectedLinkRevision !== undefined) &&
      updatedLinks.length === 0
    ) {
      throw new MaisterError(
        "CONFLICT",
        "agent instance settings have changed; reload before saving",
      );
    }

    // ADR-255 (P5/DAR-06) + F16: revoking automatic participation or disabling
    // the link disarms ALL non-terminal (Backlog + InFlight failure-backoff)
    // armed tasks so re-enabling later never dispatches a stale arm.
    if (
      previousTaskParticipation === "automatic" &&
      (!nextEnabled || nextTaskParticipation !== "automatic")
    ) {
      const disarmed = await tx
        .update(tasks)
        .set({
          launchMode: null,
          launchArmedAt: null,
          queueClaimedAt: null,
        })
        .where(
          and(
            eq(tasks.projectId, input.projectId),
            eq(tasks.assignedAgentLinkId, linkRows[0].id as string),
            inArray(tasks.status, ["Backlog", "InFlight"]),
            eq(tasks.launchMode, "auto"),
          ),
        )
        .returning({ id: tasks.id });

      if (disarmed.length > 0) {
        log.info(
          {
            projectId: input.projectId,
            agentId: input.agentId,
            linkId: linkRows[0].id as string,
            disarmedCount: disarmed.length,
            reason: !nextEnabled ? "link_disabled" : "participation_downgraded",
          },
          "agent-automatic-tasks-disarmed",
        );
      }
    }

    if (input.patch.additionalMcpRefs !== undefined) {
      const parsed = additionalMcpRefsSchema.safeParse(
        input.patch.additionalMcpRefs,
      );

      if (!parsed.success)
        throw new MaisterError("CONFIG", "Invalid project MCP reference list");
      const connected = new Set(
        await connectedAgentMcpRefs(tx, input.projectId),
      );
      const missing = parsed.data.find((ref) => !connected.has(ref));

      if (missing)
        throw new MaisterError(
          "CONFIG",
          `MCP "${missing}" is not connected to this project`,
        );
      const linkId = linkRows[0].id;

      await tx
        .delete(agentProjectMcpAdditions)
        .where(eq(agentProjectMcpAdditions.linkId, linkId));
      if (parsed.data.length)
        await tx
          .insert(agentProjectMcpAdditions)
          .values(parsed.data.map((refId) => ({ linkId, refId })));
    }

    // ADR-089 rotation guarantee: disabling an attachment revokes its live
    // agent tokens in the same tx, not only detach — a disabled link blocks
    // future launches but must not leave an in-flight token valid to its TTL.
    if (input.patch.enabled === false) {
      await revokeAgentProjectTokens({
        agentId: input.agentId,
        projectId: input.projectId,
        db: tx,
      });
    }

    // Full replacement of this project's trigger bindings (spec contract).
    if (normalizedSchedules !== undefined) {
      const existingSchedules = await tx
        .select()
        .from(agentSchedules)
        .where(
          and(
            eq(agentSchedules.agentId, input.agentId),
            eq(agentSchedules.projectId, input.projectId),
          ),
        );
      const existingIds = new Set<string>(
        existingSchedules.map(
          (schedule: Record<string, unknown>) => schedule.id as string,
        ),
      );
      const receivedIds = new Set<string>();
      const enabledEventKinds = new Set<string>();
      let enabledMentions = 0;

      for (const schedule of normalizedSchedules) {
        if (schedule.id && !existingIds.has(schedule.id)) {
          throw new MaisterError(
            "CONFLICT",
            "agent schedule does not belong to this project attachment",
          );
        }
        if (schedule.id && receivedIds.has(schedule.id)) {
          throw new MaisterError("CONFIG", "agent schedule id is duplicated");
        }
        if (schedule.id) receivedIds.add(schedule.id);

        // ADR-151: the summonability query joins ONE enabled mention binding;
        // a second would make which row records the outcome arbitrary.
        if (
          schedule.values.triggerType === "mention" &&
          schedule.values.enabled
        ) {
          enabledMentions += 1;
          if (enabledMentions > 1) {
            throw new MaisterError(
              "CONFIG",
              "only one enabled mention binding is allowed per agent",
            );
          }
        }

        if (
          schedule.values.triggerType === "event" &&
          schedule.values.enabled
        ) {
          const kinds = (schedule.values.eventMatch as { kinds: string[] })
            .kinds;

          for (const kind of kinds) {
            if (enabledEventKinds.has(kind)) {
              throw new MaisterError(
                "CONFIG",
                "only one enabled event binding may own an event kind",
              );
            }
            enabledEventKinds.add(kind);
          }
        }
      }

      for (const schedule of normalizedSchedules) {
        if (schedule.id && input.retainScheduleIds?.has(schedule.id)) continue;
        const previous = existingSchedules.find(
          (row: { id: string }) => row.id === schedule.id,
        );
        const requestAtLaunch =
          schedule.values.requestAtLaunch === undefined
            ? (previous?.requestAtLaunch ?? null)
            : schedule.values.requestAtLaunch;
        let projectSourceReview: ProjectSourceReview | null = null;

        if (
          schedule.reviewForAssignments &&
          input.actorUserId != null &&
          schedule.values.triggerType !== "mention"
        ) {
          const review = {
            reviewerUserId: input.actorUserId,
            reviewedAt: now.toISOString(),
            sourceRevision: (linkRows[0].schedulesRevision as number) + 1,
            sourceSha256: projectSourceContentDigest({
              ...schedule.values,
              requestAtLaunch,
            }),
          };

          if (schedule.values.triggerType === "event") {
            if (eventCursor === null)
              throw new MaisterError(
                "CONFIG",
                "Reviewed event source requires its observed enrollment cursor",
              );
            const previousReview = parseProjectSourceReview(
              previous?.projectSourceReview,
            );
            const enrollmentCursor =
              previousReview?.schemaVersion === 2 &&
              previousReview.sourceSha256 === review.sourceSha256
                ? previousReview.eventCursor
                : eventCursor;

            projectSourceReview = {
              ...review,
              schemaVersion: 2,
              eventCursor: enrollmentCursor,
              sourceSharing: schedule.shareEventContext
                ? "producing_run"
                : "none",
            };
          } else projectSourceReview = { ...review, schemaVersion: 1 };
        }

        if (schedule.id) {
          if (
            schedule.values.triggerType !== "cron" &&
            requestAtLaunch !== null
          ) {
            throw new MaisterError(
              "CONFIG",
              "Clear request at launch before changing trigger type",
            );
          }
          const unchangedTiming =
            previous.triggerType === schedule.values.triggerType &&
            previous.cronExpr === schedule.values.cronExpr &&
            previous.timezone === schedule.values.timezone &&
            previous.enabled === schedule.values.enabled;
          const { nextFireAt: next, ...values } = schedule.values;

          const filtersChanged = !areAgentEventFiltersEqual(
            previous?.eventMatch?.filters,
            schedule.values.eventMatch?.filters,
          );

          if (filtersChanged) {
            log.info(
              {
                projectId: input.projectId,
                agentId: input.agentId,
                scheduleId: schedule.id,
              },
              "agent schedule eventFilters updated",
            );
          }

          await tx
            .update(agentSchedules)
            .set({
              ...values,
              requestAtLaunch,
              projectSourceReview,
              ...(unchangedTiming ? {} : { nextFireAt: next }),
              updatedAt: now,
            })
            .where(eq(agentSchedules.id, schedule.id));
        } else {
          await tx.insert(agentSchedules).values({
            agentId: input.agentId,
            projectId: input.projectId,
            ...schedule.values,
            requestAtLaunch,
            projectSourceReview,
          });
        }
      }
      const removedIds = [...existingIds].filter((id) => !receivedIds.has(id));

      for (const id of removedIds) {
        await tx.delete(agentSchedules).where(eq(agentSchedules.id, id));
      }
    }

    // T6.2 (ADR-106): toggling the agent gates its triggers. Disabling forces
    // every schedule off so the CRON dispatcher — which filters only
    // agent_schedules.enabled, never joining the link — skips it instead of
    // firing-then-refusing and burning the catch-up window (the event
    // dispatcher already joins agent_project_links.enabled). A same-patch
    // schedules replacement keeps its own per-schedule `enabled` (the explicit
    // edit wins), EXCEPT under a disable which still forces all off; re-enabling
    // without a schedules edit restores them.
    if (input.patch.enabled === false) {
      await tx
        .update(agentSchedules)
        .set({ enabled: false })
        .where(
          and(
            eq(agentSchedules.agentId, input.agentId),
            eq(agentSchedules.projectId, input.projectId),
          ),
        );
    } else if (
      input.patch.enabled === true &&
      normalizedSchedules === undefined
    ) {
      await tx
        .update(agentSchedules)
        .set({ enabled: true })
        .where(
          and(
            eq(agentSchedules.agentId, input.agentId),
            eq(agentSchedules.projectId, input.projectId),
          ),
        );
    }
  });

  const previousMaxConcurrentRuns: number | null =
    linkRows[0].maxConcurrentRuns === null ||
    linkRows[0].maxConcurrentRuns === undefined
      ? null
      : Number(linkRows[0].maxConcurrentRuns);
  const nextMaxConcurrentRuns: number | null =
    validatedMaxConcurrentRuns !== undefined
      ? validatedMaxConcurrentRuns
      : previousMaxConcurrentRuns;
  const maxConcurrentRunsChanged =
    validatedMaxConcurrentRuns !== undefined &&
    previousMaxConcurrentRuns !== nextMaxConcurrentRuns;
  const capacityExpanded =
    maxConcurrentRunsChanged &&
    previousMaxConcurrentRuns !== null &&
    (nextMaxConcurrentRuns === null ||
      nextMaxConcurrentRuns > previousMaxConcurrentRuns);

  if (maxConcurrentRunsChanged) {
    const { cap: agentPoolCap } = await effectivePoolCap(
      _db as Parameters<typeof effectivePoolCap>[0],
      "agent",
    );

    log.info(
      {
        agentId: input.agentId,
        projectId: input.projectId,
        linkId: linkRows[0].id,
        previousMaxConcurrentRuns,
        maxConcurrentRuns: nextMaxConcurrentRuns,
      },
      "agent attachment concurrency limit updated",
    );
    log.debug(
      {
        agentId: input.agentId,
        projectId: input.projectId,
        linkId: linkRows[0].id,
        maxConcurrentRuns: nextMaxConcurrentRuns,
        agentPoolCap,
        effectiveCeiling:
          nextMaxConcurrentRuns === null
            ? agentPoolCap
            : Math.min(nextMaxConcurrentRuns, agentPoolCap),
      },
      "agent attachment effective concurrency ceiling",
    );
  }
  if (capacityExpanded) {
    runEventWakeBus.wakeProjection();
  }

  const restoredFields = [
    ...(input.patch.runnerOverrideId === null ? ["runnerOverrideId"] : []),
    ...(input.patch.branchBase === null ? ["branchBase"] : []),
    ...(input.patch.executionPolicyOverride === null
      ? ["executionPolicyOverride"]
      : []),
    ...(input.patch.config === null ? ["config"] : []),
    ...(input.patch.promptOverride === null ? ["promptOverride"] : []),
    ...(input.patch.contextRepos === null ? ["contextRepos"] : []),
    ...(validatedParticipation === "off" ? ["taskParticipation"] : []),
    ...(validatedMaxConcurrentRuns === null ? ["maxConcurrentRuns"] : []),
  ];

  log.info(
    {
      agentId: input.agentId,
      projectId: input.projectId,
      linkId: linkRows[0].id,
      linkRevision: (linkRows[0].linkRevision as number) + 1,
      taskParticipation: validatedParticipation,
      restoredFields: restoredFields.length ? restoredFields : undefined,
      schedules: normalizedSchedules?.length,
      profileRevision: profileWrite
        ? linkRows[0].schedulesRevision + 1
        : undefined,
      addedRefCount: input.patch.additionalMcpRefs?.length,
      promptOverridden:
        input.patch.promptOverride === undefined
          ? undefined
          : input.patch.promptOverride !== null,
      nativeReviewRecorded: reviewsNativeSources,
      reviewedSourceRevision: reviewsNativeSources
        ? (linkRows[0].schedulesRevision as number) + 1
        : null,
    },
    "agent link updated",
  );
}

// Detach (ADR-089 rotation guarantee; ADR-255 task impact protection):
// pre-locks assigned tasks before link deletion, refuses active owners or
// unreviewed assigned tasks, and atomically clears reviewed inactive/terminal
// assignments without recomputing completed outcomes.
export async function detachAgent(
  input: {
    projectId: string;
    agentId: string;
    review?: BindingReview;
    clearAssignedTasks?: boolean;
    actorUserId?: string | null;
  },
  db?: Db,
): Promise<{ clearedTaskCount: number }> {
  const _db = db ?? getDb();
  const now = new Date();

  const outcome = await (_db as any).transaction(async (tx: any) => {
    const impact = await lockBindingImpact(tx, input, input.review, {
      lockMode: "detach",
    });

    if (impact.activeAssignedTaskIds.length > 0) {
      throw new MaisterError(
        "CONFLICT",
        "Resolve active work on assigned tasks before detaching this agent",
        {
          details: {
            reason: "agent_detach_active_owner",
            activeTaskCount: impact.activeAssignedTaskIds.length,
          },
        },
      );
    }

    if (impact.assignedTaskIds.length > 0) {
      if (!input.clearAssignedTasks || !input.review) {
        throw new MaisterError(
          "CONFLICT",
          "Clear or reassign tasks targeting this agent before detaching",
          {
            details: {
              reason: "agent_detach_assigned_tasks_exist",
              assignedTaskCount: impact.assignedTaskIds.length,
            },
          },
        );
      }

      const actor = input.actorUserId
        ? actorForUserId(input.actorUserId)
        : ({ type: "system", id: null } as const);

      for (const taskId of impact.assignedTaskIds) {
        const [taskRow] = await tx
          .select({ targetRevision: tasks.targetRevision })
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.projectId, input.projectId)));

        if (!taskRow) continue;
        const previousTargetRevision = Number(taskRow.targetRevision ?? 0);
        const nextTargetRevision = previousTargetRevision + 1;

        await tx
          .update(tasks)
          .set({
            assignedAgentLinkId: null,
            targetRevision: nextTargetRevision,
            targetSource: "explicit",
            revision: sql`revision + 1`,
            updatedAt: now,
          })
          .where(
            and(eq(tasks.id, taskId), eq(tasks.projectId, input.projectId)),
          );

        await recordTaskActivity(tx, {
          taskId,
          projectId: input.projectId,
          actor,
          eventKind: "execution_target_changed",
          payload: {
            previousTarget: {
              kind: "agent",
              attachmentId: impact.guard.linkId,
            },
            nextTarget: { kind: "unassigned" },
            previousTargetRevision,
            nextTargetRevision,
            reason: "agent_detached",
          },
        });
      }
    }

    await tx
      .delete(agentSchedules)
      .where(
        and(
          eq(agentSchedules.agentId, input.agentId),
          eq(agentSchedules.projectId, input.projectId),
        ),
      );

    const deleted = await tx
      .delete(agentProjectLinks)
      .where(
        and(
          eq(agentProjectLinks.agentId, input.agentId),
          eq(agentProjectLinks.projectId, input.projectId),
        ),
      )
      .returning({ id: agentProjectLinks.id });

    if (deleted.length === 0) return null;

    await revokeAgentProjectTokens({
      agentId: input.agentId,
      projectId: input.projectId,
      db: tx,
    });

    return {
      linkId: deleted[0].id as string,
      clearedTaskCount: impact.assignedTaskIds.length,
      terminalClearedCount: impact.terminalAssignedTaskIds.length,
    };
  });

  if (!outcome) {
    throw new MaisterError(
      "PRECONDITION",
      `agent ${input.agentId} is not attached`,
    );
  }

  log.info(
    {
      agentId: input.agentId,
      projectId: input.projectId,
      linkId: outcome.linkId,
      clearedTaskCount: outcome.clearedTaskCount,
      terminalClearedCount: outcome.terminalClearedCount,
    },
    "agent detached from project",
  );

  return { clearedTaskCount: outcome.clearedTaskCount };
}
