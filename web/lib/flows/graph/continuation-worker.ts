import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { RunFlowOptions } from "./runner-core";

import { randomUUID } from "node:crypto";

import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  isNotNull,
  isNull,
  inArray,
  lt,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import pino from "pino";

import { runFlow } from "../runner";

import { interruptedFlowEntry } from "./driver-claim";
import { openFlowPromptExists } from "./prompt-permission";
import {
  currentCoordinator,
  readCoordinatorWakeIntent,
  wakeParkedCoordinator,
} from "./coordinator-wake";
import { pendingGatePermissionResumeExists } from "./gate-permission-resume";

import { runWorkerLoop } from "@/lib/workers/loop";
import {
  executionAssignments,
  executionCommands,
  gateResults,
  hitlRequests,
  nodeAttempts,
  runs,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { reconcileGraceSeconds } from "@/lib/instance-config";
import {
  CRASH_RECOVER_CONTINUATION_MAX_ATTEMPTS,
  recordCrashRecoverContinuationOutcome,
} from "@/lib/runs/crash-recover";
import { routeCrashRecover } from "@/lib/runs/crash-recover-route";
import { driveResume, resumeFlowAfterHostRestart } from "@/lib/runs/recover";
import {
  deferHostRestartRecovery,
  findHostRestartRecovery,
} from "@/lib/runs/host-restart-recovery";
import { markResumedFromWait } from "@/lib/runs/state-transitions";
import { projectionTransaction } from "@/lib/execution-host/events/projection-transaction";
import { projectionLimitsFromEnv } from "@/lib/execution-host/events/projection-limits";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  pendingChildObligationPredicate,
  unobservedChildOutcomePredicate,
} from "@/lib/orchestrator/child-obligations";

const log = pino({
  name: "flow-continuation-worker",
  level: process.env.LOG_LEVEL ?? "info",
});
const wakeAttempt = alias(nodeAttempts, "wake_attempt");
const sourceAssignment = alias(executionAssignments, "source_assignment");

/** The run cursor and existing attempt are the queue. A keyset scan covers
 * already-applied commands even when no new host event arrives. Each free
 * worker slot enters the same leased driver as live dispatch; it retains no
 * claimed work in an in-memory backlog. A parked parent requires a persisted
 * child wake and the normal capacity-checked resume claim.
 */
export function startFlowContinuationWorker(input: {
  db: Db;
  runtimeRoot?: string;
  executionHosts?: RunFlowOptions["executionHosts"];
}): Readonly<{
  stop: () => Promise<void>;
  health: () => {
    state: "running" | "degraded" | "stopped";
    reason: string | null;
  };
}> {
  const controller = new AbortController();
  const workerId = `flow-continuation-worker:${randomUUID()}`;
  const failures = new Map<number, string>();
  const runContinuation: typeof runFlow = (runId, options) =>
    runFlow(runId, { ...input, ...options, signal: controller.signal });
  let shutdownFailure: { error: unknown } | undefined;
  let stopped = false;
  const serve = async (slot: number): Promise<void> => {
    let cursor: string | null = null;
    let hostRestartCursor: string | undefined;

    await runWorkerLoop(controller.signal, async () => {
      try {
        const [candidate] = await projectionTransaction(input.db, (tx) =>
          tx
            .select({
              id: runs.id,
              status: runs.status,
              // ADR-176: the routed branch discriminates on these without a
              // second read of the row it just selected.
              resumeStartedAt: runs.resumeStartedAt,
              currentStepId: runs.currentStepId,
              driverToken: runs.flowDriverToken,
              crashRecoverAttempts: runs.crashRecoverAttempts,
              crashRecoverNextRetryAt: runs.crashRecoverNextRetryAt,
              placementReason: executionAssignments.placementReason,
            })
            .from(runs)
            .innerJoin(
              executionAssignments,
              eq(executionAssignments.id, runs.executionAssignmentId),
            )
            .where(
              and(
                eq(runs.runKind, "flow"),
                // Keep the partial index predicate visible above all recovery
                // branches, including queued HITL delivery after a lost wake.
                inArray(runs.status, [
                  "Running",
                  "NeedsInput",
                  "NeedsInputIdle",
                  "WaitingOnChildren",
                ]),
                cursor ? gt(runs.id, cursor) : undefined,
                or(
                  isNull(runs.flowDriverToken),
                  lte(runs.flowDriverLeaseExpiresAt, sql`clock_timestamp()`),
                ),
                or(
                  // The outer lease check excludes every live driver.
                  interruptedFlowEntry(tx),
                  // Delivery committed before the Web process could wake the Flow.
                  // Only the current waiting attempt can consume its own input.
                  and(
                    inArray(runs.status, ["NeedsInput", "Running"]),
                    eq(executionAssignments.state, "active"),
                    exists(tx.select({ id: hitlRequests.id }).from(hitlRequests)
                      .innerJoin(nodeAttempts, and(
                        eq(nodeAttempts.runId, hitlRequests.runId),
                        eq(nodeAttempts.nodeId, hitlRequests.stepId),
                      )).where(and(
                        eq(hitlRequests.runId, runs.id), eq(hitlRequests.stepId, runs.currentStepId),
                        eq(hitlRequests.continuationOutcome, "queued"),
                        inArray(hitlRequests.kind, ["form", "human"]),
                        isNotNull(hitlRequests.acceptedId), isNotNull(hitlRequests.respondedAt),
                        isNull(hitlRequests.supersededAt), isNull(hitlRequests.flowNodeAttemptId),
                        eq(nodeAttempts.status, "NeedsInput"),
                        lte(nodeAttempts.startedAt, hitlRequests.createdAt),
                        sql`NOT EXISTS (SELECT 1 FROM node_attempts n
                          WHERE n.run_id=${nodeAttempts.runId} AND n.node_id=${nodeAttempts.nodeId}
                            AND n.attempt>${nodeAttempts.attempt})`,
                        sql`NOT EXISTS (SELECT 1 FROM hitl_requests h
                          WHERE h.run_id=${hitlRequests.runId} AND h.step_id=${hitlRequests.stepId}
                            AND h.created_at>${hitlRequests.createdAt})`,
                      ))),
                  ),
                  and(
                    or(
                      and(
                        or(
                          eq(runs.status, "Running"),
                          and(
                            eq(runs.status, "NeedsInput"),
                            openFlowPromptExists(),
                          ),
                        ),
                        eq(executionAssignments.state, "active"),
                      ),
                      and(
                        eq(runs.status, "WaitingOnChildren"),
                        isNotNull(runs.resumeRequestedAt),
                      ),
                    ),
                    or(
                      pendingGatePermissionResumeExists(),
                      exists(
                        tx
                          .select({ id: executionCommands.id })
                          .from(executionCommands)
                          .where(
                            and(
                              eq(executionCommands.runId, runs.id),
                              or(
                                eq(runs.status, "WaitingOnChildren"),
                                eq(
                                  executionCommands.executionAssignmentId,
                                  executionAssignments.id,
                                ),
                              ),
                              or(
                                and(
                                  eq(executionCommands.kind, "session.prompt"),
                                  eq(
                                    executionCommands.ownerKind,
                                    "flow_node_attempt",
                                  ),
                                ),
                                and(
                                  eq(executionCommands.kind, "session.create"),
                                  isNotNull(executionCommands.createIntent),
                                ),
                              ),
                            ),
                          ),
                      ),
                      exists(
                        tx
                          .select({ id: nodeAttempts.id })
                          .from(nodeAttempts)
                          .where(
                            and(
                              eq(nodeAttempts.runId, runs.id),
                              eq(nodeAttempts.nodeId, runs.currentStepId),
                              or(
                                eq(
                                  nodeAttempts.executionAssignmentId,
                                  executionAssignments.id,
                                ),
                                and(
                                  eq(runs.status, "WaitingOnChildren"),
                                  eq(nodeAttempts.nodeType, "consensus"),
                                  eq(nodeAttempts.status, "NeedsInput"),
                                ),
                              ),
                              or(
                                and(
                                  isNotNull(nodeAttempts.actionResume),
                                  sql`${nodeAttempts.actionResume}->>'assignmentId' = ${executionAssignments.id}`,
                                ),
                                and(
                                  isNull(nodeAttempts.finishContinuation),
                                  or(
                                    and(
                                      eq(nodeAttempts.status, "Pending"),
                                      eq(
                                        executionAssignments.placementReason,
                                        "node_restart",
                                      ),
                                    ),
                                    // The entry checkpoint precedes both Running and the first
                                    // session. A delayed receipt can arrive after the driver yields.
                                    // This only wakes the driver. It resolves the exact attempt key.
                                    and(
                                      eq(runs.status, "Running"),
                                      eq(nodeAttempts.status, "Pending"),
                                      isNull(nodeAttempts.endedAt),
                                      isNull(nodeAttempts.ownerUserId),
                                      exists(
                                        tx.select({ id: executionCommands.id })
                                          .from(executionCommands)
                                          .where(and(
                                            eq(executionCommands.runId, runs.id),
                                            eq(executionCommands.executionAssignmentId, executionAssignments.id),
                                            eq(executionCommands.targetSessionId, executionAssignments.executionWorkspaceId),
                                            eq(executionCommands.kind, "workspace.checkpoint"),
                                            inArray(executionCommands.state, ["succeeded", "failed"]),
                                          )),
                                      ),
                                    ),
                                    and(
                                      eq(nodeAttempts.status, "Running"),
                                      isNull(nodeAttempts.endedAt),
                                      inArray(nodeAttempts.nodeType, [
                                        "ai_coding",
                                        "judge",
                                        "orchestrator",
                                        "consensus",
                                      ]),
                                    ),
                                    // An action whose output is already persisted (or an addressed
                                    // host-owned CLI/check workload whose durable receipt settled)
                                    // is resumable without re-running local side effects.
                                    and(
                                      eq(runs.status, "Running"),
                                      eq(nodeAttempts.status, "Running"),
                                      isNull(nodeAttempts.endedAt),
                                      isNotNull(nodeAttempts.actionCompletion),
                                    ),
                                    and(
                                      eq(runs.status, "Running"),
                                      eq(nodeAttempts.status, "Running"),
                                      isNull(nodeAttempts.endedAt),
                                      inArray(nodeAttempts.nodeType, [
                                        "cli",
                                        "check",
                                      ]),
                                      exists(
                                        tx
                                          .select({ id: executionCommands.id })
                                          .from(executionCommands)
                                          .where(
                                            and(
                                              eq(
                                                executionCommands.runId,
                                                runs.id,
                                              ),
                                              eq(
                                                executionCommands.executionAssignmentId,
                                                executionAssignments.id,
                                              ),
                                              or(
                                                and(
                                                  eq(
                                                    executionCommands.kind,
                                                    "workspace.run",
                                                  ),
                                                  or(
                                                    and(
                                                      eq(
                                                        executionCommands.state,
                                                        "succeeded",
                                                      ),
                                                      sql`${executionCommands.result}->>'quiescence' = 'proved'`,
                                                    ),
                                                    eq(
                                                      executionCommands.state,
                                                      "failed",
                                                    ),
                                                  ),
                                                ),
                                                and(
                                                  inArray(
                                                    executionCommands.kind,
                                                    [
                                                      "workspace.checkpoint",
                                                      "workspace.restore",
                                                    ],
                                                  ),
                                                  inArray(
                                                    executionCommands.state,
                                                    ["succeeded", "failed"],
                                                  ),
                                                ),
                                              ),
                                            ),
                                          ),
                                      ),
                                      notExists(
                                        tx
                                          .select({ id: executionCommands.id })
                                          .from(executionCommands)
                                          .where(
                                            and(
                                              eq(
                                                executionCommands.runId,
                                                runs.id,
                                              ),
                                              eq(
                                                executionCommands.executionAssignmentId,
                                                executionAssignments.id,
                                              ),
                                              inArray(executionCommands.kind, [
                                                "workspace.run",
                                                "workspace.checkpoint",
                                                "workspace.restore",
                                              ]),
                                              or(
                                                inArray(
                                                  executionCommands.state,
                                                  [
                                                    "queued",
                                                    "delivering",
                                                    "accepted",
                                                  ],
                                                ),
                                                and(
                                                  eq(
                                                    executionCommands.kind,
                                                    "workspace.run",
                                                  ),
                                                  eq(
                                                    executionCommands.state,
                                                    "succeeded",
                                                  ),
                                                  sql`${executionCommands.result}->>'quiescence' IS DISTINCT FROM 'proved'`,
                                                ),
                                              ),
                                            ),
                                          ),
                                      ),
                                    ),
                                    exists(
                                      tx
                                        .select({ id: gateResults.id })
                                        .from(gateResults)
                                        .where(
                                          and(
                                            eq(
                                              gateResults.nodeAttemptId,
                                              nodeAttempts.id,
                                            ),
                                            eq(gateResults.runId, runs.id),
                                            inArray(gateResults.kind, [
                                              "ai_judgment",
                                              "skill_check",
                                            ]),
                                            eq(gateResults.status, "running"),
                                          ),
                                        ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                      ),
                      // Driver yielded after persisting a terminal finish continuation
                      // (current_step_id cleared to NULL) before flipping the run out of Running.
                      and(
                        eq(runs.status, "Running"),
                        isNull(runs.currentStepId),
                        exists(
                          tx
                            .select({ id: nodeAttempts.id })
                            .from(nodeAttempts)
                            .where(
                              and(
                                eq(nodeAttempts.runId, runs.id),
                                eq(
                                  nodeAttempts.executionAssignmentId,
                                  executionAssignments.id,
                                ),
                                isNotNull(nodeAttempts.finishContinuation),
                              ),
                            ),
                        ),
                      ),
                    ),
                  ),
                  and(
                    eq(runs.status, "Running"),
                    eq(executionAssignments.state, "active"),
                    eq(executionAssignments.placementReason, "wait_resume"),
                    exists(
                      tx
                        .select({ id: wakeAttempt.id })
                        .from(wakeAttempt)
                        .innerJoin(
                          sourceAssignment,
                          eq(
                            sourceAssignment.id,
                            wakeAttempt.executionAssignmentId,
                          ),
                        )
                        .where(
                          and(
                            eq(wakeAttempt.runId, runs.id),
                            eq(wakeAttempt.nodeId, runs.currentStepId),
                            eq(wakeAttempt.status, "NeedsInput"),
                            inArray(wakeAttempt.nodeType, [
                              "consensus",
                              "orchestrator",
                            ]),
                            eq(sourceAssignment.runId, runs.id),
                            eq(sourceAssignment.state, "released"),
                            eq(
                              sourceAssignment.releasedReason,
                              "waiting_on_children",
                            ),
                            eq(
                              sourceAssignment.executionHostId,
                              executionAssignments.executionHostId,
                            ),
                            lt(
                              sourceAssignment.epoch,
                              executionAssignments.epoch,
                            ),
                          ),
                        ),
                    ),
                  ),
                  and(
                    eq(runs.status, "WaitingOnChildren"),
                    exists(
                      tx
                        .select({ id: nodeAttempts.id })
                        .from(nodeAttempts)
                        .where(
                          and(
                            eq(nodeAttempts.runId, runs.id),
                            eq(nodeAttempts.nodeId, runs.currentStepId),
                            eq(nodeAttempts.status, "NeedsInput"),
                            inArray(nodeAttempts.nodeType, [
                              "orchestrator",
                              "consensus",
                            ]),
                          ),
                        ),
                    ),
                    or(
                      isNotNull(runs.failedChildWakeAt),
                      unobservedChildOutcomePredicate(runs.id),
                      sql`NOT ${pendingChildObligationPredicate(runs.id)}`,
                    ),
                  ),
                  // ADR-176 C: the committed recover intent. It satisfies NONE
                  // of the evidence arms above — the crashed attempt is bound to
                  // the RETIRED assignment epoch, so E3's
                  // `nodeAttempts.executionAssignmentId = executionAssignments.id`
                  // (active) can never match. That is why the arm is a sibling of
                  // the whole status+evidence conjunction rather than another
                  // member of the evidence `or`.
                  //
                  // The inner join above means a run with a NULL
                  // `execution_assignment_id` (a pre-Stage-A row) is not a
                  // candidate here at all; `driveResume` would refuse it anyway,
                  // and the reconcile sweep still reaches it.
                  and(
                    eq(runs.status, "Running"),
                    isNotNull(runs.resumeStartedAt),
                    isNotNull(runs.currentStepId),
                    eq(executionAssignments.state, "active"),
                    lt(
                      runs.crashRecoverAttempts,
                      CRASH_RECOVER_CONTINUATION_MAX_ATTEMPTS,
                    ),
                    // `lte`, not `lt`: a deadline exactly equal to now IS due.
                    or(
                      isNull(runs.crashRecoverNextRetryAt),
                      lte(runs.crashRecoverNextRetryAt, sql`clock_timestamp()`),
                    ),
                  ),
                ),
              ),
            )
            .orderBy(asc(runs.id))
            .limit(1),
        );

        if (!candidate) {
          failures.delete(slot);
          cursor = null;
          const hostRestart = await projectionTransaction(input.db, (tx) =>
            findHostRestartRecovery(tx, { afterRunId: hostRestartCursor }),
          );

          hostRestartCursor = hostRestart?.runId;
          if (hostRestart && !controller.signal.aborted) {
            try {
              const result = await resumeFlowAfterHostRestart(
                hostRestart.runId,
                hostRestart.assignmentId,
                {
                  db: input.db,
                  executionHosts: input.executionHosts,
                  runFlow: runContinuation,
                },
              );

              log.info(
                { workerId, runId: hostRestart.runId, state: result.state },
                "flow-host-restart-recovery",
              );
            } finally {
              await deferHostRestartRecovery(input.db, hostRestart);
            }

            return;
          }
          await runEventWakeBus.waitForProjection(1_000, controller.signal);

          return;
        }
        cursor = candidate.id;
        if (controller.signal.aborted) return;
        // ADR-176: a committed recover intent is routed BEFORE the
        // WaitingOnChildren arm and always returns, so it can never fall
        // through to the ordinary `runFlow` dispatch below.
        //
        // The guard repeats arm C's ELIGIBILITY, not just its shape. A run can
        // reach this loop through the ordinary evidence arm while still
        // carrying the marker, and routing it here on shape alone would spend
        // crash-recover budget on a candidate arm C had already refused — so a
        // run past the cap would keep being served through the other arm and
        // the bound would leak. Ineligible here means: behave exactly as this
        // worker did before this arm existed, and let the sweep backstop it.
        if (
          candidate.status === "Running" &&
          candidate.resumeStartedAt &&
          candidate.currentStepId &&
          candidate.crashRecoverAttempts <
            CRASH_RECOVER_CONTINUATION_MAX_ATTEMPTS &&
          (candidate.crashRecoverNextRetryAt === null ||
            candidate.crashRecoverNextRetryAt.getTime() <= Date.now())
        ) {
          if (candidate.placementReason === "node_restart") {
            const outcome = await driveResume(candidate.id, {
              ...input,
              runFlow: runContinuation,
            });

            await recordCrashRecoverContinuationOutcome(
              input.db,
              candidate.id,
              outcome.state,
            );

            return;
          }
          await serveCrashRecover({
            id: candidate.id,
            resumeStartedAt: candidate.resumeStartedAt,
            currentStepId: candidate.currentStepId,
          });

          return;
        }
        if (candidate.status === "WaitingOnChildren") {
          const coordinator = await currentCoordinator(input.db, candidate.id);

          if (coordinator?.status === "WaitingOnChildren") {
            await wakeParkedCoordinator({
              db: input.db,
              parentRunId: candidate.id,
              cause: "continuation_worker",
              expectedAttemptId: coordinator.nodeAttemptId,
              resumeFlow: (runId, options) =>
                runFlow(runId, {
                  ...input,
                  ...options,
                  signal: controller.signal,
                }),
            });
            failures.delete(slot);

            return;
          }
          const resumed = await markResumedFromWait(candidate.id, {
            db: input.db,
          });

          if (!resumed.ok) return;
        }
        const wakeIntent =
          candidate.status === "WaitingOnChildren" ||
          candidate.placementReason === "wait_resume"
            ? await readCoordinatorWakeIntent(input.db, candidate.id)
            : null;

        await runFlow(candidate.id, {
          ...input,
          signal: controller.signal,
          interruptedEntryToken:
            candidate.status === "Running" && candidate.currentStepId === null
              ? candidate.driverToken ?? undefined
              : undefined,
          ...(wakeIntent?.nodeType === "consensus"
            ? { consensusResume: { targetStepId: wakeIntent.nodeId } }
            : wakeIntent?.nodeType === "orchestrator"
              ? { orchestratorResume: { targetStepId: wakeIntent.nodeId } }
              : {}),
        });
        failures.delete(slot);
      } catch (error) {
        const reason = isMaisterError(error) ? error.code : "service_failure";

        failures.set(slot, reason);
        if (controller.signal.aborted) shutdownFailure ??= { error };
        log.error(
          { workerId, slot, reason },
          "flow-continuation-worker-degraded",
        );
        await runEventWakeBus.waitForProjection(1_000, controller.signal);
      }
    });
  };
  // ADR-176 — the routed crash-recover re-entry.
  //
  // The SQL predicate identifies a candidate; it does not authorize
  // `driveResume`. Liveness decides, and it is a PROBE, not a column: the
  // sweep resolves it from an attested per-run inventory and skips this
  // tick when that call throws. Here the probe runs only for a candidate that
  // has already passed the cheap SQL filter AND the grace guard — a state that
  // exists only after a web death — so it is per-rare-candidate, never
  // per-tick. A throwing probe YIELDS the candidate to the sweep and
  // dispatches nothing, mirroring the sweep's own skip-on-probe-failure.
  //
  // The worker deliberately does NOT take `claimFlowDriver`: the claim already
  // serializes dispatch inside `runFlow`, from its single call site, and a
  // second claim here would make that call return null and the dispatch a
  // silent no-op.
  const serveCrashRecover = async (candidate: {
    id: string;
    // Non-null by the caller's guard, which repeats arm C's eligibility.
    resumeStartedAt: Date;
    currentStepId: string;
  }): Promise<void> => {
    const hosts =
      input.executionHosts ?? createExecutionHosts({ db: input.db });
    const [latestAttempt] = await input.db
      .select({ startedAt: nodeAttempts.startedAt })
      .from(nodeAttempts)
      .where(eq(nodeAttempts.runId, candidate.id))
      .orderBy(desc(nodeAttempts.startedAt))
      .limit(1);
    const graceSeconds = reconcileGraceSeconds();
    const anchorRoute = routeCrashRecover({
      // Probe only past the grace guard: inside grace the answer is `wait`
      // whatever liveness says, and the probe is a supervisor round trip.
      liveSession: false,
      resumeStartedAt: candidate.resumeStartedAt,
      latestAttemptStartedAt: latestAttempt?.startedAt ?? null,
      nowMs: Date.now(),
      graceSeconds,
    });

    if (anchorRoute === "wait") return;

    let liveSession: boolean;

    try {
      const records = await hosts.inventoryForRun(candidate.id);

      liveSession = records.some(
        (record: { runId: string; status: string }) =>
          record.runId === candidate.id && record.status === "live",
      );
    } catch (error) {
      log.warn(
        {
          workerId,
          runId: candidate.id,
          reason: error instanceof Error ? error.message : String(error),
        },
        "flow-continuation-crash-recover-probe-failed",
      );

      return;
    }
    const route = routeCrashRecover({
      liveSession,
      resumeStartedAt: candidate.resumeStartedAt,
      latestAttemptStartedAt: latestAttempt?.startedAt ?? null,
      nowMs: Date.now(),
      graceSeconds,
    });

    if (route === "wait") return;
    log.info(
      {
        workerId,
        runId: candidate.id,
        targetStepId: candidate.currentStepId,
        route,
      },
      "flow-continuation-crash-recover-reentry",
    );
    if (route === "reattach") {
      // A live session is re-entered through the graph, NEVER through
      // `driveResume`: its `closeCrashedNodeAttempts` would close an attempt
      // the session is still producing and the re-prompt would double-spend
      // that turn. This arm is the sweep's existing behaviour and carries no
      // new per-run bound, so it writes no budget.
      await runFlow(candidate.id, {
        ...input,
        executionHosts: hosts,
        crashResume: { targetStepId: candidate.currentStepId },
        signal: controller.signal,
      });

      return;
    }

    const outcome = await driveResume(candidate.id, {
      db: input.db,
      executionHosts: hosts,
    });

    log.info(
      { workerId, runId: candidate.id, route, state: outcome.state },
      "flow-continuation-crash-recover-reentry",
    );
    await recordCrashRecoverContinuationOutcome(
      input.db,
      candidate.id,
      outcome.state,
    );
  };

  const slots = Array.from(
    { length: projectionLimitsFromEnv().concurrency },
    (_, slot) => serve(slot),
  );
  let shutdown: Promise<void> | undefined;

  log.info(
    { workerId, concurrency: slots.length },
    "flow-continuation-worker-started",
  );

  return {
    health: () => ({
      state: failures.size > 0 ? "degraded" : stopped ? "stopped" : "running",
      reason: failures.values().next().value ?? null,
    }),
    stop: () => {
      shutdown ??= (async () => {
        controller.abort();
        await Promise.all(slots);
        if (shutdownFailure) throw shutdownFailure.error;
        stopped = true;
        log.info({ workerId }, "flow-continuation-worker-stopped");
      })();

      return shutdown;
    },
  };
}
