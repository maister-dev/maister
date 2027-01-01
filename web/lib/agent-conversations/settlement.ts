import "server-only";

import type { ThreadOwner } from "./citations";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type {
  PreparedPromptOwner,
  PromptOwnerAdapter,
  PromptOwnerFailurePreparation,
  PromptOwnerOutcome,
} from "@/lib/execution-host/prompt-owner-adapter";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  buildAuthorizedPrompt,
  isConversationAuthorityDriftError,
} from "./prompt-authority";
import { ANSWER_BYTES, validateAnswer } from "./answer";
import { readAuthorizedThread } from "./citations";
import { disposeConversationWorkspace } from "./disposal";
import { conversationRefusal } from "./http-errors";
import { conversationEnvelope } from "./inputs";
import { advanceConversation, turnReceipt } from "./receipts";
import {
  assertTurnStopped,
  fenceUnsentTurnCommands,
  hasInFlightConversationPreparation,
  quiesceConversation,
  type TurnGeneration,
} from "./turn-quiescence";
import { hiddenConversation, retrySourceContention } from "./retry-contention";

import { requireProjectActionForUser } from "@/lib/authz";
import {
  executionAssignments,
  executionHosts,
  projectAgentConversations as threads,
  projectAgentConversationTurns as turns,
  runs,
  runSessions,
  runSessionIncarnations,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { readPromptRequest } from "@/lib/execution-host/command-request";
import { isPrivatePromptReceipt } from "@/lib/execution-host/conversation-command-authority";
import {
  PromptOwnerDeferred,
  PromptOwnerInvariantError,
} from "@/lib/execution-host/prompt-owner-errors";
import { isTurnLostError } from "@/lib/reconcile-evidence";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { agentMessageText } from "@/lib/run-transcript/agent-text";
import { promoteNextPending } from "@/lib/scheduler/promotion-dispatch";

const log = pino({
  name: "private-agent-settlement",
  level: process.env.LOG_LEVEL ?? "info",
});

async function wakeAgentPool(db: Db): Promise<void> {
  try {
    await promoteNextPending({ db, pool: "agent" });
  } catch (error) {
    log.warn(
      {
        pool: "agent",
        code: isMaisterError(error) ? error.code : "UNKNOWN",
        errorType: error instanceof Error ? error.name : typeof error,
      },
      "Deferred agent pool promotion after private turn settlement",
    );
  }
}

type Failure =
  "failed" | "crashed" | "cancelled" | "queue_expired" | "exec_expired";
type Resolution = ReturnType<typeof validateAnswer> | { disposition: Failure };
type Preparation =
  Parameters<PromptOwnerAdapter["prepare"]>[0] | PromptOwnerFailurePreparation;

/** Use the same lock order for a stop, a late callback and an owner coming back after a crash. */
async function lockTurn(
  tx: Db,
  runId: string,
  options: { allowLostAssignment?: boolean } = {},
) {
  const [run] = await tx
    .select({
      id: runs.id,
      executionAssignmentId: runs.executionAssignmentId,
      conversationId: runs.agentConversationId,
      status: runs.status,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update");
  if (!run?.conversationId) return hiddenConversation();
  if (!run.executionAssignmentId && !options.allowLostAssignment)
    return hiddenConversation();
  const assignment = run.executionAssignmentId
    ? ((
        await tx
          .select()
          .from(executionAssignments)
          .where(
            and(
              eq(executionAssignments.id, run.executionAssignmentId),
              eq(executionAssignments.runId, runId),
            ),
          )
          .for("no key update")
      )[0] ?? null)
    : null;
  if (run.executionAssignmentId) {
    if (
      !assignment ||
      assignment.epoch !== 1 ||
      assignment.placementReason !== "launch"
    )
      throw new PromptOwnerInvariantError("conversation_assignment");
  } else {
    const [active] = await tx
      .select({ id: executionAssignments.id })
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.runId, runId),
          eq(executionAssignments.state, "active"),
        ),
      )
      .limit(1);
    if (active) throw new PromptOwnerInvariantError("conversation_assignment");
  }
  await tx
    .select({ id: runSessions.id })
    .from(runSessions)
    .where(eq(runSessions.runId, runId))
    .for("no key update");
  await tx
    .select({ id: runSessionIncarnations.id })
    .from(runSessionIncarnations)
    .where(eq(runSessionIncarnations.runId, runId))
    .for("no key update");
  const [thread] = await tx
    .select({ id: threads.id })
    .from(threads)
    .where(eq(threads.id, run.conversationId))
    .for("update");
  const [turn] = await tx
    .select({
      row: turns,
      expired: sql<boolean>`coalesce(${turns.execDeadlineAt},${turns.queueDeadlineAt}) <= clock_timestamp()`,
    })
    .from(turns)
    .where(
      and(eq(turns.runId, runId), eq(turns.conversationId, run.conversationId)),
    )
    .for("update");

  if (!thread || !turn) return hiddenConversation();
  const assignmentActive = assignment?.state === "active";
  const expectedRunStatus =
    turn.row.disposition === "queued" ? "Pending" : "Running";
  if (
    !turn.row.settledAt &&
    !options.allowLostAssignment &&
    (!assignmentActive || run.status !== expectedRunStatus)
  )
    throw new PromptOwnerInvariantError("conversation_active_generation");

  const generation: TurnGeneration | null = run.executionAssignmentId
    ? {
        id: run.id,
        executionAssignmentId: run.executionAssignmentId,
        conversationId: run.conversationId,
      }
    : null;

  return {
    runId: run.id,
    conversationId: run.conversationId,
    generation,
    assignment,
    turn: turn.row,
    expired: turn.expired,
  };
}

type Locked = Awaited<ReturnType<typeof lockTurn>>;

function stoppedAs(reason: string | null): Failure {
  switch (reason) {
    case "failed":
    case "crashed":
    case "exec_expired":
    case "queue_expired":
      return reason;
    default:
      return "cancelled";
  }
}

async function finish(
  tx: Db,
  locked: Locked,
  result: Resolution,
): Promise<void> {
  const { generation, assignment, runId, conversationId } = locked;
  const { disposition } = result;
  const status =
    disposition === "answered" || disposition === "invalid_answer"
      ? "Done"
      : disposition === "failed"
        ? "Failed"
        : disposition === "crashed"
          ? "Crashed"
          : "Abandoned";

  if (generation) {
    await assertTurnStopped(tx, generation);
  }
  const settled = await tx
    .update(turns)
    .set({
      disposition,
      answerPayload: result.disposition === "answered" ? result.answer : null,
      settledAt: sql`clock_timestamp()`,
    })
    .where(and(eq(turns.runId, runId), isNull(turns.settledAt)))
    .returning({ id: turns.runId });
  if (!settled.length)
    throw new PromptOwnerInvariantError("conversation_terminal_race");
  await tx
    .update(runs)
    .set({ status, endedAt: sql`clock_timestamp()` })
    .where(eq(runs.id, runId));
  if (assignment?.state === "active") {
    const released = await releaseAssignmentForRun(tx, runId, "run_terminal");

    if (released?.id !== assignment.id)
      throw new PromptOwnerInvariantError("conversation_release_generation");
  }
  await advanceConversation(tx, conversationId);
  log.info({ status, disposition }, "Settled private agent turn");
}

/** Retiring a workspace starts outside the Run transaction. Keep the open-turn fence until proven removal. */
export async function releaseSettledConversation(
  db: Db,
  runId: string,
): Promise<boolean> {
  const [turn] = await db
    .select({ settled: turns.settledAt, released: turns.releasedAt })
    .from(turns)
    .where(eq(turns.runId, runId));

  if (!turn?.settled) return false;
  if (turn.released) return true;
  if (!(await disposeConversationWorkspace(db, runId))) return false;
  const released = await db.transaction(async (tx) => {
    const current = await lockTurn(tx, runId, { allowLostAssignment: true });

    if (
      !current.turn.settledAt ||
      (current.assignment && current.assignment.state !== "released")
    )
      return false;
    if (current.turn.releasedAt) return true;
    await tx
      .update(turns)
      .set({ releasedAt: sql`clock_timestamp()` })
      .where(eq(turns.runId, runId));
    await advanceConversation(tx, current.conversationId);
    log.info(
      { disposition: current.turn.disposition },
      "Released private agent turn",
    );
    return true;
  });

  if (released) {
    runEventWakeBus.wakeProjection();
  }

  return released;
}

async function requestStop(
  tx: Db,
  locked: Locked,
  reason: Failure,
): Promise<boolean> {
  const { turn, generation, runId, conversationId, expired } = locked;

  if (turn.settledAt || turn.stopRequestedAt) return false;
  if (reason === "queue_expired" && (!expired || turn.disposition !== "queued"))
    return false;
  if (reason === "exec_expired" && (!expired || turn.disposition === "queued"))
    return false;
  const queued = turn.disposition === "queued";
  const stopReason = expired
    ? queued
      ? "queue_expired"
      : "exec_expired"
    : queued
      ? "cancelled"
      : reason;

  await tx
    .update(turns)
    .set({ stopRequestedAt: sql`clock_timestamp()`, stopReason })
    .where(eq(turns.runId, runId));
  if (generation) {
    await fenceUnsentTurnCommands(tx, generation);
  }
  const prepInFlight = generation
    ? await hasInFlightConversationPreparation(tx, generation)
    : false;
  const settledInTx = queued && !prepInFlight;
  if (settledInTx) {
    await finish(tx, locked, { disposition: stopReason });
  } else {
    await advanceConversation(tx, conversationId);
  }
  log.info(
    { stopReason, queued, prepInFlight },
    "Requested private agent stop",
  );
  return settledInTx;
}

async function completeStop(db: Db, runId: string): Promise<void> {
  const [current] = await db
    .select({
      executionAssignmentId: runs.executionAssignmentId,
      id: runs.id,
      conversationId: turns.conversationId,
      settledAt: turns.settledAt,
      stopRequestedAt: turns.stopRequestedAt,
    })
    .from(turns)
    .innerJoin(
      runs,
      and(
        eq(runs.id, turns.runId),
        eq(runs.agentConversationId, turns.conversationId),
      ),
    )
    .where(eq(turns.runId, runId));
  if (!current?.stopRequestedAt) return;
  if (!current.settledAt) {
    const proven = current.executionAssignmentId
      ? await quiesceConversation(db, {
          id: current.id,
          conversationId: current.conversationId,
          executionAssignmentId: current.executionAssignmentId,
        })
      : true;
    const settled = await db.transaction(async (tx) => {
      const locked = await lockTurn(tx, runId, { allowLostAssignment: true });
      if (locked.turn.settledAt || !locked.turn.stopRequestedAt) return false;
      if (!proven) {
        if (locked.turn.disposition === "running") {
          await tx
            .update(turns)
            .set({ disposition: "reconciliation_required" })
            .where(eq(turns.runId, runId));
          await advanceConversation(tx, locked.conversationId);
        }
        return false;
      }
      await finish(tx, locked, {
        disposition: stoppedAs(locked.turn.stopReason),
      });
      return true;
    });
    runEventWakeBus.wakeProjection();
    if (settled) {
      await wakeAgentPool(db);
    }
  }
  await releaseSettledConversation(db, runId);
}

/** The execution owner may stop a revoked turn without impersonating its former reader. */
export async function settleConversationFailure(
  db: Db,
  runId: string,
  disposition: Failure,
): Promise<void> {
  const settledInTx = await db.transaction(async (tx) =>
    requestStop(
      tx,
      await lockTurn(tx, runId, { allowLostAssignment: true }),
      disposition,
    ),
  );
  if (settledInTx) {
    runEventWakeBus.wakeProjection();
    await wakeAgentPool(db);
  }
  await completeStop(db, runId);
}

type Address = ThreadOwner & { turnId: string };

async function authorizedReceipt(tx: ExecutionDbTransaction, owner: Address) {
  const { history } = await readAuthorizedThread(tx, owner);

  if (!history.some((turn) => turn.runId === owner.turnId))
    return hiddenConversation();
  await requireProjectActionForUser(
    owner.userId,
    owner.projectId,
    "recoverRun",
    tx,
  ).catch((error: unknown) => {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED")
      throw conversationRefusal("forbidden_action");
    throw error;
  });
  return turnReceipt(tx, owner.turnId);
}

export async function cancelConversationTurn(
  db: Db,
  owner: Address,
  expectedVersion: string,
) {
  const readReceipt = () =>
    retrySourceContention(() =>
      db.transaction((tx) => authorizedReceipt(tx, owner)),
    );

  // Reject foreign addresses before touching their Run lock. Release the
  // reader transaction before taking write locks in canonical owner order.
  await readReceipt();
  const action = await retrySourceContention(() =>
    db.transaction(async (tx) => {
      const locked = await lockTurn(tx, owner.turnId, {
        allowLostAssignment: true,
      });
      if (locked.conversationId !== owner.conversationId)
        return hiddenConversation();
      const receipt = await authorizedReceipt(tx, owner);

      if (locked.turn.settledAt)
        return locked.turn.releasedAt ? "none" : "release";
      if (locked.turn.stopRequestedAt) return "none";
      if (receipt.version !== expectedVersion)
        throw conversationRefusal("version_conflict");
      const settledInTx = await requestStop(tx, locked, "cancelled");
      return settledInTx ? "settled" : "stop";
    }),
  );
  if (action === "settled") {
    runEventWakeBus.wakeProjection();
    await wakeAgentPool(db);
    await releaseSettledConversation(db, owner.turnId);
  } else if (action === "stop") {
    await completeStop(db, owner.turnId);
  } else if (action === "release") {
    await releaseSettledConversation(db, owner.turnId);
  }
  const receipt = await readReceipt();

  return {
    pending: receipt.runStatus === "Running" || receipt.runStatus === "Pending",
    receipt,
  };
}

async function consumeAnswer(
  outcome: PromptOwnerOutcome,
): Promise<string | null> {
  if (outcome.state !== "succeeded") return null;
  let bytes = 0;
  let answer = "";
  for await (const event of outcome.events) {
    if (event.eventType !== "session.update") continue;
    const text = agentMessageText(event.payload?.update);
    if (text === null || bytes > ANSWER_BYTES) continue;
    bytes += Buffer.byteLength(text);
    if (bytes <= ANSWER_BYTES) answer += text;
  }
  if (outcome.response.stopReason !== "end_turn") return null;
  return bytes > ANSWER_BYTES ? "" : answer;
}

async function authorizeAnswer(
  tx: ExecutionDbTransaction,
  locked: Locked,
  context: Preparation,
  raw: string,
): Promise<Resolution> {
  if (locked.expired) return { disposition: "exec_expired" };
  if (!locked.generation || !locked.assignment)
    return { disposition: "crashed" };
  try {
    const current = await tx.transaction((child) =>
      buildAuthorizedPrompt(child, locked.runId),
    );
    const [host] = await tx
      .select({ key: executionHosts.hostKey })
      .from(executionHosts)
      .where(eq(executionHosts.id, locked.assignment.executionHostId));
    const original = readPromptRequest(context.command, host.key);
    if (current.prompt !== original.payload.prompt)
      return { disposition: "cancelled" };
    const { scope } = conversationEnvelope.parse(locked.turn.requestEnvelope);

    return validateAnswer(raw, scope, current.packet.sources);
  } catch (error) {
    if (isConversationAuthorityDriftError(error)) {
      log.warn(
        { code: error.code },
        "Withheld private answer after authority change",
      );
      return { disposition: "cancelled" };
    }
    throw error;
  }
}

/** Consume canonical assistant text completely before the ordinary command application CAS.
 * Neither raw text nor any provider reasoning becomes a shared transcript.
 */
export async function prepareConversationPrompt(
  context: Preparation,
): Promise<PreparedPromptOwner> {
  const { db, command, signal } = context;
  signal.throwIfAborted();
  if (!(await isPrivatePromptReceipt(db, command)))
    throw new PromptOwnerInvariantError("conversation_command_owner");
  const raw =
    "outcome" in context ? await consumeAnswer(context.outcome) : null;
  const [run] = await db
    .select({ conversationId: runs.agentConversationId })
    .from(runs)
    .where(eq(runs.id, command.runId));
  if (!run?.conversationId)
    throw new PromptOwnerInvariantError("conversation_command_owner");
  const generation = {
    id: command.runId,
    executionAssignmentId: command.executionAssignmentId,
    conversationId: run.conversationId,
  };
  const [current] = await db
    .select({ settledAt: turns.settledAt })
    .from(turns)
    .where(eq(turns.runId, command.runId));

  if (!current?.settledAt && !(await quiesceConversation(db, generation)))
    throw new PromptOwnerDeferred("conversation_quiescence_pending");
  signal.throwIfAborted();
  let settled = false;

  return {
    apply: async (tx) => {
      const locked = await lockTurn(tx, command.runId);

      if (
        locked.turn.settledAt ||
        locked.generation?.executionAssignmentId !==
          command.executionAssignmentId
      )
        return "superseded";
      const turnLost =
        "outcome" in context
          ? context.outcome.state === "failed" &&
            isTurnLostError(context.outcome.error)
          : isTurnLostError(context.error);
      const result: Resolution = locked.turn.stopRequestedAt
        ? { disposition: stoppedAs(locked.turn.stopReason) }
        : raw === null
          ? { disposition: turnLost ? "crashed" : "failed" }
          : await tx.transaction((child) =>
              authorizeAnswer(child, locked, context, raw),
            );
      await finish(tx, locked, result);
      settled = true;
      return "applied";
    },
    afterCommit: async () => {
      if (settled) await wakeAgentPool(db);
      await releaseSettledConversation(db, command.runId);
    },
  };
}
