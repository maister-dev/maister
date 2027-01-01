import "server-only";

import type { BindingReview } from "./binding-review";
import type {
  AttachAgentInput,
  UpdateAgentLinkInput,
  ValidatedUpdateAgentLinkInput,
} from "./project-link-validation";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-target";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import { createHash } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import {
  agentProjectLinks,
  agentProjectMcpAdditions,
  agentSchedules,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { effectivePoolCap } from "@/lib/scheduler/capacity";
import {
  actorForUserId,
  recordTaskTargetActivity,
} from "@/lib/social/activity";
import {
  assertAttachmentEligibleForTaskAssignment,
  proposedAssignmentSettings,
} from "@/lib/tasks/execution-target";

import { bindingChanged, lockBindingImpact } from "./binding-review";
import { resolveEffectiveRouteWhen } from "./definition";
import { splitQualifiedAgentId } from "./effective";
import {
  additionalMcpRefsSchema,
  connectedAgentMcpRefs,
  promptOverrideSchema,
} from "./project-instance-profile";
import {
  validateAttachedCapabilities,
  validateLinkCapabilityEdits,
} from "./project-link-capabilities";
import {
  replaceAgentSchedulesInTx,
  syncSchedulesForEnableToggleInTx,
} from "./project-link-schedules";
import {
  authorizeContextRepos,
  resolveAttachmentDeliveryOverride,
  validateAttachAgentInput,
  validateLinkDeliveryPolicyUpdateInTx,
  validateUpdateAgentLinkInput,
} from "./project-link-validation";
import {
  authorizeProjectSourceReview,
  captureProjectEventCursor,
} from "./project-source-review";
import { revokeAgentProjectTokens } from "./tokens";

const log = pino({
  name: "agent-project-links",
  level: process.env.LOG_LEVEL ?? "info",
});

export type LinkWriteGuard = Readonly<{
  id: string;
  expectedLinkRevision?: number;
  schedulesRevision?: number;
}>;

export type DetachAgentInput = {
  projectId: string;
  agentId: string;
  review?: BindingReview;
  clearAssignedTasks?: boolean;
  actorUserId?: string | null;
  reservedTaskIds?: readonly string[];
};

/** Both the full editor and a prompt-only confirmation use the same row CAS. */
export async function writeAgentLinkFields(
  tx: ExecutionDbTransaction,
  guard: LinkWriteGuard,
  set: PgUpdateSetSource<typeof agentProjectLinks>,
) {
  const link = agentProjectLinks;
  const [updated] = await tx
    .update(link)
    .set(set)
    .where(
      and(
        eq(link.id, guard.id),
        guard.schedulesRevision === undefined
          ? undefined
          : eq(link.schedulesRevision, guard.schedulesRevision),
        guard.expectedLinkRevision === undefined
          ? undefined
          : eq(link.linkRevision, guard.expectedLinkRevision),
      ),
    )
    .returning({ id: link.id, linkRevision: link.linkRevision });

  if (
    !updated &&
    (guard.schedulesRevision !== undefined ||
      guard.expectedLinkRevision !== undefined)
  )
    bindingChanged();

  return updated;
}

/** The caller holds the reviewed project, agent, package, link and schedules locks. */
export async function updateAgentPromptInTransaction(
  tx: ExecutionDbTransaction,
  guard: Required<LinkWriteGuard>,
  promptOverride: string | null,
) {
  const updated = await writeAgentLinkFields(tx, guard, {
    promptOverride: promptOverrideSchema.nullable().parse(promptOverride),
    updatedAt: new Date(),
    linkRevision: sql`link_revision + 1`,
    schedulesRevision: guard.schedulesRevision + 1,
  });

  if (!updated) bindingChanged();

  return updated;
}

export async function attachAgent(
  input: AttachAgentInput,
  db?: Db,
): Promise<{ linkId: string }> {
  const _db = db ?? getDb();
  const validated = await validateAttachAgentInput(_db, input);

  const inserted = await _db.transaction(async (tx) => {
    const { guard } = await lockBindingImpact(tx, input, input.review);

    if (
      guard.linkId ||
      guard.installRevision !== validated.effective.packageInstallId
    )
      bindingChanged();

    await validateAttachedCapabilities(tx, input, validated.effective, {
      selectedSkillPins: validated.validatedSelectedSkillPins,
      toolAuthorityOverride: validated.validatedToolAuthorityOverride,
      nativeSubagentPolicy: validated.validatedNativeSubagentPolicy,
    });

    if (validated.validatedDeliveryPolicyOverride !== null)
      await resolveAttachmentDeliveryOverride(
        tx,
        input.projectId,
        validated.effective,
        validated.validatedDeliveryPolicyOverride,
        null,
      );

    const rows = await tx
      .insert(agentProjectLinks)
      .values({
        agentId: input.agentId,
        projectId: input.projectId,
        enabled: input.enabled ?? true,
        runnerOverrideId: input.runnerOverrideId ?? null,
        taskParticipation: validated.validatedParticipation,
        maxConcurrentRuns: validated.validatedMaxConcurrentRuns,
        routeWhenOverride: validated.validatedRouteWhenOverride,
        selectedSkillPins: validated.validatedSelectedSkillPins,
        toolAuthorityOverride: validated.validatedToolAuthorityOverride,
        nativeSubagentPolicy: validated.validatedNativeSubagentPolicy,
        deliveryPolicyOverride: validated.validatedDeliveryPolicyOverride,
        memoryEnabled: validated.memoryEnabled,
        config: input.config,
      })
      .onConflictDoNothing()
      .returning({ id: agentProjectLinks.id });

    if (
      rows.length > 0 &&
      validated.validatedParticipation !== "off" &&
      (input.enabled ?? true)
    ) {
      await assertAttachmentEligibleForTaskAssignment(tx, {
        projectId: input.projectId,
        linkId: rows[0].id,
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
      linkId: inserted[0].id,
      maxConcurrentRuns: validated.validatedMaxConcurrentRuns,
    },
    "agent attached to project",
  );
  if (validated.validatedMaxConcurrentRuns !== null) {
    const { cap: agentPoolCap } = await effectivePoolCap(_db, "agent");

    log.debug(
      {
        agentId: input.agentId,
        projectId: input.projectId,
        linkId: inserted[0].id,
        maxConcurrentRuns: validated.validatedMaxConcurrentRuns,
        agentPoolCap,
        effectiveCeiling: Math.min(
          validated.validatedMaxConcurrentRuns,
          agentPoolCap,
        ),
      },
      "agent attachment effective concurrency ceiling",
    );
  }

  return { linkId: inserted[0].id };
}

async function replaceAdditionalMcpRefsInTx(
  tx: ExecutionDbTransaction,
  projectId: string,
  linkId: string,
  additionalMcpRefs: string[] | undefined,
): Promise<void> {
  if (additionalMcpRefs === undefined) return;

  const parsed = additionalMcpRefsSchema.safeParse(additionalMcpRefs);

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid project MCP reference list");
  const connected = new Set(await connectedAgentMcpRefs(tx, projectId));
  const missing = parsed.data.find((ref) => !connected.has(ref));

  if (missing)
    throw new MaisterError(
      "CONFIG",
      `MCP "${missing}" is not connected to this project`,
    );

  await tx
    .delete(agentProjectMcpAdditions)
    .where(eq(agentProjectMcpAdditions.linkId, linkId));
  if (parsed.data.length)
    await tx
      .insert(agentProjectMcpAdditions)
      .values(parsed.data.map((refId) => ({ linkId, refId })));
}

async function disarmAutomaticTasksInTx(
  tx: ExecutionDbTransaction,
  params: Readonly<{
    projectId: string;
    agentId: string;
    linkId: string;
    armedTaskIds: readonly string[];
    nextEnabled: boolean;
  }>,
): Promise<void> {
  const { projectId, agentId, linkId, armedTaskIds, nextEnabled } = params;
  const disarmed =
    armedTaskIds.length > 0
      ? await tx
          .update(tasks)
          .set({
            launchMode: null,
            launchArmedAt: null,
            queueClaimedAt: null,
          })
          .where(
            and(
              eq(tasks.projectId, projectId),
              eq(tasks.assignedAgentLinkId, linkId),
              inArray(tasks.id, [...armedTaskIds]),
              inArray(tasks.status, ["Backlog", "InFlight"]),
              eq(tasks.launchMode, "auto"),
            ),
          )
          .returning({ id: tasks.id })
      : [];

  if (disarmed.length > 0) {
    log.info(
      {
        projectId,
        agentId,
        linkId,
        disarmedCount: disarmed.length,
        reason: !nextEnabled ? "link_disabled" : "participation_downgraded",
      },
      "agent-automatic-tasks-disarmed",
    );
  }
}

async function buildAgentLinkUpdateSetInTx(
  tx: ExecutionDbTransaction,
  input: UpdateAgentLinkInput,
  validated: ValidatedUpdateAgentLinkInput,
): Promise<Record<string, unknown>> {
  const {
    link,
    now,
    validatedParticipation,
    validatedMaxConcurrentRuns,
    validatedRouteWhenOverride,
    capabilities,
    validatedDeliveryPolicyOverride,
    profileWrite,
    revisioned,
  } = validated;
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
        linkId: link.id,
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
  await validateLinkCapabilityEdits(
    tx,
    link,
    capabilities,
    input.patch.additionalMcpRefs,
  );
  if (capabilities.selectedSkillPins !== undefined)
    set.selectedSkillPins = capabilities.selectedSkillPins;
  if (capabilities.toolAuthorityOverride !== undefined)
    set.toolAuthorityOverride = capabilities.toolAuthorityOverride;
  if (capabilities.nativeSubagentPolicy !== undefined)
    set.nativeSubagentPolicy = capabilities.nativeSubagentPolicy;

  await validateLinkDeliveryPolicyUpdateInTx(
    tx,
    input,
    link,
    validatedDeliveryPolicyOverride,
  );
  if (validatedDeliveryPolicyOverride !== undefined)
    set.deliveryPolicyOverride = validatedDeliveryPolicyOverride;
  if (revisioned) {
    set.schedulesRevision = link.schedulesRevision + 1;
  }

  return set;
}

export async function applyAgentLinkUpdateInTx(
  tx: ExecutionDbTransaction,
  input: UpdateAgentLinkInput,
  validated: ValidatedUpdateAgentLinkInput,
): Promise<void> {
  const {
    link,
    now,
    validatedParticipation,
    capabilities,
    validatedDeliveryPolicyOverride,
    normalizedSchedules,
    reviewsNativeSources,
    revisioned,
    mayDisarm,
  } = validated;

  const impact = await lockBindingImpact(tx, input, input.review, {
    lockMode: mayDisarm ? "disarm" : "update",
  });
  const { guard } = impact;

  if (
    !guard.installRevision ||
    guard.linkId !== link.id ||
    guard.expectedRevision !== link.linkRevision ||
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
        linkId: link.id,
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
      : Boolean(link.enabled);
  const previousTaskParticipation: AgentTaskParticipation =
    (link.taskParticipation ?? "off") as AgentTaskParticipation;
  const nextTaskParticipation: AgentTaskParticipation =
    validatedParticipation ?? previousTaskParticipation;

  const proposed = proposedAssignmentSettings(link, {
    ...input.patch,
    taskParticipation: validatedParticipation,
    ...capabilities,
    deliveryPolicyOverride: validatedDeliveryPolicyOverride,
  });

  if (proposed) {
    await assertAttachmentEligibleForTaskAssignment(tx, {
      projectId: input.projectId,
      linkId: link.id,
      requireOptIn: false,
      ...proposed,
    });
  }
  if (reviewsNativeSources && input.actorUserId != null) {
    await authorizeProjectSourceReview(tx, input.actorUserId, input.projectId);
  }
  const eventCursor = normalizedSchedules?.some(
    (schedule) =>
      schedule.reviewForAssignments && schedule.values.triggerType === "event",
  )
    ? await captureProjectEventCursor(tx, input.projectId)
    : null;

  const set = await buildAgentLinkUpdateSetInTx(tx, input, validated);

  await writeAgentLinkFields(
    tx,
    {
      id: link.id,
      expectedLinkRevision: input.patch.expectedLinkRevision,
      schedulesRevision: revisioned ? link.schedulesRevision : undefined,
    },
    set,
  );

  // ADR-255 (P5/DAR-06) + F16: revoking automatic participation or disabling
  // the link disarms ALL non-terminal (Backlog + InFlight failure-backoff)
  // armed tasks so re-enabling later never dispatches a stale arm.
  // Armed task reservations and `tasks ORDER BY id FOR UPDATE` were already
  // acquired inside `lockBindingImpact` BEFORE `agent_project_links`.
  if (
    previousTaskParticipation === "automatic" &&
    (!nextEnabled || nextTaskParticipation !== "automatic")
  ) {
    await disarmAutomaticTasksInTx(tx, {
      projectId: input.projectId,
      agentId: input.agentId,
      linkId: link.id,
      armedTaskIds: impact.armedTaskIds ?? [],
      nextEnabled,
    });
  }

  await replaceAdditionalMcpRefsInTx(
    tx,
    input.projectId,
    link.id,
    input.patch.additionalMcpRefs,
  );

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

  if (normalizedSchedules !== undefined) {
    await replaceAgentSchedulesInTx(tx, {
      projectId: input.projectId,
      agentId: input.agentId,
      actorUserId: input.actorUserId,
      nextSchedulesRevision: link.schedulesRevision + 1,
      now,
      eventCursor,
      retainScheduleIds: input.retainScheduleIds,
      normalizedSchedules,
    });
  }

  await syncSchedulesForEnableToggleInTx(tx, {
    projectId: input.projectId,
    agentId: input.agentId,
    enabledPatch: input.patch.enabled,
    hasScheduleReplacement: normalizedSchedules !== undefined,
  });
}

export async function updateAgentLink(
  input: UpdateAgentLinkInput,
  db?: Db,
): Promise<void> {
  const _db = db ?? getDb();
  const validated = await validateUpdateAgentLinkInput(_db, input);

  await _db.transaction(async (tx) => {
    await applyAgentLinkUpdateInTx(tx, input, validated);
  });

  const {
    link,
    validatedParticipation,
    validatedMaxConcurrentRuns,
    normalizedSchedules,
    reviewsNativeSources,
    profileWrite,
  } = validated;
  const previousMaxConcurrentRuns: number | null =
    link.maxConcurrentRuns === null || link.maxConcurrentRuns === undefined
      ? null
      : Number(link.maxConcurrentRuns);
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
    const { cap: agentPoolCap } = await effectivePoolCap(_db, "agent");

    log.info(
      {
        agentId: input.agentId,
        projectId: input.projectId,
        linkId: link.id,
        previousMaxConcurrentRuns,
        maxConcurrentRuns: nextMaxConcurrentRuns,
      },
      "agent attachment concurrency limit updated",
    );
    log.debug(
      {
        agentId: input.agentId,
        projectId: input.projectId,
        linkId: link.id,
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
      linkId: link.id,
      linkRevision: link.linkRevision + 1,
      taskParticipation: validatedParticipation,
      restoredFields: restoredFields.length ? restoredFields : undefined,
      schedules: normalizedSchedules?.length,
      profileRevision: profileWrite ? link.schedulesRevision + 1 : undefined,
      addedRefCount: input.patch.additionalMcpRefs?.length,
      promptOverridden:
        input.patch.promptOverride === undefined
          ? undefined
          : input.patch.promptOverride !== null,
      nativeReviewRecorded: reviewsNativeSources,
      reviewedSourceRevision: reviewsNativeSources
        ? link.schedulesRevision + 1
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
  input: DetachAgentInput,
  db?: Db,
): Promise<{ clearedTaskCount: number }> {
  const _db = db ?? getDb();
  const now = new Date();

  const outcome = await _db.transaction(async (tx) => {
    const impact = await lockBindingImpact(tx, input, input.review, {
      lockMode: "detach",
      reservedTaskIds: input.reservedTaskIds,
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
      if (impact.guard.linkId === null) {
        throw new MaisterError(
          "CONFLICT",
          "Assigned attachment is unavailable",
          {
            details: { reason: "agent_binding_changed" },
          },
        );
      }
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
          .where(
            and(eq(tasks.id, taskId), eq(tasks.projectId, input.projectId)),
          );

        if (!taskRow) continue;
        const previousTargetRevision = Number(taskRow.targetRevision ?? 0);
        const nextTargetRevision = previousTargetRevision + 1;

        await tx
          .update(tasks)
          .set({
            assignedAgentLinkId: null,
            targetRevision: nextTargetRevision,
            targetSource: "explicit",
            launchMode: "manual",
            launchArmedAt: null,
            queueClaimedAt: null,
            triageStatus: sql`CASE WHEN ${tasks.triageStatus} = 'triaged' THEN NULL ELSE ${tasks.triageStatus} END`,
            revision: sql`revision + 1`,
            updatedAt: now,
          })
          .where(
            and(eq(tasks.id, taskId), eq(tasks.projectId, input.projectId)),
          );

        await recordTaskTargetActivity(tx, {
          taskId,
          projectId: input.projectId,
          actor,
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
      linkId: deleted[0].id,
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
