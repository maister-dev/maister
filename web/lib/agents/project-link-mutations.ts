import "server-only";

import type { BindingReview } from "./binding-review";
import type { AttachAgentInput } from "./project-link-validation";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { agentProjectLinks, agentSchedules, tasks } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { effectivePoolCap } from "@/lib/scheduler/capacity";
import {
  actorForUserId,
  recordTaskTargetActivity,
} from "@/lib/social/activity";
import { assertAttachmentEligibleForTaskAssignment } from "@/lib/tasks/execution-target";

import { bindingChanged, lockBindingImpact } from "./binding-review";
import { validateAttachedCapabilities } from "./project-link-capabilities";
import {
  resolveAttachmentDeliveryOverride,
  validateAttachAgentInput,
} from "./project-link-validation";
import { revokeAgentProjectTokens } from "./tokens";

export {
  applyAgentLinkUpdateInTx,
  updateAgentLink,
  updateAgentPromptInTransaction,
  writeAgentLinkFields,
  type LinkWriteGuard,
} from "./project-link-update";

const log = pino({
  name: "agent-project-links",
  level: process.env.LOG_LEVEL ?? "info",
});

export type DetachAgentInput = {
  projectId: string;
  agentId: string;
  review?: BindingReview;
  clearAssignedTasks?: boolean;
  actorUserId?: string | null;
  reservedTaskIds?: readonly string[];
};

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
