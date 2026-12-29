import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ProjectDomainEventRow } from "@/lib/db/schema";

import { and, eq, isNull, sql } from "drizzle-orm";

import { agentTriggerAttempts, domainEvents, hitlRequests, runs, taskClarifications, taskLaunchIntents } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type Outcome = "pending" | "queued" | "continued" | "refused" | "skipped";
type Disposition = { outcome: Outcome; reason?: string };

/** Bind only the event consumed by this answer's native continuation. */
export async function bindAnswerContinuation(
  tx: Db,
  runId: string,
  questionId: string,
  taskId: string,
  mode: "operational" | "assigned_primary" | "agent" | "triage",
  chosenDisposition?: "resume" | "new_attempt" | "record_only",
): Promise<void> {
  const kind = mode === "triage" ? "task.triage_requeued" : "task.clarification_answered";
  const events = await tx.select({ id: domainEvents.id }).from(domainEvents).where(and(
    eq(domainEvents.kind, kind), eq(domainEvents.runId, runId), eq(domainEvents.taskId, taskId),
    sql`${domainEvents.payload}->>'hitlRequestId' = ${questionId}`,
  )).limit(2);
  if (events.length !== 1)
    throw new MaisterError("PRECONDITION", "Accepted answer requires exactly one continuation event");
  const assignedPatch =
    mode === "assigned_primary"
      ? chosenDisposition === "resume"
        ? {
            successorRunId: runId,
            continuationOutcome: "queued" as const,
            continuationReason: null,
          }
        : chosenDisposition === "record_only"
          ? {
              continuationOutcome: "skipped" as const,
              continuationReason: "record_only",
            }
          : {
              continuationOutcome: "pending" as const,
              continuationReason: "awaiting_successor_confirmation",
            }
      : mode === "operational"
        ? { successorRunId: runId, continuationOutcome: "queued" as const }
        : {};
  await tx.update(hitlRequests).set({
    retriggerEventId: events[0].id,
    ...assignedPatch,
  }).where(and(eq(hitlRequests.id, questionId), eq(hitlRequests.runId, runId)));
}

/** Never link an unrelated event subscriber, a retry Run or a different task. */
export async function answerSuccessor(db: Db, eventId: number, questionId: string) {
  const [next] = await db.select({ id: runs.id, status: runs.status, projectId: runs.projectId }).from(runs)
    .innerJoin(taskClarifications, and(
      eq(taskClarifications.sourceHitlRequestId, questionId),
      sql`${taskClarifications.originAgentId} = coalesce(${runs.sourceAgentId}, ${runs.agentId})`,
      eq(taskClarifications.taskId, runs.taskId),
      eq(taskClarifications.status, "answered"),
    )).innerJoin(hitlRequests, and(
      eq(hitlRequests.id, taskClarifications.sourceHitlRequestId),
      eq(hitlRequests.runId, taskClarifications.originRunId), eq(hitlRequests.retriggerEventId, eventId),
    )).where(and(eq(runs.triggerEventId, eventId), eq(runs.triggerSource, "domain_event"),
      isNull(runs.retryOfRunId), isNull(runs.companyId))).limit(1);
  return next;
}

async function acceptedLaunch(db: Db, questionId: string, eventId: number) {
  const source = sql`${taskLaunchIntents.settingsSnapshot}->'serverExecution'`;
  const [intent] = await db
    .select({ state: taskLaunchIntents.state })
    .from(taskLaunchIntents)
    .innerJoin(
      taskClarifications,
      and(
        eq(taskClarifications.sourceHitlRequestId, questionId),
        eq(taskClarifications.taskId, taskLaunchIntents.taskId),
      ),
    )
    .where(
      and(
        sql`${source}->>'kind' = 'agent_trigger'`,
        sql`${source}->'execution'->>'triggerSource' = 'domain_event'`,
        sql`${source}->'execution'->>'triggerEventId' = ${String(eventId)}`,
        sql`${source}->'execution'->>'agentId' = ${taskClarifications.originAgentId}`,
      ),
    )
    .limit(1);

  return intent;
}

/** Replay after a crash first resolves the original Run, including a launch that committed before acknowledgement. */
export async function reconcileAnswerContinuation(
  db: Db, event: ProjectDomainEventRow, disposition?: Disposition,
): Promise<boolean> {
  const id = event.payload.hitlRequestId;
  if (!event.runId || !event.taskId || typeof id !== "string" ||
      (event.kind !== "task.clarification_answered" && event.kind !== "task.triage_requeued")) return false;
  const eventId = Number(event.id);
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(hitlRequests).where(and(
      eq(hitlRequests.id, id), eq(hitlRequests.runId, event.runId!), eq(hitlRequests.taskId, event.taskId!),
      eq(hitlRequests.retriggerEventId, eventId),
    )).for("update");
    if (!row || !row.acceptedId) return false;
    if (row.assignedQuestionVersion !== null) return true;
    if (row.continuationOutcome && !["queued", "pending"].includes(row.continuationOutcome)) return true;
    if (row.successorRunId === row.runId) return true;
    const next = await answerSuccessor(tx, eventId, id);
    const intent = next ? undefined : await acceptedLaunch(tx, id, eventId);
    let result = disposition;
    if (next) {
      result = { outcome: next.status === "Pending" ? "queued" : "continued" };
    } else if (intent) {
      result = ["failed", "cancelled"].includes(intent.state)
        ? { outcome: "refused", reason: "launch_" + intent.state }
        : { outcome: "queued" };
    } else if (event.kind === "task.triage_requeued") {
      const attempts = await tx.select({ outcome: agentTriggerAttempts.outcome }).from(agentTriggerAttempts)
        .where(and(eq(agentTriggerAttempts.triggerEventId, eventId),
          eq(agentTriggerAttempts.projectId, event.projectId), eq(agentTriggerAttempts.sourceAgentId, "core:triager")));
      if (attempts.some((attempt) => attempt.outcome === "queued")) result = { outcome: "queued" };
      else if (attempts.some((attempt) => attempt.outcome === "refused" || attempt.outcome === "failed"))
        result = { outcome: "refused", reason: "triage_launch_refused" };
    }
    if (!result) return row.continuationOutcome === "queued";
    await tx.update(hitlRequests).set({
      continuationOutcome: result.outcome, continuationReason: result.reason ?? null,
      ...(next && { successorRunId: next.id }),
    }).where(eq(hitlRequests.id, id));
    return result.outcome !== "pending";
  });
}
