import "server-only";

import type { SQL } from "drizzle-orm";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { AgentTriggerAttemptOutcome } from "@/lib/agents/trigger-attempt-types";

import { createHash, randomUUID } from "node:crypto";

import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import pino from "pino";

import { retryDigest } from "@/lib/agents/retry-digest";
import { lockAgentEventClaim } from "./event-claims";

import { captureTriggerBindingSnapshot } from "@/lib/agents/trigger-binding-snapshot";
import { assertScheduledRequestMatches } from "@/lib/agents/scheduled-request-store";
import { parseScheduledRequestSnapshot } from "@/lib/agents/scheduled-request";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { pgErrorOf } from "@/lib/db/pg-error";
import { agentSchedules, agentTriggerAttempts, runs } from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { lockProjectAutomationSource } from "@/lib/domain-events/project-automation";
import {
  recordAgentIncident,
  resolveAgentAdmissionIncident,
} from "@/lib/runs/agent-incidents";

const log = pino({
  name: "agent-trigger-attempts",
  level: process.env.LOG_LEVEL ?? "info",
});
const RECOVERY_GRACE_MS = 300_000;

export type AgentTriggerClaim = typeof agentTriggerAttempts.$inferSelect;
export type ProjectAgentTriggerClaim = AgentTriggerClaim & {
  projectId: string;
  companyId: null;
};

/** Company settlement/recovery is wired with the company invocation consumer, never through project incidents. */
export function assertProjectAgentTriggerClaim(
  attempt: AgentTriggerClaim,
): asserts attempt is ProjectAgentTriggerClaim {
  if (attempt.projectId === null && typeof attempt.companyId === "string")
    throw new MaisterError(
      "PRECONDITION",
      "Company invocation settlement requires the company runtime consumer",
      { details: { reason: "company_trigger_runtime_unavailable" } },
    );
  if (
    typeof attempt.projectId !== "string" ||
    attempt.companyId !== null ||
    (attempt.bindingSnapshot.version !== 1 &&
      attempt.bindingSnapshot.version !== 3) ||
    (attempt.bindingSnapshot.version === 3 &&
      attempt.bindingSnapshot.owner.projectId !== attempt.projectId)
  )
    throw new MaisterError(
      "CONFIG",
      "The project invocation does not have coherent owner and binding snapshot metadata",
    );
}

async function insertClaim(
  tx: Db,
  binding: typeof agentSchedules.$inferSelect,
  now: Date,
  deliveryKey: string,
  eventId: number | null,
  agentEventClaimId: string | null = null,
): Promise<AgentTriggerClaim> {
  const id = randomUUID();
  const [attempt] = await tx
    .insert(agentTriggerAttempts)
    .values({
      id,
      scheduledRequestSnapshot:
        binding.triggerType === "cron"
          ? {
              version: 1,
              scheduleId: binding.id,
              triggerAttemptId: id,
              requestAtLaunch: binding.requestAtLaunch,
            }
          : null,
      standInspection: binding.standInspection,
      projectId: binding.projectId,
      companyId: binding.companyId,
      sourceAgentId: binding.agentId,
      scheduleId: binding.id,
      bindingSnapshot: await captureTriggerBindingSnapshot(tx, binding),
      fence: binding.lastAttemptFence!,
      deliveryKey,
      triggerSource: binding.triggerType === "cron" ? "cron" : "domain_event",
      triggerEventId: eventId,
      agentEventClaimId,
      reservedRunId: randomUUID(),
      claimedAt: now,
      dueAt: new Date(now.getTime() + RECOVERY_GRACE_MS),
    })
    .returning();

  log.debug(
    {
      attemptId: attempt.id,
      scheduleId: binding.id,
      fence: attempt.fence,
      requestPresent: Boolean(binding.requestAtLaunch),
    },
    "agent-trigger-attempt-claimed",
  );

  return attempt;
}

/** Fire a reviewed project rule without moving the next automatic occurrence. */
export async function claimManualCronAttempt(
  tx: Db,
  scheduleId: string,
  projectId: string,
  agentId: string,
  operationId: string,
) {
  const now = new Date();
  const [row] = await tx
    .update(agentSchedules)
    .set({
      lastAttemptAt: now,
      lastAttemptFence: sql`COALESCE(${agentSchedules.lastAttemptFence},0)+1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(agentSchedules.id, scheduleId),
        eq(agentSchedules.projectId, projectId),
        eq(agentSchedules.agentId, agentId),
        eq(agentSchedules.triggerType, "cron"),
        eq(agentSchedules.enabled, true),
      ),
    )
    .returning();

  if (!row) throw new MaisterError("CONFLICT", "No enabled cron schedule");

  return insertClaim(tx, row, now, "manual:" + operationId, null);
}

export async function claimCronAgentAttempt(
  db: Db,
  scheduleId: string,
  now: Date,
  next: Date,
): Promise<AgentTriggerClaim | null> {
  return db
    .transaction(async (tx) => {
      const [binding] = await tx
        .update(agentSchedules)
        .set({
          nextFireAt: next,
          lastFiredAt: now,
          lastAttemptAt: now,
          lastAttemptFence: sql`COALESCE(${agentSchedules.lastAttemptFence}, 0) + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(agentSchedules.id, scheduleId),
            eq(agentSchedules.triggerType, "cron"),
            eq(agentSchedules.enabled, true),
            lte(agentSchedules.nextFireAt, now),
          ),
        )
        .returning();

      if (!binding) return null;

      return insertClaim(
        tx,
        binding,
        now,
        `cron:${binding.lastAttemptFence}`,
        null,
      );
    })
    .catch((error: unknown): never => {
      if (isMaisterError(error)) throw error;
      const pg = pgErrorOf(error);

      throw new MaisterError("CRASH", "Agent cron claim persistence failed", {
        details: { scheduleId, sqlState: pg?.code, constraint: pg?.constraint },
      });
    });
}

export type ClaimEventAgentAttemptOptions = {
  /**
   * Revalidate the locked `agent_schedules` row under `FOR UPDATE` before
   * advancing `lastAttemptFence` or capturing `binding_snapshot`. Returning
   * `false` skips cleanly with no telemetry write when a concurrent settings
   * update narrowed the binding so it no longer matches the event.
   */
  verifyLockedBinding?: (
    current: typeof agentSchedules.$inferSelect,
    tx: ExecutionDbTransaction,
  ) => boolean | Promise<boolean>;
};

export async function claimEventAgentAttempt(
  db: Db,
  scheduleId: string,
  now: Date,
  eventId: number,
  options?: ClaimEventAgentAttemptOptions,
): Promise<AgentTriggerClaim | null> {
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(agentSchedules)
      .where(
        and(
          eq(agentSchedules.id, scheduleId),
          eq(agentSchedules.enabled, true),
        ),
      )
      .for("update");

    if (!current) return null;
    if (options?.verifyLockedBinding) {
      const stillMatches = await options.verifyLockedBinding(current, tx);

      if (!stillMatches) return null;
    }
    const claim = current.projectId
      ? await lockAgentEventClaim(tx, {
          projectId: current.projectId,
          agentId: current.agentId,
          trigger: { source: "domain_event", eventId },
        })
      : null;
    const deliveryKey = `event:${eventId}`;
    const [existing] = await tx
      .select()
      .from(agentTriggerAttempts)
      .where(
        and(
          eq(agentTriggerAttempts.scheduleId, scheduleId),
          eq(agentTriggerAttempts.deliveryKey, deliveryKey),
        ),
      )
      .limit(1);

    if (existing) {
      // A crash may leave the generated task committed before the first Run.
      // Only its original live binding may resume that reservation.
      if (
        claim?.taskId &&
        !claim.runId &&
        existing.agentEventClaimId === claim.id &&
        !existing.originalRunId &&
        !existing.runId &&
        (existing.outcome === null || existing.outcome === "unknown") &&
        existing.bindingSnapshot.version === 1 &&
        current.triggerType === "event" &&
        retryDigest(existing.bindingSnapshot) ===
          retryDigest(await captureTriggerBindingSnapshot(tx, current))
      ) {
        return existing;
      }
      if (
        existing.outcome === "launched" ||
        existing.outcome === "queued" ||
        existing.outcome === "deduplicated"
      ) {
        await tx
          .update(agentSchedules)
          .set({ lastOutcome: "deduplicated", updatedAt: now })
          .where(
            and(
              eq(agentSchedules.id, scheduleId),
              eq(agentSchedules.lastAttemptFence, existing.fence),
            ),
          );
      }

      return null;
    }
    if (claim) {
      const [prior] = await tx
        .select({ id: agentTriggerAttempts.id })
        .from(agentTriggerAttempts)
        .where(eq(agentTriggerAttempts.agentEventClaimId, claim.id))
        .limit(1);

      if (prior || claim.runId) {
        await tx
          .update(agentSchedules)
          .set({ lastOutcome: "deduplicated", updatedAt: now })
          .where(eq(agentSchedules.id, scheduleId));

        return null;
      }
    }
    if (current.companyId !== null) {
      const event = (
        await tx.execute(
          sql`SELECT id FROM domain_events WHERE id=${eventId} AND company_id=${current.companyId} AND project_id IS NULL`,
        )
      ).rows[0];

      if (!event)
        throw new MaisterError(
          "CONFLICT",
          "The company event does not belong to this invocation source",
        );
    } else if (current.projectId !== null && current.triggerType === "event")
      await lockProjectAutomationSource(tx, current.projectId, eventId);
    const [binding] = await tx
      .update(agentSchedules)
      .set({
        lastAttemptAt: now,
        lastAttemptFence: sql`COALESCE(${agentSchedules.lastAttemptFence}, 0) + 1`,
        updatedAt: now,
      })
      .where(eq(agentSchedules.id, scheduleId))
      .returning();

    return insertClaim(tx, binding, now, deliveryKey, eventId, claim?.id);
  });
}

type TriggerSettlement = {
  outcome: AgentTriggerAttemptOutcome;
  runId: string | null;
  reasonCode: string | null;
  now: Date;
};

export async function settleAgentTriggerAttempt(
  db: Db,
  attempt: AgentTriggerClaim,
  input: TriggerSettlement,
): Promise<void> {
  assertProjectAgentTriggerClaim(attempt);

  return settleScopedAgentTriggerAttempt(db, attempt, input);
}

/** Company settlement cannot enter the project incident/actor namespace. */
export function assertCompanyAgentTriggerClaim(
  attempt: AgentTriggerClaim,
): void {
  if (
    attempt.projectId !== null ||
    typeof attempt.companyId !== "string" ||
    attempt.bindingSnapshot.version !== 2
  )
    throw new MaisterError(
      "CONFIG",
      "Company trigger settlement requires its explicit owned invocation snapshot",
    );
}

export async function settleCompanyAgentTriggerAttempt(
  db: Db,
  attempt: AgentTriggerClaim,
  input: TriggerSettlement,
): Promise<void> {
  assertCompanyAgentTriggerClaim(attempt);

  return settleScopedAgentTriggerAttempt(db, attempt, input);
}

function triggerRunOwner(attempt: AgentTriggerClaim): SQL {
  if (typeof attempt.projectId === "string" && attempt.companyId === null)
    return sql`${runs.projectId}=${attempt.projectId} AND ${runs.companyId} IS NULL`;
  if (typeof attempt.companyId === "string" && attempt.projectId === null)
    return sql`${runs.companyId}=${attempt.companyId} AND ${runs.projectId} IS NULL`;
  throw new MaisterError(
    "CONFIG",
    "Trigger receipt lookup requires one explicit company or project owner",
  );
}

async function settleScopedAgentTriggerAttempt(
  db: Db,
  attempt: AgentTriggerClaim,
  input: TriggerSettlement,
): Promise<void> {
  await db.transaction(async (tx) => {
    // A run receipt is read before the attempt lock, matching source-run -> agent lock order.
    const [run] = await tx
      .select({
        id: runs.id,
        status: runs.status,
        scheduledRequestSnapshot: runs.scheduledRequestSnapshot,
      })
      .from(runs)
      .where(
        and(
          eq(runs.id, input.runId ?? attempt.reservedRunId),
          attempt.agentEventClaimId && input.outcome !== "suppressed"
            ? and(
                eq(runs.agentEventClaimId, attempt.agentEventClaimId),
                isNull(runs.retryOfRunId),
              )
            : undefined,
          triggerRunOwner(attempt),
          sql`COALESCE(${runs.sourceAgentId}, ${runs.agentId}) = ${attempt.sourceAgentId}`,
        ),
      )
      .for("update");

    if (run) {
      try {
        assertScheduledRequestMatches(
          parseScheduledRequestSnapshot(attempt.scheduledRequestSnapshot),
          parseScheduledRequestSnapshot(run.scheduledRequestSnapshot),
        );
      } catch (error) {
        if (isMaisterError(error))
          log.warn(
            { attemptId: attempt.id, runId: run.id, code: error.code },
            "agent-trigger-receipt-conflict",
          );
        throw error;
      }
    }
    const settlement =
      run && input.runId === null
        ? {
            ...input,
            runId: run.id,
            reasonCode: null,
            outcome:
              run.status === "Pending"
                ? ("queued" as const)
                : ("launched" as const),
          }
        : input;
    const [settled] = await tx
      .update(agentTriggerAttempts)
      .set({
        outcome: settlement.outcome,
        runId: run?.id ?? null,
        originalRunId: settlement.runId,
        settledAt: settlement.now,
        reasonCode: settlement.reasonCode,
        dueAt: new Date(settlement.now.getTime() + RECOVERY_GRACE_MS),
      })
      .where(
        and(
          eq(agentTriggerAttempts.id, attempt.id),
          eq(agentTriggerAttempts.fence, attempt.fence),
          or(
            isNull(agentTriggerAttempts.outcome),
            and(
              eq(agentTriggerAttempts.outcome, "unknown"),
              sql`${settlement.runId}::text IS NOT NULL`,
            ),
          ),
        ),
      )
      .returning();

    if (!settled) return;
    await tx
      .update(agentSchedules)
      .set({
        lastOutcome:
          settlement.outcome === "unknown" ? "failed" : settlement.outcome,
        lastRunId: settlement.runId,
        lastErrorCode: settlement.reasonCode,
        lastErrorMessage: settlement.reasonCode
          ? "Agent trigger requires attention"
          : null,
        updatedAt: settlement.now,
      })
      .where(
        and(
          eq(agentSchedules.id, attempt.scheduleId),
          eq(agentSchedules.lastAttemptFence, attempt.fence),
        ),
      );
    if (run && attempt.projectId !== null)
      await resolveAgentAdmissionIncident(
        tx,
        attempt.projectId,
        attempt.sourceAgentId,
        attempt.id,
        settlement.now,
      );
    if (
      attempt.projectId !== null &&
      (settlement.outcome === "refused" ||
        settlement.outcome === "failed" ||
        settlement.outcome === "unknown")
    ) {
      const reasonCode =
        settlement.outcome === "unknown"
          ? "external_effects_unknown"
          : (settlement.reasonCode ?? "agent_admission_refused");

      await recordAgentIncident(tx, {
        projectId: attempt.projectId,
        agentId: attempt.sourceAgentId,
        sourceFactKey: `attempt:${attempt.id}`,
        scopeKey: attempt.scopeKey,
        scopeKind: "unknown",
        fingerprint: createHash("sha256")
          .update(
            JSON.stringify({
              version: 1,
              channel: "admission_refusal",
              reasonCode,
            }),
          )
          .digest("hex"),
        reasonCode,
        runId: null,
        channel: "admission_refusal",
        observedAt: settlement.now,
      });
    }
    if (attempt.projectId !== null)
      await emitDomainEvent({
        db: tx,
        kind: "agent.activity_changed",
        projectId: attempt.projectId,
        payload: {
          projectId: attempt.projectId,
          agentId: attempt.sourceAgentId,
          revision: attempt.fence,
        },
      });
    log.info(
      {
        attemptId: attempt.id,
        fence: attempt.fence,
        outcome: settlement.outcome,
        runId: settlement.runId,
        reasonCode: settlement.reasonCode,
      },
      "agent-trigger-attempt-settled",
    );
  });
}

/** Adopt a persisted launch receipt; never redispatch an uncertain external operation. */
export async function reconcileAgentTriggerAttempts(
  db: Db,
  now: Date,
): Promise<{ adopted: number; unknown: number }> {
  const due = await db
    .select()
    .from(agentTriggerAttempts)
    .where(
      and(
        lte(agentTriggerAttempts.dueAt, now),
        or(
          isNull(agentTriggerAttempts.outcome),
          eq(agentTriggerAttempts.outcome, "unknown"),
        ),
      ),
    )
    .orderBy(agentTriggerAttempts.dueAt, agentTriggerAttempts.id)
    .limit(25);
  const result = { adopted: 0, unknown: 0 };

  for (const attempt of due) {
    if (attempt.companyId === null) assertProjectAgentTriggerClaim(attempt);
    else assertCompanyAgentTriggerClaim(attempt);
    const settle =
      attempt.companyId === null
        ? settleAgentTriggerAttempt
        : settleCompanyAgentTriggerAttempt;
    const [run] = await db
      .select({ id: runs.id, status: runs.status })
      .from(runs)
      .where(
        and(
          triggerRunOwner(attempt),
          sql`COALESCE(${runs.sourceAgentId}, ${runs.agentId}) = ${attempt.sourceAgentId}`,
          attempt.companyId !== null || attempt.triggerEventId === null
            ? eq(runs.id, attempt.reservedRunId)
            : attempt.agentEventClaimId
              ? and(
                  eq(runs.agentEventClaimId, attempt.agentEventClaimId),
                  eq(runs.triggerSource, "domain_event"),
                  eq(runs.triggerEventId, attempt.triggerEventId),
                  isNull(runs.retryOfRunId),
                )
              : sql`false`,
        ),
      )
      .limit(1);

    if (run) {
      await settle(db, attempt, {
        outcome: run.status === "Pending" ? "queued" : "launched",
        runId: run.id,
        reasonCode: null,
        now,
      });
      result.adopted++;
    } else if (attempt.outcome === null) {
      await settle(db, attempt, {
        outcome: "unknown",
        runId: null,
        reasonCode: "agent_trigger_outcome_unknown",
        now,
      });
      result.unknown++;
    } else {
      await db
        .update(agentTriggerAttempts)
        .set({ dueAt: new Date(now.getTime() + RECOVERY_GRACE_MS) })
        .where(
          and(
            eq(agentTriggerAttempts.id, attempt.id),
            eq(agentTriggerAttempts.outcome, "unknown"),
          ),
        );
    }
  }

  return result;
}
