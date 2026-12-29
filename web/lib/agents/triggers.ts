import "server-only";

import type {
  AgentTriggerClaim,
  ClaimEventAgentAttemptOptions,
  ProjectAgentTriggerClaim,
} from "@/lib/agents/trigger-attempts";
import type { DomainEventConsumer } from "@/lib/domain-events/consumers";
import type { DomainEventRow, ProjectDomainEventRow } from "@/lib/db/schema";
import { reconcileAnswerContinuation } from "@/lib/services/hitl-continuation";
import type { ProjectSourceReview } from "@/lib/agents/project-source-review-types";

import { and, eq, gt, inArray, lte, sql } from "drizzle-orm";
import pino from "pino";

import { resumeQualifiedProjectAssignments } from "@/lib/specialist-assignments/project-source-resume";
import { dispatchTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { isProjectDomainEvent } from "@/lib/domain-events/scope";
import {
  claimCronAgentAttempt,
  assertProjectAgentTriggerClaim,
  claimEventAgentAttempt,
  settleAgentTriggerAttempt,
} from "@/lib/agents/trigger-attempts";
import {
  resolveAgentChainDepth,
  resolveProjectEventChainDepth,
} from "@/lib/agents/chain-depth";
import { dispatchCompanyAgentEvents } from "@/lib/agents/company-event-dispatch";
import { launchAgentRun, type LaunchAgentRunResult } from "@/lib/agents/launch";
import { extractSanitizedAgentTriggerReason } from "@/lib/agents/operational-remote-launch";
import {
  agentEventMatchFiltersSchema,
  evaluateAgentEventFilter,
  extractEventCauseTokens,
  type AgentEventFilterContext,
  type AgentEventMatchFilters,
} from "@/lib/agents/event-match";
import { MENTION_SUPPRESSION_STATUSES } from "@/lib/agents/summonability";
import { getDb } from "@/lib/db/client";
import { pgErrorOf } from "@/lib/db/pg-error";
import { isAgentTriggerEventKind } from "@/lib/domain-events/taxonomy";
import { isGraphOnlyCutoverFailure } from "@/lib/domain-events/cutover";
import { projectAutomationEventIsAvailable } from "@/lib/domain-events/project-automation";
import * as schemaModule from "@/lib/db/schema";
import { flowEventRefs } from "@/lib/flows/package-flow-ref";
import { readProjectFlowReferences } from "@/lib/flows/resolve-flow-ref";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { nextFireAt } from "@/lib/run-schedules/cron";
import { promoteNextPending } from "@/lib/scheduler";
import { recordTaskActivityOnce } from "@/lib/social/activity";
import {
  PROJECT_COMMENT_REASON_CODES,
  PROJECT_CRON_REASON_CODES,
  PROJECT_EVENT_REASON_CODES,
} from "@/lib/specialist-assignments/project-source-types";
import { isNativeProjectSpecialist } from "@/lib/specialist-assignments/project-specialist";
import { submitProjectEventAssignment } from "@/lib/specialist-assignments/project-event-intake";
import { projectEventSourceReviewSchema } from "@/lib/agents/project-source-review-types";
import { projectTriggerBindingSnapshotSchema } from "@/lib/agents/trigger-attempt-types";
import { submitProjectCronAssignment } from "@/lib/specialist-assignments/project-cron-intake";
import { submitProjectCommentAssignment } from "@/lib/specialist-assignments/project-comment-intake";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { agents, agentProjectLinks, agentSchedules, runs, tasks } =
  schemaModule as unknown as Record<string, any>;

type Db = any;

const log = pino({
  name: "agent-triggers",
  level: process.env.LOG_LEVEL ?? "info",
});

const PER_TICK_LIMIT = 25;
const SOURCE_RETRY_DELAY_MS = 300000;

export type AgentTickSummary = {
  due: number;
  claimed: number;
  launched: number;
  queued: number;
  refused: number;
  promotedPending: string | null;
};

type LaunchFn = (
  input: Parameters<typeof launchAgentRun>[0],
) => Promise<LaunchAgentRunResult>;

type AgentScheduleOutcome =
  "launched" | "queued" | "refused" | "deduplicated" | "suppressed" | "failed";

async function claimAgentScheduleTelemetry(input: {
  db: Db;
  scheduleId: string;
  now: Date;
  eventId: number;
  verifyLockedBinding?: ClaimEventAgentAttemptOptions["verifyLockedBinding"];
}): Promise<ProjectAgentTriggerClaim | null> {
  const claim = await claimEventAgentAttempt(
    input.db,
    input.scheduleId,
    input.now,
    input.eventId,
    input.verifyLockedBinding
      ? { verifyLockedBinding: input.verifyLockedBinding }
      : undefined,
  );

  if (claim) assertProjectAgentTriggerClaim(claim);

  return claim;
}

async function recordAgentScheduleOutcome(input: {
  db: Db;
  scheduleId: string;
  fence: AgentTriggerClaim | null;
  outcome: AgentScheduleOutcome;
  runId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  now: Date;
}): Promise<void> {
  if (input.fence === null) return;
  await settleAgentTriggerAttempt(input.db, input.fence, {
    outcome: input.outcome,
    runId: input.runId ?? null,
    reasonCode: input.errorCode ?? null,
    now: input.now,
  });
}

function outcomeForLaunch(result: LaunchAgentRunResult): {
  outcome: AgentScheduleOutcome;
  runId: string | null;
} {
  if ("deduped" in result) {
    return { outcome: "deduplicated", runId: null };
  }
  if ("queued" in result)
    return { outcome: "queued", runId: result.receipt.runId };

  return {
    outcome: result.status === "Running" ? "launched" : "queued",
    runId: result.runId,
  };
}

// The agent_tick.dispatcher handler (ADR-089): claim due cron rows with the
// M28-proven atomic UPDATE (one winner per row, one catch-up fire — the
// claim advances next_fire_at from NOW, so missed windows never backfill),
// then launch. The tick doubles as the sanctioned recovery sweep for agent
// runs stranded in Pending by a crash between claim and spawn.
// ADR-156 D7: the second enforcement point. The depth is EVENT-derived, so this
// asks one question per candidate launch — would this hop exceed the budget?
// It SKIPS rather than throwing: the domain-event consumer is idempotent, and a
// throw redelivers the whole window forever.
async function chainDepthExhausted(
  _db: Db,
  eventId: number | string,
  agentId: string,
): Promise<boolean> {
  const chain = await resolveAgentChainDepth({
    trigger: { source: "domain_event", eventId: Number(eventId) },
    db: _db,
  });

  if (chain.atCap) {
    log.warn(
      { eventId, agentId, depth: chain.depth, reason: "chain_depth_exhausted" },
      "agent launch skipped: agent chain depth exhausted",
    );
  }

  return chain.atCap;
}

export async function dispatchDueAgentSchedules(
  opts: { db?: Db; now?: Date; launch?: LaunchFn } = {},
): Promise<AgentTickSummary> {
  const _db = opts.db ?? getDb();
  const now = opts.now ?? new Date();
  const launch = opts.launch ?? launchAgentRun;

  const due: Array<{
    id: string;
    agentId: string;
    projectId: string;
    cronExpr: string;
    timezone: string;
    requestAtLaunch: string | null;
    projectSourceReview: ProjectSourceReview | null;
    bindingRevision: number | null;
  }> = await _db
    .select({
      id: agentSchedules.id,
      agentId: agentSchedules.agentId,
      projectId: agentSchedules.projectId,
      cronExpr: agentSchedules.cronExpr,
      timezone: agentSchedules.timezone,
      requestAtLaunch: agentSchedules.requestAtLaunch,
      projectSourceReview: agentSchedules.projectSourceReview,
      bindingRevision: agentProjectLinks.schedulesRevision,
    })
    .from(agentSchedules)
    .leftJoin(
      agentProjectLinks,
      and(
        eq(agentProjectLinks.projectId, agentSchedules.projectId),
        eq(agentProjectLinks.agentId, agentSchedules.agentId),
      ),
    )
    .where(
      and(
        sql`${agentSchedules.projectId} IS NOT NULL`,
        eq(agentSchedules.triggerType, "cron"),
        eq(agentSchedules.enabled, true),
        lte(agentSchedules.nextFireAt, now),
      ),
    )
    .orderBy(agentSchedules.nextFireAt, agentSchedules.id)
    .limit(PER_TICK_LIMIT);

  const summary: AgentTickSummary = {
    due: due.length,
    claimed: 0,
    launched: 0,
    queued: 0,
    refused: 0,
    promotedPending: null,
  };

  for (const row of due) {
    let fence: AgentTriggerClaim | null;

    try {
      const next = nextFireAt(row.cronExpr, row.timezone, now);

      fence = await claimCronAgentAttempt(_db, row.id, now, next);
    } catch (err) {
      if (
        !isMaisterError(err) ||
        !["CONFIG", "PRECONDITION", "CONFLICT"].includes(err.code)
      )
        throw err;
      // Refuse a bounded source capture without inventing a fire; a concurrent settings save wins the configuration witness.
      await _db
        .update(agentSchedules)
        .set({
          nextFireAt: new Date(now.getTime() + SOURCE_RETRY_DELAY_MS),
          lastOutcome: "refused",
          lastErrorCode: err.code,
          lastErrorMessage: "Project source capture requires attention",
          updatedAt: now,
        })
        .where(
          and(
            eq(agentSchedules.id, row.id),
            eq(agentSchedules.enabled, true),
            lte(agentSchedules.nextFireAt, now),
            eq(agentSchedules.cronExpr, row.cronExpr),
            eq(agentSchedules.timezone, row.timezone),
            sql`${agentSchedules.requestAtLaunch} IS NOT DISTINCT FROM ${row.requestAtLaunch}`,
            sql`${agentSchedules.projectSourceReview} IS NOT DISTINCT FROM ${row.projectSourceReview === null ? null : JSON.stringify(row.projectSourceReview)}::jsonb`,
            row.bindingRevision === null
              ? sql`NOT EXISTS(SELECT 1 FROM agent_project_links WHERE project_id=${row.projectId} AND agent_id=${row.agentId})`
              : sql`EXISTS(SELECT 1 FROM agent_project_links WHERE project_id=${row.projectId} AND agent_id=${row.agentId} AND schedules_revision=${row.bindingRevision})`,
          ),
        );
      summary.refused++;
      log.warn(
        {
          scheduleId: row.id,
          agentId: row.agentId,
          code: err.code,
        },
        "project source capture refused; bounded retry retained",
      );
      continue;
    }

    if (!fence) continue;
    assertProjectAgentTriggerClaim(fence);
    summary.claimed += 1;

    await executeCronClaim(_db, fence, now, launch, summary);
  }

  const promoted = await promoteNextPending({ db: _db, pool: "agent" });

  summary.promotedPending = promoted.promotedRunId;
  if (promoted.promotedRunId || promoted.taskLaunchProgress) {
    runEventWakeBus.wakeProjection();
  }

  log.info(summary, "[agent_tick.dispatcher] summary");

  return summary;
}

export async function dispatchManualCronClaim(
  db: import("@/lib/execution-host/db").Db,
  claim: AgentTriggerClaim,
) {
  assertProjectAgentTriggerClaim(claim);
  await executeCronClaim(db, claim, claim.claimedAt, launchAgentRun, {
    due: 1,
    claimed: 1,
    queued: 0,
    launched: 0,
    refused: 0,
    promotedPending: null,
  });
}

async function executeCronClaim(
  _db: Db,
  fence: ProjectAgentTriggerClaim,
  now: Date,
  launch: LaunchFn,
  summary: AgentTickSummary,
) {
  try {
    if (
      fence.bindingSnapshot.version === 3 ||
      (await isNativeProjectSpecialist(_db, fence))
    ) {
      const native = await submitProjectCronAssignment(_db, fence);

      if (native.projectAdmission) {
        if (native.projectAdmission.kind === "accepted")
          await dispatchTaskLaunchIntent(
            _db,
            native.projectAdmission.receipt.intentId,
          );
        summary.queued++;

        return;
      }
      if (!native.assignment.runIds.includes(fence.reservedRunId))
        throw new MaisterError(
          "CONFLICT",
          "Native cron intake did not retain its exact reserved Run",
        );
      const [execution] = await _db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, fence.reservedRunId));

      if (!execution)
        throw new MaisterError(
          "PRECONDITION",
          "Native cron execution is unavailable",
          { details: { reason: "project_cron_appointment_unavailable" } },
        );
      const outcome = native.duplicate
        ? "deduplicated"
        : execution.status === "Pending"
          ? "queued"
          : "launched";

      await recordAgentScheduleOutcome({
        db: _db,
        scheduleId: fence.scheduleId,
        fence,
        outcome,
        runId: fence.reservedRunId,
        now,
      });
      if (execution.status === "Pending") summary.queued++;
      else summary.launched++;

      return;
    }
    const result = await launch({
      agentId: fence.sourceAgentId,
      projectId: fence.projectId,
      trigger: { source: "cron" },
      agentScheduleId: fence.scheduleId,
      runId: fence.reservedRunId,
      agentTriggerReservation: {
        attemptId: fence.id,
        runId: fence.reservedRunId,
      },
      db: _db,
    });

    const outcome = outcomeForLaunch(result);

    await recordAgentScheduleOutcome({
      db: _db,
      scheduleId: fence.scheduleId,
      fence,
      outcome: outcome.outcome,
      runId: outcome.runId,
      now,
    });

    if ("deduped" in result) {
      summary.refused += 1;
    } else if (!("queued" in result) && result.status === "Running") {
      summary.launched += 1;
    } else {
      summary.queued += 1;
    }
  } catch (err) {
    // A refusal (quarantined/disabled/runner unavailable) must not fail
    // the tick — the fire is recorded by the claim; the reason is logged.
    summary.refused += 1;
    const sanitizedReason = extractSanitizedAgentTriggerReason(
      err,
      PROJECT_CRON_REASON_CODES,
    );

    await recordAgentScheduleOutcome({
      db: _db,
      scheduleId: fence.scheduleId,
      fence,
      outcome: isMaisterError(err) ? "refused" : "failed",
      errorCode: isMaisterError(err) ? (sanitizedReason ?? err.code) : "CRASH",
      errorMessage: "Agent schedule launch was refused",
      now,
    });
    log.warn(
      {
        scheduleId: fence.scheduleId,
        agentId: fence.sourceAgentId,
        code: isMaisterError(err) ? err.code : "UNKNOWN",
        ...(sanitizedReason ? { reason: sanitizedReason } : {}),
        errorType: err instanceof Error ? err.name : typeof err,
        sqlState: pgErrorOf(err)?.code,
        constraint: pgErrorOf(err)?.constraint,
      },
      "agent cron fire refused",
    );
  }
}

type EventMatchRow = {
  scheduleId: string;
  agentId: string;
  projectId: string;
  eventMatch: { kinds?: string[]; filters?: AgentEventMatchFilters } | null;
  projectSourceReview: ProjectSourceReview | null;
  bindingRevision: number;
};

type ClarificationAnswerTarget = {
  clarificationId: string;
  hitlRequestId: string;
  requestingAgentId: string;
};

type EligibleTargetAgentRow = {
  agentId: string;
  projectId: string;
};

type MentionBindingRow = {
  scheduleId: string;
  agentId: string;
  projectId: string;
};

// ADR-151: deduped resolved agent ids the comment write recorded. All of them,
// including ones that were not summonable at write time — eligibility is
// re-checked here, so enabling a binding during the dispatch window still
// summons and revoking one still refuses.
function mentionedAgentIds(event: DomainEventRow): string[] {
  if (event.kind !== "task.comment_added") return [];

  const raw = (event.payload as Record<string, unknown>).mentionedAgentIds;

  if (!Array.isArray(raw)) return [];

  return [
    ...new Set(
      raw.filter((id): id is string => typeof id === "string" && id.length > 0),
    ),
  ];
}

function clarificationAnswerTarget(
  event: DomainEventRow,
): ClarificationAnswerTarget | null {
  if (event.kind !== "task.clarification_answered") return null;
  if (typeof event.taskId !== "string" || event.taskId.length === 0)
    return null;

  const payload = event.payload as Record<string, unknown>;

  if (
    payload.originKind === "user" ||
    payload.reTriggerMode === "triage" ||
    payload.assignedPrimaryQuestion === true ||
    typeof payload.chosenDisposition === "string"
  )
    return null;

  const clarificationId = payload.clarificationId;
  const hitlRequestId = payload.hitlRequestId;
  const requestingAgentId = payload.requestingAgentId;

  if (
    typeof clarificationId !== "string" ||
    clarificationId.length === 0 ||
    typeof hitlRequestId !== "string" ||
    hitlRequestId.length === 0 ||
    typeof requestingAgentId !== "string" ||
    requestingAgentId.length === 0
  ) {
    return null;
  }

  return { clarificationId, hitlRequestId, requestingAgentId };
}

/**
 * The ADR-151 summon fan-out. Orchestration only — eligibility comes from the
 * binding query, the busy predicate from `MENTION_SUPPRESSION_STATUSES`, and
 * the claim from `launchAgentRun`'s existing partial unique. Never throws:
 * every per-agent decision lands as a binding outcome or a log line, and one
 * agent's failure never blocks the others named in the same comment.
 */
async function summonMentionedAgents(input: {
  db: Db;
  launch: LaunchFn;
  event: ProjectDomainEventRow;
  agentIds: string[];
}): Promise<void> {
  const { db: _db, launch, event } = input;

  if (typeof event.taskId !== "string" || event.taskId.length === 0) {
    log.warn(
      { eventId: event.id, reason: "no-task-id" },
      "agent mention summon skipped",
    );

    return;
  }

  const taskId = event.taskId;
  const bindings: MentionBindingRow[] = await _db
    .select({
      scheduleId: agentSchedules.id,
      agentId: agentSchedules.agentId,
      projectId: agentSchedules.projectId,
    })
    .from(agentSchedules)
    .innerJoin(agents, eq(agents.id, agentSchedules.agentId))
    .innerJoin(
      agentProjectLinks,
      and(
        eq(agentProjectLinks.agentId, agentSchedules.agentId),
        eq(agentProjectLinks.projectId, agentSchedules.projectId),
      ),
    )
    .where(
      and(
        eq(agentSchedules.triggerType, "mention"),
        eq(agentSchedules.enabled, true),
        eq(agentSchedules.projectId, event.projectId),
        inArray(agentSchedules.agentId, input.agentIds),
        eq(agents.enabled, true),
        sql`${agents.quarantinedAt} IS NULL`,
        eq(agentProjectLinks.enabled, true),
      ),
    );
  const bindingByAgent = new Map(bindings.map((row) => [row.agentId, row]));

  for (const agentId of input.agentIds) {
    const binding = bindingByAgent.get(agentId);

    // No operator grant → nothing happened, and the comment's write-time
    // footnote already explains why. Deliberately no record.
    if (!binding) continue;

    // Self-exclusion (ADR-089 rule, ADR-151 row 3): checked BEFORE the
    // telemetry claim so a self-mention leaves no misleading attempt marker.
    if (event.actorType === "agent" && event.actorId === agentId) {
      log.debug(
        { eventId: event.id, agentId, reason: "self-mention" },
        "agent mention summon skipped",
      );
      continue;
    }

    const fence = await claimAgentScheduleTelemetry({
      db: _db,
      scheduleId: binding.scheduleId,
      now: new Date(),
      eventId: Number(event.id),
      verifyLockedBinding: (locked) => locked.triggerType === "mention",
    });

    if (!fence) continue;

    try {
      if (await isNativeProjectSpecialist(_db, fence)) {
        if (await chainDepthExhausted(_db, event.id, agentId)) {
          await recordAgentScheduleOutcome({
            db: _db,
            scheduleId: binding.scheduleId,
            fence,
            outcome: "refused",
            errorCode: "chain_depth_exhausted",
            now: new Date(),
          });
          continue;
        }
        const native = await submitProjectCommentAssignment(_db, fence);

        if (native.projectAdmission) {
          if (native.projectAdmission.kind === "accepted")
            await dispatchTaskLaunchIntent(
              _db,
              native.projectAdmission.receipt.intentId,
            );
          continue;
        }
        const runId = native.assignment.runIds[0];

        if (typeof runId !== "string")
          throw new MaisterError(
            "CRASH",
            "Native comment intake returned without its retained Run",
          );
        const [execution] = await _db
          .select({ status: runs.status })
          .from(runs)
          .where(eq(runs.id, runId));

        if (!execution)
          throw new MaisterError(
            "PRECONDITION",
            "The native comment's retained execution is unavailable",
            {
              details: { reason: "project_comment_appointment_unavailable" },
            },
          );
        await recordAgentScheduleOutcome({
          db: _db,
          scheduleId: binding.scheduleId,
          fence,
          outcome: native.duplicate
            ? "deduplicated"
            : execution?.status === "Pending"
              ? "queued"
              : "launched",
          runId: runId === fence.reservedRunId ? runId : null,
          now: new Date(),
        });
        log.info(
          {
            eventId: event.id,
            agentId,
            assignmentId: native.assignment.id,
            runId,
            duplicate: native.duplicate,
          },
          "native comment assignment retained",
        );
        continue;
      }
      // Read-then-launch, serialized ONLY by the singleton dispatcher
      // (`domainEventDispatch: 1` + the per-consumer CAS lease): it holds
      // summon-vs-summon, NOT summon-vs-manual/cron/flow. No launch path has
      // ever enforced one active run per (agent, task), so a DB claim here
      // would gate every other path and refuse legitimate manual relaunches.
      // Recorded as an accepted edge case in agent-mentions.md (ADR-151 D5).
      const busy = await _db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.agentId, agentId),
            eq(runs.taskId, taskId),
            inArray(runs.status, [...MENTION_SUPPRESSION_STATUSES]),
            // Only the original native event winner is invisible to itself.
            sql`${runs.agentEventClaimId} IS DISTINCT FROM ${fence.agentEventClaimId}`,
          ),
        )
        .limit(1);

      if (busy.length > 0) {
        // Idempotent by construction: task_activity_agent_summon_uq collapses
        // a redelivered event, so no read-then-write window exists.
        await recordTaskActivityOnce(_db, {
          taskId,
          projectId: event.projectId,
          actor: { type: "system", id: null },
          eventKind: "agent_summon_suppressed",
          payload: {
            agentId,
            triggerEventId: String(event.id),
            runId: busy[0].id,
            commentId:
              (event.payload as Record<string, unknown>).commentId ?? null,
          },
        });
        await recordAgentScheduleOutcome({
          db: _db,
          scheduleId: binding.scheduleId,
          fence,
          outcome: "suppressed",
          runId: busy[0].id,
          errorCode: "CONFLICT",
          errorMessage: "The agent already has an active run on this task",
          now: new Date(),
        });
        log.info(
          { eventId: event.id, agentId, decision: "suppressed" },
          "agent mention summon settled",
        );
        continue;
      }

      if (await chainDepthExhausted(_db, event.id, agentId)) {
        await recordAgentScheduleOutcome({
          db: _db,
          scheduleId: binding.scheduleId,
          fence,
          outcome: "refused",
          errorCode: "chain_depth_exhausted",
          now: new Date(),
        });
        continue;
      }

      const result = await launch({
        agentId,
        projectId: binding.projectId,
        taskId,
        trigger: {
          source: "domain_event",
          eventId: Number(event.id),
          payload: {
            kind: event.kind,
            payload: event.payload as Record<string, unknown>,
            mentionedBy: {
              actorType: event.actorType,
              actorId: event.actorId,
            },
          },
        },
        agentScheduleId: binding.scheduleId,
        runId: fence.reservedRunId,
        db: _db,
      });
      const outcome = outcomeForLaunch(result);

      await recordAgentScheduleOutcome({
        db: _db,
        scheduleId: binding.scheduleId,
        fence,
        outcome: outcome.outcome,
        runId: outcome.runId,
        now: new Date(),
      });
      log.info(
        {
          eventId: event.id,
          agentId,
          decision: outcome.outcome,
          runId: outcome.runId,
        },
        "agent mention summon settled",
      );
    } catch (err) {
      const sanitizedReason = extractSanitizedAgentTriggerReason(
        err,
        PROJECT_COMMENT_REASON_CODES,
      );

      await recordAgentScheduleOutcome({
        db: _db,
        scheduleId: binding.scheduleId,
        fence,
        outcome: isMaisterError(err) ? "refused" : "failed",
        errorCode: isMaisterError(err) ? (sanitizedReason ?? err.code) : "CRASH",
        errorMessage: "Agent mention summon was refused",
        now: new Date(),
      });
      log.warn(
        {
          eventId: event.id,
          agentId,
          code: isMaisterError(err) ? err.code : "CRASH",
          ...(sanitizedReason ? { reason: sanitizedReason } : {}),
          err: err instanceof Error ? err.message : String(err),
        },
        "agent mention summon refused",
      );
    }
  }
}

// The agent_triggers outbox consumer (ADR-086/087): at-least-once delivery;
// one scoped native claim survives reconfiguration and binding enrichment.
// The self-exclusion guard keeps the triage Q&A loop from feeding itself.
export function buildAgentTriggersConsumer(
  opts: { db?: Db; launch?: LaunchFn } = {},
): DomainEventConsumer {
  return {
    id: "agent_triggers",
    startFrom: "now",
    async handle(receivedEvents: DomainEventRow[]): Promise<void> {
      const events = receivedEvents.filter(isProjectDomainEvent);

      if (events.length === 0) return;
      const _db = opts.db ?? getDb();
      const launch = opts.launch ?? launchAgentRun;

      for (const event of events) {
        if (event.kind === "task.qualification_changed" && event.taskId) {
          await resumeQualifiedProjectAssignments(
            _db,
            event.projectId,
            event.taskId,
          );
          continue;
        }
        if (!isAgentTriggerEventKind(event.kind)) continue;
        if (isGraphOnlyCutoverFailure(event)) {
          log.debug(
            { eventId: event.id, runId: event.runId, reason: "graph-cutover" },
            "agent trigger skipped terminal upgrade cut-over",
          );
          continue;
        }
        const settled = await reconcileAnswerContinuation(_db, event);
        if (settled && event.kind === "task.clarification_answered") continue;
        if (!(await projectAutomationEventIsAvailable(_db, event))) {
          await reconcileAnswerContinuation(_db, event, { outcome: "skipped", reason: "source_unavailable" });
          log.debug(
            { eventId: event.id },
            "project automation source unavailable",
          );
          continue;
        }

        // A Human-ask answer is a directed handoff, not a public event
        // subscription. It bypasses schedules and checks only the original
        // requester is still attached, enabled, and not quarantined. `continue`
        // deliberately prevents any other event subscriber from observing the
        // answer payload.
        if (event.kind === "task.clarification_answered") {
          if (
            event.payload &&
            typeof event.payload === "object" &&
            (("continuesSourceRun" in event.payload &&
              event.payload.continuesSourceRun === true) ||
              ("assignedPrimaryQuestion" in event.payload &&
                event.payload.assignedPrimaryQuestion === true) ||
              ("chosenDisposition" in event.payload &&
                typeof event.payload.chosenDisposition === "string"))
          )
            continue;
          const target = clarificationAnswerTarget(event);

          if (!target) {
            await reconcileAnswerContinuation(_db, event, { outcome: "refused", reason: "invalid_target" });
            log.warn(
              { eventId: event.id, reason: "invalid-clarification-target" },
              "clarification answer trigger refused",
            );
            continue;
          }

          const targetRows: EligibleTargetAgentRow[] = await _db
            .select({
              agentId: agents.id,
              projectId: agentProjectLinks.projectId,
            })
            .from(agents)
            .innerJoin(
              agentProjectLinks,
              and(
                eq(agentProjectLinks.agentId, agents.id),
                eq(agentProjectLinks.projectId, event.projectId),
              ),
            )
            .where(
              and(
                eq(agents.id, target.requestingAgentId),
                eq(agents.enabled, true),
                sql`${agents.quarantinedAt} IS NULL`,
                eq(agentProjectLinks.enabled, true),
              ),
            );
          const targetAgent = targetRows[0];

          if (!targetAgent) {
            await reconcileAnswerContinuation(_db, event, { outcome: "refused", reason: "requester_not_eligible" });
            log.warn(
              {
                eventId: event.id,
                agentId: target.requestingAgentId,
                reason: "requester-not-eligible",
              },
              "clarification answer trigger refused",
            );
            continue;
          }

          if (await chainDepthExhausted(_db, event.id, targetAgent.agentId)) {
            await reconcileAnswerContinuation(_db, event, { outcome: "skipped", reason: "chain_depth" });
            continue;
          }

          let result: LaunchAgentRunResult;
          try {
            result = await launch({
              agentId: targetAgent.agentId,
              projectId: targetAgent.projectId,
              taskId: event.taskId,
              trigger: {
                source: "domain_event",
                eventId: Number(event.id),
                payload: {
                  kind: event.kind,
                  payload: event.payload as Record<string, unknown>,
                },
              },
              db: _db,
            });

            if ("deduped" in result) {
              log.debug(
                { eventId: event.id, agentId: targetAgent.agentId },
                "clarification answer trigger already claimed — dedup",
              );
            } else {
              log.info(
                {
                  eventId: event.id,
                  agentId: targetAgent.agentId,
                  ...("queued" in result
                    ? {
                        intentId: result.receipt.intentId,
                        state: result.receipt.state,
                        runId: result.receipt.runId,
                      }
                    : { runId: result.runId, status: result.status }),
                },
                "clarification-answer agent run",
              );
            }
          } catch (err) {
            await reconcileAnswerContinuation(_db, event, { outcome: "refused", reason: "launch_refused" });
            log.warn(
              {
                eventId: event.id,
                agentId: targetAgent.agentId,
                code: isMaisterError(err) ? err.code : "UNKNOWN",
                err: err instanceof Error ? err.message : String(err),
              },
              "clarification-answer agent launch refused",
            );
            continue;
          }
          await reconcileAnswerContinuation(_db, event,
            "queued" in result ? { outcome: "queued" } : { outcome: "pending" });
          continue;
        }

        // ADR-151 — directed summons. This branch is ADDITIVE: it never
        // `continue`s, so generic `eventMatch.kinds` subscribers to the same
        // comment keep firing exactly as before (the (agent, event) partial
        // unique makes an agent holding BOTH bindings converge on one run).
        const mentioned = mentionedAgentIds(event);

        if (mentioned.length > 0) {
          await summonMentionedAgents({
            db: _db,
            launch,
            event,
            agentIds: mentioned,
          });
        }

        let ownerRunId: string | null = null;
        let ownerSelected = false;
        let sourceCursor: string | null = null;
        const [producing] =
          event.runId === null
            ? []
            : await _db
                .select({
                  sourceAgentId: runs.sourceAgentId,
                  agentId: runs.agentId,
                  taskId: runs.taskId,
                  runKind: runs.runKind,
                  flowId: runs.flowId,
                })
                .from(runs)
                .where(
                  and(
                    eq(runs.id, event.runId),
                    eq(runs.projectId, event.projectId),
                    sql`${runs.companyId} IS NULL`,
                  ),
                );
        const effectiveTaskId = event.taskId ?? producing?.taskId ?? null;
        let cachedEventFilterContext: AgentEventFilterContext | null = null;
        const resolveEventFilterContext = async (
          queryDb: Db,
        ): Promise<AgentEventFilterContext> => {
          if (cachedEventFilterContext !== null) {
            return cachedEventFilterContext;
          }
          const [eventTask] =
            effectiveTaskId === null
              ? []
              : await queryDb
                  .select({
                    status: tasks.status,
                    flowId: tasks.flowId,
                  })
                  .from(tasks)
                  .where(
                    and(
                      eq(tasks.id, effectiveTaskId),
                      eq(tasks.projectId, event.projectId),
                    ),
                  );
          const ids = [producing?.flowId, eventTask?.flowId].filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          );
          const refs = ids.length && event.projectId
            ? await readProjectFlowReferences(queryDb, event.projectId)
            : [];
          const flowCandidates = [
            ...new Set(ids.flatMap((id) => flowEventRefs(refs, id))),
          ];
          const causeTokens = extractEventCauseTokens(
            event.payload as Record<string, unknown> | null | undefined,
          );

          cachedEventFilterContext = {
            kind: event.kind,
            actorType: event.actorType,
            flowId: flowCandidates[0] ?? null,
            flowAliases: flowCandidates.slice(1),
            cause: causeTokens[0] ?? null,
            causeAliases: causeTokens.slice(1),
            taskStatus: eventTask?.status ?? null,
            runKind: producing?.runKind ?? null,
          };

          return cachedEventFilterContext;
        };

        while (true) {
          const rows: EventMatchRow[] = await _db
            .select({
              scheduleId: agentSchedules.id,
              agentId: agentSchedules.agentId,
              projectId: agentSchedules.projectId,
              eventMatch: agentSchedules.eventMatch,
              projectSourceReview: agentSchedules.projectSourceReview,
              bindingRevision: agentProjectLinks.schedulesRevision,
            })
            .from(agentSchedules)
            .innerJoin(agents, eq(agents.id, agentSchedules.agentId))
            .innerJoin(
              agentProjectLinks,
              and(
                eq(agentProjectLinks.agentId, agentSchedules.agentId),
                eq(agentProjectLinks.projectId, agentSchedules.projectId),
              ),
            )
            .where(
              and(
                sourceCursor === null
                  ? undefined
                  : gt(agentSchedules.id, sourceCursor),
                eq(agentSchedules.triggerType, "event"),
                eq(agentSchedules.enabled, true),
                eq(agentSchedules.projectId, event.projectId),
                eq(agents.enabled, true),
                sql`${agents.quarantinedAt} IS NULL`,
                eq(agentProjectLinks.enabled, true),
              ),
            )
            .orderBy(agentSchedules.id)
            .limit(PER_TICK_LIMIT);

          if (rows.length === 0) break;
          sourceCursor = rows[rows.length - 1]!.scheduleId;
          for (const row of rows) {
            let fence: ProjectAgentTriggerClaim | null;
            let native = false;

            try {
              const evaluateRowEventMatch = async (
                eventMatch: EventMatchRow["eventMatch"],
                sourceReview: EventMatchRow["projectSourceReview"],
                checkNativeReview: boolean,
                queryDb: Db,
              ): Promise<boolean> => {
                const kinds =
                  projectTriggerBindingSnapshotSchema.shape.eventKinds.safeParse(
                    eventMatch?.kinds,
                  );

                if (!kinds.success || kinds.data.length === 0)
                  throw new MaisterError(
                    "CONFIG",
                    "Project event source requires validated event kinds",
                    {
                      details: { reason: "project_event_source_kinds_invalid" },
                    },
                  );
                if (!kinds.data.includes(event.kind)) return false;
                if (eventMatch?.filters !== undefined) {
                  const parsedFilters = agentEventMatchFiltersSchema.safeParse(
                    eventMatch.filters,
                  );

                  if (!parsedFilters.success)
                    throw new MaisterError(
                      "CONFIG",
                      "Project event source filters are invalid",
                      {
                        details: {
                          reason: "project_event_source_kinds_invalid",
                        },
                      },
                    );
                  const filterEval = evaluateAgentEventFilter(
                    parsedFilters.data,
                    await resolveEventFilterContext(queryDb),
                  );

                  log.debug(
                    {
                      scheduleId: row.scheduleId,
                      eventId: event.id,
                      kind: event.kind,
                      matched: filterEval.matched,
                      ...(filterEval.matched
                        ? {}
                        : { failedAxis: filterEval.failedAxis }),
                    },
                    "project event filter evaluated",
                  );
                  if (!filterEval.matched) return false;
                }
                if (checkNativeReview) {
                  const review =
                    projectEventSourceReviewSchema.safeParse(sourceReview);

                  if (!review.success)
                    throw new MaisterError(
                      "NEEDS_INPUT",
                      "Native project events require a current explicit event review",
                      { details: { reason: "project_event_review_required" } },
                    );
                  if (BigInt(event.id) <= BigInt(review.data.eventCursor))
                    return false;
                }

                return true;
              };

              if (
                !(await evaluateRowEventMatch(
                  row.eventMatch,
                  row.projectSourceReview,
                  false,
                  _db,
                ))
              )
                continue;
              native =
                row.projectSourceReview !== null ||
                (await isNativeProjectSpecialist(_db, {
                  projectId: row.projectId,
                  sourceAgentId: row.agentId,
                }));
              if (native) {
                const review = projectEventSourceReviewSchema.safeParse(
                  row.projectSourceReview,
                );

                if (!review.success)
                  throw new MaisterError(
                    "NEEDS_INPUT",
                    "Native project events require a current explicit event review",
                    { details: { reason: "project_event_review_required" } },
                  );
                if (BigInt(event.id) <= BigInt(review.data.eventCursor))
                  continue;
              }
              fence = await claimAgentScheduleTelemetry({
                db: _db,
                scheduleId: row.scheduleId,
                now: new Date(),
                eventId: Number(event.id),
                verifyLockedBinding: (locked, tx) => {
                  if (locked.triggerType !== "event") return false;

                  return evaluateRowEventMatch(
                    locked.eventMatch,
                    locked.projectSourceReview,
                    native || locked.projectSourceReview !== null,
                    tx,
                  );
                },
              });
            } catch (error) {
              if (
                !isMaisterError(error) ||
                !["CONFIG", "PRECONDITION", "CONFLICT", "NEEDS_INPUT"].includes(
                  error.code,
                )
              )
                throw error;
              if (
                error.details?.reason ===
                "project_automation_source_unavailable"
              ) {
                log.debug(
                  { eventId: event.id },
                  "project automation source no longer available",
                );
                continue;
              }
              const reason =
                typeof error.details?.reason === "string" &&
                (PROJECT_EVENT_REASON_CODES as readonly string[]).includes(
                  error.details.reason,
                )
                  ? error.details.reason
                  : error.code;

              await _db
                .update(agentSchedules)
                .set({
                  lastOutcome: "refused",
                  lastErrorCode: reason,
                  lastErrorMessage:
                    "Project event source capture requires attention",
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(agentSchedules.id, row.scheduleId),
                    eq(agentSchedules.enabled, true),
                    sql`${agentSchedules.projectSourceReview} IS NOT DISTINCT FROM ${row.projectSourceReview === null ? null : JSON.stringify(row.projectSourceReview)}::jsonb`,
                    sql`${agentSchedules.eventMatch} IS NOT DISTINCT FROM ${row.eventMatch === null ? null : JSON.stringify(row.eventMatch)}::jsonb`,
                    sql`EXISTS(SELECT 1 FROM agent_project_links WHERE project_id=${row.projectId} AND agent_id=${row.agentId} AND schedules_revision=${row.bindingRevision})`,
                  ),
                );
              log.warn(
                {
                  sourceId: row.scheduleId,
                  eventId: event.id,
                  code: error.code,
                  reason: error.details?.reason,
                },
                "project event source capture refused",
              );
              continue;
            }

            if (!fence) continue;
            if (native || fence.bindingSnapshot.version === 3) {
              try {
                const selfAuthored =
                  (event.actorType === "agent" &&
                    event.actorId === row.agentId) ||
                  producing?.sourceAgentId === row.agentId ||
                  producing?.agentId === row.agentId;
                const chain = selfAuthored
                  ? null
                  : await resolveProjectEventChainDepth(
                      _db,
                      row.projectId,
                      Number(event.id),
                    );

                if (selfAuthored || chain?.atCap) {
                  await recordAgentScheduleOutcome({
                    db: _db,
                    scheduleId: row.scheduleId,
                    fence,
                    outcome: "suppressed",
                    errorCode: selfAuthored
                      ? "self_authored_event"
                      : (chain?.reason ?? "chain_depth_exhausted"),
                    now: new Date(),
                  });
                  continue;
                }
                const receipt = await submitProjectEventAssignment(_db, fence);

                if (receipt.projectAdmission) {
                  if (receipt.projectAdmission.kind === "accepted")
                    await dispatchTaskLaunchIntent(
                      _db,
                      receipt.projectAdmission.receipt.intentId,
                    );
                  continue;
                }
                const [execution] = await _db
                  .select({ status: runs.status })
                  .from(runs)
                  .where(eq(runs.id, fence.reservedRunId));

                if (
                  !receipt.assignment.runIds.includes(fence.reservedRunId) ||
                  !execution
                )
                  throw new MaisterError(
                    "CRASH",
                    "Native event intake did not retain its exact reserved Run",
                  );
                await recordAgentScheduleOutcome({
                  db: _db,
                  scheduleId: row.scheduleId,
                  fence,
                  outcome: receipt.duplicate
                    ? "deduplicated"
                    : execution.status === "Pending"
                      ? "queued"
                      : "launched",
                  runId: fence.reservedRunId,
                  now: new Date(),
                });
              } catch (error) {
                if (!isMaisterError(error) || error.code === "CRASH")
                  throw error;
                const reason =
                  extractSanitizedAgentTriggerReason(
                    error,
                    PROJECT_EVENT_REASON_CODES,
                  ) ?? error.code;

                await recordAgentScheduleOutcome({
                  db: _db,
                  scheduleId: row.scheduleId,
                  fence,
                  outcome: "refused",
                  errorCode: reason,
                  now: new Date(),
                });
                log.warn(
                  {
                    sourceId: row.scheduleId,
                    eventId: event.id,
                    attemptId: fence.id,
                    code: error.code,
                    reason,
                  },
                  "native project event admission refused",
                );
              }
              continue;
            }

            // Self-exclusion (ADR-089): an event actored by the matched agent
            // never re-triggers it — structural loop termination for the
            // triage Q&A loop. Its telemetry still explains why no launch occurred.
            if (event.actorType === "agent" && event.actorId === row.agentId) {
              await recordAgentScheduleOutcome({
                db: _db,
                scheduleId: row.scheduleId,
                fence,
                outcome: "suppressed",
                errorCode: "PRECONDITION",
                errorMessage:
                  "Self-actored event is not eligible for this binding",
                now: new Date(),
              });
              continue;
            }

            if (ownerSelected) {
              await recordAgentScheduleOutcome({
                db: _db,
                scheduleId: row.scheduleId,
                fence,
                outcome: "suppressed",
                runId: ownerRunId,
                errorCode: "CONFLICT",
                errorMessage: "A lower-id matching binding owns this event",
                now: new Date(),
              });
              continue;
            }

            if (await chainDepthExhausted(_db, event.id, row.agentId)) {
              await recordAgentScheduleOutcome({
                db: _db,
                scheduleId: row.scheduleId,
                fence,
                outcome: "refused",
                errorCode: "chain_depth_exhausted",
                now: new Date(),
              });
              continue;
            }

            ownerSelected = true;
            try {
              const {
                _maisterProjectAutomationRestricted: scratchEligibility,
                ...payload
              } = event.payload;
              const scratchSource =
                typeof scratchEligibility === "boolean" ||
                producing?.runKind === "scratch";
              const result = await launch({
                agentId: row.agentId,
                projectId: row.projectId,
                taskId: event.taskId ?? null,
                trigger: {
                  source: "domain_event",
                  eventId: Number(event.id),
                  payload: {
                    kind: event.kind,
                    payload,
                    ...(scratchSource && event.runId !== null
                      ? { scratchSourceRunId: event.runId }
                      : {}),
                  },
                },
                agentScheduleId: row.scheduleId,
                runId: fence.reservedRunId,
                db: _db,
              });
              const outcome = outcomeForLaunch(result);

              ownerRunId = outcome.runId;
              await recordAgentScheduleOutcome({
                db: _db,
                scheduleId: row.scheduleId,
                fence,
                outcome: outcome.outcome,
                runId: outcome.runId,
                now: new Date(),
              });
              log.info(
                {
                  eventId: event.id,
                  agentId: row.agentId,
                  scheduleId: row.scheduleId,
                  outcome: outcome.outcome,
                },
                "event-triggered agent schedule settled",
              );
            } catch (err) {
              const sanitizedReason = extractSanitizedAgentTriggerReason(
                err,
                PROJECT_EVENT_REASON_CODES,
              );

              await recordAgentScheduleOutcome({
                db: _db,
                scheduleId: row.scheduleId,
                fence,
                outcome: isMaisterError(err) ? "refused" : "failed",
                errorCode: isMaisterError(err)
                  ? (sanitizedReason ?? err.code)
                  : "CRASH",
                errorMessage: "Agent schedule launch was refused",
                now: new Date(),
              });
              log.warn(
                {
                  eventId: event.id,
                  agentId: row.agentId,
                  scheduleId: row.scheduleId,
                  code: isMaisterError(err) ? err.code : "CRASH",
                  ...(sanitizedReason ? { reason: sanitizedReason } : {}),
                },
                "event-triggered agent launch refused",
              );
            }
          }
        }
        if (event.kind === "task.triage_requeued")
          await reconcileAnswerContinuation(_db, event, { outcome: "skipped", reason: "no_eligible_triager" });
      }
    },
  };
}

const projectAgentTriggersConsumer = buildAgentTriggersConsumer();

/** The registered consumer composes owner-specific adapters without widening the legacy project injection seam. */
export const agentTriggersConsumer: DomainEventConsumer = {
  ...projectAgentTriggersConsumer,
  async handle(events): Promise<void> {
    await projectAgentTriggersConsumer.handle(events);
    if (
      events.some(
        (event) => event.companyId !== null && event.projectId === null,
      )
    )
      await dispatchCompanyAgentEvents(getDb(), events);
  },
};
