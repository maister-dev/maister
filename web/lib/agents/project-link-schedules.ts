import "server-only";

import type { AgentEventMatch, AgentEventMatchFilters } from "./event-match";
import type { ProjectSourceContent } from "./project-source-review";
import type { ProjectSourceReview } from "./project-source-review-types";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { agentSchedules } from "@/lib/db/schema";
import { isAgentTriggerEventKind } from "@/lib/domain-events/taxonomy";
import { MaisterError } from "@/lib/errors";
import {
  nextFireAt,
  validateCronExpression,
  validateTimezone,
} from "@/lib/run-schedules/cron";

import {
  agentEventMatchFiltersSchema,
  areAgentEventFiltersEqual,
  normalizeAgentEventMatch,
} from "./event-match";
import { projectSourceContentDigest } from "./project-source-review";
import { parseProjectSourceReview } from "./project-source-review-types";
import { normalizeScheduledRequest } from "./scheduled-request";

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

export type NormalizedAgentSchedule = Omit<
  ProjectSourceContent,
  "eventMatch"
> & {
  eventMatch: AgentEventMatch | null;
  nextFireAt: Date | null;
  enabled: boolean;
};

export type PreparedAgentSchedule = {
  id: string | undefined;
  reviewForAssignments: boolean;
  shareEventContext: boolean;
  values: NormalizedAgentSchedule;
};

export type AttachedAgentScheduleView = {
  id: string;
  triggerType: "cron" | "event" | "mention";
  cronExpr?: string;
  timezone?: string;
  eventKinds?: string[];
  eventFilters?: AgentEventMatchFilters | null;
  enabled: boolean;
  requestAtLaunch: string | null;
  assignmentReview: ProjectSourceReview | null;
};

// Validates one trigger binding and computes the cron next_fire_at (the
// dispatcher claims off it). Throws CONFIG — the route maps it to 422.
export function normalizeSchedule(
  input: AgentScheduleInput,
  now: Date,
): NormalizedAgentSchedule {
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

export function scheduleToView(
  row: typeof agentSchedules.$inferSelect,
): AttachedAgentScheduleView {
  const assignmentReview = parseProjectSourceReview(row.projectSourceReview);

  if (row.triggerType === "mention") {
    return {
      assignmentReview,
      id: row.id,
      requestAtLaunch: row.requestAtLaunch,
      triggerType: "mention",
      enabled: row.enabled,
    };
  }

  if (row.triggerType === "cron") {
    return {
      assignmentReview,
      id: row.id,
      requestAtLaunch: row.requestAtLaunch,
      triggerType: "cron",
      cronExpr: row.cronExpr as string,
      timezone: row.timezone as string,
      enabled: row.enabled,
    };
  }

  const eventFilters = row.eventMatch?.filters;

  return {
    assignmentReview,
    id: row.id,
    requestAtLaunch: null,
    triggerType: "event",
    eventKinds: row.eventMatch?.kinds ?? [],
    ...(eventFilters ? { eventFilters } : {}),
    enabled: row.enabled,
  };
}

/** Full replacement of a project agent link's trigger bindings within a transaction. */
export async function replaceAgentSchedulesInTx(
  tx: ExecutionDbTransaction,
  params: Readonly<{
    projectId: string;
    agentId: string;
    actorUserId: string | null | undefined;
    nextSchedulesRevision: number;
    now: Date;
    eventCursor: string | null;
    retainScheduleIds: ReadonlySet<string> | undefined;
    normalizedSchedules: readonly PreparedAgentSchedule[];
  }>,
): Promise<void> {
  const {
    projectId,
    agentId,
    actorUserId,
    nextSchedulesRevision,
    now,
    eventCursor,
    retainScheduleIds,
    normalizedSchedules,
  } = params;

  const existingSchedules = await tx
    .select()
    .from(agentSchedules)
    .where(
      and(
        eq(agentSchedules.agentId, agentId),
        eq(agentSchedules.projectId, projectId),
      ),
    );
  const existingById = new Map(
    existingSchedules.map((schedule) => [schedule.id, schedule]),
  );
  const receivedIds = new Set<string>();
  const enabledEventKinds = new Set<string>();
  let enabledMentions = 0;

  for (const schedule of normalizedSchedules) {
    if (schedule.id && receivedIds.has(schedule.id)) {
      throw new MaisterError("CONFIG", "agent schedule id is duplicated");
    }
    if (schedule.id) receivedIds.add(schedule.id);

    // ADR-151: the summonability query joins ONE enabled mention binding;
    // a second would make which row records the outcome arbitrary.
    if (schedule.values.triggerType === "mention" && schedule.values.enabled) {
      enabledMentions += 1;
      if (enabledMentions > 1) {
        throw new MaisterError(
          "CONFIG",
          "only one enabled mention binding is allowed per agent",
        );
      }
    }

    if (schedule.values.triggerType === "event" && schedule.values.enabled) {
      const kinds = schedule.values.eventMatch?.kinds;

      if (!kinds?.length)
        throw new MaisterError(
          "CONFIG",
          "An event binding requires event kinds",
        );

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
    const previous = schedule.id ? existingById.get(schedule.id) : undefined;

    if (schedule.id && !previous) {
      throw new MaisterError(
        "CONFLICT",
        "agent schedule does not belong to this project attachment",
      );
    }
    if (schedule.id && retainScheduleIds?.has(schedule.id)) continue;
    const requestAtLaunch =
      schedule.values.requestAtLaunch === undefined
        ? (previous?.requestAtLaunch ?? null)
        : schedule.values.requestAtLaunch;
    let projectSourceReview: ProjectSourceReview | null = null;

    if (
      schedule.reviewForAssignments &&
      actorUserId != null &&
      schedule.values.triggerType !== "mention"
    ) {
      const review = {
        reviewerUserId: actorUserId,
        reviewedAt: now.toISOString(),
        sourceRevision: nextSchedulesRevision,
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
          sourceSharing: schedule.shareEventContext ? "producing_run" : "none",
        };
      } else projectSourceReview = { ...review, schemaVersion: 1 };
    }

    if (previous) {
      if (schedule.values.triggerType !== "cron" && requestAtLaunch !== null) {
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
        previous.eventMatch?.filters,
        schedule.values.eventMatch?.filters,
      );

      if (filtersChanged) {
        log.info(
          {
            projectId,
            agentId,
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
        .where(eq(agentSchedules.id, previous.id));
    } else {
      await tx.insert(agentSchedules).values({
        agentId,
        projectId,
        ...schedule.values,
        requestAtLaunch,
        projectSourceReview,
      });
    }
  }
  const removedIds = [...existingById.keys()].filter(
    (id) => !receivedIds.has(id),
  );

  for (const id of removedIds) {
    await tx.delete(agentSchedules).where(eq(agentSchedules.id, id));
  }
}

/**
 * T6.2 (ADR-106): toggling the agent gates its triggers. Disabling forces
 * every schedule off so the CRON dispatcher — which filters only
 * agent_schedules.enabled, never joining the link — skips it instead of
 * firing-then-refusing and burning the catch-up window (the event
 * dispatcher already joins agent_project_links.enabled). A same-patch
 * schedules replacement keeps its own per-schedule `enabled` (the explicit
 * edit wins), EXCEPT under a disable which still forces all off; re-enabling
 * without a schedules edit restores them.
 */
export async function syncSchedulesForEnableToggleInTx(
  tx: ExecutionDbTransaction,
  params: Readonly<{
    projectId: string;
    agentId: string;
    enabledPatch: boolean | undefined;
    hasScheduleReplacement: boolean;
  }>,
): Promise<void> {
  if (params.enabledPatch === false) {
    await tx
      .update(agentSchedules)
      .set({ enabled: false })
      .where(
        and(
          eq(agentSchedules.agentId, params.agentId),
          eq(agentSchedules.projectId, params.projectId),
        ),
      );
  } else if (params.enabledPatch === true && !params.hasScheduleReplacement) {
    await tx
      .update(agentSchedules)
      .set({ enabled: true })
      .where(
        and(
          eq(agentSchedules.agentId, params.agentId),
          eq(agentSchedules.projectId, params.projectId),
        ),
      );
  }
}
