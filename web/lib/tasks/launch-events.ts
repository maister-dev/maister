import "server-only";

import type { Db } from "@/lib/execution-host/db";
import { domainEvents, hitlRequests, taskLaunchIntents } from "@/lib/db/schema";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  parseWorkspaceIntegrityLimit,
  type WorkspaceIntegrityLimit,
} from "@/lib/agents/operational-diagnostics";
import type { DomainEventActor } from "@/lib/domain-events/outbox";

import { emitDomainEvent } from "@/lib/domain-events/outbox";

/** The durable state event and any held-revision diagnosis commit together. */
export async function emitTaskLaunchChanged(
  db: Db,
  intent: typeof taskLaunchIntents.$inferSelect,
  actor: DomainEventActor,
  integrityLimit?: WorkspaceIntegrityLimit,
): Promise<void> {
  // The domain-event subscriber deliberately skips assigned questions. Settle
  // their queue receipt with the launch transition, even if no Run ever binds.
  const handoff = intent.executionWitness?.predecessorHandoff;
  if (
    (intent.state === "cancelled" || intent.state === "failed") &&
    handoff?.kind === "question_new_attempt" &&
    handoff.hitlRequestId && handoff.acceptedAnswerId
  ) {
    await db.update(hitlRequests).set({
      continuationOutcome: "refused",
      continuationReason: intent.state === "cancelled" ? "launch_cancelled" : "launch_failed",
    }).where(and(
      eq(hitlRequests.id, handoff.hitlRequestId),
      eq(hitlRequests.runId, handoff.predecessorRunId),
      eq(hitlRequests.acceptedId, handoff.acceptedAnswerId),
      eq(hitlRequests.continuationOutcome, "queued"),
      intent.runId ? eq(hitlRequests.successorRunId, intent.runId) : isNull(hitlRequests.successorRunId),
    ));
  }
  const limit =
    intent.state === "held" &&
    intent.runId &&
    intent.reason === "launch_agent_integrity_refused"
      ? integrityLimit
      : undefined;

  await emitDomainEvent({
    db,
    kind: "task.launch_changed",
    projectId: intent.projectId,
    taskId: intent.taskId,
    actor,
    ...(limit ? { runId: intent.runId } : {}),
    payload: {
      intentId: intent.id,
      state: intent.state,
      stateVersion: intent.stateVersion,
      basis: intent.basis.kind,
      ...(intent.reason ? { reason: intent.reason } : {}),
      ...(limit ? { integrityLimit: limit } : {}),
    },
  });
}

/** Read after run access is granted, matching the current held intent revision. */
export async function loadTaskLaunchIntegrityLimit(
  db: Db,
  runId: string,
): Promise<WorkspaceIntegrityLimit | undefined> {
  const [row] = await db
    .select({
      limit: sql<unknown>`${domainEvents.payload}->'integrityLimit'`,
    })
    .from(taskLaunchIntents)
    .innerJoin(
      domainEvents,
      and(
        eq(domainEvents.runId, taskLaunchIntents.runId),
        eq(domainEvents.projectId, taskLaunchIntents.projectId),
        eq(domainEvents.kind, "task.launch_changed"),
        sql`${domainEvents.payload}->>'intentId' = ${taskLaunchIntents.id}`,
        sql`${domainEvents.payload}->>'stateVersion' = ${taskLaunchIntents.stateVersion}::text`,
      ),
    )
    .where(
      and(
        eq(taskLaunchIntents.runId, runId),
        eq(taskLaunchIntents.state, "held"),
        eq(taskLaunchIntents.reason, "launch_agent_integrity_refused"),
      ),
    )
    .orderBy(desc(domainEvents.id))
    .limit(1);

  return parseWorkspaceIntegrityLimit(row?.limit);
}
