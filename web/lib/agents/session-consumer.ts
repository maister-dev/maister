import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AgentTurn } from "@/lib/db/schema";
import type { ExecutionHosts, SupervisorEvent } from "@/lib/execution-host";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  AgentExecution,
  AgentSessionConsumerState,
  AgentSessionObservation,
} from "./launch-types";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { hasAgentContinuationSettlement } from "./continuation-episode";
import { bindAgentExecution } from "./execution-binding";
import { finalizeAgentRun } from "./finalization";
import { parkPersistentAgent } from "./persistent-park";
import {
  recordOwnedAgentPermission,
  replayAgentPermissionDelivery,
} from "./permission";
import { deliverResumedAgentPermission } from "./permission-resume";
import { agentSessionHasOwnedPrompt } from "./prompt-owner";
import {
  claimAgentSessionObserver,
  recordAgentObserverFailure,
  releaseAgentSessionObserver,
} from "./session-observer-registry";

import {
  hitlRequests,
  runs,
  runSessionIncarnations,
  runSessions,
} from "@/lib/db/schema";
import {
  createExecutionHosts,
  errorRecord,
  isFencedError,
} from "@/lib/execution-host";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";
import { appendCapped } from "@/lib/flows/capped-text";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import { agentMessageText } from "@/lib/run-transcript/agent-text";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import { createHitlRequest } from "@/lib/runs/hitl-create";
import { escalateHookTrip } from "@/lib/runs/hook-trip";
import { haltRuleFromEvent } from "@/lib/runs/hook-trip-rule";
import { nextKeepaliveAt } from "@/lib/runs/keepalive-config";
import { withSpecialistExecutor } from "@/lib/specialist-assignments/executor-lease";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

export function newAgentSessionConsumerState(): AgentSessionConsumerState {
  return { sawPermissionRequest: false, finalText: "" };
}

// ADR-167: the canonical session stream is a DURABLE, replayable log, and every
// failure on its path — host content, a projection transaction deadline, pool
// acquisition — surfaces as a transient MaisterError. Dying on the first one
// leaves the run with a live session nobody reads: reconcile refuses to reattach
// a non-flow run, so the turn can only end later under a borrowed name
// (`agent-session-gone`, then the coordinator's `orchestrator-stuck`). Re-enter
// the stream like every other consumer of the same events, and never reduce the
// reason to a name. The projector framework's own budget is re-armed by a
// worker clock; this loop is in-process and has no re-arm, so its window is
// sized to outlast the reconcile grace (90 s) — while the session is live,
// nothing else will look at this run.
export const AGENT_CONSUMER_MAX_ATTEMPTS = 10;
const AGENT_CONSUMER_BACKOFF_BASE_MS = 1_000;
const AGENT_CONSUMER_BACKOFF_CAP_MS = 15_000;

function agentConsumerBackoffMs(attempt: number): number {
  return Math.min(
    AGENT_CONSUMER_BACKOFF_BASE_MS * 2 ** (attempt - 1),
    AGENT_CONSUMER_BACKOFF_CAP_MS,
  );
}

/** Keeps ONE observer on the run's session for as long as the stream can be
 * re-entered. It never terminalizes the run: an owned prompt's outcome belongs
 * to its prompt owner, which carries its own retry and poison ledger.
 */
export async function superviseAgentSession(
  args: AgentSessionObservation,
): Promise<void> {
  const sleep =
    args.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const state = newAgentSessionConsumerState();

  for (let attempt = 1; ; attempt += 1) {
    try {
      await consumeAgentSession({
        db: args.db,
        execution: args.execution,
        runId: args.runId,
        sessionId: args.sessionId,
        ...(args.signal ? { signal: args.signal } : {}),
        state,
      });

      return;
    } catch (error) {
      if (args.signal?.aborted) return;
      if (isFencedError(error)) {
        log.warn(
          { runId: args.runId, sessionId: args.sessionId, turnId: args.turnId },
          "agent session consumer yielded to a newer generation",
        );

        return;
      }

      const failure = {
        runId: args.runId,
        sessionId: args.sessionId,
        turnId: args.turnId ?? null,
        attempt,
        lastEventId: state.lastEventId ?? null,
        ...errorRecord(error),
      };

      if (attempt >= AGENT_CONSUMER_MAX_ATTEMPTS) {
        // Record it where the sweep that eventually terminalizes this run can
        // read it: `agent-session-gone` names what the sweep noticed, not what
        // happened, and that gap is what made the stand failure unknowable.
        recordAgentObserverFailure(args.runId, {
          sessionId: args.sessionId,
          attempts: attempt,
          lastEventId: state.lastEventId ?? null,
          at: new Date().toISOString(),
          ...(errorRecord(error) as { code: string; message: string }),
        });
        log.error(
          failure,
          "agent session consumer gave up — this run has no observer",
        );

        return;
      }
      log.warn(
        failure,
        "agent session consumer failed — re-entering the durable stream",
      );
      await sleep(agentConsumerBackoffMs(attempt));
    }
  }
}

/**
 * Starts THE observer for a session. Returns false when this process already
 * observes it: two readers of one canonical stream double every side effect on
 * that path, and nothing used to prevent it — every entry into
 * `startAgentSession`/`dispatchStoredAgentTurn` started its own. The claim is
 * taken synchronously so two callers in the same tick cannot both queue one.
 */
export function observeAgentSession(args: AgentSessionObservation): boolean {
  if (!claimAgentSessionObserver(args.runId, args.sessionId)) {
    log.debug(
      { runId: args.runId, sessionId: args.sessionId, turnId: args.turnId },
      "agent session already observed in this process — not starting a second",
    );

    return false;
  }
  queueMicrotask(() => {
    void superviseRetainedAgentSession(args)
      .catch((error: unknown) => {
        if (args.signal?.aborted || isFencedError(error)) {
          log.debug(
            { runId: args.runId, sessionId: args.sessionId },
            "agent session observer yielded",
          );

          return;
        }
        log.error(
          {
            runId: args.runId,
            sessionId: args.sessionId,
            ...errorRecord(error),
          },
          "agent session supervisor threw",
        );
      })
      .finally(() => releaseAgentSessionObserver(args.sessionId));
  });

  return true;
}

export function observeOwnedAgentSession(
  db: ExecutionDb,
  execution: AgentExecution,
  turn: AgentTurn,
  sessionId: string,
  signal?: AbortSignal,
  specialistPlacementId?: string,
): void {
  const started = observeAgentSession({
    db,
    execution,
    runId: turn.runId,
    sessionId,
    turnId: turn.id,
    ...(signal ? { signal } : {}),
    ...(specialistPlacementId ? { specialistPlacementId } : {}),
  });

  log.info(
    { runId: turn.runId, turnId: turn.id, sessionId, started },
    "agent-owned-session-observing",
  );
}

async function superviseRetainedAgentSession(
  args: AgentSessionObservation,
): Promise<void> {
  if (!args.specialistPlacementId) return superviseAgentSession(args);

  await withSpecialistExecutor(
    args.db as ExecutionDb,
    args.runId,
    args.specialistPlacementId,
    (signal) => superviseAgentSession({ ...args, signal }),
    args.signal,
  );
}

/**
 * Puts an observer back on a live agent session that has none in this process —
 * the reconcile recovery for a web restart or an exhausted observer supervisor.
 * Binds the run's ACTIVE assignment so the reader belongs to the generation that
 * owns the run; a never-placed run is left alone rather than minting one from a
 * sweep. Returns false when nothing was started.
 */
export async function reobserveAgentSession(args: {
  db: ExecutionDb | NodePgDatabase;
  runId: string;
  sessionId: string;
  executionHosts?: ExecutionHosts;
  signal?: AbortSignal;
}): Promise<boolean> {
  const db = args.db as ExecutionDb;
  const [run] = await db
    .select({
      runKind: runs.runKind,
      assignmentId: runs.executionAssignmentId,
      companyId: runs.companyId,
      knowledgeAccess: runs.knowledgeAccess,
      resultContract: runs.resultContract,
      status: runs.status,
    })
    .from(runs)
    .where(eq(runs.id, args.runId));

  if (run?.runKind !== "agent" || !run.assignmentId) return false;

  const native = run.companyId !== null || usesStructuredKnowledgeContext(run);

  if (native) {
    if (run.status !== "Running" && run.status !== "NeedsInput") return false;

    const [current] = await db
      .select({ id: runSessionIncarnations.id })
      .from(runSessionIncarnations)
      .innerJoin(
        runSessions,
        eq(runSessions.id, runSessionIncarnations.runSessionId),
      )
      .where(
        and(
          eq(runSessionIncarnations.runId, args.runId),
          eq(runSessionIncarnations.executionAssignmentId, run.assignmentId),
          eq(runSessionIncarnations.hostSessionId, args.sessionId),
          inArray(runSessionIncarnations.state, [
            ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
          ]),
          eq(runSessions.runId, args.runId),
          eq(runSessions.sessionName, "default"),
          eq(runSessions.executionAssignmentId, run.assignmentId),
          eq(runSessions.hostSessionId, args.sessionId),
        ),
      )
      .limit(1);

    if (!current) return false;
  }

  const hosts = args.executionHosts ?? createExecutionHosts({ db });
  const execution = await bindAgentExecution(
    hosts,
    args.runId,
    run.assignmentId,
  );

  return observeAgentSession({
    db,
    execution,
    runId: args.runId,
    sessionId: args.sessionId,
    signal: args.signal,
    ...(native ? { specialistPlacementId: run.assignmentId } : {}),
  });
}

export async function consumeAgentSession(args: {
  db: ExecutionDb | NodePgDatabase;
  execution: AgentExecution;
  runId: string;
  sessionId: string;
  signal?: AbortSignal;
  state?: AgentSessionConsumerState;
}): Promise<void> {
  const db = args.db as ExecutionDb;
  const state = args.state ?? newAgentSessionConsumerState();

  for await (const event of args.execution.admin.streamSession(args.sessionId, {
    signal: args.signal,
    ...(state.lastEventId === undefined
      ? {}
      : { lastEventId: state.lastEventId }),
  })) {
    switch (event.type) {
      case "session.update": {
        // ADR-165: the reset comes BEFORE the append. This update both ENDS the
        // permission wait and carries the first text of the NEW turn, so
        // appending first and clearing after would discard the very chunk that
        // starts the turn we care about.
        if (state.sawPermissionRequest) state.finalText = "";
        {
          const chunk = agentMessageText(event.update);

          if (chunk) state.finalText = appendCapped(state.finalText, chunk);
        }
        if (state.sawPermissionRequest) {
          // The permission was answered (the session is active again);
          // the runner owns NeedsInput → Running for agent runs too.
          state.sawPermissionRequest = false;
          if (
            !(await agentSessionHasOwnedPrompt(db, args.runId, args.sessionId))
          )
            await db
              .update(runs)
              .set({ status: "Running", keepaliveUntil: null })
              .where(
                and(eq(runs.id, args.runId), eq(runs.status, "NeedsInput")),
              );
        }
        break;
      }
      case "session.permission_request": {
        if (
          await replayAgentPermissionDelivery(db, args.execution.client, event)
        ) {
          state.sawPermissionRequest = false;
          break;
        }
        if (
          await deliverResumedAgentPermission(db, args.execution.client, event)
        ) {
          state.sawPermissionRequest = false;
          break;
        }

        const autoDelivered = await tryAutoDeliverAgentPermission({
          db,
          execution: args.execution,
          runId: args.runId,
          sessionId: args.sessionId,
          event,
        });

        if (autoDelivered) {
          state.sawPermissionRequest = false;
          break;
        }
        state.sawPermissionRequest = true;
        if (await recordOwnedAgentPermission(db, args.execution.client, event))
          break;
        await recordAgentPermissionRequest({
          db,
          runId: args.runId,
          event,
        });
        break;
      }
      case "session.exited": {
        if (
          (await agentSessionHasOwnedPrompt(db, args.runId, args.sessionId)) ||
          (await hasAgentContinuationSettlement(db, args.runId))
        )
          return;
        // ADR-166 E-EH-11: the host evicted this session for a newer driver
        // generation — that generation owns the run; finalize nothing.
        if (event.reason === "fenced") {
          log.warn(
            {
              runId: args.runId,
              sessionId: args.sessionId,
              assignmentId: args.execution.client.assignment.id,
              assignmentEpoch: args.execution.client.assignment.epoch,
            },
            "driver-yielded",
          );

          return;
        }
        if (event.reason === "checkpoint") {
          // The keep-alive sweeper owns the NeedsInputIdle transition.
          log.info(
            { runId: args.runId },
            "agent session checkpointed — consumer detaching",
          );

          return;
        }

        // M37 Phase 8 (ADR-099): a persistent swarm member PARKS on a NATURAL
        // clean end_turn (exitCode 0, no reason) instead of finalizing — it
        // stays addressable for the next re-message. An `intentional` DELETE
        // (explicit cancel/stop) or any non-zero exit is a genuine teardown and
        // finalizes terminally below. Look up persistent only on the clean exit.
        if (event.exitCode === 0 && event.reason === undefined) {
          const persistentRows = await db
            .select({ persistent: runs.persistent })
            .from(runs)
            .where(eq(runs.id, args.runId));

          if (persistentRows[0]?.persistent === true) {
            await parkPersistentAgent(args.runId, { db });

            return;
          }
        }

        await finalizeAgentRun(
          args.runId,
          event.exitCode === 0 || event.reason === "intentional"
            ? "Done"
            : "Failed",
          {
            db,
            expectedAssignmentId: args.execution.client.assignment.id,
            reason:
              event.exitCode === 0
                ? undefined
                : `session exited with code ${event.exitCode}`,
            // ADR-165: the completing turn's text, from which the finalizer
            // extracts the public-result sentinel block.
            finalText: state.finalText,
          },
        );

        return;
      }
      case "session.crashed": {
        if (
          (await agentSessionHasOwnedPrompt(db, args.runId, args.sessionId)) ||
          (await hasAgentContinuationSettlement(db, args.runId))
        )
          return;
        await finalizeAgentRun(args.runId, "Crashed", {
          db,
          reason: "supervisor reported session crash",
          expectedAssignmentId: args.execution.client.assignment.id,
        });

        return;
      }
      // ADR-108 (M40): a halting guardrail trip (repetition / no_progress)
      // checkpoints + escalates to NeedsInput (resumable via startAgentSession);
      // the checkpoint produces a session.exited{reason:"checkpoint"} that
      // detaches this loop above. If the escalate cannot be durably recorded
      // (checkpoint EXECUTOR_UNAVAILABLE / tx failure) the run is stranded → it is
      // finalized Crashed (recoverable) so it never finalizes as success. A
      // path_guard deny is record-only (the supervisor already denied inline,
      // deny-and-continue).
      case "session.hook_trip": {
        if (event.disposition === "halt") {
          // ADR-130: capability_guard also halts (Nth deny) — carry the real rule
          // (not mislabeled repetition) via the single exhaustive mapper.
          const haltRule = haltRuleFromEvent(event.rule);

          try {
            await escalateHookTrip({
              db,
              runId: args.runId,
              stepId: "agent",
              supervisorSessionId: args.sessionId,
              assignmentId: args.execution.client.assignment.id,
              rule: haltRule,
              toolCall: event.toolCall,
              diagnostics: event.diagnostics,
              runKind: "agent",
              checkpointSession: (sessionId: string) =>
                args.execution.client.checkpoint(sessionId),
            });
          } catch (err) {
            if (isFencedError(err)) {
              // ADR-166: a newer driver generation owns the run — detach.
              log.warn({ runId: args.runId }, "hook_trip checkpoint fenced");

              return;
            }
            // The halt is live (the supervisor cancelled the agent and will not
            // re-emit) but the escalate could not be durably recorded. Do NOT let
            // the run finalize as success on a later session.exited: surface a
            // recoverable Crashed (recover → session/resume on the retained
            // acp_session_id) and detach.
            log.error(
              {
                runId: args.runId,
                err: err instanceof Error ? err.message : String(err),
              },
              "hook_trip escalation failed — agent run Crashed (stranded)",
            );
            await finalizeAgentRun(args.runId, "Crashed", {
              db,
              reason: "hook_trip escalation failed (executor unavailable)",
              expectedAssignmentId: args.execution.client.assignment.id,
            });

            return;
          }

          break;
        }
        log.debug(
          { runId: args.runId, rule: event.rule },
          "path_guard deny — agent run continues (record-only)",
        );
        break;
      }
      default:
        break;
    }
    state.lastEventId = event.monotonicId;
  }

  log.warn(
    { runId: args.runId, sessionId: args.sessionId },
    "agent session stream ended without a terminal event",
  );
}

// The unowned twin of `recordOwnedAgentPermissionInTransaction`, and idempotent
// for the same reason: the canonical stream is REPLAYABLE, so an observer that
// re-enters it from the beginning (a sweep re-observing after the web process
// died) sees every permission request again. Keyed on the host's own
// (session, request) identity — a second row for one permission would ask the
// human the same question twice and leave an unanswerable row behind. The owned
// path matches on `agentPrompt.commandId`; an unowned row has no owner, so the
// session id is the narrowest true discriminant.
async function recordAgentPermissionRequest(args: {
  db: ExecutionDb;
  runId: string;
  event: Extract<SupervisorEvent, { type: "session.permission_request" }>;
}): Promise<void> {
  await args.db.transaction(async (tx: ExecutionDb) => {
    const [current] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("no key update");

    if (current && (await currentBudgetTermination(tx, current))) {
      log.info(
        { runId: args.runId, requestId: args.event.requestId },
        "[FIX] legacy permission retained as evidence during budget stop",
      );

      return;
    }

    const [existing] = await tx
      .select({ id: hitlRequests.id })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, args.runId),
          eq(hitlRequests.kind, "permission"),
          sql`${hitlRequests.schema}->>'requestId' = ${args.event.requestId}`,
          sql`${hitlRequests.schema}->>'supervisorSessionId' = ${args.event.sessionId}`,
        ),
      );

    if (existing) {
      log.debug(
        {
          runId: args.runId,
          requestId: args.event.requestId,
          hitlRequestId: existing.id,
        },
        "agent permission already recorded — replayed request kept its row",
      );

      return;
    }

    await createHitlRequest(tx, {
      id: randomUUID(),
      runId: args.runId,
      stepId: "agent",
      kind: "permission",
      schema: {
        requestId: args.event.requestId,
        options: args.event.options,
        toolCall: args.event.toolCall,
        supervisorSessionId: args.event.sessionId,
      },
      prompt: "Agent requests a tool permission",
    });
    await tx
      .update(runs)
      .set({ status: "NeedsInput", keepaliveUntil: nextKeepaliveAt() })
      .where(and(eq(runs.id, args.runId), eq(runs.status, "Running")));
  });
}

type StoredAgentPermissionIntent = {
  id: string;
  optionId: string;
  originalRequestId: string | null;
};

async function findStoredAgentPermissionIntent(
  db: ExecutionDb,
  runId: string,
): Promise<StoredAgentPermissionIntent | null> {
  const rows = await db
    .select()
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        eq(hitlRequests.stepId, "agent"),
        eq(hitlRequests.kind, "permission"),
        isNull(hitlRequests.respondedAt),
      ),
    );

  for (const row of rows) {
    if (
      row.schema &&
      typeof row.schema === "object" &&
      "agentPrompt" in row.schema
    )
      continue;

    const optionId = (row.response as { optionId?: unknown } | null)?.optionId;

    if (typeof optionId !== "string" || optionId.length === 0) continue;

    return {
      id: row.id,
      optionId,
      originalRequestId:
        (row.schema as { requestId?: string } | null)?.requestId ?? null,
    };
  }

  return null;
}

async function tryAutoDeliverAgentPermission(args: {
  db: ExecutionDb;
  execution: AgentExecution;
  runId: string;
  sessionId: string;
  event: Extract<SupervisorEvent, { type: "session.permission_request" }>;
}): Promise<boolean> {
  const intent = await findStoredAgentPermissionIntent(args.db, args.runId);

  if (!intent) return false;

  await args.execution.client.deliverInput(args.sessionId, {
    kind: "permission",
    action: "select",
    requestId: args.event.requestId,
    optionId: intent.optionId,
  });

  await args.db.transaction(async (tx: ExecutionDb) => {
    const stamped = await tx
      .update(hitlRequests)
      .set({
        respondedAt: new Date(),
        response: {
          optionId: intent.optionId,
          _audit: {
            originalRequestId: intent.originalRequestId,
            reissuedRequestId: args.event.requestId,
            deliveredViaAgentResume: true,
          },
        },
      })
      .where(
        and(eq(hitlRequests.id, intent.id), isNull(hitlRequests.respondedAt)),
      )
      .returning({ id: hitlRequests.id });

    if (stamped.length === 0) return;

    const projectRows = await tx
      .select({ projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, args.runId));

    if (projectRows[0]?.projectId) {
      await emitWebhookEvent({
        db: tx,
        type: "hitl.responded",
        projectId: projectRows[0].projectId,
        runId: args.runId,
        data: { hitlRequestId: intent.id, kind: "permission", via: "auto" },
      });
    }
  });

  log.info(
    {
      runId: args.runId,
      originalRequestId: intent.originalRequestId,
      reissuedRequestId: args.event.requestId,
      optionId: intent.optionId,
    },
    "agent permission stored intent auto-delivered on resumed session",
  );

  return true;
}
