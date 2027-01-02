import "server-only";

import type { BindingReview } from "./binding-review";
import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "./capability-controls-schema";
import type { EffectiveAgentDefinition } from "./effective";
import type {
  AgentScheduleInput,
  PreparedAgentSchedule,
} from "./project-link-schedules";
import type { ContextRepoDecl } from "@/lib/context-mounts/types";
import type { AgentExecutionPolicyRecommendation } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type {
  DeliveryPolicyOverride,
  ResolvedLayeredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-target";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import { requireProjectActionForUser } from "@/lib/authz";
import {
  agentProjectLinks,
  agents,
  flows,
  platformAcpRunners,
  projects,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  deliveryPolicyOverrideSchema,
  resolveLayeredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import {
  assertValidMaxConcurrentRuns,
  assertValidTaskParticipation,
} from "@/lib/tasks/execution-target";

import { agentFlowPredicate } from "./agent-flow-ref";
import { bindingChanged } from "./binding-review";
import { validateInstanceConfig } from "./config";
import { agentRouteWhenSchema } from "./definition";
import {
  assertAgentPackageAttachable,
  resolveEffectiveAgentDefinition,
} from "./effective";
import {
  linkCapabilitiesSchema,
  parseLinkCapabilityEdits,
} from "./project-link-capabilities";
import { normalizeSchedule } from "./project-link-schedules";
import { assertAgentQualificationPolicy } from "./qualification-policy";
import { resolveScheduledRequestFlowRevision } from "./scheduled-request-flow";

const log = pino({
  name: "agent-project-links",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AttachAgentInput = {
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
};

export type UpdateAgentLinkPatch = {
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
  // ADR-255: explicit opt-in for manual or automatic task assignment.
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

export type UpdateAgentLinkInput = {
  projectId: string;
  agentId: string;
  // ADR-157 D11: the acting operator, needed because contextRepos is
  // authorized at WRITE time against each sibling project (there is no
  // launching user for an agent run, so attach IS the consent event).
  actorUserId?: string | null;
  review?: BindingReview;
  retainScheduleIds?: ReadonlySet<string>;
  patch: UpdateAgentLinkPatch;
};

export type ValidatedAttachAgentInput = {
  effective: EffectiveAgentDefinition;
  memoryEnabled: boolean;
  validatedParticipation: AgentTaskParticipation;
  validatedMaxConcurrentRuns: number | null;
  validatedRouteWhenOverride: string | null;
  validatedSelectedSkillPins: AgentSelectedSkillPin[] | null;
  validatedToolAuthorityOverride: AgentToolAuthorityOverride | null;
  validatedNativeSubagentPolicy: NativeSubagentPolicy;
  validatedDeliveryPolicyOverride: DeliveryPolicyOverride | null;
};

export type ValidatedUpdateAgentLinkInput = {
  link: typeof agentProjectLinks.$inferSelect;
  now: Date;
  validatedParticipation: AgentTaskParticipation | undefined;
  validatedMaxConcurrentRuns: number | null | undefined;
  validatedRouteWhenOverride: string | null | undefined;
  capabilities: ReturnType<typeof parseLinkCapabilityEdits>;
  validatedDeliveryPolicyOverride: DeliveryPolicyOverride | null | undefined;
  normalizedSchedules: PreparedAgentSchedule[] | undefined;
  reviewsNativeSources: boolean;
  profileWrite: boolean;
  revisioned: boolean;
  mayDisarm: boolean;
};

export async function validateRunnerOverride(
  db: Db,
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

// ADR-157 D11: every declared sibling must be an ACTIVE registered project the
// acting admin can actually read. Refuses PRECONDITION naming the offending
// slug — a declaration that silently yields no mount at launch is worse than a
// save that says why.
export async function authorizeContextRepos(
  tx: Db,
  actorUserId: string | null | undefined,
  decls: ContextRepoDecl[] | null,
): Promise<ContextRepoDecl[] | null> {
  if (decls === null || decls.length === 0) return null;

  for (const decl of decls) {
    const rows = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.slug, decl.project), isNull(projects.archivedAt)));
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

/** Keep reviewed attachment writes and external previews on the same branch and policy layers. */
export async function resolveAttachmentDeliveryOverride(
  db: Db,
  projectId: string,
  effective: EffectiveAgentDefinition,
  override: DeliveryPolicyOverride,
  branchBase: string | null,
): Promise<ResolvedLayeredDeliveryPolicy> {
  const [project] = await db
    .select({
      mainBranch: projects.mainBranch,
      promotionMode: projects.promotionMode,
      deliveryPolicyDefault: projects.deliveryPolicyDefault,
      deliveryPolicyRestrictions: projects.deliveryPolicyRestrictions,
    })
    .from(projects)
    .where(eq(projects.id, projectId));

  if (!project)
    throw new MaisterError("PRECONDITION", `project not found: ${projectId}`, {
      details: { reason: "project_not_found" },
    });

  return resolveLayeredDeliveryPolicy({
    projectDefault: project.deliveryPolicyDefault,
    projectPromotionMode: project.promotionMode,
    projectMainBranch: project.mainBranch,
    projectRestrictions: project.deliveryPolicyRestrictions,
    baseFallbackBranch:
      branchBase ??
      effective.parsed.recommended?.branch_base ??
      project.mainBranch,
    linkOverride: override,
    isDirectAgent: !effective.parsed.flow,
  });
}

export async function validateAttachAgentInput(
  db: Db,
  input: AttachAgentInput,
): Promise<ValidatedAttachAgentInput> {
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
  const {
    selectedSkillPins: validatedSelectedSkillPins = null,
    toolAuthorityOverride: validatedToolAuthorityOverride = null,
    nativeSubagentPolicy: validatedNativeSubagentPolicy = "inherited",
  } = linkCapabilitiesSchema.parse(input);
  const validatedDeliveryPolicyOverride =
    input.deliveryPolicyOverride === undefined
      ? null
      : deliveryPolicyOverrideSchema
          .nullable()
          .parse(input.deliveryPolicyOverride);

  const agentRows = await db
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
    db,
  );

  if (input.runnerOverrideId != null) {
    await validateRunnerOverride(db, input.runnerOverrideId);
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
    db,
  );

  await assertAgentQualificationPolicy(db, input.projectId, effective.parsed);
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

  return {
    effective,
    memoryEnabled,
    validatedParticipation,
    validatedMaxConcurrentRuns,
    validatedRouteWhenOverride,
    validatedSelectedSkillPins,
    validatedToolAuthorityOverride,
    validatedNativeSubagentPolicy,
    validatedDeliveryPolicyOverride,
  };
}

export async function validateUpdateAgentLinkInput(
  db: Db,
  input: UpdateAgentLinkInput,
): Promise<ValidatedUpdateAgentLinkInput> {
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

  const capabilities = parseLinkCapabilityEdits(input.patch);

  let validatedDeliveryPolicyOverride:
    DeliveryPolicyOverride | null | undefined = undefined;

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
      db,
    );

    await assertAgentQualificationPolicy(db, input.projectId, effective.parsed);
  }

  const linkRows = await db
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
  const link = linkRows[0];

  if (input.patch.runnerOverrideId != null) {
    await validateRunnerOverride(db, input.patch.runnerOverrideId);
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
      db,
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
    const agentRows = await db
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
      db,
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
      db,
    );

    if (definition.parsed.mode !== "session") {
      throw new MaisterError(
        "CONFIG",
        "A scheduled request requires a launchable session agent",
      );
    }
    if (definition.parsed.flow) {
      const [flow] = await db
        .select()
        .from(flows)
        .where(
          agentFlowPredicate(
            input.projectId,
            definition,
            definition.parsed.flow,
          ),
        );

      if (!flow)
        throw new MaisterError(
          "CONFIG",
          "Scheduled request Flow is not configured in this project",
        );
      await resolveScheduledRequestFlowRevision(db, flow);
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
      db,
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
  if (revisioned && input.patch.schedulesRevision !== link.schedulesRevision) {
    log.warn(
      {
        projectId: input.projectId,
        agentId: input.agentId,
        linkId: link.id,
        expectedSchedulesRevision: input.patch.schedulesRevision,
        actualSchedulesRevision: link.schedulesRevision,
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
    input.patch.expectedLinkRevision !== link.linkRevision
  ) {
    log.warn(
      {
        projectId: input.projectId,
        agentId: input.agentId,
        linkId: link.id,
        expectedLinkRevision: input.patch.expectedLinkRevision,
        actualLinkRevision: link.linkRevision,
      },
      "stale-agent-link-settings-rejected",
    );
    throw new MaisterError(
      "CONFLICT",
      "agent instance settings have changed; reload before saving",
    );
  }

  const mayDisarm =
    input.patch.enabled === false ||
    !link.enabled ||
    (validatedParticipation !== undefined &&
      validatedParticipation !== "automatic");

  return {
    link,
    now,
    validatedParticipation,
    validatedMaxConcurrentRuns,
    validatedRouteWhenOverride,
    capabilities,
    validatedDeliveryPolicyOverride,
    normalizedSchedules,
    reviewsNativeSources,
    profileWrite,
    revisioned,
    mayDisarm,
  };
}

export async function validateLinkDeliveryPolicyUpdateInTx(
  tx: Db,
  input: UpdateAgentLinkInput,
  link: typeof agentProjectLinks.$inferSelect,
  validatedDeliveryPolicyOverride: DeliveryPolicyOverride | null | undefined,
): Promise<void> {
  const branchBaseChanged =
    input.patch.branchBase !== undefined &&
    input.patch.branchBase !== link.branchBase;
  const policyToCheck =
    validatedDeliveryPolicyOverride !== undefined
      ? validatedDeliveryPolicyOverride
      : branchBaseChanged
        ? link.deliveryPolicyOverride
        : null;

  if (!policyToCheck) return;

  const effective = await resolveEffectiveAgentDefinition(
    { projectId: input.projectId, agentId: input.agentId },
    tx,
  );
  const branchBase =
    input.patch.branchBase !== undefined
      ? input.patch.branchBase
      : link.branchBase;

  // A historical Git policy is dormant on a non-writing report. A base edit
  // alone cannot turn it into a publication grant.
  if (
    validatedDeliveryPolicyOverride ||
    effective.parsed.flow ||
    effective.parsed.workspace === "worktree"
  ) {
    try {
      const resolved = await resolveAttachmentDeliveryOverride(
        tx,
        input.projectId,
        effective,
        policyToCheck,
        branchBase,
      );

      log.debug(
        {
          projectId: input.projectId,
          agentId: input.agentId,
          linkId: link.id,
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
          linkId: link.id,
          reason: err instanceof MaisterError ? err.details?.reason : "invalid",
        },
        "agent-delivery-policy-override-rejected",
      );
      throw err;
    }
  }
}
